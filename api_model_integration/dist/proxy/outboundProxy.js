"use strict";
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
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.OutboundProxyAgent = void 0;
exports.normalizeHostname = normalizeHostname;
exports.isLoopbackHost = isLoopbackHost;
exports.matchesNoProxy = matchesNoProxy;
exports.parseProxyUrl = parseProxyUrl;
exports.parseElectronProxyString = parseElectronProxyString;
exports.parseWindowsProxyServer = parseWindowsProxyServer;
exports.parseWindowsRegQueryOutput = parseWindowsRegQueryOutput;
exports.resetOutboundProxyCache = resetOutboundProxyCache;
exports.resolveProxyCandidates = resolveProxyCandidates;
exports.resolveOutboundAgent = resolveOutboundAgent;
const http = __importStar(require("node:http"));
const net = __importStar(require("node:net"));
const tls = __importStar(require("node:tls"));
const node_child_process_1 = require("node:child_process");
const electron_log_1 = __importDefault(require("electron-log"));
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15000;
const RESOLVE_PROXY_TIMEOUT_MS = 2000;
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const WINDOWS_REG_CACHE_TTL_MS = 3000;
const WINDOWS_INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
let windowsRegCache = null;
let windowsRegInflight = null;
let lastLoggedRouteSignature = '';
/** 去除主机名首尾空白及 IPv6 方括号，并转为小写。 */
function normalizeHostname(host) {
    const trimmed = host.trim().toLowerCase();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}
/** 判断目标主机是否为本机回环地址（回环地址绝不走外部代理）。 */
function isLoopbackHost(host) {
    const normalized = normalizeHostname(host);
    if (!normalized)
        return false;
    if (normalized === 'localhost' || normalized.endsWith('.localhost'))
        return true;
    if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1')
        return true;
    if (normalized === '127.0.0.1')
        return true;
    if (net.isIPv4(normalized) && normalized.startsWith('127.'))
        return true;
    if (normalized.startsWith('::ffff:127.'))
        return true;
    return false;
}
/** 将 IPv4 字符串转为 32 位无符号整数。 */
function ipv4ToInt(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4)
        return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part))
            return null;
        const n = Number(part);
        if (n < 0 || n > 255)
            return null;
        value = (value << 8) | n;
    }
    return value >>> 0;
}
/** 校验 IPv4 地址是否命中 CIDR 网段（如 127.0.0.0/8）。 */
function matchesIpv4Cidr(ip, cidr) {
    const slashIdx = cidr.indexOf('/');
    if (slashIdx <= 0)
        return false;
    const network = cidr.slice(0, slashIdx);
    const prefixBits = Number(cidr.slice(slashIdx + 1));
    if (!Number.isInteger(prefixBits) || prefixBits < 0 || prefixBits > 32)
        return false;
    const ipNum = ipv4ToInt(ip);
    const netNum = ipv4ToInt(network);
    if (ipNum === null || netNum === null)
        return false;
    if (prefixBits === 0)
        return true;
    const mask = (~0 << (32 - prefixBits)) >>> 0;
    return (ipNum & mask) === (netNum & mask);
}
/** 将简单通配符规则（仅支持 `*`）安全编译为正则并匹配。 */
function matchesWildcard(value, pattern) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i').test(value);
}
/**
 * 判断目标 URL 是否命中 `NO_PROXY` / Windows `ProxyOverride` 绕过列表。
 * 支持 `*`、`<local>`、精确主机、域名后缀（`.example.com` / `example.com`）、通配符（`127.*` / `*.local`）、端口限定与 IPv4 CIDR。
 */
function matchesNoProxy(targetUrl, noProxyRaw) {
    if (!noProxyRaw || !noProxyRaw.trim())
        return false;
    const host = normalizeHostname(targetUrl.hostname);
    const effectivePort = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
    const entries = noProxyRaw
        .split(/[,;\s]+/)
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
    for (const rawEntry of entries) {
        if (rawEntry === '*')
            return true;
        if (rawEntry === '<local>') {
            if (!host.includes('.') || isLoopbackHost(host))
                return true;
            continue;
        }
        let ruleHost = rawEntry;
        let rulePort;
        if (ruleHost.startsWith('[')) {
            const closeIdx = ruleHost.indexOf(']');
            if (closeIdx > 0) {
                const after = ruleHost.slice(closeIdx + 1);
                ruleHost = ruleHost.slice(1, closeIdx);
                if (after.startsWith(':'))
                    rulePort = after.slice(1);
            }
        }
        else if (ruleHost.includes(':') && !net.isIPv6(ruleHost)) {
            const colonIdx = ruleHost.lastIndexOf(':');
            const maybePort = ruleHost.slice(colonIdx + 1);
            if (/^\d+$/.test(maybePort)) {
                ruleHost = ruleHost.slice(0, colonIdx);
                rulePort = maybePort;
            }
        }
        if (rulePort && rulePort !== effectivePort)
            continue;
        if (ruleHost.includes('/') && net.isIPv4(host)) {
            if (matchesIpv4Cidr(host, ruleHost))
                return true;
            continue;
        }
        if (ruleHost.includes('*')) {
            if (matchesWildcard(host, ruleHost))
                return true;
            continue;
        }
        const strippedDot = ruleHost.startsWith('.') ? ruleHost.slice(1) : ruleHost;
        if (!strippedDot)
            continue;
        if (host === strippedDot || host.endsWith(`.${strippedDot}`))
            return true;
    }
    return false;
}
/** 校验主机名与端口合法性，防止 CRLF 注入或非法端口。 */
function validateProxyHostPort(host, port) {
    const cleanHost = normalizeHostname(host);
    if (!cleanHost || /[\r\n\s]/.test(cleanHost))
        return null;
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        return null;
    return { host: cleanHost, port };
}
/**
 * 解析单条代理 URI（支持无 scheme 的 `127.0.0.1:10808`、`http://`、`https://`、`socks://`、`socks5://`、`socks5h://`、`socks4://`、`socks4a://`）。
 */
function parseProxyUrl(raw, defaultScheme = 'http') {
    const trimmed = raw.trim();
    if (!trimmed)
        return null;
    if (/^direct$/i.test(trimmed))
        return { type: 'direct' };
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
    const candidateUrl = hasScheme ? trimmed : `${defaultScheme}://${trimmed}`;
    let parsed;
    try {
        parsed = new URL(candidateUrl);
    }
    catch {
        return null;
    }
    const proto = parsed.protocol.toLowerCase();
    let type;
    let fallbackPort;
    if (proto === 'http:') {
        type = 'http';
        fallbackPort = 80;
    }
    else if (proto === 'https:') {
        type = 'https';
        fallbackPort = 443;
    }
    else if (proto === 'socks:' || proto === 'socks5:' || proto === 'socks5h:') {
        type = 'socks5';
        fallbackPort = 1080;
    }
    else if (proto === 'socks4:' || proto === 'socks4a:') {
        type = 'socks4';
        fallbackPort = 1080;
    }
    else {
        return null;
    }
    const port = parsed.port ? Number(parsed.port) : fallbackPort;
    const validated = validateProxyHostPort(parsed.hostname, port);
    if (!validated)
        return null;
    const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    return {
        type,
        host: validated.host,
        port: validated.port,
        ...(username !== undefined ? { username } : {}),
        ...(password !== undefined ? { password } : {}),
    };
}
/**
 * 解析 Electron `session.defaultSession.resolveProxy()` 返回的 PAC 字符串。
 * 例如：`PROXY 127.0.0.1:10808; SOCKS5 127.0.0.1:10808; DIRECT`
 */
function parseElectronProxyString(proxyString) {
    if (!proxyString || !proxyString.trim())
        return [];
    const candidates = [];
    for (const part of proxyString.split(';')) {
        const token = part.trim();
        if (!token)
            continue;
        if (/^DIRECT$/i.test(token)) {
            candidates.push({ type: 'direct' });
            continue;
        }
        const match = /^(PROXY|HTTP|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+(.+)$/i.exec(token);
        if (!match)
            continue;
        const kind = match[1].toUpperCase();
        const endpoint = match[2].trim();
        const scheme = kind === 'HTTPS' ? 'https' : kind === 'SOCKS4' ? 'socks4' : kind === 'SOCKS5' || kind === 'SOCKS' ? 'socks5' : 'http';
        const parsed = parseProxyUrl(endpoint, scheme);
        if (parsed)
            candidates.push(parsed);
    }
    return candidates;
}
/**
 * 解析 Windows 注册表 `ProxyServer` 字段。
 * 兼容：
 * - 单一混合端口：`127.0.0.1:10808`（v2rayN 新版默认）
 * - 带协议 URI：`http://127.0.0.1:10809` / `socks5://127.0.0.1:10808`
 * - 分协议映射：`http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808`
 */
function parseWindowsProxyServer(proxyServer, targetProtocol) {
    const trimmed = proxyServer.trim();
    if (!trimmed)
        return [];
    if (!trimmed.includes('=')) {
        const single = parseProxyUrl(trimmed, 'http');
        return single ? [single] : [];
    }
    const map = new Map();
    for (const entry of trimmed.split(';')) {
        const eqIdx = entry.indexOf('=');
        if (eqIdx <= 0)
            continue;
        const key = entry.slice(0, eqIdx).trim().toLowerCase();
        const val = entry.slice(eqIdx + 1).trim();
        if (key && val)
            map.set(key, val);
    }
    const order = targetProtocol === 'https:' ? ['https', 'http', 'socks', 'socks5', 'socks4'] : ['http', 'socks', 'socks5', 'socks4'];
    const result = [];
    const seen = new Set();
    for (const key of order) {
        const value = map.get(key);
        if (!value)
            continue;
        const defaultScheme = key === 'socks4' ? 'socks4' : key === 'socks' || key === 'socks5' ? 'socks5' : 'http';
        const candidate = parseProxyUrl(value, defaultScheme);
        if (!candidate || candidate.type === 'direct')
            continue;
        const dedupKey = `${candidate.type}://${candidate.host}:${candidate.port}`;
        if (!seen.has(dedupKey)) {
            seen.add(dedupKey);
            result.push(candidate);
        }
    }
    return result;
}
/** 解析 `reg.exe query` 输出的 Windows Internet Settings 代理配置。 */
function parseWindowsRegQueryOutput(stdout) {
    let enabled = false;
    let server = '';
    let override = '';
    for (const line of stdout.split(/\r?\n/)) {
        const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)\s*$/i.exec(line);
        if (enableMatch) {
            enabled = Number.parseInt(enableMatch[1], enableMatch[1].toLowerCase().startsWith('0x') ? 16 : 10) !== 0;
            continue;
        }
        const serverMatch = /^\s*ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/i.exec(line);
        if (serverMatch) {
            server = serverMatch[1].trim();
            continue;
        }
        const overrideMatch = /^\s*ProxyOverride\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/i.exec(line);
        if (overrideMatch) {
            override = overrideMatch[1].trim();
        }
    }
    return { enabled, server, override };
}
/** 异步查询 Windows 注册表系统代理（带短 TTL 缓存与并发合并）。 */
function queryWindowsRegistryProxy() {
    const now = Date.now();
    if (windowsRegCache && windowsRegCache.expiresAt > now) {
        return Promise.resolve(windowsRegCache.value);
    }
    if (windowsRegInflight)
        return windowsRegInflight;
    windowsRegInflight = new Promise((resolve) => {
        (0, node_child_process_1.execFile)('reg.exe', ['query', WINDOWS_INTERNET_SETTINGS_KEY], { timeout: 2000, windowsHide: true }, (err, stdout) => {
            const parsed = err ? null : parseWindowsRegQueryOutput(String(stdout || ''));
            windowsRegCache = { value: parsed, expiresAt: Date.now() + WINDOWS_REG_CACHE_TTL_MS };
            windowsRegInflight = null;
            resolve(parsed);
        });
    });
    return windowsRegInflight;
}
/** 重置内部缓存（供单元测试隔离使用）。 */
function resetOutboundProxyCache() {
    windowsRegCache = null;
    windowsRegInflight = null;
    lastLoggedRouteSignature = '';
}
/** 尝试获取 Electron 运行时的 `session.defaultSession.resolveProxy`。 */
function getElectronResolveProxy() {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const electronMod = require('electron');
        if (electronMod?.app?.isReady?.() && typeof electronMod?.session?.defaultSession?.resolveProxy === 'function') {
            const defaultSession = electronMod.session.defaultSession;
            return (url) => defaultSession.resolveProxy(url);
        }
    }
    catch {
        /* 非 Electron 运行时忽略 */
    }
    return undefined;
}
/** 从环境变量中提取目标 URL 对应的代理值（按协议区分 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）。 */
function getEnvProxyValue(targetUrl, env) {
    const noProxy = env.NO_PROXY || env.no_proxy;
    if (matchesNoProxy(targetUrl, noProxy))
        return undefined;
    const raw = targetUrl.protocol === 'https:'
        ? env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
        : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
    return raw?.trim() || undefined;
}
/** 同步判断当前环境是否存在活跃的代理环境变量。 */
function hasEnvProxyConfig(env) {
    return Boolean(env.HTTPS_PROXY?.trim() ||
        env.https_proxy?.trim() ||
        env.HTTP_PROXY?.trim() ||
        env.http_proxy?.trim() ||
        env.ALL_PROXY?.trim() ||
        env.all_proxy?.trim());
}
/**
 * 异步解析指定目标 URL 的出站代理候选列表。
 * 优先级：回环直连 > 环境变量 > Electron resolveProxy > Windows 注册表。
 */
async function resolveProxyCandidates(targetUrl, deps = {}) {
    if (isLoopbackHost(targetUrl.hostname)) {
        return [{ type: 'direct' }];
    }
    const env = deps.env ?? process.env;
    const noProxy = env.NO_PROXY || env.no_proxy;
    if (matchesNoProxy(targetUrl, noProxy)) {
        return [{ type: 'direct' }];
    }
    const envProxy = getEnvProxyValue(targetUrl, env);
    if (envProxy) {
        const parsed = parseProxyUrl(envProxy, 'http');
        if (parsed)
            return [parsed];
    }
    const electronResolver = deps.electronResolveProxy ?? getElectronResolveProxy();
    if (electronResolver) {
        try {
            const pacResult = await Promise.race([
                electronResolver(targetUrl.href),
                new Promise((_, reject) => setTimeout(() => reject(new Error('resolveProxy timeout')), RESOLVE_PROXY_TIMEOUT_MS)),
            ]);
            const parsed = parseElectronProxyString(pacResult);
            if (parsed.length > 0)
                return parsed;
        }
        catch {
            /* Electron resolveProxy 异常时继续尝试兜底或直连 */
        }
    }
    const platform = deps.platform ?? process.platform;
    const isTestEnv = deps.isTestEnv ?? Boolean(process.env.VITEST);
    if (platform === 'win32' && (!isTestEnv || deps.windowsRegistryQuery)) {
        const queryFn = deps.windowsRegistryQuery ?? queryWindowsRegistryProxy;
        try {
            const reg = await queryFn();
            if (reg?.enabled && reg.server && !matchesNoProxy(targetUrl, reg.override)) {
                const parsed = parseWindowsProxyServer(reg.server, targetUrl.protocol);
                if (parsed.length > 0)
                    return parsed;
            }
        }
        catch {
            /* 注册表读取失败则回退直连 */
        }
    }
    return [{ type: 'direct' }];
}
/** 格式化候选代理用于日志输出（严格脱敏，不包含账号密码）。 */
function describeCandidate(candidate) {
    if (candidate.type === 'direct')
        return 'DIRECT';
    const host = candidate.host.includes(':') ? `[${candidate.host}]` : candidate.host;
    return `${candidate.type.toUpperCase()} ${host}:${candidate.port}`;
}
/** 记录路由变化，避免每次请求刷屏。 */
function logRouteChange(candidates) {
    const sig = candidates.map(describeCandidate).join('; ');
    if (sig === lastLoggedRouteSignature)
        return;
    lastLoggedRouteSignature = sig;
    if (sig !== 'DIRECT') {
        try {
            electron_log_1.default.info(`[Proxy] Outbound proxy route active: ${sig}`);
        }
        catch {
            /* 非 Electron 独立运行时忽略日志器初始化异常 */
        }
    }
}
/** 将 IPv6 字符串展开并编码为 16 字节 Buffer（供 SOCKS5 ATYP=0x04 使用）。 */
function encodeIpv6ToBuffer(ip) {
    const clean = normalizeHostname(ip).split('%')[0];
    if (!net.isIPv6(clean))
        return null;
    const halves = clean.split('::');
    if (halves.length > 2)
        return null;
    const parseSide = (side) => {
        if (!side)
            return [];
        const groups = side.split(':');
        const out = [];
        for (let i = 0; i < groups.length; i++) {
            const g = groups[i];
            if (g.includes('.')) {
                if (i !== groups.length - 1)
                    return null;
                const v4 = ipv4ToInt(g);
                if (v4 === null)
                    return null;
                out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
            }
            else {
                if (!/^[0-9a-f]{1,4}$/i.test(g))
                    return null;
                out.push(Number.parseInt(g, 16));
            }
        }
        return out;
    };
    const left = parseSide(halves[0]);
    const right = halves.length === 2 ? parseSide(halves[1]) : [];
    if (!left || !right)
        return null;
    const missing = 8 - (left.length + right.length);
    if (halves.length === 1 && missing !== 0)
        return null;
    if (halves.length === 2 && missing < 0)
        return null;
    const full = [...left, ...new Array(Math.max(0, missing)).fill(0), ...right];
    if (full.length !== 8)
        return null;
    const buf = Buffer.alloc(16);
    for (let i = 0; i < 8; i++) {
        buf.writeUInt16BE(full[i], i * 2);
    }
    return buf;
}
/** 连接至代理服务器的底层 TCP（或 HTTPS 代理的 TLS）通道。 */
function connectProxyTransport(proxy, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('Proxy connection aborted'));
            return;
        }
        let settled = false;
        const socket = proxy.type === 'https'
            ? tls.connect({
                host: proxy.host,
                port: proxy.port,
                ...(net.isIP(proxy.host) === 0 ? { servername: proxy.host } : {}),
            })
            : net.connect({ host: proxy.host, port: proxy.port });
        const cleanup = () => {
            clearTimeout(timer);
            socket.off('connect', onReady);
            socket.off('secureConnect', onReady);
            socket.off('error', onError);
            socket.off('close', onClose);
            signal?.removeEventListener('abort', onAbort);
        };
        const fail = (err) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            socket.destroy();
            reject(err);
        };
        const onReady = () => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolve(socket);
        };
        const onError = (err) => fail(err);
        const onClose = () => fail(new Error(`Proxy ${proxy.host}:${proxy.port} closed before connect`));
        const onAbort = () => fail(new Error('Proxy connection aborted'));
        const timer = setTimeout(() => {
            fail(new Error(`Proxy ${proxy.host}:${proxy.port} connection timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        socket.once(proxy.type === 'https' ? 'secureConnect' : 'connect', onReady);
        socket.once('error', onError);
        socket.once('close', onClose);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
class HttpProxyProtocolMismatchError extends Error {
    constructor(message) {
        super(message);
        this.name = 'HttpProxyProtocolMismatchError';
    }
}
/** 通过 HTTP / HTTPS 代理执行 `CONNECT host:port HTTP/1.1` 建立透明 TCP 隧道。 */
async function establishHttpConnectTunnel(proxy, targetHost, targetPort, timeoutMs, signal) {
    const socket = await connectProxyTransport(proxy, timeoutMs, signal);
    const formattedHost = targetHost.includes(':') ? `[${targetHost}]` : targetHost;
    const authority = `${formattedHost}:${targetPort}`;
    const headerLines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        'Proxy-Connection: keep-alive',
    ];
    if (proxy.username !== undefined || proxy.password !== undefined) {
        const token = Buffer.from(`${proxy.username ?? ''}:${proxy.password ?? ''}`, 'utf8').toString('base64');
        headerLines.push(`Proxy-Authorization: Basic ${token}`);
    }
    const requestBytes = `${headerLines.join('\r\n')}\r\n\r\n`;
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            socket.destroy();
            reject(new Error('Proxy CONNECT aborted'));
            return;
        }
        let settled = false;
        let buffered = Buffer.alloc(0);
        const cleanup = () => {
            clearTimeout(timer);
            socket.off('data', onData);
            socket.off('error', onError);
            socket.off('close', onClose);
            socket.off('end', onEnd);
            signal?.removeEventListener('abort', onAbort);
        };
        const fail = (err) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            socket.destroy();
            reject(err);
        };
        const onError = (err) => fail(err);
        const onClose = () => fail(new HttpProxyProtocolMismatchError(`Proxy ${proxy.host}:${proxy.port} closed during CONNECT handshake`));
        const onEnd = () => fail(new HttpProxyProtocolMismatchError(`Proxy ${proxy.host}:${proxy.port} ended before CONNECT response`));
        const onAbort = () => fail(new Error('Proxy CONNECT aborted'));
        const onData = (chunk) => {
            buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
            const headerEnd = buffered.indexOf('\r\n\r\n');
            if (headerEnd === -1) {
                if (buffered.length > MAX_CONNECT_HEADER_BYTES) {
                    fail(new Error(`Proxy ${proxy.host}:${proxy.port} CONNECT response headers exceeded 16KB`));
                }
                return;
            }
            const headerText = buffered.subarray(0, headerEnd).toString('latin1');
            const statusLine = headerText.split('\r\n')[0] || '';
            const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
            if (!statusMatch) {
                fail(new HttpProxyProtocolMismatchError(`Proxy ${proxy.host}:${proxy.port} returned invalid CONNECT status: ${statusLine}`));
                return;
            }
            const statusCode = Number(statusMatch[1]);
            if (statusCode !== 200) {
                fail(new Error(`Proxy ${proxy.host}:${proxy.port} rejected CONNECT ${authority} with HTTP ${statusCode}${statusMatch[2] ? ` ${statusMatch[2].trim()}` : ''}`));
                return;
            }
            const remainder = buffered.subarray(headerEnd + 4);
            settled = true;
            cleanup();
            if (remainder.length > 0) {
                socket.unshift(remainder);
            }
            resolve(socket);
        };
        const timer = setTimeout(() => {
            fail(new Error(`Proxy ${proxy.host}:${proxy.port} CONNECT handshake timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        socket.on('data', onData);
        socket.once('error', onError);
        socket.once('close', onClose);
        socket.once('end', onEnd);
        signal?.addEventListener('abort', onAbort, { once: true });
        socket.write(requestBytes);
    });
}
/** 从 socket 增量读取指定字节数（支持多包拼接与剩余字节回推）。 */
class SocketByteReader {
    constructor(socket) {
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this.pending = null;
        this.closedError = null;
        this.onData = (chunk) => {
            this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
            this.flush();
        };
        this.onError = (err) => {
            this.fail(err);
        };
        this.onClose = () => {
            this.fail(new Error('SOCKS proxy closed socket during handshake'));
        };
        this.onEnd = () => {
            this.fail(new Error('SOCKS proxy ended stream during handshake'));
        };
        this.socket.on('data', this.onData);
        this.socket.once('error', this.onError);
        this.socket.once('close', this.onClose);
        this.socket.once('end', this.onEnd);
    }
    fail(err) {
        if (!this.closedError)
            this.closedError = err;
        if (this.pending) {
            const { reject } = this.pending;
            this.pending = null;
            reject(err);
        }
    }
    flush() {
        if (!this.pending || this.buffer.length < this.pending.need)
            return;
        const { need, resolve } = this.pending;
        this.pending = null;
        const slice = this.buffer.subarray(0, need);
        this.buffer = this.buffer.subarray(need);
        resolve(slice);
    }
    readExact(length) {
        if (this.buffer.length >= length) {
            const slice = this.buffer.subarray(0, length);
            this.buffer = this.buffer.subarray(length);
            return Promise.resolve(slice);
        }
        if (this.closedError)
            return Promise.reject(this.closedError);
        return new Promise((resolve, reject) => {
            this.pending = { need: length, resolve, reject };
        });
    }
    detach() {
        this.socket.off('data', this.onData);
        this.socket.off('error', this.onError);
        this.socket.off('close', this.onClose);
        this.socket.off('end', this.onEnd);
        if (this.buffer.length > 0) {
            this.socket.unshift(this.buffer);
            this.buffer = Buffer.alloc(0);
        }
    }
}
const SOCKS5_REPLY_CODES = {
    0x01: 'general SOCKS server failure',
    0x02: 'connection not allowed by ruleset',
    0x03: 'network unreachable',
    0x04: 'host unreachable',
    0x05: 'connection refused',
    0x06: 'TTL expired',
    0x07: 'command not supported',
    0x08: 'address type not supported',
};
/** 通过 SOCKS5 / SOCKS5h 代理建立 TCP 隧道（域名始终走远端解析，绕过本地 DNS 污染）。 */
async function establishSocks5Tunnel(proxy, targetHost, targetPort, timeoutMs, signal) {
    const socket = await connectProxyTransport(proxy, timeoutMs, signal);
    const reader = new SocketByteReader(socket);
    const onAbort = () => socket.destroy(new Error('SOCKS5 handshake aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
        socket.destroy(new Error(`SOCKS5 proxy ${proxy.host}:${proxy.port} handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    try {
        const hasAuth = proxy.username !== undefined || proxy.password !== undefined;
        const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
        socket.write(greeting);
        const methodResp = await reader.readExact(2);
        if (methodResp[0] !== 0x05) {
            throw new Error(`SOCKS5 proxy ${proxy.host}:${proxy.port} returned invalid version 0x${methodResp[0].toString(16)}`);
        }
        const selectedMethod = methodResp[1];
        if (selectedMethod === 0xff) {
            throw new Error(`SOCKS5 proxy ${proxy.host}:${proxy.port} rejected all authentication methods`);
        }
        if (selectedMethod === 0x02) {
            const userBuf = Buffer.from(proxy.username ?? '', 'utf8');
            const passBuf = Buffer.from(proxy.password ?? '', 'utf8');
            if (userBuf.length > 255 || passBuf.length > 255) {
                throw new Error('SOCKS5 username/password exceeds 255 bytes');
            }
            socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
            const authResp = await reader.readExact(2);
            if (authResp[1] !== 0x00) {
                throw new Error(`SOCKS5 proxy ${proxy.host}:${proxy.port} authentication failed`);
            }
        }
        else if (selectedMethod !== 0x00) {
            throw new Error(`SOCKS5 proxy ${proxy.host}:${proxy.port} selected unsupported auth method 0x${selectedMethod.toString(16)}`);
        }
        const cleanHost = normalizeHostname(targetHost);
        let addrPart;
        const ipVersion = net.isIP(cleanHost);
        if (ipVersion === 4) {
            const v4 = ipv4ToInt(cleanHost);
            addrPart = Buffer.from([0x01, (v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff]);
        }
        else if (ipVersion === 6) {
            const v6 = encodeIpv6ToBuffer(cleanHost);
            if (!v6)
                throw new Error(`Invalid IPv6 target address: ${cleanHost}`);
            addrPart = Buffer.concat([Buffer.from([0x04]), v6]);
        }
        else {
            const hostBuf = Buffer.from(cleanHost, 'utf8');
            if (hostBuf.length === 0 || hostBuf.length > 255) {
                throw new Error(`Invalid SOCKS5 target domain length: ${hostBuf.length}`);
            }
            addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
        }
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
        const head = await reader.readExact(4);
        if (head[0] !== 0x05) {
            throw new Error(`SOCKS5 proxy ${proxy.host}:${proxy.port} returned invalid reply version`);
        }
        if (head[1] !== 0x00) {
            const reason = SOCKS5_REPLY_CODES[head[1]] || `error code 0x${head[1].toString(16)}`;
            throw new Error(`SOCKS5 proxy ${proxy.host}:${proxy.port} CONNECT failed: ${reason}`);
        }
        const atyp = head[3];
        if (atyp === 0x01) {
            await reader.readExact(4 + 2);
        }
        else if (atyp === 0x03) {
            const lenBuf = await reader.readExact(1);
            await reader.readExact(lenBuf[0] + 2);
        }
        else if (atyp === 0x04) {
            await reader.readExact(16 + 2);
        }
        else {
            throw new Error(`SOCKS5 proxy ${proxy.host}:${proxy.port} returned unsupported ATYP 0x${atyp.toString(16)}`);
        }
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reader.detach();
        return socket;
    }
    catch (err) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reader.detach();
        socket.destroy();
        throw err;
    }
}
/** 通过 SOCKS4 / SOCKS4a 代理建立 TCP 隧道。 */
async function establishSocks4Tunnel(proxy, targetHost, targetPort, timeoutMs, signal) {
    const socket = await connectProxyTransport(proxy, timeoutMs, signal);
    const reader = new SocketByteReader(socket);
    const onAbort = () => socket.destroy(new Error('SOCKS4 handshake aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
        socket.destroy(new Error(`SOCKS4 proxy ${proxy.host}:${proxy.port} handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    try {
        const cleanHost = normalizeHostname(targetHost);
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        const userBuf = Buffer.from(proxy.username ?? '', 'utf8');
        let payload;
        if (net.isIPv4(cleanHost)) {
            const v4 = ipv4ToInt(cleanHost);
            payload = Buffer.concat([
                Buffer.from([0x04, 0x01]),
                portBuf,
                Buffer.from([(v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff]),
                userBuf,
                Buffer.from([0x00]),
            ]);
        }
        else {
            payload = Buffer.concat([
                Buffer.from([0x04, 0x01]),
                portBuf,
                Buffer.from([0x00, 0x00, 0x00, 0x01]),
                userBuf,
                Buffer.from([0x00]),
                Buffer.from(cleanHost, 'utf8'),
                Buffer.from([0x00]),
            ]);
        }
        socket.write(payload);
        const reply = await reader.readExact(8);
        if (reply[1] !== 0x5a) {
            throw new Error(`SOCKS4 proxy ${proxy.host}:${proxy.port} rejected connection (code 0x${reply[1].toString(16)})`);
        }
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reader.detach();
        return socket;
    }
    catch (err) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reader.detach();
        socket.destroy();
        throw err;
    }
}
/** 将底层直连或代理隧道封装为目标所需的明文 TCP 或 TLS Socket。 */
function finalizeTargetSocket(tunnelSocket, isHttps, targetHost, targetPort, options) {
    if (!isHttps) {
        return tunnelSocket ?? net.connect({ host: targetHost, port: targetPort });
    }
    const servername = typeof options.servername === 'string' && options.servername
        ? options.servername
        : net.isIP(targetHost) === 0
            ? targetHost
            : undefined;
    const tlsOptions = {
        ...(options.rejectUnauthorized !== undefined ? { rejectUnauthorized: options.rejectUnauthorized } : {}),
        ...(options.ca !== undefined ? { ca: options.ca } : {}),
        ...(options.cert !== undefined ? { cert: options.cert } : {}),
        ...(options.key !== undefined ? { key: options.key } : {}),
        ...(options.passphrase !== undefined ? { passphrase: options.passphrase } : {}),
        ...(options.minVersion !== undefined ? { minVersion: options.minVersion } : {}),
        ...(options.maxVersion !== undefined ? { maxVersion: options.maxVersion } : {}),
        ...(servername ? { servername } : {}),
    };
    if (tunnelSocket) {
        return tls.connect({ ...tlsOptions, socket: tunnelSocket });
    }
    return tls.connect({ ...tlsOptions, host: targetHost, port: targetPort });
}
/** 按代理候选链依次尝试建立连接（支持多级回退）。 */
async function connectViaCandidateChain(candidates, isHttps, targetHost, targetPort, tlsOptions, timeoutMs, signal) {
    let lastError = null;
    for (const candidate of candidates) {
        if (signal?.aborted) {
            throw new Error('Outbound connection aborted');
        }
        try {
            if (candidate.type === 'direct') {
                return finalizeTargetSocket(null, isHttps, targetHost, targetPort, tlsOptions);
            }
            let tunnel;
            if (candidate.type === 'http' || candidate.type === 'https') {
                try {
                    tunnel = await establishHttpConnectTunnel(candidate, targetHost, targetPort, timeoutMs, signal);
                }
                catch (connectErr) {
                    // 兼容部分 v2rayN 配置把纯 SOCKS5 本地端口填到无协议前缀的系统代理（如 127.0.0.1:10808）
                    if (candidate.type === 'http' &&
                        isLoopbackHost(candidate.host) &&
                        connectErr instanceof HttpProxyProtocolMismatchError) {
                        tunnel = await establishSocks5Tunnel({ ...candidate, type: 'socks5' }, targetHost, targetPort, timeoutMs, signal);
                    }
                    else {
                        throw connectErr;
                    }
                }
            }
            else if (candidate.type === 'socks5') {
                tunnel = await establishSocks5Tunnel(candidate, targetHost, targetPort, timeoutMs, signal);
            }
            else {
                tunnel = await establishSocks4Tunnel(candidate, targetHost, targetPort, timeoutMs, signal);
            }
            return finalizeTargetSocket(tunnel, isHttps, targetHost, targetPort, tlsOptions);
        }
        catch (err) {
            lastError = err instanceof Error ? err : new Error(String(err));
        }
    }
    throw lastError ?? new Error('No available outbound proxy candidate');
}
/**
 * 异步代理感知 HTTP/HTTPS Agent。
 *
 * 注意：`createConnection` 绝不可声明为 `async`（返回 Promise 会被 Node.js `http.Agent` 误当作同步 Socket）。
 */
class OutboundProxyAgent extends http.Agent {
    constructor(isHttps, options = {}) {
        super({ keepAlive: false });
        this.isHttps = isHttps;
        this.deps = options.deps ?? {};
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
        // 不硬性锁定 agent.protocol，既可兼容 https.request / http.request，也兼容将 options 转发至本地 http 测试服务的单测。
        this.defaultPort = isHttps ? 443 : 80;
        this.protocol = undefined;
    }
    createConnection(options, callback) {
        const connOpts = options;
        const rawHost = String(connOpts.hostname || connOpts.host || '');
        const targetHost = normalizeHostname(rawHost);
        const effectiveIsHttps = typeof connOpts.protocol === 'string' && connOpts.protocol
            ? connOpts.protocol === 'https:'
            : this.isHttps;
        const defaultPort = effectiveIsHttps ? 443 : 80;
        const parsedPort = Number(connOpts.port);
        const targetPort = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : defaultPort;
        const protocol = effectiveIsHttps ? 'https:' : 'http:';
        const hostForUrl = targetHost.includes(':') ? `[${targetHost}]` : targetHost;
        const reqPath = typeof options.path === 'string' && options.path.startsWith('/') ? options.path : '/';
        const targetUrl = new URL(`${protocol}//${hostForUrl}:${targetPort}${reqPath}`);
        if (!callback) {
            return finalizeTargetSocket(null, effectiveIsHttps, targetHost, targetPort, connOpts);
        }
        void resolveProxyCandidates(targetUrl, this.deps)
            .then((candidates) => {
            logRouteChange(candidates);
            return connectViaCandidateChain(candidates, effectiveIsHttps, targetHost, targetPort, connOpts, this.handshakeTimeoutMs, connOpts.signal);
        })
            .then((socket) => {
            if (connOpts.signal?.aborted) {
                socket.destroy();
                callback(new Error('Outbound connection aborted'));
                return;
            }
            callback(null, socket);
        }, (err) => {
            callback(err instanceof Error ? err : new Error(String(err)));
        });
        // 必须返回 undefined，让 Node.js 等待异步 callback(err, socket)。
        return undefined;
    }
}
exports.OutboundProxyAgent = OutboundProxyAgent;
let sharedHttpProxyAgent = null;
let sharedHttpsProxyAgent = null;
/**
 * 为指定目标 URL 决策应传入 `http.request` / `https.request` 的 `agent` 字段：
 * - 回环目标或无任何代理来源（含无代理的纯 Node 测试环境）：保持原有行为（`false` 或 `undefined`）。
 * - 存在环境变量代理、Electron 系统代理/PAC 引擎或 Windows 运行时系统代理时：返回代理感知 `OutboundProxyAgent`。
 */
function resolveOutboundAgent(target, options = {}) {
    let targetUrl;
    try {
        targetUrl = typeof target === 'string' ? new URL(target) : target;
    }
    catch {
        return options.freshSocket ? false : undefined;
    }
    if (isLoopbackHost(targetUrl.hostname)) {
        return options.freshSocket ? false : undefined;
    }
    const deps = options.deps ?? {};
    const env = deps.env ?? process.env;
    const platform = deps.platform ?? process.platform;
    const isTestEnv = deps.isTestEnv ?? Boolean(process.env.VITEST);
    const shouldUseProxyAgent = Boolean(deps.electronResolveProxy) ||
        Boolean(deps.windowsRegistryQuery) ||
        hasEnvProxyConfig(env) ||
        Boolean(getElectronResolveProxy()) ||
        (platform === 'win32' && !isTestEnv);
    if (!shouldUseProxyAgent) {
        return options.freshSocket ? false : undefined;
    }
    const isHttps = targetUrl.protocol === 'https:';
    if (options.deps || options.handshakeTimeoutMs !== undefined) {
        return new OutboundProxyAgent(isHttps, options);
    }
    if (isHttps) {
        if (!sharedHttpsProxyAgent)
            sharedHttpsProxyAgent = new OutboundProxyAgent(true);
        return sharedHttpsProxyAgent;
    }
    if (!sharedHttpProxyAgent)
        sharedHttpProxyAgent = new OutboundProxyAgent(false);
    return sharedHttpProxyAgent;
}
//# sourceMappingURL=outboundProxy.js.map