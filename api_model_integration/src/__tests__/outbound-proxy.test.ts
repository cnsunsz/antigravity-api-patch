import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import {
  isLoopbackHost,
  matchesNoProxy,
  OutboundProxyAgent,
  parseElectronProxyString,
  parseProxyUrl,
  parseWindowsProxyServer,
  parseWindowsRegQueryOutput,
  resetOutboundProxyCache,
  resolveOutboundAgent,
  resolveProxyCandidates,
} from '../proxy/outboundProxy';

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const closables: Array<{ close: (cb?: () => void) => void; closeAllConnections?: () => void }> = [];

afterEach(async () => {
  resetOutboundProxyCache();
  await Promise.all(
    closables.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.closeAllConnections?.();
          srv.close(() => resolve());
        }),
    ),
  );
});

/** 启动一个本地回环测试 HTTP 上游服务。 */
async function startTargetHttpServer(bodyText = 'upstream-ok'): Promise<{ port: number }> {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url, body: bodyText }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closables.push(server);
  return { port: (server.address() as net.AddressInfo).port };
}

/** 启动一个真实本地 HTTP CONNECT 代理服务器（将 CONNECT 目标转发到指定本地端口）。 */
async function startHttpConnectProxy(
  targetLocalPort: number,
  options: { requiredAuth?: string } = {},
): Promise<{ port: number; connectRequests: string[]; authHeaders: string[] }> {
  const connectRequests: string[] = [];
  const authHeaders: string[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    connectRequests.push(req.url || '');
    const auth = String(req.headers['proxy-authorization'] || '');
    if (auth) authHeaders.push(auth);
    if (options.requiredAuth && auth !== options.requiredAuth) {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(targetLocalPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closables.push(server);
  return { port: (server.address() as net.AddressInfo).port, connectRequests, authHeaders };
}

/** 启动一个真实本地 SOCKS5 代理服务器（支持无认证或 RFC 1929 用户名密码认证，并将隧道转发到指定本地端口）。 */
async function startSocks5Proxy(
  targetLocalPort: number,
  options: { username?: string; password?: string } = {},
): Promise<{ port: number; requestedTargets: string[] }> {
  const requestedTargets: string[] = [];
  const requireAuth = options.username !== undefined || options.password !== undefined;

  const server = net.createServer((client) => {
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let buf = Buffer.alloc(0);

    const processData = () => {
      while (true) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          if (buf[0] !== 0x05) {
            client.destroy();
            return;
          }
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) return;
          const methods = buf.subarray(2, 2 + nMethods);
          buf = buf.subarray(2 + nMethods);
          if (requireAuth) {
            if (!methods.includes(0x02)) {
              client.write(Buffer.from([0x05, 0xff]));
              client.destroy();
              return;
            }
            client.write(Buffer.from([0x05, 0x02]));
            stage = 'auth';
          } else {
            client.write(Buffer.from([0x05, 0x00]));
            stage = 'request';
          }
        } else if (stage === 'auth') {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 2 + ulen + 1) return;
          const plen = buf[2 + ulen];
          if (buf.length < 2 + ulen + 1 + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString('utf8');
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buf = buf.subarray(3 + ulen + plen);
          if (user === (options.username ?? '') && pass === (options.password ?? '')) {
            client.write(Buffer.from([0x01, 0x00]));
            stage = 'request';
          } else {
            client.write(Buffer.from([0x01, 0x01]));
            client.destroy();
            return;
          }
        } else if (stage === 'request') {
          if (buf.length < 4) return;
          const atyp = buf[3];
          let host = '';
          let headerLen = 0;
          if (atyp === 0x01) {
            headerLen = 4 + 4 + 2;
            if (buf.length < headerLen) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          } else if (atyp === 0x03) {
            if (buf.length < 5) return;
            const dlen = buf[4];
            headerLen = 4 + 1 + dlen + 2;
            if (buf.length < headerLen) return;
            host = buf.subarray(5, 5 + dlen).toString('utf8');
          } else {
            client.destroy();
            return;
          }
          const port = buf.readUInt16BE(headerLen - 2);
          const trailing = buf.subarray(headerLen);
          buf = Buffer.alloc(0);
          requestedTargets.push(`${host}:${port}`);
          stage = 'tunnel';
          client.off('data', onData);

          const upstream = net.connect(targetLocalPort, '127.0.0.1', () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (trailing.length > 0) upstream.write(trailing);
            upstream.pipe(client);
            client.pipe(upstream);
          });
          upstream.on('error', () => client.destroy());
          client.on('error', () => upstream.destroy());
          return;
        } else {
          return;
        }
      }
    };

    const onData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      processData();
    };
    client.on('data', onData);
    client.on('error', () => {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closables.push(server);
  return { port: (server.address() as net.AddressInfo).port, requestedTargets };
}

/** 获取一个当前未监听的本地端口（用于模拟失效代理节点触发回退）。 */
async function getUnusedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

/** 通过指定 Agent 发起 HTTP GET 请求并返回响应状态码与文本。 */
function httpGetWithAgent(
  urlStr: string,
  agent: http.Agent,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(urlStr, { method: 'GET', agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('outboundProxy 解析与规则匹配', () => {
  it('正确识别各类回环主机地址', () => {
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('127.10.20.30')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('api.localhost')).toBe(true);
    expect(isLoopbackHost('daily-cloudcode-pa.googleapis.com')).toBe(false);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);
  });

  it('解析无前缀、HTTP、HTTPS、SOCKS5、SOCKS4 及带凭据的代理 URL', () => {
    expect(parseProxyUrl('127.0.0.1:10808')).toEqual({ type: 'http', host: '127.0.0.1', port: 10808 });
    expect(parseProxyUrl('http://127.0.0.1:10809')).toEqual({ type: 'http', host: '127.0.0.1', port: 10809 });
    expect(parseProxyUrl('socks5h://alice:p%40ss@127.0.0.1:10808')).toEqual({
      type: 'socks5',
      host: '127.0.0.1',
      port: 10808,
      username: 'alice',
      password: 'p@ss',
    });
    expect(parseProxyUrl('socks4a://[::1]:10808')).toEqual({ type: 'socks4', host: '::1', port: 10808 });
    expect(parseProxyUrl('DIRECT')).toEqual({ type: 'direct' });
    expect(parseProxyUrl('ftp://127.0.0.1:21')).toBeNull();
  });

  it('解析 Electron resolveProxy PAC 字符串与多级候选', () => {
    expect(parseElectronProxyString('DIRECT')).toEqual([{ type: 'direct' }]);
    expect(parseElectronProxyString('PROXY 127.0.0.1:10808')).toEqual([
      { type: 'http', host: '127.0.0.1', port: 10808 },
    ]);
    expect(parseElectronProxyString('PROXY 127.0.0.1:10809; SOCKS5 127.0.0.1:10808; DIRECT')).toEqual([
      { type: 'http', host: '127.0.0.1', port: 10809 },
      { type: 'socks5', host: '127.0.0.1', port: 10808 },
      { type: 'direct' },
    ]);
    expect(parseElectronProxyString('SOCKS 127.0.0.1:10808')).toEqual([
      { type: 'socks5', host: '127.0.0.1', port: 10808 },
    ]);
  });

  it('解析 Windows 注册表 v2rayN 混合端口与分协议代理配置', () => {
    expect(parseWindowsProxyServer('127.0.0.1:10808', 'https:')).toEqual([
      { type: 'http', host: '127.0.0.1', port: 10808 },
    ]);
    expect(
      parseWindowsProxyServer('http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808', 'https:'),
    ).toEqual([
      { type: 'http', host: '127.0.0.1', port: 10809 },
      { type: 'socks5', host: '127.0.0.1', port: 10808 },
    ]);
    expect(parseWindowsProxyServer('socks=127.0.0.1:10808', 'https:')).toEqual([
      { type: 'socks5', host: '127.0.0.1', port: 10808 },
    ]);

    const regOut = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:10808',
      '    ProxyOverride    REG_SZ    <local>;localhost;127.*;10.*',
    ].join('\r\n');
    expect(parseWindowsRegQueryOutput(regOut)).toEqual({
      enabled: true,
      server: '127.0.0.1:10808',
      override: '<local>;localhost;127.*;10.*',
    });
  });

  it('正确匹配 NO_PROXY 与 ProxyOverride 绕过规则', () => {
    expect(matchesNoProxy(new URL('https://daily-cloudcode-pa.googleapis.com'), '.googleapis.com')).toBe(true);
    expect(matchesNoProxy(new URL('https://daily-cloudcode-pa.googleapis.com'), 'openai.com')).toBe(false);
    expect(matchesNoProxy(new URL('http://192.168.1.5:8080'), '192.168.0.0/16')).toBe(true);
    expect(matchesNoProxy(new URL('http://intranet/api'), '<local>')).toBe(true);
    expect(matchesNoProxy(new URL('https://api.example.com:8443'), 'api.example.com:8443')).toBe(true);
    expect(matchesNoProxy(new URL('https://api.example.com:443'), 'api.example.com:8443')).toBe(false);
  });

  it('按正确优先级决策代理：回环直连 > 环境变量 > Electron resolveProxy > Windows 注册表', async () => {
    const loopback = await resolveProxyCandidates(new URL('http://127.0.0.1:50999/v1'), {
      env: { HTTP_PROXY: 'http://127.0.0.1:10808' },
      electronResolveProxy: async () => 'PROXY 127.0.0.1:10809',
    });
    expect(loopback).toEqual([{ type: 'direct' }]);

    const envWins = await resolveProxyCandidates(new URL('https://daily-cloudcode-pa.googleapis.com/v1'), {
      env: { HTTPS_PROXY: 'socks5://127.0.0.1:10808' },
      electronResolveProxy: async () => 'PROXY 127.0.0.1:10809',
    });
    expect(envWins).toEqual([{ type: 'socks5', host: '127.0.0.1', port: 10808 }]);

    const electronWins = await resolveProxyCandidates(new URL('https://daily-cloudcode-pa.googleapis.com/v1'), {
      env: {},
      electronResolveProxy: async () => 'PROXY 127.0.0.1:10808; DIRECT',
      windowsRegistryQuery: async () => ({ enabled: true, server: '127.0.0.1:7890', override: '' }),
      platform: 'win32',
    });
    expect(electronWins).toEqual([{ type: 'http', host: '127.0.0.1', port: 10808 }, { type: 'direct' }]);

    const winFallback = await resolveProxyCandidates(new URL('https://daily-cloudcode-pa.googleapis.com/v1'), {
      env: {},
      windowsRegistryQuery: async () => ({
        enabled: true,
        server: '127.0.0.1:10808',
        override: '<local>;localhost;127.*',
      }),
      platform: 'win32',
      isTestEnv: false,
    });
    expect(winFallback).toEqual([{ type: 'http', host: '127.0.0.1', port: 10808 }]);
  });

  it('resolveOutboundAgent 在无代理或回环目标时保持原生 agent 语义，有代理时返回 OutboundProxyAgent', () => {
    expect(resolveOutboundAgent('http://127.0.0.1:50999/test', { env: { HTTP_PROXY: 'http://127.0.0.1:10808' } } as never)).toBeUndefined();
    expect(
      resolveOutboundAgent('https://daily-cloudcode-pa.googleapis.com', {
        deps: { env: {}, platform: 'linux', isTestEnv: true },
      }),
    ).toBeUndefined();
    expect(
      resolveOutboundAgent('https://daily-cloudcode-pa.googleapis.com', {
        freshSocket: true,
        deps: { env: {}, platform: 'linux', isTestEnv: true },
      }),
    ).toBe(false);

    const agent = resolveOutboundAgent('https://daily-cloudcode-pa.googleapis.com', {
      deps: { env: { HTTPS_PROXY: 'http://127.0.0.1:10808' }, platform: 'linux', isTestEnv: true },
    });
    expect(agent).toBeInstanceOf(OutboundProxyAgent);
  });
});

describe('outboundProxy 端到端真实隧道转发', () => {
  it('通过本地 HTTP CONNECT 代理（含 Basic Auth）完成转发', async () => {
    const target = await startTargetHttpServer('via-http-connect');
    const expectedAuth = `Basic ${Buffer.from('v2user:v2pass').toString('base64')}`;
    const proxy = await startHttpConnectProxy(target.port, { requiredAuth: expectedAuth });

    const agent = new OutboundProxyAgent(false, {
      deps: {
        env: { HTTP_PROXY: `http://v2user:v2pass@127.0.0.1:${proxy.port}` },
        platform: 'linux',
        isTestEnv: true,
      },
    });

    const resp = await httpGetWithAgent('http://example.invalid:8080/v1/test', agent);
    expect(resp.statusCode).toBe(200);
    expect(JSON.parse(resp.body)).toEqual({ ok: true, url: '/v1/test', body: 'via-http-connect' });
    expect(proxy.connectRequests).toEqual(['example.invalid:8080']);
    expect(proxy.authHeaders).toEqual([expectedAuth]);
  });

  it('通过本地 SOCKS5 代理（域名远端解析 + 用户名密码认证）完成转发', async () => {
    const target = await startTargetHttpServer('via-socks5-auth');
    const socks = await startSocks5Proxy(target.port, { username: 'u1', password: 'p1' });

    const agent = new OutboundProxyAgent(false, {
      deps: {
        env: { ALL_PROXY: `socks5h://u1:p1@127.0.0.1:${socks.port}` },
        platform: 'linux',
        isTestEnv: true,
      },
    });

    const resp = await httpGetWithAgent('http://daily-cloudcode-pa.googleapis.com/v1/models', agent);
    expect(resp.statusCode).toBe(200);
    expect(JSON.parse(resp.body)).toEqual({ ok: true, url: '/v1/models', body: 'via-socks5-auth' });
    expect(socks.requestedTargets).toEqual(['daily-cloudcode-pa.googleapis.com:80']);
  });

  it('当本地 v2rayN 纯 SOCKS5 端口被误填为无协议前缀 PROXY 地址时自动降级 SOCKS5 连通', async () => {
    const target = await startTargetHttpServer('via-socks5-fallback');
    const socks = await startSocks5Proxy(target.port);

    const agent = new OutboundProxyAgent(false, {
      deps: {
        env: {},
        electronResolveProxy: async () => `PROXY 127.0.0.1:${socks.port}`,
        platform: 'win32',
        isTestEnv: true,
      },
    });

    const resp = await httpGetWithAgent('http://daily-cloudcode-pa.googleapis.com/v1/check', agent);
    expect(resp.statusCode).toBe(200);
    expect(JSON.parse(resp.body).body).toBe('via-socks5-fallback');
    expect(socks.requestedTargets).toEqual(['daily-cloudcode-pa.googleapis.com:80']);
  });

  it('多级 PAC 代理候选在首个代理不可用时自动故障转移到下一个代理', async () => {
    const target = await startTargetHttpServer('via-second-candidate');
    const deadPort = await getUnusedPort();
    const socks = await startSocks5Proxy(target.port);

    const agent = new OutboundProxyAgent(false, {
      deps: {
        env: {},
        electronResolveProxy: async () => `PROXY 127.0.0.1:${deadPort}; SOCKS5 127.0.0.1:${socks.port}`,
        platform: 'win32',
        isTestEnv: true,
      },
    });

    const resp = await httpGetWithAgent('http://api.openai.com/v1/models', agent);
    expect(resp.statusCode).toBe(200);
    expect(JSON.parse(resp.body).body).toBe('via-second-candidate');
    expect(socks.requestedTargets).toEqual(['api.openai.com:80']);
  });
});
