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
export declare const OPENAI_CODEX_PROVIDER_ID = "openai-codex";
export declare const MINIMAX_OAUTH_PROVIDER_ID = "minimax-oauth";
export declare const MINIMAX_OAUTH_CN_PROVIDER_ID = "minimax-oauth-cn";
export declare const NOUS_OAUTH_PROVIDER_ID = "nous";
export declare const OPENROUTER_PROVIDER_ID = "openrouter";
export declare const QWEN_OAUTH_PROVIDER_ID = "qwen-oauth";
export declare const PLAN_OAUTH_STORE_FILE = "plan_oauth.json";
export declare const CODEX_OAUTH_ISSUER = "https://auth.openai.com";
export declare const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export declare const CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
export declare const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
export declare const MINIMAX_OAUTH_CLIENT_ID = "78257093-7e40-4613-99e0-527b14b39113";
export declare const MINIMAX_OAUTH_SCOPE = "group_id profile model.completion";
export declare const MINIMAX_OAUTH_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:user_code";
export declare const MINIMAX_OAUTH_GLOBAL_BASE = "https://api.minimax.io";
export declare const MINIMAX_OAUTH_CN_BASE = "https://api.minimaxi.com";
export declare const MINIMAX_OAUTH_GLOBAL_INFERENCE = "https://api.minimax.io/anthropic";
export declare const MINIMAX_OAUTH_CN_INFERENCE = "https://api.minimaxi.com/anthropic";
export declare const DEFAULT_NOUS_PORTAL_URL = "https://portal.nousresearch.com";
export declare const DEFAULT_NOUS_INFERENCE_URL = "https://inference-api.nousresearch.com/v1";
export declare const DEFAULT_NOUS_WELCOME_URL = "https://welcome-api.nousresearch.com/v1";
export declare const DEFAULT_NOUS_CLIENT_ID = "hermes-cli";
export declare const DEFAULT_NOUS_SCOPE = "inference:invoke";
export declare const OPENROUTER_AUTH_URL = "https://openrouter.ai/auth";
export declare const OPENROUTER_AUTH_KEYS_URL = "https://openrouter.ai/api/v1/auth/keys";
export declare const QWEN_OAUTH_CLIENT_ID = "f0304373b74a44d2b584a3fb70ca9e56";
export declare const QWEN_OAUTH_TOKEN_URL = "https://chat.qwen.ai/api/v1/oauth2/token";
export declare const DEFAULT_QWEN_BASE_URL = "https://portal.qwen.ai/v1";
export declare const PLAN_OAUTH_PROVIDER_IDS: ReadonlySet<string>;
export type PlanOAuthProviderId = typeof OPENAI_CODEX_PROVIDER_ID | typeof MINIMAX_OAUTH_PROVIDER_ID | typeof MINIMAX_OAUTH_CN_PROVIDER_ID | typeof NOUS_OAUTH_PROVIDER_ID | typeof OPENROUTER_PROVIDER_ID | typeof QWEN_OAUTH_PROVIDER_ID;
export declare function isPlanOAuthProviderId(providerId: string): boolean;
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
/** 校验 Nous Portal 响应返回的 inference_base_url，防止 MITM 将 JWT 重定向至第三方域。 */
export declare function validateNousInferenceUrl(rawUrl: unknown): string;
/** 从 OpenAI Codex OAuth JWT 中提取 `ChatGPT-Account-ID` 与数据驻留区请求头。 */
export declare function extractCodexAccountHeaders(accessToken: string): Record<string, string>;
/** 解析 MiniMax `expired_in`（上游可能是毫秒级 Unix 时间戳或秒级 TTL）。 */
export declare function resolveMiniMaxExpiryMs(expiredIn: unknown, nowMs?: number): number | undefined;
/** 读取本机已存储的 Plan OAuth 凭据（兼容 `~/.hermes/auth.json`、`~/.codex/auth.json`、`~/.qwen/oauth_creds.json`）。 */
export declare function readPlanOAuthEntry(dataDir: string, providerId: string): {
    entry: PlanOAuthStoredEntry | null;
    source: PlanOAuthPublicStatus['source'];
};
/** 原子保存某个 Plan OAuth 提供方凭据至 `plan_oauth.json`。 */
export declare function savePlanOAuthEntry(dataDir: string, entry: PlanOAuthStoredEntry): void;
/** 退出某个 Plan OAuth 登录并清理本地令牌。 */
export declare function logoutPlanOAuth(dataDir: string, providerId: string): void;
/** 快速判断是否存在可用 Plan OAuth 凭据（不发网络请求）。 */
export declare function hasPlanOAuthCredentials(dataDir: string, providerId: string): boolean;
/** 获取面向渲染层的脱敏登录状态。 */
export declare function getPlanOAuthPublicStatus(dataDir: string, providerId: string): PlanOAuthPublicStatus;
/** 返回面向渲染层的简短展示文本。 */
export declare function formatPlanOAuthMaskedHint(dataDir: string, providerId: string): string;
export declare function isPlanOAuthEntryExpiring(entry: PlanOAuthStoredEntry, nowMs?: number): boolean;
/** 获取某个 Plan OAuth 请求必需的额外请求头（例如 Codex `ChatGPT-Account-ID`）。 */
export declare function getPlanOAuthHeadersFor(providerId: string, accessToken: string): Record<string, string>;
/**
 * 解析运行时可用的 Plan OAuth `access_token`（临近过期或 `forceRefresh` 时带单飞锁自动刷新）。
 */
export declare function resolvePlanOAuthAccessToken(dataDir: string, providerId: string, options?: {
    forceRefresh?: boolean;
}): Promise<{
    accessToken: string;
    baseUrl: string;
    headers: Record<string, string>;
}>;
/** 统一启动各大 AI Plan 的 OAuth 登录流程。 */
export declare function startPlanOAuthLogin(dataDir: string, providerId: string): Promise<PlanOAuthSessionPublic>;
/** 查询登录会话进度。 */
export declare function getPlanOAuthSessionStatus(sessionId: string): PlanOAuthSessionPublic | null;
/** 取消登录会话并清理定时器/回调端口。 */
export declare function cancelPlanOAuthSession(sessionId: string): boolean;
//# sourceMappingURL=planOAuth.d.ts.map