#!/usr/bin/env node
/**
 * 从个人 GitHub 仓库（默认 cnsunsz/antigravity-api-patch）检查并同步最新补丁代码。
 *
 * 特性：
 * - 零外部依赖，自动读取环境变量或 Windows 系统代理（兼容 v2rayN 127.0.0.1:10808），
 *   并将其自动注入 GitHub API、git fetch/pull 与 npm ci。
 * - 同时支持 Git 仓库模式（安全 ff-only 更新）与 ZIP 解压目录模式（自动下载最新 Release 源码包覆盖，保留 node_modules）。
 * - 退出码约定：0 = 已同步到新版或 --force 允许继续重打；10 = 已是最新版本（无须重打）；1 = 出错。
 */

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(PROJECT_DIR, '..');

const DEFAULT_REPO = 'cnsunsz/antigravity-api-patch';
const PATCH_META_FILENAME = 'patch-update.json';
export const EXIT_ALREADY_LATEST = 10;

function parseArgs(argv) {
  const opts = {
    check: false,
    force: false,
    json: false,
    repo: '',
    dataDir: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (arg === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/self-update.mjs [--check] [--force] [--repo owner/repo] [--json]');
      process.exit(0);
    }
  }
  return opts;
}

function resolveDataDir(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir);
  const home = (process.platform === 'win32' ? process.env.USERPROFILE || process.env.HOME : process.env.HOME) || os.homedir();
  return path.join(home, '.gemini', 'antigravity');
}

function readPatchMeta(dataDir) {
  try {
    const raw = fs.readFileSync(path.join(dataDir, PATCH_META_FILENAME), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePatchMeta(dataDir, patch) {
  const existing = readPatchMeta(dataDir);
  const next = {
    ...existing,
    ...patch,
    sourceDir: REPO_ROOT,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, PATCH_META_FILENAME);
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, target);
}

/** 读取当前源码中声明的补丁版本号。 */
function readCurrentPatchVersion() {
  const candidates = [
    path.join(PROJECT_DIR, 'src', 'patchUpdate.ts'),
    path.join(PROJECT_DIR, 'dist', 'patchUpdate.js'),
  ];
  for (const file of candidates) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const m = /CURRENT_PATCH_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(text);
      if (m?.[1]) return m[1].trim();
    } catch {
      /* ignore */
    }
  }
  return 'v0.0.0';
}

function parseSemverTag(tag) {
  const cleaned = String(tag || '').trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    revision: m[4] ? Number(m[4]) : 0,
    pre: m[5] ? m[5].split('.') : [],
  };
}

export function compareTags(currentTag, latestTag) {
  const curStr = String(currentTag || '').trim();
  const latStr = String(latestTag || '').trim();
  if (!curStr || !latStr || curStr.toLowerCase() === latStr.toLowerCase()) return 0;
  const cur = parseSemverTag(curStr);
  const lat = parseSemverTag(latStr);
  if (!cur || !lat) return curStr === latStr ? 0 : 1;
  if (lat.major !== cur.major) return lat.major - cur.major;
  if (lat.minor !== cur.minor) return lat.minor - cur.minor;
  if (lat.patch !== cur.patch) return lat.patch - cur.patch;
  if (lat.revision !== cur.revision) return lat.revision - cur.revision;
  if (cur.pre.length > 0 && lat.pre.length === 0) return 1;
  if (cur.pre.length === 0 && lat.pre.length > 0) return -1;
  const len = Math.max(cur.pre.length, lat.pre.length);
  for (let i = 0; i < len; i++) {
    const a = cur.pre[i];
    const b = lat.pre[i];
    if (a === undefined) return 1;
    if (b === undefined) return -1;
    const na = /^\d+$/.test(a) ? Number(a) : null;
    const nb = /^\d+$/.test(b) ? Number(b) : null;
    if (na !== null && nb !== null && nb !== na) return nb - na;
    if (a !== b) return b.localeCompare(a);
  }
  return 0;
}

/** 探测本机可用代理（环境变量优先，其次 Windows 系统代理注册表，兼容 v2rayN）。 */
function detectLocalProxyUrl() {
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy;
  if (envProxy && envProxy.trim()) {
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(envProxy.trim()) ? envProxy.trim() : `http://${envProxy.trim()}`;
  }
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 2000 },
    );
    let enabled = false;
    let server = '';
    for (const line of out.split(/\r?\n/)) {
      const em = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)\s*$/i.exec(line);
      if (em) enabled = Number.parseInt(em[1], em[1].toLowerCase().startsWith('0x') ? 16 : 10) !== 0;
      const sm = /^\s*ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/i.exec(line);
      if (sm) server = sm[1].trim();
    }
    if (!enabled || !server) return null;
    if (!server.includes('=')) {
      return /^[a-z][a-z0-9+.-]*:\/\//i.test(server) ? server : `http://${server}`;
    }
    const map = new Map();
    for (const item of server.split(';')) {
      const idx = item.indexOf('=');
      if (idx > 0) map.set(item.slice(0, idx).trim().toLowerCase(), item.slice(idx + 1).trim());
    }
    const picked = map.get('https') || map.get('http') || map.get('socks') || map.get('socks5');
    if (!picked) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(picked)) return picked;
    const isSocks = !map.has('https') && !map.has('http');
    return `${isSocks ? 'socks5' : 'http'}://${picked}`;
  } catch {
    return null;
  }
}

/** 通过 HTTP CONNECT 代理创建到目标 HTTPS 主机的隧道。 */
function connectHttpProxyTunnel(proxyUrl, targetHost, targetPort, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(proxyUrl);
    const proxyPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
    const socket = net.connect({ host: parsed.hostname, port: proxyPort });
    let settled = false;
    let buf = Buffer.alloc(0);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onError = (err) => fail(err);
    const onClose = () => fail(new Error(`Proxy ${parsed.hostname}:${proxyPort} closed during CONNECT`));
    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      const statusLine = buf.subarray(0, end).toString('latin1').split('\r\n')[0] || '';
      if (!/^HTTP\/\d\.\d\s+200\b/i.test(statusLine)) {
        fail(new Error(`Proxy CONNECT failed: ${statusLine}`));
        return;
      }
      const rest = buf.subarray(end + 4);
      settled = true;
      cleanup();
      if (rest.length > 0) socket.unshift(rest);
      resolve(tls.connect({ socket, servername: targetHost }));
    };

    const timer = setTimeout(() => fail(new Error('Proxy CONNECT timeout')), timeoutMs);
    socket.once('connect', () => {
      const headers = [`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
      if (parsed.username || parsed.password) {
        const auth = Buffer.from(
          `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`,
          'utf8',
        ).toString('base64');
        headers.push(`Proxy-Authorization: Basic ${auth}`);
      }
      socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    });
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

/** 支持自动走代理与重定向的 HTTPS GET（可返回 Buffer 或流式写文件）。 */
async function httpsGet(urlStr, { headers = {}, proxyUrl = null, destFile = null, redirects = 5 } = {}) {
  const url = new URL(urlStr);
  let createConnection;
  if (proxyUrl && /^https?:/i.test(proxyUrl)) {
    createConnection = (_opts, cb) => {
      connectHttpProxyTunnel(proxyUrl, url.hostname, Number(url.port) || 443).then(
        (sock) => cb(null, sock),
        (err) => cb(err),
      );
      return undefined;
    };
  } else {
    // 尝试复用编译后的 outboundProxy（支持 SOCKS5/SOCKS4）
    try {
      const modPath = path.join(PROJECT_DIR, 'dist', 'proxy', 'outboundProxy.js');
      if (fs.existsSync(modPath)) {
        const { createRequire } = await import('node:module');
        const req = createRequire(import.meta.url);
        const outbound = req(modPath);
        const agent = outbound.resolveOutboundAgent(url, {
          freshSocket: true,
          deps: proxyUrl ? { env: { HTTPS_PROXY: proxyUrl } } : undefined,
        });
        if (agent && typeof agent === 'object') {
          return httpsGetWithAgent(url, headers, agent, destFile, redirects, proxyUrl);
        }
      }
    } catch {
      /* ignore and fall back to direct */
    }
  }

  const agent = createConnection ? new https.Agent({ keepAlive: false }) : undefined;
  if (agent && createConnection) {
    agent.createConnection = createConnection;
  }
  return httpsGetWithAgent(url, headers, agent, destFile, redirects, proxyUrl);
}

function httpsGetWithAgent(url, headers, agent, destFile, redirects, proxyUrl) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'antigravity-api-patch-self-updater',
          ...headers,
        },
        ...(agent ? { agent } : {}),
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirects > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          httpsGet(nextUrl, { headers, proxyUrl, destFile, redirects: redirects - 1 }).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          const errChunks = [];
          res.on('data', (c) => errChunks.push(c));
          res.on('end', () =>
            reject(new Error(`HTTP ${status} from ${url.hostname}: ${Buffer.concat(errChunks).toString('utf8').slice(0, 200)}`)),
          );
          return;
        }
        if (destFile) {
          const out = fs.createWriteStream(destFile);
          res.pipe(out);
          out.on('finish', () => out.close(() => resolve({ status, file: destFile })));
          out.on('error', reject);
          res.on('error', reject);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error(`Request timed out: ${url.hostname}`)));
    req.on('error', reject);
    req.end();
  });
}

function fileSha256(filePath) {
  try {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function buildChildEnv(proxyUrl) {
  const env = { ...process.env };
  if (proxyUrl) {
    if (!env.HTTPS_PROXY && !env.https_proxy) env.HTTPS_PROXY = proxyUrl;
    if (!env.HTTP_PROXY && !env.http_proxy) env.HTTP_PROXY = proxyUrl;
  }
  return env;
}

/** 通过 git 安全快进拉取个人仓库最新代码。 */
async function syncViaGit(repo, release, proxyUrl) {
  const env = buildChildEnv(proxyUrl);
  const runGit = async (args) => {
    const { stdout, stderr } = await execFileAsync('git', args, { cwd: REPO_ROOT, env, windowsHide: true });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  };

  // 确保工作区无未提交改动，防止误覆盖用户本地编辑
  const { stdout: dirty } = await runGit(['status', '--porcelain', '--untracked-files=no']);
  if (dirty) {
    throw new Error(`本地仓库存在未提交改动，已中止自动拉取以保护你的修改：\n${dirty}`);
  }

  const expectedRemote = `https://github.com/${repo}.git`;
  const { stdout: remoteUrl } = await runGit(['remote', 'get-url', 'origin']).catch(() => ({ stdout: '' }));
  if (remoteUrl && !remoteUrl.toLowerCase().includes(repo.toLowerCase())) {
    throw new Error(`当前 git origin (${remoteUrl}) 与目标仓库 ${repo} 不一致，已中止同步。`);
  }
  if (!remoteUrl) {
    await runGit(['remote', 'add', 'origin', expectedRemote]);
  }

  await runGit(['fetch', 'origin', '--tags', '--prune']);
  const branch = release.target_commitish && !/^[a-f0-9]{40}$/i.test(release.target_commitish) ? release.target_commitish : 'main';
  await runGit(['pull', '--ff-only', 'origin', branch]);
  return { method: 'git', ref: release.tag_name };
}

/** 递归复制目录（跳过 .git 与 node_modules）。 */
function copyTreePreservingRuntime(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreePreservingRuntime(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

/** 非 Git 目录：下载最新 Release ZIP 源码包并覆盖更新（保留 node_modules）。 */
async function syncViaZipball(release, proxyUrl) {
  const zipUrl = release.zipball_url;
  if (!zipUrl) throw new Error('Release 缺少 zipball_url');
  const cacheRoot = fs.existsSync('D:\\工作\\AI\\cache') ? 'D:\\工作\\AI\\cache' : os.tmpdir();
  const stageDir = fs.mkdtempSync(path.join(cacheRoot, 'agy-patch-update-'));
  const zipFile = path.join(stageDir, 'release.zip');
  const extractDir = path.join(stageDir, 'extracted');
  try {
    await httpsGet(zipUrl, {
      headers: { Accept: 'application/vnd.github+json' },
      proxyUrl,
      destFile: zipFile,
    });
    fs.mkdirSync(extractDir, { recursive: true });
    if (process.platform === 'win32') {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { windowsHide: true, timeout: 120_000 },
      );
    } else {
      await execFileAsync('unzip', ['-qo', zipFile, '-d', extractDir], { timeout: 120_000 });
    }
    const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    if (entries.length === 0) throw new Error('解压后的 Release 压缩包为空');
    const extractedRoot = path.join(extractDir, entries[0].name);
    copyTreePreservingRuntime(extractedRoot, REPO_ROOT);
    return { method: 'zipball', ref: release.tag_name };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

async function runBuildIfNeeded(lockBefore, proxyUrl) {
  const env = buildChildEnv(proxyUrl);
  const lockAfter = fileSha256(path.join(PROJECT_DIR, 'package-lock.json'));
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const nodeModulesExists = fs.existsSync(path.join(PROJECT_DIR, 'node_modules'));

  if (!nodeModulesExists || (lockBefore && lockAfter && lockBefore !== lockAfter)) {
    await execFileAsync(npmCmd, ['ci', '--ignore-scripts'], {
      cwd: PROJECT_DIR,
      env,
      windowsHide: true,
      timeout: 300_000,
      shell: process.platform === 'win32',
    });
  }
  await execFileAsync(npmCmd, ['run', 'build'], {
    cwd: PROJECT_DIR,
    env,
    windowsHide: true,
    timeout: 120_000,
    shell: process.platform === 'win32',
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dataDir = resolveDataDir(opts.dataDir);
  const meta = readPatchMeta(dataDir);
  const repo = (opts.repo || process.env.ANTIGRAVITY_PATCH_REPO || meta.repo || DEFAULT_REPO).trim();
  const currentVersion = readCurrentPatchVersion();
  const proxyUrl = detectLocalProxyUrl();

  const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  const { body } = await httpsGet(apiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    proxyUrl,
  });
  const release = JSON.parse(body);
  const latestVersion = String(release.tag_name || '').trim();
  if (!latestVersion) throw new Error('GitHub 最新 Release 缺少 tag_name');

  const hasUpdate = compareTags(currentVersion, latestVersion) > 0;
  const summary = {
    repo,
    currentVersion,
    latestVersion,
    hasUpdate,
    releaseUrl: release.html_url || `https://github.com/${repo}/releases/tag/${latestVersion}`,
    publishedAt: release.published_at || '',
    proxyUsed: proxyUrl || 'DIRECT',
    sourceDir: REPO_ROOT,
  };

  if (opts.check) {
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`[自更新检查] 仓库: ${repo}`);
      console.log(`[自更新检查] 本地版本: ${currentVersion} | 远程最新: ${latestVersion} | 代理: ${summary.proxyUsed}`);
      console.log(hasUpdate ? `[自更新检查] 发现新版本 ${latestVersion}！` : '[自更新检查] 当前已是最新版本。');
    }
    return;
  }

  if (!hasUpdate && !opts.force) {
    writePatchMeta(dataDir, { repo, installedVersion: currentVersion });
    if (opts.json) {
      console.log(JSON.stringify({ ...summary, updated: false }, null, 2));
    } else {
      console.log(`[自更新] 仓库 ${repo} 当前已是最新版本 (${currentVersion})，无需重新拉取。`);
      console.log('[自更新] 如需强制重新编译并重打补丁，请加参数 --force 运行。');
    }
    process.exit(EXIT_ALREADY_LATEST);
  }

  const lockBefore = fileSha256(path.join(PROJECT_DIR, 'package-lock.json'));
  const isGitRepo = fs.existsSync(path.join(REPO_ROOT, '.git'));
  if (!opts.json) {
    console.log(`[自更新] 正在从 ${repo} 同步 ${latestVersion}（方式: ${isGitRepo ? 'Git' : 'Release ZIP'}，代理: ${summary.proxyUsed}）...`);
  }

  const syncResult = isGitRepo
    ? await syncViaGit(repo, release, proxyUrl)
    : await syncViaZipball(release, proxyUrl);

  if (!opts.json) {
    console.log('[自更新] 代码同步完成，正在检查依赖并编译补丁源码...');
  }
  await runBuildIfNeeded(lockBefore, proxyUrl);

  const updatedVersion = readCurrentPatchVersion();
  writePatchMeta(dataDir, { repo, installedVersion: updatedVersion === 'v0.0.0' ? latestVersion : updatedVersion });

  if (opts.json) {
    console.log(JSON.stringify({ ...summary, updated: true, syncMethod: syncResult.method, installedVersion: updatedVersion }, null, 2));
  } else {
    console.log(`[自更新] 已更新并编译完成：${currentVersion} -> ${latestVersion}`);
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().catch((err) => {
    console.error(`[自更新失败] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
