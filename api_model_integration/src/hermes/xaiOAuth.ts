/**
 * xAI Grok 会员 OAuth2（SuperGrok / X Premium+）认证与自动刷新模块。
 *
 * 与 Hermes Agent (`xai-oauth`) 100% 协议同构：
 * - 基于 OIDC (`https://auth.x.ai`) + RFC 8628 Device Authorization Flow，无需手工配置付费 API Key。
 * - 自动为 `https://cli-chat-proxy.grok.com/v1` 注入必需的 Grok Build 客户端请求头（避免 HTTP 426）。
 * - 内置单飞刷新锁防止并发请求重复消耗单次轮换的 `refresh_token`，支持 401 自动强制刷新重试。
 * - 兼容读取本机已有的 `~/.hermes/auth.json` 中的 `xai-oauth` 凭据。
 * - 所有网络请求复用 `resolveOutboundAgent`，完整兼容 v2rayN 系统代理 / PAC / 环境变量代理。
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveOutboundAgent } from '../proxy/outboundProxy';

export const XAI_OAUTH_PROVIDER_ID = 'xai-oauth';
export const XAI_OAUTH_ISSUER = 'https://auth.x.ai';
export const XAI_OAUTH_DISCOVERY_URL = `${XAI_OAUTH_ISSUER}/.well-known/openid-configuration`;
export const XAI_OAUTH_DEVICE_CODE_URL = `${XAI_OAUTH_ISSUER}/oauth2/device/code`;
export const XAI_OAUTH_TOKEN_URL = `${XAI_OAUTH_ISSUER}/oauth2/token`;
export const XAI_OAUTH_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
export const XAI_OAUTH_SCOPE = 'openid profile email offline_access grok-cli:access api:access';
export const XAI_OAUTH_DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';

export const XAI_GROK_PROXY_HOST = 'cli-chat-proxy.grok.com';
export const DEFAULT_XAI_OAUTH_BASE_URL = `https://${XAI_GROK_PROXY_HOST}/v1`;
export const DEFAULT_XAI_GROK_CLIENT_VERSION = '1.0.67';

/**
 * `cli-chat-proxy.grok.com` 必需的客户端请求头，缺失时上游将返回 HTTP 426。
 */
export const XAI_GROK_PROXY_REQUIRED_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'X-XAI-Token-Auth': 'xai-grok-cli',
  'x-authenticateresponse': 'authenticate-response',
  'x-grok-client-mode': 'headless',
  'x-grok-client-version': DEFAULT_XAI_GROK_CLIENT_VERSION,
  'x-grok-client-identifier': 'grok-shell',
});

const XAI_OAUTH_STORE_FILE = 'xai_oauth.json';
const XAI_REFRESH_SKEW_LONG_SEC = 3600;
const XAI_REFRESH_SKEW_SHORT_SEC = 120;
const XAI_SHORT_TOKEN_THRESHOLD_SEC = 45 * 60;
const HTTP_TIMEOUT_MS = 20_000;
const MAX_HTTP_BODY_BYTES = 512 * 1024;

export interface XaiOAuthTokens {
  access_token: string;
  refresh_token: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
}

export interface XaiOAuthStoredState {
  version: 1;
  auth_mode: 'oauth_device_code' | 'oauth_pkce';
  tokens: XaiOAuthTokens;
  discovery?: {
    authorization_endpoint?: string;
    token_endpoint?: string;
  };
  base_url?: string;
  last_refresh?: string;
  account?: {
    email?: string;
    name?: string;
    sub?: string;
  };
}

export interface XaiOAuthPublicStatus {
  authenticated: boolean;
  source: 'antigravity-store' | 'hermes-auth-store' | 'none';
  email?: string;
  name?: string;
  expiresAt?: number;
  expired?: boolean;
  lastRefresh?: string;
  baseUrl: string;
  maskedToken?: string;
}

export interface XaiOAuthDeviceSessionPublic {
  sessionId: string;
  status: 'pending' | 'success' | 'error' | 'cancelled';
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: number;
  intervalSec: number;
  error?: string;
  accountStatus?: XaiOAuthPublicStatus;
}

interface InternalDeviceSession extends XaiOAuthDeviceSessionPublic {
  dataDir: string;
  cancelled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const activeSessions = new Map<string, InternalDeviceSession>();
const inflightRefreshes = new Map<string, Promise<XaiOAuthTokens>>();

function writeFileAtomic(targetPath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode });
  fs.renameSync(tempPath, targetPath);
}

/** 校验 OAuth 端点是否严格位于 `https://x.ai` 或 `https://*.x.ai`，防止 MITM 窃取令牌。 */
export function isAllowedXaiOAuthEndpoint(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  if (rawUrl.includes('\\')) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'x.ai' || host.endsWith('.x.ai');
}

/** 校验目标地址是否为精确的 `https://cli-chat-proxy.grok.com`（仅此时注入 Grok Build 请求头）。 */
export function isXaiGrokProxyUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  if (rawUrl.includes('\\')) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  return parsed.hostname.toLowerCase() === XAI_GROK_PROXY_HOST;
}

/** 若目标为 `cli-chat-proxy.grok.com`，返回必需的 Grok Build 代理请求头。 */
export function getXaiGrokProxyHeadersFor(baseUrl: string): Record<string, string> {
  if (!isXaiGrokProxyUrl(baseUrl)) return {};
  return { ...XAI_GROK_PROXY_REQUIRED_HEADERS };
}

/** 解码 JWT payload 中的非敏感声明（`exp` / `email` / `name` / `sub`）。 */
export function decodeJwtClaims(token: unknown): Record<string, unknown> {
  if (typeof token !== 'string') return {};
  const parts = token.split('.');
  if (parts.length < 2) return {};
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 提取 JWT `exp`（秒级时间戳）。 */
export function extractJwtExpSeconds(token: unknown): number | undefined {
  const exp = decodeJwtClaims(token).exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp : undefined;
}

/** 判断 xAI access_token 是否进入刷新窗口（短生命 JWT 提前 2 分钟，长生命 JWT 提前 1 小时）。 */
export function isXaiAccessTokenExpiring(accessToken: string, nowSec = Date.now() / 1000, customSkewSec?: number): boolean {
  const exp = extractJwtExpSeconds(accessToken);
  if (exp === undefined) return false;
  const remaining = exp - nowSec;
  const skew =
    customSkewSec !== undefined
      ? Math.max(0, customSkewSec)
      : remaining > 0 && remaining <= XAI_SHORT_TOKEN_THRESHOLD_SEC
        ? XAI_REFRESH_SKEW_SHORT_SEC
        : XAI_REFRESH_SKEW_LONG_SEC;
  return remaining <= skew;
}

function maskTokenPreview(token: string): string {
  const cleaned = token.trim();
  if (!cleaned) return '';
  if (cleaned.length <= 10) return '••••••••';
  return `${cleaned.slice(0, 6)}••••${cleaned.slice(-4)}`;
}

function extractAccountInfo(tokens: XaiOAuthTokens): { email?: string; name?: string; sub?: string } {
  const idClaims = decodeJwtClaims(tokens.id_token);
  const accessClaims = decodeJwtClaims(tokens.access_token);
  const email =
    (typeof idClaims.email === 'string' && idClaims.email.trim()) ||
    (typeof accessClaims.email === 'string' && accessClaims.email.trim()) ||
    undefined;
  const name =
    (typeof idClaims.name === 'string' && idClaims.name.trim()) ||
    (typeof idClaims.given_name === 'string' && idClaims.given_name.trim()) ||
    (typeof accessClaims.name === 'string' && accessClaims.name.trim()) ||
    undefined;
  const sub =
    (typeof idClaims.sub === 'string' && idClaims.sub.trim()) ||
    (typeof accessClaims.sub === 'string' && accessClaims.sub.trim()) ||
    undefined;
  return {
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    ...(sub ? { sub } : {}),
  };
}

function getLocalStorePath(dataDir: string): string {
  return path.join(dataDir, XAI_OAUTH_STORE_FILE);
}

function getHermesGlobalAuthPath(): string {
  const home = (process.platform === 'win32' ? process.env.USERPROFILE || process.env.HOME : process.env.HOME) || os.homedir();
  return path.join(home, '.hermes', 'auth.json');
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 读取本机存储（优先 Antigravity 目录下的 `xai_oauth.json`，其次兼容 `~/.hermes/auth.json`）。 */
export function readXaiOAuthStoredState(dataDir: string): {
  state: XaiOAuthStoredState | null;
  source: 'antigravity-store' | 'hermes-auth-store' | 'none';
} {
  const localRaw = readJsonSafe(getLocalStorePath(dataDir));
  if (localRaw?.tokens && typeof localRaw.tokens === 'object') {
    const tok = localRaw.tokens as Record<string, unknown>;
    const access = typeof tok.access_token === 'string' ? tok.access_token.trim() : '';
    const refresh = typeof tok.refresh_token === 'string' ? tok.refresh_token.trim() : '';
    if (access && refresh) {
      const tokens: XaiOAuthTokens = {
        access_token: access,
        refresh_token: refresh,
        ...(typeof tok.id_token === 'string' && tok.id_token ? { id_token: tok.id_token } : {}),
        ...(typeof tok.token_type === 'string' && tok.token_type ? { token_type: tok.token_type } : {}),
        ...(typeof tok.expires_in === 'number' ? { expires_in: tok.expires_in } : {}),
      };
      return {
        source: 'antigravity-store',
        state: {
          version: 1,
          auth_mode: localRaw.auth_mode === 'oauth_pkce' ? 'oauth_pkce' : 'oauth_device_code',
          tokens,
          discovery:
            localRaw.discovery && typeof localRaw.discovery === 'object'
              ? (localRaw.discovery as XaiOAuthStoredState['discovery'])
              : undefined,
          base_url: typeof localRaw.base_url === 'string' ? localRaw.base_url : DEFAULT_XAI_OAUTH_BASE_URL,
          last_refresh: typeof localRaw.last_refresh === 'string' ? localRaw.last_refresh : undefined,
          account:
            localRaw.account && typeof localRaw.account === 'object'
              ? (localRaw.account as XaiOAuthStoredState['account'])
              : extractAccountInfo(tokens),
        },
      };
    }
  }

  // 测试环境下不读取宿主真实 ~/.hermes/auth.json，避免污染单元测试
  if (!process.env.VITEST) {
    const hermesRaw = readJsonSafe(getHermesGlobalAuthPath());
    const providers =
      hermesRaw?.providers && typeof hermesRaw.providers === 'object'
        ? (hermesRaw.providers as Record<string, unknown>)
        : undefined;
    const xaiEntry =
      providers?.['xai-oauth'] && typeof providers['xai-oauth'] === 'object'
        ? (providers['xai-oauth'] as Record<string, unknown>)
        : undefined;
    const tok =
      xaiEntry?.tokens && typeof xaiEntry.tokens === 'object'
        ? (xaiEntry.tokens as Record<string, unknown>)
        : undefined;
    const access = typeof tok?.access_token === 'string' ? tok.access_token.trim() : '';
    const refresh = typeof tok?.refresh_token === 'string' ? tok.refresh_token.trim() : '';
    if (access && refresh) {
      const tokens: XaiOAuthTokens = {
        access_token: access,
        refresh_token: refresh,
        ...(typeof tok?.id_token === 'string' && tok.id_token ? { id_token: tok.id_token } : {}),
        ...(typeof tok?.token_type === 'string' && tok.token_type ? { token_type: tok.token_type } : {}),
        ...(typeof tok?.expires_in === 'number' ? { expires_in: tok.expires_in } : {}),
      };
      return {
        source: 'hermes-auth-store',
        state: {
          version: 1,
          auth_mode: xaiEntry?.auth_mode === 'oauth_pkce' ? 'oauth_pkce' : 'oauth_device_code',
          tokens,
          discovery:
            xaiEntry?.discovery && typeof xaiEntry.discovery === 'object'
              ? (xaiEntry.discovery as XaiOAuthStoredState['discovery'])
              : undefined,
          base_url: DEFAULT_XAI_OAUTH_BASE_URL,
          last_refresh: typeof xaiEntry?.last_refresh === 'string' ? xaiEntry.last_refresh : undefined,
          account: extractAccountInfo(tokens),
        },
      };
    }
  }

  return { state: null, source: 'none' };
}

/** 原子写入 `xai_oauth.json`（权限 0o600）。 */
export function saveXaiOAuthState(dataDir: string, state: XaiOAuthStoredState): void {
  const next: XaiOAuthStoredState = {
    ...state,
    version: 1,
    base_url: state.base_url || DEFAULT_XAI_OAUTH_BASE_URL,
    account: state.account || extractAccountInfo(state.tokens),
    last_refresh: state.last_refresh || new Date().toISOString(),
  };
  writeFileAtomic(getLocalStorePath(dataDir), `${JSON.stringify(next, null, 2)}\n`, 0o600);
}

/** 退出登录并清除本地 xAI 会员令牌。 */
export function logoutXaiOAuth(dataDir: string): void {
  for (const session of activeSessions.values()) {
    if (session.dataDir === dataDir) {
      session.cancelled = true;
      if (session.timer) clearTimeout(session.timer);
      session.status = 'cancelled';
    }
  }
  const storePath = getLocalStorePath(dataDir);
  try {
    if (fs.existsSync(storePath)) fs.unlinkSync(storePath);
  } catch {
    /* ignore */
  }
}

/** 获取面向渲染层的脱敏登录状态（绝不包含明文 access_token / refresh_token）。 */
export function getXaiOAuthPublicStatus(dataDir: string): XaiOAuthPublicStatus {
  const { state, source } = readXaiOAuthStoredState(dataDir);
  if (!state) {
    return {
      authenticated: false,
      source: 'none',
      baseUrl: DEFAULT_XAI_OAUTH_BASE_URL,
    };
  }
  const expSec = extractJwtExpSeconds(state.tokens.access_token);
  const expiresAt = expSec ? Math.round(expSec * 1000) : undefined;
  const expired = expSec ? expSec <= Date.now() / 1000 : false;
  const account = state.account || extractAccountInfo(state.tokens);
  return {
    authenticated: true,
    source,
    ...(account.email ? { email: account.email } : {}),
    ...(account.name ? { name: account.name } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    expired,
    ...(state.last_refresh ? { lastRefresh: state.last_refresh } : {}),
    baseUrl: state.base_url || DEFAULT_XAI_OAUTH_BASE_URL,
    maskedToken: maskTokenPreview(state.tokens.access_token),
  };
}

/** 判断是否存在可用的 xAI 会员登录凭据（纯本地快速探测，不发起网络请求）。 */
export function hasXaiOAuthCredentials(dataDir: string): boolean {
  return readXaiOAuthStoredState(dataDir).state !== null;
}

/** 通过 `resolveOutboundAgent` 发送 JSON / 表单 HTTPS 请求（自动走 v2rayN 代理）。 */
function httpsRequestJson(
  urlStr: string,
  options: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
): Promise<{ status: number; body: string; json?: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const agent = resolveOutboundAgent(url, { freshSocket: true });
    const payload = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
    const reqHeaders: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'Antigravity-Hermes/1.0',
      ...(options.headers || {}),
      ...(payload ? { 'Content-Length': String(payload.length) } : {}),
    };

    const req = https.request(
      url,
      {
        method: options.method,
        headers: reqHeaders,
        ...(agent !== undefined ? { agent } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on('data', (chunk: Buffer) => {
          if (overflow) return;
          total += chunk.length;
          if (total > MAX_HTTP_BODY_BYTES) {
            overflow = true;
            req.destroy();
            reject(new Error('xAI OAuth 响应体超过上限'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          if (overflow) return;
          const body = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | undefined;
          try {
            const parsed = JSON.parse(body) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              json = parsed as Record<string, unknown>;
            }
          } catch {
            /* non-json body */
          }
          resolve({ status: res.statusCode || 0, body, json });
        });
      },
    );
    req.setTimeout(options.timeoutMs ?? HTTP_TIMEOUT_MS, () => {
      req.destroy(new Error(`请求 ${url.hostname} 超时`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 通过 OIDC Discovery 解析并校验 `token_endpoint`（失败时回退至默认官方端点）。 */
async function discoverXaiOAuthEndpoints(): Promise<{ authorization_endpoint: string; token_endpoint: string }> {
  try {
    const res = await httpsRequestJson(XAI_OAUTH_DISCOVERY_URL, { method: 'GET' });
    if (res.status === 200 && res.json) {
      const tokenEndpoint = typeof res.json.token_endpoint === 'string' ? res.json.token_endpoint.trim() : '';
      const authEndpoint =
        typeof res.json.authorization_endpoint === 'string' ? res.json.authorization_endpoint.trim() : '';
      if (isAllowedXaiOAuthEndpoint(tokenEndpoint)) {
        return {
          authorization_endpoint: isAllowedXaiOAuthEndpoint(authEndpoint)
            ? authEndpoint
            : `${XAI_OAUTH_ISSUER}/oauth2/authorize`,
          token_endpoint: tokenEndpoint,
        };
      }
    }
  } catch {
    /* 发现失败时回退至官方默认 OAuth2 端点 */
  }
  return {
    authorization_endpoint: `${XAI_OAUTH_ISSUER}/oauth2/authorize`,
    token_endpoint: XAI_OAUTH_TOKEN_URL,
  };
}

function resolveValidatedTokenEndpoint(stored?: XaiOAuthStoredState): string {
  const cached = stored?.discovery?.token_endpoint?.trim() || '';
  // 忽略历史已下线的 /oauth/token 端点
  if (cached && isAllowedXaiOAuthEndpoint(cached) && !/\/oauth\/token\/?$/i.test(cached)) {
    return cached;
  }
  return XAI_OAUTH_TOKEN_URL;
}

/** 使用 `refresh_token` 刷新 xAI OAuth 访问令牌（单次轮换，调用方需持锁防止并发消耗）。 */
async function performXaiTokenRefresh(dataDir: string, state: XaiOAuthStoredState): Promise<XaiOAuthTokens> {
  const refreshToken = state.tokens.refresh_token?.trim();
  if (!refreshToken) {
    throw new Error('xAI 会员登录缺少 refresh_token，请在设置页重新登录 xAI 会员。');
  }
  const tokenEndpoint = resolveValidatedTokenEndpoint(state);
  const formBody = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: XAI_OAUTH_CLIENT_ID,
    refresh_token: refreshToken,
  }).toString();

  const res = await httpsRequestJson(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody,
  });

  if (res.status === 403) {
    throw new Error(
      'xAI 令牌刷新被拒（HTTP 403）：当前订阅档位可能暂未开通 OAuth API 权限，请检查 SuperGrok/Premium+ 状态或改用 XAI_API_KEY。',
    );
  }
  if (res.status < 200 || res.status >= 300 || !res.json) {
    const detail =
      (typeof res.json?.error_description === 'string' && res.json.error_description) ||
      (typeof res.json?.error === 'string' && res.json.error) ||
      res.body.slice(0, 160);
    throw new Error(`xAI 会员令牌刷新失败（HTTP ${res.status}）${detail ? `: ${detail}` : ''}，请重新登录。`);
  }

  const nextAccess = typeof res.json.access_token === 'string' ? res.json.access_token.trim() : '';
  if (!nextAccess) {
    throw new Error('xAI 令牌刷新响应缺少 access_token，请重新登录。');
  }
  const nextRefresh =
    (typeof res.json.refresh_token === 'string' && res.json.refresh_token.trim()) || refreshToken;
  const nextTokens: XaiOAuthTokens = {
    access_token: nextAccess,
    refresh_token: nextRefresh,
    ...(typeof res.json.id_token === 'string' && res.json.id_token
      ? { id_token: res.json.id_token }
      : state.tokens.id_token
        ? { id_token: state.tokens.id_token }
        : {}),
    token_type: typeof res.json.token_type === 'string' && res.json.token_type ? res.json.token_type : 'Bearer',
    ...(typeof res.json.expires_in === 'number' ? { expires_in: res.json.expires_in } : {}),
  };

  saveXaiOAuthState(dataDir, {
    ...state,
    tokens: nextTokens,
    discovery: { ...(state.discovery || {}), token_endpoint: tokenEndpoint },
    last_refresh: new Date().toISOString(),
    account: extractAccountInfo(nextTokens),
  });
  return nextTokens;
}

/**
 * 解析运行时可用的 xAI 会员 OAuth `access_token`（临近过期或 `forceRefresh` 时自动带单飞锁刷新）。
 */
export async function resolveXaiOAuthAccessToken(
  dataDir: string,
  options: { forceRefresh?: boolean } = {},
): Promise<{ accessToken: string; baseUrl: string; headers: Record<string, string> }> {
  const { state } = readXaiOAuthStoredState(dataDir);
  if (!state) {
    throw new Error('尚未登录 xAI 会员账号。请在「设置 → 模型与用量 → 提供方与密钥」中选择 xAI Grok 会员完成一键登录。');
  }

  const baseUrl = state.base_url || DEFAULT_XAI_OAUTH_BASE_URL;
  const needRefresh = Boolean(options.forceRefresh) || isXaiAccessTokenExpiring(state.tokens.access_token);
  if (!needRefresh) {
    return {
      accessToken: state.tokens.access_token,
      baseUrl,
      headers: getXaiGrokProxyHeadersFor(baseUrl),
    };
  }

  const lockKey = path.resolve(dataDir);
  let pending = inflightRefreshes.get(lockKey);
  if (!pending) {
    pending = performXaiTokenRefresh(dataDir, state).finally(() => {
      if (inflightRefreshes.get(lockKey) === pending) {
        inflightRefreshes.delete(lockKey);
      }
    });
    inflightRefreshes.set(lockKey, pending);
  }
  const refreshed = await pending;
  return {
    accessToken: refreshed.access_token,
    baseUrl,
    headers: getXaiGrokProxyHeadersFor(baseUrl),
  };
}

/** 供渲染层隐藏内部字段，仅返回公开会话快照。 */
function toPublicSession(session: InternalDeviceSession): XaiOAuthDeviceSessionPublic {
  return {
    sessionId: session.sessionId,
    status: session.status,
    userCode: session.userCode,
    verificationUri: session.verificationUri,
    verificationUriComplete: session.verificationUriComplete,
    expiresAt: session.expiresAt,
    intervalSec: session.intervalSec,
    ...(session.error ? { error: session.error } : {}),
    ...(session.accountStatus ? { accountStatus: session.accountStatus } : {}),
  };
}

/**
 * 启动 xAI 会员 Device Code 登录流程：
 * 返回一次性授权码与验证链接，并在后台按 RFC 8628 规范轮询授权结果。
 */
export async function startXaiOAuthDeviceLogin(dataDir: string): Promise<XaiOAuthDeviceSessionPublic> {
  // 取消同一 dataDir 下先前尚未结束的登录会话
  for (const prev of activeSessions.values()) {
    if (prev.dataDir === dataDir && prev.status === 'pending') {
      prev.cancelled = true;
      if (prev.timer) clearTimeout(prev.timer);
      prev.status = 'cancelled';
    }
  }

  const discovery = await discoverXaiOAuthEndpoints();
  const formBody = new URLSearchParams({
    client_id: XAI_OAUTH_CLIENT_ID,
    scope: XAI_OAUTH_SCOPE,
  }).toString();

  const res = await httpsRequestJson(XAI_OAUTH_DEVICE_CODE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody,
  });

  if (res.status < 200 || res.status >= 300 || !res.json) {
    throw new Error(`发起 xAI 会员登录失败（HTTP ${res.status}）：${res.body.slice(0, 160)}`);
  }

  const deviceCode = typeof res.json.device_code === 'string' ? res.json.device_code.trim() : '';
  const userCode = typeof res.json.user_code === 'string' ? res.json.user_code.trim() : '';
  const verificationUri = typeof res.json.verification_uri === 'string' ? res.json.verification_uri.trim() : '';
  const verificationUriComplete =
    (typeof res.json.verification_uri_complete === 'string' && res.json.verification_uri_complete.trim()) ||
    verificationUri;
  const expiresIn = Number(res.json.expires_in) || 600;
  const intervalSec = Math.max(2, Number(res.json.interval) || 5);

  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('xAI Device Code 响应缺少必要字段，请检查网络或代理设置后重试。');
  }

  const sessionId = crypto.randomUUID();
  const session: InternalDeviceSession = {
    sessionId,
    dataDir,
    status: 'pending',
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresAt: Date.now() + expiresIn * 1000,
    intervalSec,
    cancelled: false,
  };
  activeSessions.set(sessionId, session);

  const pollOnce = async () => {
    if (session.cancelled || session.status !== 'pending') return;
    if (Date.now() >= session.expiresAt) {
      session.status = 'error';
      session.error = '授权已超时，请重新发起 xAI 会员登录。';
      return;
    }

    try {
      const pollBody = new URLSearchParams({
        grant_type: XAI_OAUTH_DEVICE_GRANT_TYPE,
        client_id: XAI_OAUTH_CLIENT_ID,
        device_code: deviceCode,
      }).toString();

      const pollRes = await httpsRequestJson(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: pollBody,
      });

      if (session.cancelled || session.status !== 'pending') return;

      if (pollRes.status >= 200 && pollRes.status < 300 && pollRes.json) {
        const accessToken = typeof pollRes.json.access_token === 'string' ? pollRes.json.access_token.trim() : '';
        const refreshToken = typeof pollRes.json.refresh_token === 'string' ? pollRes.json.refresh_token.trim() : '';
        if (!accessToken || !refreshToken) {
          session.status = 'error';
          session.error = 'xAI 授权完成但未返回完整令牌，请重试。';
          return;
        }
        const tokens: XaiOAuthTokens = {
          access_token: accessToken,
          refresh_token: refreshToken,
          ...(typeof pollRes.json.id_token === 'string' && pollRes.json.id_token
            ? { id_token: pollRes.json.id_token }
            : {}),
          token_type:
            typeof pollRes.json.token_type === 'string' && pollRes.json.token_type ? pollRes.json.token_type : 'Bearer',
          ...(typeof pollRes.json.expires_in === 'number' ? { expires_in: pollRes.json.expires_in } : {}),
        };
        saveXaiOAuthState(dataDir, {
          version: 1,
          auth_mode: 'oauth_device_code',
          tokens,
          discovery,
          base_url: DEFAULT_XAI_OAUTH_BASE_URL,
          last_refresh: new Date().toISOString(),
          account: extractAccountInfo(tokens),
        });
        session.status = 'success';
        session.accountStatus = getXaiOAuthPublicStatus(dataDir);
        return;
      }

      const oauthErr = typeof pollRes.json?.error === 'string' ? pollRes.json.error : '';
      if (oauthErr === 'authorization_pending') {
        session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
        return;
      }
      if (oauthErr === 'slow_down') {
        session.intervalSec = Math.min(30, session.intervalSec + 5);
        session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
        return;
      }
      const desc =
        (typeof pollRes.json?.error_description === 'string' && pollRes.json.error_description) ||
        oauthErr ||
        `HTTP ${pollRes.status}`;
      session.status = 'error';
      session.error =
        oauthErr === 'access_denied'
          ? '你已拒绝本次 xAI 授权请求。'
          : oauthErr === 'expired_token'
            ? '授权码已过期，请重新发起登录。'
            : `xAI 授权失败：${desc}`;
    } catch {
      // 网络瞬断时在有效期内继续按间隔重试，避免临时抖动中断登录
      if (!session.cancelled && session.status === 'pending' && Date.now() < session.expiresAt) {
        session.timer = setTimeout(() => void pollOnce(), Math.max(3, session.intervalSec) * 1000);
      }
    }
  };

  session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
  return toPublicSession(session);
}

/** 查询正在进行的 Device Code 登录会话状态。 */
export function getXaiOAuthDeviceLoginStatus(sessionId: string): XaiOAuthDeviceSessionPublic | null {
  const session = activeSessions.get(sessionId);
  if (!session) return null;
  return toPublicSession(session);
}

/** 取消正在进行的 Device Code 登录会话。 */
export function cancelXaiOAuthDeviceLogin(sessionId: string): boolean {
  const session = activeSessions.get(sessionId);
  if (!session) return false;
  session.cancelled = true;
  if (session.timer) clearTimeout(session.timer);
  if (session.status === 'pending') session.status = 'cancelled';
  return true;
}
