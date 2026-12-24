/**
 * 各大 AI 官方 Plan / 订阅制 OAuth 统一认证与自动刷新模块。
 *
 * 与 Hermes Agent 协议同构，覆盖除 xAI (`xaiOAuth.ts`) 之外的主流官方 Plan 登录：
 * - `openai-codex`      : ChatGPT Plus / Pro / Codex 订阅（OpenAI Device Code + JWT 账户头）
 * - `minimax-oauth`     : MiniMax Coding Plan 国际版（User Code + PKCE S256）
 * - `minimax-oauth-cn`  : MiniMax Coding Plan 国内版（User Code + PKCE S256）
 * - `nous`              : Nous Portal 订阅（RFC 8628 Device Code）
 * - `openrouter`        : OpenRouter OAuth PKCE（回环换取原生 API Key 写入 `.env`）
 * - `qwen-oauth`        : Qwen Portal CLI 凭据兼容读取与自动刷新（官方 2026-04-15 已停新登）
 *
 * 所有出站请求统一复用 `resolveOutboundAgent`，完整兼容 v2rayN 系统代理 / PAC / 环境变量代理。
 * 令牌原子持久化至 `~/.gemini/antigravity/plan_oauth.json`（权限 0o600），绝不向渲染层泄露明文令牌。
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveOutboundAgent } from '../proxy/outboundProxy';
import { decodeJwtClaims, extractJwtExpSeconds } from './xaiOAuth';

export const OPENAI_CODEX_PROVIDER_ID = 'openai-codex';
export const MINIMAX_OAUTH_PROVIDER_ID = 'minimax-oauth';
export const MINIMAX_OAUTH_CN_PROVIDER_ID = 'minimax-oauth-cn';
export const NOUS_OAUTH_PROVIDER_ID = 'nous';
export const OPENROUTER_PROVIDER_ID = 'openrouter';
export const QWEN_OAUTH_PROVIDER_ID = 'qwen-oauth';

export const PLAN_OAUTH_STORE_FILE = 'plan_oauth.json';

export const CODEX_OAUTH_ISSUER = 'https://auth.openai.com';
export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_OAUTH_TOKEN_URL = `${CODEX_OAUTH_ISSUER}/oauth/token`;
export const DEFAULT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const CODEX_REFRESH_SKEW_SEC = 120;

export const MINIMAX_OAUTH_CLIENT_ID = '78257093-7e40-4613-99e0-527b14b39113';
export const MINIMAX_OAUTH_SCOPE = 'group_id profile model.completion';
export const MINIMAX_OAUTH_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:user_code';
export const MINIMAX_OAUTH_GLOBAL_BASE = 'https://api.minimax.io';
export const MINIMAX_OAUTH_CN_BASE = 'https://api.minimaxi.com';
export const MINIMAX_OAUTH_GLOBAL_INFERENCE = 'https://api.minimax.io/anthropic';
export const MINIMAX_OAUTH_CN_INFERENCE = 'https://api.minimaxi.com/anthropic';
const MINIMAX_REFRESH_SKEW_SEC = 60;

export const DEFAULT_NOUS_PORTAL_URL = 'https://portal.nousresearch.com';
export const DEFAULT_NOUS_INFERENCE_URL = 'https://inference-api.nousresearch.com/v1';
export const DEFAULT_NOUS_WELCOME_URL = 'https://welcome-api.nousresearch.com/v1';
export const DEFAULT_NOUS_CLIENT_ID = 'hermes-cli';
export const DEFAULT_NOUS_SCOPE = 'inference:invoke';
const NOUS_DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const NOUS_ALLOWED_INFERENCE_HOSTS = new Set([
  'inference-api.nousresearch.com',
  'welcome-api.nousresearch.com',
]);
const NOUS_REFRESH_SKEW_SEC = 120;

export const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';
export const OPENROUTER_AUTH_KEYS_URL = 'https://openrouter.ai/api/v1/auth/keys';

export const QWEN_OAUTH_CLIENT_ID = 'f0304373b74a44d2b584a3fb70ca9e56';
export const QWEN_OAUTH_TOKEN_URL = 'https://chat.qwen.ai/api/v1/oauth2/token';
export const DEFAULT_QWEN_BASE_URL = 'https://portal.qwen.ai/v1';
const QWEN_REFRESH_SKEW_SEC = 120;

export const PLAN_OAUTH_PROVIDER_IDS: ReadonlySet<string> = new Set([
  OPENAI_CODEX_PROVIDER_ID,
  MINIMAX_OAUTH_PROVIDER_ID,
  MINIMAX_OAUTH_CN_PROVIDER_ID,
  NOUS_OAUTH_PROVIDER_ID,
  QWEN_OAUTH_PROVIDER_ID,
]);

export type PlanOAuthProviderId =
  | typeof OPENAI_CODEX_PROVIDER_ID
  | typeof MINIMAX_OAUTH_PROVIDER_ID
  | typeof MINIMAX_OAUTH_CN_PROVIDER_ID
  | typeof NOUS_OAUTH_PROVIDER_ID
  | typeof OPENROUTER_PROVIDER_ID
  | typeof QWEN_OAUTH_PROVIDER_ID;

const HTTP_TIMEOUT_MS = 20_000;
const MAX_HTTP_BODY_BYTES = 512 * 1024;
const OPENROUTER_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const DEVICE_LOGIN_TIMEOUT_MS = 15 * 60 * 1000;

export function isPlanOAuthProviderId(providerId: string): boolean {
  return PLAN_OAUTH_PROVIDER_IDS.has((providerId || '').trim().toLowerCase());
}

export interface PlanOAuthStoredEntry {
  provider: string;
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  base_url: string;
  portal_base_url?: string;
  client_id?: string;
  scope?: string;
  expires_at_ms?: number;
  last_refresh?: string;
  account?: {
    email?: string;
    name?: string;
    sub?: string;
    accountId?: string;
  };
}

interface PlanOAuthStoreFile {
  version: 1;
  providers: Record<string, PlanOAuthStoredEntry>;
}

export interface PlanOAuthPublicStatus {
  providerId: string;
  authenticated: boolean;
  source: 'antigravity-store' | 'hermes-auth-store' | 'codex-cli' | 'qwen-cli' | 'none';
  email?: string;
  name?: string;
  accountId?: string;
  expiresAt?: number;
  expired?: boolean;
  lastRefresh?: string;
  baseUrl: string;
  maskedToken?: string;
  note?: string;
}

export interface PlanOAuthSessionPublic {
  sessionId: string;
  providerId: string;
  flow: 'device_code' | 'pkce_browser';
  status: 'pending' | 'success' | 'error' | 'cancelled';
  userCode?: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: number;
  intervalSec: number;
  error?: string;
  accountStatus?: PlanOAuthPublicStatus;
}

interface InternalPlanOAuthSession extends PlanOAuthSessionPublic {
  dataDir: string;
  cancelled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  server?: http.Server;
}

const activeSessions = new Map<string, InternalPlanOAuthSession>();
const inflightRefreshes = new Map<string, Promise<PlanOAuthStoredEntry>>();

function writeFileAtomic(targetPath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode });
  fs.renameSync(tempPath, targetPath);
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

function getUserHome(): string {
  return (
    (process.platform === 'win32' ? process.env.USERPROFILE || process.env.HOME : process.env.HOME) || os.homedir()
  );
}

function getStorePath(dataDir: string): string {
  return path.join(dataDir, PLAN_OAUTH_STORE_FILE);
}

function readStoreFile(dataDir: string): PlanOAuthStoreFile {
  const raw = readJsonSafe(getStorePath(dataDir));
  const providers =
    raw?.providers && typeof raw.providers === 'object' && !Array.isArray(raw.providers)
      ? (raw.providers as Record<string, PlanOAuthStoredEntry>)
      : {};
  return { version: 1, providers };
}

function saveStoreFile(dataDir: string, store: PlanOAuthStoreFile): void {
  writeFileAtomic(getStorePath(dataDir), `${JSON.stringify(store, null, 2)}\n`, 0o600);
}

function maskTokenPreview(token: string): string {
  const cleaned = token.trim();
  if (!cleaned) return '';
  if (cleaned.length <= 10) return '••••••••';
  return `${cleaned.slice(0, 6)}••••${cleaned.slice(-4)}`;
}

function getDefaultBaseUrl(providerId: string): string {
  switch (providerId) {
    case OPENAI_CODEX_PROVIDER_ID:
      return DEFAULT_CODEX_BASE_URL;
    case MINIMAX_OAUTH_PROVIDER_ID:
      return MINIMAX_OAUTH_GLOBAL_INFERENCE;
    case MINIMAX_OAUTH_CN_PROVIDER_ID:
      return MINIMAX_OAUTH_CN_INFERENCE;
    case NOUS_OAUTH_PROVIDER_ID:
      return DEFAULT_NOUS_INFERENCE_URL;
    case QWEN_OAUTH_PROVIDER_ID:
      return DEFAULT_QWEN_BASE_URL;
    default:
      return '';
  }
}

/** 校验 Nous Portal 响应返回的 inference_base_url，防止 MITM 将 JWT 重定向至第三方域。 */
export function validateNousInferenceUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return DEFAULT_NOUS_INFERENCE_URL;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return DEFAULT_NOUS_INFERENCE_URL;
    if (!NOUS_ALLOWED_INFERENCE_HOSTS.has(parsed.hostname.toLowerCase())) return DEFAULT_NOUS_INFERENCE_URL;
    return rawUrl.trim().replace(/\/+$/, '');
  } catch {
    return DEFAULT_NOUS_INFERENCE_URL;
  }
}

/** 从 OpenAI Codex OAuth JWT 中提取 `ChatGPT-Account-ID` 与数据驻留区请求头。 */
export function extractCodexAccountHeaders(accessToken: string): Record<string, string> {
  const claims = decodeJwtClaims(accessToken);
  const auth = claims['https://api.openai.com/auth'];
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return {};
  const rec = auth as Record<string, unknown>;
  const headers: Record<string, string> = {};
  if (typeof rec.chatgpt_account_id === 'string' && rec.chatgpt_account_id.trim()) {
    headers['ChatGPT-Account-ID'] = rec.chatgpt_account_id.trim();
  }
  const residency =
    (typeof rec.chatgpt_data_residency === 'string' && rec.chatgpt_data_residency.trim()) ||
    (typeof rec.chatgpt_compute_residency === 'string' && rec.chatgpt_compute_residency.trim()) ||
    '';
  if (residency) {
    headers['x-openai-internal-codex-residency'] = residency;
  }
  return headers;
}

/** 解析 MiniMax `expired_in`（上游可能是毫秒级 Unix 时间戳或秒级 TTL）。 */
export function resolveMiniMaxExpiryMs(expiredIn: unknown, nowMs = Date.now()): number | undefined {
  const num = Number(expiredIn);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  if (num > nowMs / 2) return Math.round(num);
  return nowMs + Math.round(num * 1000);
}

function extractAccountInfoFromTokens(
  accessToken: string,
  idToken?: string,
): PlanOAuthStoredEntry['account'] {
  const idClaims = decodeJwtClaims(idToken);
  const accessClaims = decodeJwtClaims(accessToken);
  const email =
    (typeof idClaims.email === 'string' && idClaims.email.trim()) ||
    (typeof accessClaims.email === 'string' && accessClaims.email.trim()) ||
    undefined;
  const name =
    (typeof idClaims.name === 'string' && idClaims.name.trim()) ||
    (typeof accessClaims.name === 'string' && accessClaims.name.trim()) ||
    undefined;
  const sub =
    (typeof idClaims.sub === 'string' && idClaims.sub.trim()) ||
    (typeof accessClaims.sub === 'string' && accessClaims.sub.trim()) ||
    undefined;
  const openaiAuth = accessClaims['https://api.openai.com/auth'];
  const accountId =
    openaiAuth &&
    typeof openaiAuth === 'object' &&
    !Array.isArray(openaiAuth) &&
    typeof (openaiAuth as Record<string, unknown>).chatgpt_account_id === 'string'
      ? String((openaiAuth as Record<string, unknown>).chatgpt_account_id).trim() || undefined
      : undefined;
  return {
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    ...(sub ? { sub } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

function parseIsoMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function generatePkcePair(): { verifier: string; challenge: string; state: string } {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('base64url');
  return { verifier, challenge, state };
}

/** 读取本机已存储的 Plan OAuth 凭据（兼容 `~/.hermes/auth.json`、`~/.codex/auth.json`、`~/.qwen/oauth_creds.json`）。 */
export function readPlanOAuthEntry(
  dataDir: string,
  providerId: string,
): { entry: PlanOAuthStoredEntry | null; source: PlanOAuthPublicStatus['source'] } {
  const id = (providerId || '').trim().toLowerCase();
  const local = readStoreFile(dataDir).providers[id];
  if (local?.access_token?.trim()) {
    return {
      entry: {
        ...local,
        provider: id,
        base_url: local.base_url || getDefaultBaseUrl(id),
      },
      source: 'antigravity-store',
    };
  }

  // 测试环境不读取宿主真实 home 凭据文件
  if (process.env.VITEST) {
    return { entry: null, source: 'none' };
  }

  const home = getUserHome();

  // 兼容 Hermes Agent ~/.hermes/auth.json
  const hermesAuth = readJsonSafe(path.join(home, '.hermes', 'auth.json'));
  const hermesProviders =
    hermesAuth?.providers && typeof hermesAuth.providers === 'object'
      ? (hermesAuth.providers as Record<string, unknown>)
      : undefined;

  if (id === OPENAI_CODEX_PROVIDER_ID) {
    const entry = hermesProviders?.['openai-codex'] as Record<string, unknown> | undefined;
    const tok = entry?.tokens as Record<string, unknown> | undefined;
    const access = typeof tok?.access_token === 'string' ? tok.access_token.trim() : '';
    const refresh = typeof tok?.refresh_token === 'string' ? tok.refresh_token.trim() : '';
    if (access && refresh) {
      return {
        source: 'hermes-auth-store',
        entry: {
          provider: id,
          access_token: access,
          refresh_token: refresh,
          base_url: DEFAULT_CODEX_BASE_URL,
          last_refresh: typeof entry?.last_refresh === 'string' ? entry.last_refresh : undefined,
          account: extractAccountInfoFromTokens(access),
        },
      };
    }
    // 兼容官方 Codex CLI (~/.codex/auth.json)
    const codexHome = (process.env.CODEX_HOME || '').trim() || path.join(home, '.codex');
    const codexRaw = readJsonSafe(path.join(codexHome, 'auth.json'));
    const codexTok = codexRaw?.tokens as Record<string, unknown> | undefined;
    const cAccess = typeof codexTok?.access_token === 'string' ? codexTok.access_token.trim() : '';
    const cRefresh = typeof codexTok?.refresh_token === 'string' ? codexTok.refresh_token.trim() : '';
    if (cAccess && cRefresh) {
      return {
        source: 'codex-cli',
        entry: {
          provider: id,
          access_token: cAccess,
          refresh_token: cRefresh,
          base_url: DEFAULT_CODEX_BASE_URL,
          account: extractAccountInfoFromTokens(cAccess),
        },
      };
    }
  }

  if (id === MINIMAX_OAUTH_PROVIDER_ID || id === MINIMAX_OAUTH_CN_PROVIDER_ID) {
    const mm = hermesProviders?.['minimax-oauth'] as Record<string, unknown> | undefined;
    const mmRegion = mm?.region === 'cn' ? MINIMAX_OAUTH_CN_PROVIDER_ID : MINIMAX_OAUTH_PROVIDER_ID;
    const access = typeof mm?.access_token === 'string' ? mm.access_token.trim() : '';
    if (access && mmRegion === id) {
      return {
        source: 'hermes-auth-store',
        entry: {
          provider: id,
          access_token: access,
          refresh_token: typeof mm?.refresh_token === 'string' ? mm.refresh_token.trim() : undefined,
          base_url:
            typeof mm?.inference_base_url === 'string' && mm.inference_base_url.trim()
              ? mm.inference_base_url.trim()
              : getDefaultBaseUrl(id),
          portal_base_url:
            typeof mm?.portal_base_url === 'string' && mm.portal_base_url.trim()
              ? mm.portal_base_url.trim()
              : id === MINIMAX_OAUTH_CN_PROVIDER_ID
                ? MINIMAX_OAUTH_CN_BASE
                : MINIMAX_OAUTH_GLOBAL_BASE,
          client_id: typeof mm?.client_id === 'string' ? mm.client_id : MINIMAX_OAUTH_CLIENT_ID,
          expires_at_ms: parseIsoMs(mm?.expires_at),
          last_refresh: typeof mm?.obtained_at === 'string' ? mm.obtained_at : undefined,
        },
      };
    }
  }

  if (id === NOUS_OAUTH_PROVIDER_ID) {
    const nous = hermesProviders?.nous as Record<string, unknown> | undefined;
    const access = typeof nous?.access_token === 'string' ? nous.access_token.trim() : '';
    if (access) {
      return {
        source: 'hermes-auth-store',
        entry: {
          provider: id,
          access_token: access,
          refresh_token: typeof nous?.refresh_token === 'string' ? nous.refresh_token.trim() : undefined,
          base_url: validateNousInferenceUrl(nous?.inference_base_url),
          portal_base_url:
            typeof nous?.portal_base_url === 'string' && nous.portal_base_url.trim()
              ? nous.portal_base_url.trim().replace(/\/+$/, '')
              : DEFAULT_NOUS_PORTAL_URL,
          client_id: typeof nous?.client_id === 'string' ? nous.client_id : DEFAULT_NOUS_CLIENT_ID,
          scope: typeof nous?.scope === 'string' ? nous.scope : DEFAULT_NOUS_SCOPE,
          expires_at_ms: parseIsoMs(nous?.expires_at),
          last_refresh: typeof nous?.obtained_at === 'string' ? nous.obtained_at : undefined,
          account: extractAccountInfoFromTokens(access),
        },
      };
    }
  }

  if (id === QWEN_OAUTH_PROVIDER_ID) {
    const qwenRaw = readJsonSafe(path.join(home, '.qwen', 'oauth_creds.json'));
    const access = typeof qwenRaw?.access_token === 'string' ? qwenRaw.access_token.trim() : '';
    if (access) {
      const expiryRaw = Number(qwenRaw?.expiry_date);
      return {
        source: 'qwen-cli',
        entry: {
          provider: id,
          access_token: access,
          refresh_token: typeof qwenRaw?.refresh_token === 'string' ? qwenRaw.refresh_token.trim() : undefined,
          base_url: DEFAULT_QWEN_BASE_URL,
          client_id: QWEN_OAUTH_CLIENT_ID,
          expires_at_ms: Number.isFinite(expiryRaw) && expiryRaw > 0 ? expiryRaw : undefined,
        },
      };
    }
  }

  return { entry: null, source: 'none' };
}

/** 原子保存某个 Plan OAuth 提供方凭据至 `plan_oauth.json`。 */
export function savePlanOAuthEntry(dataDir: string, entry: PlanOAuthStoredEntry): void {
  const id = entry.provider.trim().toLowerCase();
  const store = readStoreFile(dataDir);
  store.providers[id] = {
    ...entry,
    provider: id,
    base_url: (entry.base_url || getDefaultBaseUrl(id)).replace(/\/+$/, ''),
    last_refresh: entry.last_refresh || new Date().toISOString(),
    account: entry.account || extractAccountInfoFromTokens(entry.access_token, entry.id_token),
  };
  saveStoreFile(dataDir, store);
}

/** 退出某个 Plan OAuth 登录并清理本地令牌。 */
export function logoutPlanOAuth(dataDir: string, providerId: string): void {
  const id = (providerId || '').trim().toLowerCase();
  for (const session of activeSessions.values()) {
    if (session.dataDir === dataDir && session.providerId === id) {
      cancelPlanOAuthSession(session.sessionId);
    }
  }
  const store = readStoreFile(dataDir);
  if (store.providers[id]) {
    delete store.providers[id];
    saveStoreFile(dataDir, store);
  }
}

/** 快速判断是否存在可用 Plan OAuth 凭据（不发网络请求）。 */
export function hasPlanOAuthCredentials(dataDir: string, providerId: string): boolean {
  return readPlanOAuthEntry(dataDir, providerId).entry !== null;
}

/** 获取面向渲染层的脱敏登录状态。 */
export function getPlanOAuthPublicStatus(dataDir: string, providerId: string): PlanOAuthPublicStatus {
  const id = (providerId || '').trim().toLowerCase();
  const { entry, source } = readPlanOAuthEntry(dataDir, id);
  const note =
    id === QWEN_OAUTH_PROVIDER_ID
      ? 'Qwen 官方已于 2026-04-15 停用新 OAuth 登录；本入口仅兼容自动刷新本机已有的 ~/.qwen/oauth_creds.json，新用户请选用 Alibaba Cloud (Coding Plan)。'
      : undefined;
  if (!entry) {
    return {
      providerId: id,
      authenticated: false,
      source: 'none',
      baseUrl: getDefaultBaseUrl(id),
      ...(note ? { note } : {}),
    };
  }
  const jwtExpSec = extractJwtExpSeconds(entry.access_token);
  const expiresAt = entry.expires_at_ms || (jwtExpSec ? Math.round(jwtExpSec * 1000) : undefined);
  const expired = expiresAt ? expiresAt <= Date.now() : false;
  const account = entry.account || extractAccountInfoFromTokens(entry.access_token, entry.id_token);
  return {
    providerId: id,
    authenticated: true,
    source,
    ...(account?.email ? { email: account.email } : {}),
    ...(account?.name ? { name: account.name } : {}),
    ...(account?.accountId ? { accountId: account.accountId } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    expired,
    ...(entry.last_refresh ? { lastRefresh: entry.last_refresh } : {}),
    baseUrl: entry.base_url || getDefaultBaseUrl(id),
    maskedToken: maskTokenPreview(entry.access_token),
    ...(note ? { note } : {}),
  };
}

/** 返回面向渲染层的简短展示文本。 */
export function formatPlanOAuthMaskedHint(dataDir: string, providerId: string): string {
  const st = getPlanOAuthPublicStatus(dataDir, providerId);
  if (!st.authenticated) return '';
  return st.email || st.name || st.maskedToken || '已登录 Plan';
}

function getRefreshSkewSec(providerId: string): number {
  if (providerId === MINIMAX_OAUTH_PROVIDER_ID || providerId === MINIMAX_OAUTH_CN_PROVIDER_ID) {
    return MINIMAX_REFRESH_SKEW_SEC;
  }
  if (providerId === QWEN_OAUTH_PROVIDER_ID) return QWEN_REFRESH_SKEW_SEC;
  if (providerId === NOUS_OAUTH_PROVIDER_ID) return NOUS_REFRESH_SKEW_SEC;
  return CODEX_REFRESH_SKEW_SEC;
}

export function isPlanOAuthEntryExpiring(entry: PlanOAuthStoredEntry, nowMs = Date.now()): boolean {
  const jwtExpSec = extractJwtExpSeconds(entry.access_token);
  const expiresAtMs = entry.expires_at_ms || (jwtExpSec ? jwtExpSec * 1000 : undefined);
  if (!expiresAtMs) return false;
  return expiresAtMs <= nowMs + getRefreshSkewSec(entry.provider) * 1000;
}

/** 获取某个 Plan OAuth 请求必需的额外请求头（例如 Codex `ChatGPT-Account-ID`）。 */
export function getPlanOAuthHeadersFor(providerId: string, accessToken: string): Record<string, string> {
  const id = (providerId || '').trim().toLowerCase();
  if (id === OPENAI_CODEX_PROVIDER_ID) {
    return extractCodexAccountHeaders(accessToken);
  }
  return {};
}

/** 通过 `resolveOutboundAgent` 发送 JSON / 表单 HTTPS 请求（完整支持 v2rayN 系统代理 / PAC）。 */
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
            reject(new Error(`Plan OAuth 响应体超过上限 (${url.hostname})`));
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

async function performRefresh(dataDir: string, entry: PlanOAuthStoredEntry): Promise<PlanOAuthStoredEntry> {
  const id = entry.provider;
  const refreshToken = entry.refresh_token?.trim();
  if (!refreshToken) {
    throw new Error(`${id} 缺少 refresh_token，请在设置页重新登录。`);
  }

  if (id === OPENAI_CODEX_PROVIDER_ID) {
    const res = await httpsRequestJson(CODEX_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CODEX_OAUTH_CLIENT_ID,
      }).toString(),
    });
    if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
      throw new Error(`OpenAI Codex 令牌刷新失败（HTTP ${res.status}），请重新登录。`);
    }
    const next: PlanOAuthStoredEntry = {
      ...entry,
      access_token: String(res.json.access_token).trim(),
      refresh_token: typeof res.json.refresh_token === 'string' ? res.json.refresh_token.trim() : refreshToken,
      id_token: typeof res.json.id_token === 'string' ? res.json.id_token : entry.id_token,
      last_refresh: new Date().toISOString(),
    };
    const jwtExp = extractJwtExpSeconds(next.access_token);
    if (jwtExp) next.expires_at_ms = Math.round(jwtExp * 1000);
    savePlanOAuthEntry(dataDir, next);
    return next;
  }

  if (id === MINIMAX_OAUTH_PROVIDER_ID || id === MINIMAX_OAUTH_CN_PROVIDER_ID) {
    const portalBase =
      entry.portal_base_url ||
      (id === MINIMAX_OAUTH_CN_PROVIDER_ID ? MINIMAX_OAUTH_CN_BASE : MINIMAX_OAUTH_GLOBAL_BASE);
    const res = await httpsRequestJson(`${portalBase.replace(/\/+$/, '')}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: entry.client_id || MINIMAX_OAUTH_CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });
    if (res.status !== 200 || res.json?.status !== 'success' || !res.json?.access_token) {
      throw new Error(`MiniMax Coding Plan 令牌刷新失败（HTTP ${res.status}），请重新登录。`);
    }
    const next: PlanOAuthStoredEntry = {
      ...entry,
      access_token: String(res.json.access_token).trim(),
      refresh_token: typeof res.json.refresh_token === 'string' ? res.json.refresh_token.trim() : refreshToken,
      expires_at_ms: resolveMiniMaxExpiryMs(res.json.expired_in),
      last_refresh: new Date().toISOString(),
    };
    savePlanOAuthEntry(dataDir, next);
    return next;
  }

  if (id === NOUS_OAUTH_PROVIDER_ID) {
    const portalBase = (entry.portal_base_url || DEFAULT_NOUS_PORTAL_URL).replace(/\/+$/, '');
    const res = await httpsRequestJson(`${portalBase}/api/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: entry.client_id || DEFAULT_NOUS_CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });
    if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
      throw new Error(`Nous Portal 令牌刷新失败（HTTP ${res.status}），请重新登录。`);
    }
    const accessToken = String(res.json.access_token).trim();
    const expiresInSec = Number(res.json.expires_in);
    const jwtExp = extractJwtExpSeconds(accessToken);
    const next: PlanOAuthStoredEntry = {
      ...entry,
      access_token: accessToken,
      refresh_token: typeof res.json.refresh_token === 'string' ? res.json.refresh_token.trim() : refreshToken,
      base_url: res.json.inference_base_url ? validateNousInferenceUrl(res.json.inference_base_url) : entry.base_url,
      expires_at_ms:
        jwtExp ? Math.round(jwtExp * 1000) : Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : undefined,
      last_refresh: new Date().toISOString(),
    };
    savePlanOAuthEntry(dataDir, next);
    return next;
  }

  if (id === QWEN_OAUTH_PROVIDER_ID) {
    const res = await httpsRequestJson(QWEN_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: QWEN_OAUTH_CLIENT_ID,
      }).toString(),
    });
    if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
      throw new Error(
        `Qwen OAuth 刷新失败（HTTP ${res.status}）。官方已于 2026-04-15 停用 Qwen OAuth，建议改用 Alibaba Cloud (Coding Plan)。`,
      );
    }
    const expiresInSec = Number(res.json.expires_in) || 6 * 3600;
    const next: PlanOAuthStoredEntry = {
      ...entry,
      access_token: String(res.json.access_token).trim(),
      refresh_token: typeof res.json.refresh_token === 'string' ? res.json.refresh_token.trim() : refreshToken,
      expires_at_ms: Date.now() + expiresInSec * 1000,
      last_refresh: new Date().toISOString(),
    };
    savePlanOAuthEntry(dataDir, next);
    return next;
  }

  throw new Error(`不支持刷新 OAuth 提供方: ${id}`);
}

/**
 * 解析运行时可用的 Plan OAuth `access_token`（临近过期或 `forceRefresh` 时带单飞锁自动刷新）。
 */
export async function resolvePlanOAuthAccessToken(
  dataDir: string,
  providerId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<{ accessToken: string; baseUrl: string; headers: Record<string, string> }> {
  const id = (providerId || '').trim().toLowerCase();
  const { entry } = readPlanOAuthEntry(dataDir, id);
  if (!entry) {
    throw new Error(`尚未登录 ${id}。请在「设置 → 模型与用量 → 提供方与密钥」中选择对应节点完成一键登录。`);
  }

  const needRefresh = Boolean(options.forceRefresh) || isPlanOAuthEntryExpiring(entry);
  if (!needRefresh) {
    return {
      accessToken: entry.access_token,
      baseUrl: entry.base_url || getDefaultBaseUrl(id),
      headers: getPlanOAuthHeadersFor(id, entry.access_token),
    };
  }

  const lockKey = `${path.resolve(dataDir)}::${id}`;
  let pending = inflightRefreshes.get(lockKey);
  if (!pending) {
    pending = performRefresh(dataDir, entry).finally(() => {
      if (inflightRefreshes.get(lockKey) === pending) {
        inflightRefreshes.delete(lockKey);
      }
    });
    inflightRefreshes.set(lockKey, pending);
  }
  const refreshed = await pending;
  return {
    accessToken: refreshed.access_token,
    baseUrl: refreshed.base_url || getDefaultBaseUrl(id),
    headers: getPlanOAuthHeadersFor(id, refreshed.access_token),
  };
}

function toPublicSession(s: InternalPlanOAuthSession): PlanOAuthSessionPublic {
  return {
    sessionId: s.sessionId,
    providerId: s.providerId,
    flow: s.flow,
    status: s.status,
    ...(s.userCode ? { userCode: s.userCode } : {}),
    verificationUri: s.verificationUri,
    verificationUriComplete: s.verificationUriComplete,
    expiresAt: s.expiresAt,
    intervalSec: s.intervalSec,
    ...(s.error ? { error: s.error } : {}),
    ...(s.accountStatus ? { accountStatus: s.accountStatus } : {}),
  };
}

function cancelExistingSessions(dataDir: string, providerId: string): void {
  for (const prev of activeSessions.values()) {
    if (prev.dataDir === dataDir && prev.providerId === providerId && prev.status === 'pending') {
      cancelPlanOAuthSession(prev.sessionId);
    }
  }
}

async function startCodexDeviceLogin(dataDir: string): Promise<PlanOAuthSessionPublic> {
  const res = await httpsRequestJson(`${CODEX_OAUTH_ISSUER}/api/accounts/deviceauth/usercode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: CODEX_OAUTH_CLIENT_ID }),
  });
  if (res.status !== 200 || !res.json) {
    throw new Error(`发起 ChatGPT / Codex 登录失败（HTTP ${res.status}）：${res.body.slice(0, 160)}`);
  }
  const deviceAuthId = typeof res.json.device_auth_id === 'string' ? res.json.device_auth_id.trim() : '';
  const userCode = typeof res.json.user_code === 'string' ? res.json.user_code.trim() : '';
  const intervalSec = Math.max(3, Number(res.json.interval) || 5);
  if (!deviceAuthId || !userCode) {
    throw new Error('OpenAI Device Code 响应缺少必要字段，请检查网络或代理设置后重试。');
  }
  const verificationUri = `${CODEX_OAUTH_ISSUER}/codex/device`;
  const session: InternalPlanOAuthSession = {
    sessionId: crypto.randomUUID(),
    dataDir,
    providerId: OPENAI_CODEX_PROVIDER_ID,
    flow: 'device_code',
    status: 'pending',
    userCode,
    verificationUri,
    verificationUriComplete: verificationUri,
    expiresAt: Date.now() + DEVICE_LOGIN_TIMEOUT_MS,
    intervalSec,
    cancelled: false,
  };
  activeSessions.set(session.sessionId, session);

  const pollOnce = async () => {
    if (session.cancelled || session.status !== 'pending') return;
    if (Date.now() >= session.expiresAt) {
      session.status = 'error';
      session.error = '授权已超时，请重新发起 ChatGPT / Codex 登录。';
      return;
    }
    try {
      const pollRes = await httpsRequestJson(`${CODEX_OAUTH_ISSUER}/api/accounts/deviceauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
      });
      if (session.cancelled || session.status !== 'pending') return;
      if (pollRes.status === 200 && pollRes.json) {
        const authCode = typeof pollRes.json.authorization_code === 'string' ? pollRes.json.authorization_code.trim() : '';
        const codeVerifier = typeof pollRes.json.code_verifier === 'string' ? pollRes.json.code_verifier.trim() : '';
        if (!authCode || !codeVerifier) {
          session.status = 'error';
          session.error = 'OpenAI 授权响应缺少 authorization_code 或 code_verifier。';
          return;
        }
        const tokenRes = await httpsRequestJson(CODEX_OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: authCode,
            redirect_uri: `${CODEX_OAUTH_ISSUER}/deviceauth/callback`,
            client_id: CODEX_OAUTH_CLIENT_ID,
            code_verifier: codeVerifier,
          }).toString(),
        });
        if (tokenRes.status !== 200 || !tokenRes.json?.access_token) {
          session.status = 'error';
          session.error = `Codex 令牌兑换失败（HTTP ${tokenRes.status}）。`;
          return;
        }
        const accessToken = String(tokenRes.json.access_token).trim();
        const refreshToken = typeof tokenRes.json.refresh_token === 'string' ? tokenRes.json.refresh_token.trim() : undefined;
        const jwtExp = extractJwtExpSeconds(accessToken);
        savePlanOAuthEntry(dataDir, {
          provider: OPENAI_CODEX_PROVIDER_ID,
          access_token: accessToken,
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
          ...(typeof tokenRes.json.id_token === 'string' ? { id_token: tokenRes.json.id_token } : {}),
          base_url: DEFAULT_CODEX_BASE_URL,
          client_id: CODEX_OAUTH_CLIENT_ID,
          ...(jwtExp ? { expires_at_ms: Math.round(jwtExp * 1000) } : {}),
          last_refresh: new Date().toISOString(),
        });
        session.status = 'success';
        session.accountStatus = getPlanOAuthPublicStatus(dataDir, OPENAI_CODEX_PROVIDER_ID);
        return;
      }
      if (pollRes.status === 403 || pollRes.status === 404) {
        session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
        return;
      }
      session.status = 'error';
      session.error = `OpenAI 授权轮询失败（HTTP ${pollRes.status}）。`;
    } catch {
      if (!session.cancelled && session.status === 'pending' && Date.now() < session.expiresAt) {
        session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
      }
    }
  };
  session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
  return toPublicSession(session);
}

async function startMiniMaxDeviceLogin(
  dataDir: string,
  providerId: typeof MINIMAX_OAUTH_PROVIDER_ID | typeof MINIMAX_OAUTH_CN_PROVIDER_ID,
): Promise<PlanOAuthSessionPublic> {
  const isCn = providerId === MINIMAX_OAUTH_CN_PROVIDER_ID;
  const portalBase = isCn ? MINIMAX_OAUTH_CN_BASE : MINIMAX_OAUTH_GLOBAL_BASE;
  const inferenceBase = isCn ? MINIMAX_OAUTH_CN_INFERENCE : MINIMAX_OAUTH_GLOBAL_INFERENCE;
  const { verifier, challenge, state } = generatePkcePair();

  const res = await httpsRequestJson(`${portalBase}/oauth/code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-request-id': crypto.randomUUID(),
    },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: MINIMAX_OAUTH_CLIENT_ID,
      scope: MINIMAX_OAUTH_SCOPE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    }).toString(),
  });
  if (res.status !== 200 || !res.json) {
    throw new Error(`发起 MiniMax Coding Plan 登录失败（HTTP ${res.status}）：${res.body.slice(0, 160)}`);
  }
  const userCode = typeof res.json.user_code === 'string' ? res.json.user_code.trim() : '';
  const verificationUri = typeof res.json.verification_uri === 'string' ? res.json.verification_uri.trim() : '';
  if (!userCode || !verificationUri) {
    throw new Error('MiniMax OAuth 响应缺少 user_code 或 verification_uri。');
  }
  if (res.json.state !== state) {
    throw new Error('MiniMax OAuth state 校验失败，请重试。');
  }
  const expiresAt = resolveMiniMaxExpiryMs(res.json.expired_in) || Date.now() + 10 * 60 * 1000;
  const intervalRaw = Number(res.json.interval);
  const intervalSec = Math.max(2, Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.round(intervalRaw / 1000) : 2);

  const session: InternalPlanOAuthSession = {
    sessionId: crypto.randomUUID(),
    dataDir,
    providerId,
    flow: 'device_code',
    status: 'pending',
    userCode,
    verificationUri,
    verificationUriComplete: verificationUri,
    expiresAt,
    intervalSec,
    cancelled: false,
  };
  activeSessions.set(session.sessionId, session);

  const pollOnce = async () => {
    if (session.cancelled || session.status !== 'pending') return;
    if (Date.now() >= session.expiresAt) {
      session.status = 'error';
      session.error = 'MiniMax 授权已超时，请重新发起登录。';
      return;
    }
    try {
      const pollRes = await httpsRequestJson(`${portalBase}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: MINIMAX_OAUTH_GRANT_TYPE,
          client_id: MINIMAX_OAUTH_CLIENT_ID,
          user_code: userCode,
          code_verifier: verifier,
        }).toString(),
      });
      if (session.cancelled || session.status !== 'pending') return;
      if (pollRes.status !== 200) {
        const baseResp = pollRes.json?.base_resp as Record<string, unknown> | undefined;
        session.status = 'error';
        session.error = `MiniMax 授权失败：${String(baseResp?.status_msg || pollRes.status)}`;
        return;
      }
      const status = pollRes.json?.status;
      if (status === 'error') {
        session.status = 'error';
        session.error = 'MiniMax 返回授权错误，请重试。';
        return;
      }
      if (status === 'success') {
        const accessToken = typeof pollRes.json?.access_token === 'string' ? pollRes.json.access_token.trim() : '';
        const refreshToken = typeof pollRes.json?.refresh_token === 'string' ? pollRes.json.refresh_token.trim() : '';
        if (!accessToken || !refreshToken) {
          session.status = 'error';
          session.error = 'MiniMax 授权成功但未返回完整令牌。';
          return;
        }
        savePlanOAuthEntry(dataDir, {
          provider: providerId,
          access_token: accessToken,
          refresh_token: refreshToken,
          base_url: inferenceBase,
          portal_base_url: portalBase,
          client_id: MINIMAX_OAUTH_CLIENT_ID,
          scope: MINIMAX_OAUTH_SCOPE,
          expires_at_ms: resolveMiniMaxExpiryMs(pollRes.json?.expired_in),
          last_refresh: new Date().toISOString(),
        });
        session.status = 'success';
        session.accountStatus = getPlanOAuthPublicStatus(dataDir, providerId);
        return;
      }
      session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
    } catch {
      if (!session.cancelled && session.status === 'pending' && Date.now() < session.expiresAt) {
        session.timer = setTimeout(() => void pollOnce(), Math.max(2, session.intervalSec) * 1000);
      }
    }
  };
  session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
  return toPublicSession(session);
}

async function startNousDeviceLogin(dataDir: string): Promise<PlanOAuthSessionPublic> {
  const res = await httpsRequestJson(`${DEFAULT_NOUS_PORTAL_URL}/api/oauth/device/code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: DEFAULT_NOUS_CLIENT_ID,
      scope: DEFAULT_NOUS_SCOPE,
    }).toString(),
  });
  if (res.status < 200 || res.status >= 300 || !res.json) {
    throw new Error(`发起 Nous Portal 登录失败（HTTP ${res.status}）：${res.body.slice(0, 160)}`);
  }
  const deviceCode = typeof res.json.device_code === 'string' ? res.json.device_code.trim() : '';
  const userCode = typeof res.json.user_code === 'string' ? res.json.user_code.trim() : '';
  const verificationUri = typeof res.json.verification_uri === 'string' ? res.json.verification_uri.trim() : '';
  const verificationUriComplete =
    (typeof res.json.verification_uri_complete === 'string' && res.json.verification_uri_complete.trim()) ||
    verificationUri;
  const expiresIn = Number(res.json.expires_in) || 600;
  const intervalSec = Math.max(2, Math.min(Number(res.json.interval) || 5, 5));
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('Nous Portal Device Code 响应缺少必要字段。');
  }

  const session: InternalPlanOAuthSession = {
    sessionId: crypto.randomUUID(),
    dataDir,
    providerId: NOUS_OAUTH_PROVIDER_ID,
    flow: 'device_code',
    status: 'pending',
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresAt: Date.now() + expiresIn * 1000,
    intervalSec,
    cancelled: false,
  };
  activeSessions.set(session.sessionId, session);

  const pollOnce = async () => {
    if (session.cancelled || session.status !== 'pending') return;
    if (Date.now() >= session.expiresAt) {
      session.status = 'error';
      session.error = 'Nous Portal 授权超时，请重新发起登录。';
      return;
    }
    try {
      const pollRes = await httpsRequestJson(`${DEFAULT_NOUS_PORTAL_URL}/api/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: NOUS_DEVICE_GRANT_TYPE,
          client_id: DEFAULT_NOUS_CLIENT_ID,
          device_code: deviceCode,
        }).toString(),
      });
      if (session.cancelled || session.status !== 'pending') return;
      if (pollRes.status >= 200 && pollRes.status < 300 && pollRes.json?.access_token) {
        const accessToken = String(pollRes.json.access_token).trim();
        const refreshToken = typeof pollRes.json.refresh_token === 'string' ? pollRes.json.refresh_token.trim() : undefined;
        const expiresInSec = Number(pollRes.json.expires_in);
        const jwtExp = extractJwtExpSeconds(accessToken);
        savePlanOAuthEntry(dataDir, {
          provider: NOUS_OAUTH_PROVIDER_ID,
          access_token: accessToken,
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
          base_url: validateNousInferenceUrl(pollRes.json.inference_base_url),
          portal_base_url: DEFAULT_NOUS_PORTAL_URL,
          client_id: DEFAULT_NOUS_CLIENT_ID,
          scope: typeof pollRes.json.scope === 'string' ? pollRes.json.scope : DEFAULT_NOUS_SCOPE,
          expires_at_ms:
            jwtExp ? Math.round(jwtExp * 1000) : Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : undefined,
          last_refresh: new Date().toISOString(),
        });
        session.status = 'success';
        session.accountStatus = getPlanOAuthPublicStatus(dataDir, NOUS_OAUTH_PROVIDER_ID);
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
      session.status = 'error';
      session.error =
        oauthErr === 'access_denied'
          ? '你已拒绝本次 Nous Portal 授权请求。'
          : `Nous Portal 授权失败：${oauthErr || `HTTP ${pollRes.status}`}`;
    } catch {
      if (!session.cancelled && session.status === 'pending' && Date.now() < session.expiresAt) {
        session.timer = setTimeout(() => void pollOnce(), Math.max(3, session.intervalSec) * 1000);
      }
    }
  };
  session.timer = setTimeout(() => void pollOnce(), session.intervalSec * 1000);
  return toPublicSession(session);
}

/**
 * 启动 OpenRouter OAuth PKCE 登录：
 * 在 `127.0.0.1` 随机端口监听 `/callback/<nonce>`，授权完成后自动换取原生 API Key 写入 `.env`。
 */
async function startOpenRouterPkceLogin(dataDir: string): Promise<PlanOAuthSessionPublic> {
  const { verifier, challenge } = generatePkcePair();
  const nonce = crypto.randomBytes(16).toString('base64url');
  const callbackPath = `/callback/${nonce}`;

  const server = http.createServer();
  const session: InternalPlanOAuthSession = {
    sessionId: crypto.randomUUID(),
    dataDir,
    providerId: OPENROUTER_PROVIDER_ID,
    flow: 'pkce_browser',
    status: 'pending',
    verificationUri: OPENROUTER_AUTH_URL,
    verificationUriComplete: OPENROUTER_AUTH_URL,
    expiresAt: Date.now() + OPENROUTER_CALLBACK_TIMEOUT_MS,
    intervalSec: 1,
    cancelled: false,
    server,
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('无法绑定本地回调端口以发起 OpenRouter OAuth 登录。');
  }

  const redirectUri = `http://127.0.0.1:${addr.port}${callbackPath}`;
  const authUrl = `${OPENROUTER_AUTH_URL}?${new URLSearchParams({
    callback_url: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()}`;
  session.verificationUriComplete = authUrl;
  activeSessions.set(session.sessionId, session);

  const closeServer = () => {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    session.server = undefined;
  };

  session.timer = setTimeout(() => {
    if (session.status === 'pending') {
      session.status = 'error';
      session.error = 'OpenRouter 授权回调超时，请重新发起登录。';
      closeServer();
    }
  }, OPENROUTER_CALLBACK_TIMEOUT_MS);
  session.timer.unref?.();

  server.on('request', (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${addr.port}`);
    if (reqUrl.pathname !== callbackPath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const errParam = reqUrl.searchParams.get('error');
    const code = (reqUrl.searchParams.get('code') || '').trim();
    if (errParam || !code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h3>OpenRouter 授权失败或未返回授权码，请关闭此页面重试。</h3>');
      session.status = 'error';
      session.error = `OpenRouter 授权失败：${errParam || '缺少 code'}`;
      if (session.timer) clearTimeout(session.timer);
      closeServer();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h3>OpenRouter 授权成功！可以关闭此页面并返回 Antigravity。</h3>');
    if (session.timer) clearTimeout(session.timer);
    closeServer();

    void (async () => {
      try {
        const exchangeRes = await httpsRequestJson(OPENROUTER_AUTH_KEYS_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code,
            code_verifier: verifier,
            code_challenge_method: 'S256',
          }),
        });
        const mintedKey = typeof exchangeRes.json?.key === 'string' ? exchangeRes.json.key.trim() : '';
        if (exchangeRes.status < 200 || exchangeRes.status >= 300 || !mintedKey) {
          session.status = 'error';
          session.error = `OpenRouter 兑换 API Key 失败（HTTP ${exchangeRes.status}）。`;
          return;
        }
        // 延迟加载避免与 configWriter 循环依赖
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const { upsertDotEnvVars } = require('./configWriter') as typeof import('./configWriter');
        upsertDotEnvVars(dataDir, { OPENROUTER_API_KEY: mintedKey });
        session.status = 'success';
      } catch (err) {
        session.status = 'error';
        session.error = `OpenRouter 兑换 API Key 失败：${err instanceof Error ? err.message : String(err)}`;
      }
    })();
  });

  return toPublicSession(session);
}

/** 统一启动各大 AI Plan 的 OAuth 登录流程。 */
export async function startPlanOAuthLogin(dataDir: string, providerId: string): Promise<PlanOAuthSessionPublic> {
  const id = (providerId || '').trim().toLowerCase();
  cancelExistingSessions(dataDir, id);

  switch (id) {
    case OPENAI_CODEX_PROVIDER_ID:
      return startCodexDeviceLogin(dataDir);
    case MINIMAX_OAUTH_PROVIDER_ID:
      return startMiniMaxDeviceLogin(dataDir, MINIMAX_OAUTH_PROVIDER_ID);
    case MINIMAX_OAUTH_CN_PROVIDER_ID:
      return startMiniMaxDeviceLogin(dataDir, MINIMAX_OAUTH_CN_PROVIDER_ID);
    case NOUS_OAUTH_PROVIDER_ID:
      return startNousDeviceLogin(dataDir);
    case OPENROUTER_PROVIDER_ID:
      return startOpenRouterPkceLogin(dataDir);
    case QWEN_OAUTH_PROVIDER_ID:
      throw new Error(
        'Qwen 官方已于 2026-04-15 停用新的 OAuth 授权登录。请改用「Alibaba Cloud (Coding Plan)」并填写 API Key；已有本机 ~/.qwen/oauth_creds.json 的用户仍可直接使用。',
      );
    default:
      throw new Error(`暂不支持该提供方的 Plan OAuth 登录：${id}`);
  }
}

/** 查询登录会话进度。 */
export function getPlanOAuthSessionStatus(sessionId: string): PlanOAuthSessionPublic | null {
  const session = activeSessions.get(sessionId);
  return session ? toPublicSession(session) : null;
}

/** 取消登录会话并清理定时器/回调端口。 */
export function cancelPlanOAuthSession(sessionId: string): boolean {
  const session = activeSessions.get(sessionId);
  if (!session) return false;
  session.cancelled = true;
  if (session.timer) clearTimeout(session.timer);
  if (session.server) {
    try {
      session.server.close();
    } catch {
      /* ignore */
    }
    session.server = undefined;
  }
  if (session.status === 'pending') session.status = 'cancelled';
  return true;
}
