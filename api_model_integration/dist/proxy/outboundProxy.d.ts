/**
 * 零外部依赖的统一出站代理适配模块。
 *
 * 解决 Node.js 原生 `http.request` / `https.request` 默认忽略系统代理（如 v2rayN
 * 自动配置系统代理 / PAC 模式）与 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 环境变量的问题。
 *
 * 特性：
 * - 回环地址（localhost / 127.0.0.0/8 / ::1）强制直连，杜绝代理回环死循环。
 * - 代理决策优先级：环境变量（含 NO_PROXY） > Electron session.defaultSession.resolveProxy（热感知系统代理与 PAC） > Windows 注册表兜底。
 * - 原生实现 HTTP / HTTPS `CONNECT` 隧道、SOCKS5 / SOCKS5h（远端 DNS 解析）及 SOCKS4a，支持认证与多级候选故障转移。
 * - 兼容 Node.js `http.Agent` / `https.Agent` 契约，保留 `rejectUnauthorized` 等 TLS 配置与 `AbortSignal` 取消语义。
 */
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
export interface ProxyEndpoint {
    type: 'http' | 'https' | 'socks5' | 'socks4';
    host: string;
    port: number;
    username?: string;
    password?: string;
}
export type ProxyCandidate = {
    type: 'direct';
} | ProxyEndpoint;
export interface OutboundProxyResolutionDeps {
    env?: NodeJS.ProcessEnv;
    electronResolveProxy?: (url: string) => Promise<string>;
    windowsRegistryQuery?: () => Promise<WindowsProxySettings | null>;
    platform?: NodeJS.Platform;
    isTestEnv?: boolean;
}
export interface WindowsProxySettings {
    enabled: boolean;
    server: string;
    override: string;
}
export interface OutboundAgentOptions {
    /** 是否显式要求不复用连接池（如长思考流式请求或 transport 重试）。 */
    freshSocket?: boolean;
    /** 覆盖默认依赖（主要用于单元测试注入）。 */
    deps?: OutboundProxyResolutionDeps;
    /** 单次代理连接与握手超时（毫秒，默认 15000）。 */
    handshakeTimeoutMs?: number;
}
/** 去除主机名首尾空白及 IPv6 方括号，并转为小写。 */
export declare function normalizeHostname(host: string): string;
/** 判断目标主机是否为本机回环地址（回环地址绝不走外部代理）。 */
export declare function isLoopbackHost(host: string): boolean;
/**
 * 判断目标 URL 是否命中 `NO_PROXY` / Windows `ProxyOverride` 绕过列表。
 * 支持 `*`、`<local>`、精确主机、域名后缀（`.example.com` / `example.com`）、通配符（`127.*` / `*.local`）、端口限定与 IPv4 CIDR。
 */
export declare function matchesNoProxy(targetUrl: URL, noProxyRaw: string | undefined): boolean;
/**
 * 解析单条代理 URI（支持无 scheme 的 `127.0.0.1:10808`、`http://`、`https://`、`socks://`、`socks5://`、`socks5h://`、`socks4://`、`socks4a://`）。
 */
export declare function parseProxyUrl(raw: string, defaultScheme?: 'http' | 'https' | 'socks5' | 'socks4'): ProxyCandidate | null;
/**
 * 解析 Electron `session.defaultSession.resolveProxy()` 返回的 PAC 字符串。
 * 例如：`PROXY 127.0.0.1:10808; SOCKS5 127.0.0.1:10808; DIRECT`
 */
export declare function parseElectronProxyString(proxyString: string): ProxyCandidate[];
/**
 * 解析 Windows 注册表 `ProxyServer` 字段。
 * 兼容：
 * - 单一混合端口：`127.0.0.1:10808`（v2rayN 新版默认）
 * - 带协议 URI：`http://127.0.0.1:10809` / `socks5://127.0.0.1:10808`
 * - 分协议映射：`http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808`
 */
export declare function parseWindowsProxyServer(proxyServer: string, targetProtocol: string): ProxyCandidate[];
/** 解析 `reg.exe query` 输出的 Windows Internet Settings 代理配置。 */
export declare function parseWindowsRegQueryOutput(stdout: string): WindowsProxySettings;
/** 重置内部缓存（供单元测试隔离使用）。 */
export declare function resetOutboundProxyCache(): void;
/**
 * 异步解析指定目标 URL 的出站代理候选列表。
 * 优先级：回环直连 > 环境变量 > Electron resolveProxy > Windows 注册表。
 */
export declare function resolveProxyCandidates(targetUrl: URL, deps?: OutboundProxyResolutionDeps): Promise<ProxyCandidate[]>;
/**
 * 异步代理感知 HTTP/HTTPS Agent。
 *
 * 注意：`createConnection` 绝不可声明为 `async`（返回 Promise 会被 Node.js `http.Agent` 误当作同步 Socket）。
 */
export declare class OutboundProxyAgent extends http.Agent {
    private readonly isHttps;
    private readonly deps;
    private readonly handshakeTimeoutMs;
    constructor(isHttps: boolean, options?: OutboundAgentOptions);
    createConnection(options: http.ClientRequestArgs, callback?: (err: Error | null, socket?: net.Socket) => void): net.Socket;
}
/**
 * 为指定目标 URL 决策应传入 `http.request` / `https.request` 的 `agent` 字段：
 * - 回环目标或无任何代理来源（含无代理的纯 Node 测试环境）：保持原有行为（`false` 或 `undefined`）。
 * - 存在环境变量代理、Electron 系统代理/PAC 引擎或 Windows 运行时系统代理时：返回代理感知 `OutboundProxyAgent`。
 */
export declare function resolveOutboundAgent(target: URL | string, options?: OutboundAgentOptions): http.Agent | https.Agent | false | undefined;
//# sourceMappingURL=outboundProxy.d.ts.map