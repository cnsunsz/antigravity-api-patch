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
export declare const XAI_OAUTH_PROVIDER_ID = "xai-oauth";
export declare const XAI_OAUTH_ISSUER = "https://auth.x.ai";
export declare const XAI_OAUTH_DISCOVERY_URL = "https://auth.x.ai/.well-known/openid-configuration";
export declare const XAI_OAUTH_DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
export declare const XAI_OAUTH_TOKEN_URL = "https://auth.x.ai/oauth2/token";
export declare const XAI_OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export declare const XAI_OAUTH_SCOPE = "openid profile email offline_access grok-cli:access api:access";
export declare const XAI_OAUTH_DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export declare const XAI_GROK_PROXY_HOST = "cli-chat-proxy.grok.com";
export declare const DEFAULT_XAI_OAUTH_BASE_URL = "https://cli-chat-proxy.grok.com/v1";
export declare const DEFAULT_XAI_GROK_CLIENT_VERSION = "1.0.67";
/**
 * `cli-chat-proxy.grok.com` 必需的客户端请求头，缺失时上游将返回 HTTP 426。
 */
export declare const XAI_GROK_PROXY_REQUIRED_HEADERS: Readonly<Record<string, string>>;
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
/** 校验 OAuth 端点是否严格位于 `https://x.ai` 或 `https://*.x.ai`，防止 MITM 窃取令牌。 */
export declare function isAllowedXaiOAuthEndpoint(rawUrl: unknown): boolean;
/** 校验目标地址是否为精确的 `https://cli-chat-proxy.grok.com`（仅此时注入 Grok Build 请求头）。 */
export declare function isXaiGrokProxyUrl(rawUrl: unknown): boolean;
/** 若目标为 `cli-chat-proxy.grok.com`，返回必需的 Grok Build 代理请求头。 */
export declare function getXaiGrokProxyHeadersFor(baseUrl: string): Record<string, string>;
/** 解码 JWT payload 中的非敏感声明（`exp` / `email` / `name` / `sub`）。 */
export declare function decodeJwtClaims(token: unknown): Record<string, unknown>;
/** 提取 JWT `exp`（秒级时间戳）。 */
export declare function extractJwtExpSeconds(token: unknown): number | undefined;
/** 判断 xAI access_token 是否进入刷新窗口（短生命 JWT 提前 2 分钟，长生命 JWT 提前 1 小时）。 */
export declare function isXaiAccessTokenExpiring(accessToken: string, nowSec?: number, customSkewSec?: number): boolean;
/** 读取本机存储（优先 Antigravity 目录下的 `xai_oauth.json`，其次兼容 `~/.hermes/auth.json`）。 */
export declare function readXaiOAuthStoredState(dataDir: string): {
    state: XaiOAuthStoredState | null;
    source: 'antigravity-store' | 'hermes-auth-store' | 'none';
};
/** 原子写入 `xai_oauth.json`（权限 0o600）。 */
export declare function saveXaiOAuthState(dataDir: string, state: XaiOAuthStoredState): void;
/** 退出登录并清除本地 xAI 会员令牌。 */
export declare function logoutXaiOAuth(dataDir: string): void;
/** 获取面向渲染层的脱敏登录状态（绝不包含明文 access_token / refresh_token）。 */
export declare function getXaiOAuthPublicStatus(dataDir: string): XaiOAuthPublicStatus;
/** 判断是否存在可用的 xAI 会员登录凭据（纯本地快速探测，不发起网络请求）。 */
export declare function hasXaiOAuthCredentials(dataDir: string): boolean;
/**
 * 解析运行时可用的 xAI 会员 OAuth `access_token`（临近过期或 `forceRefresh` 时自动带单飞锁刷新）。
 */
export declare function resolveXaiOAuthAccessToken(dataDir: string, options?: {
    forceRefresh?: boolean;
}): Promise<{
    accessToken: string;
    baseUrl: string;
    headers: Record<string, string>;
}>;
/**
 * 启动 xAI 会员 Device Code 登录流程：
 * 返回一次性授权码与验证链接，并在后台按 RFC 8628 规范轮询授权结果。
 */
export declare function startXaiOAuthDeviceLogin(dataDir: string): Promise<XaiOAuthDeviceSessionPublic>;
/** 查询正在进行的 Device Code 登录会话状态。 */
export declare function getXaiOAuthDeviceLoginStatus(sessionId: string): XaiOAuthDeviceSessionPublic | null;
/** 取消正在进行的 Device Code 登录会话。 */
export declare function cancelXaiOAuthDeviceLogin(sessionId: string): boolean;
//# sourceMappingURL=xaiOAuth.d.ts.map