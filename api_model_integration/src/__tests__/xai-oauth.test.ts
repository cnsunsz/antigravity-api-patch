import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_XAI_OAUTH_BASE_URL,
  getXaiGrokProxyHeadersFor,
  getXaiOAuthPublicStatus,
  isAllowedXaiOAuthEndpoint,
  isXaiAccessTokenExpiring,
  isXaiGrokProxyUrl,
  logoutXaiOAuth,
  readXaiOAuthStoredState,
  saveXaiOAuthState,
  XAI_GROK_PROXY_REQUIRED_HEADERS,
  XAI_OAUTH_PROVIDER_ID,
} from '../hermes/xaiOAuth';
import { listProviderStates, resolveProviderSecretForDiscovery } from '../hermes/configWriter';
import { invalidateHermesModelsCache, loadHermesModels } from '../hermes/configLoader';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-xai-oauth-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

afterEach(() => {
  invalidateHermesModelsCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('xAI 会员 OAuth 安全校验与令牌管理', () => {
  it('严格校验 OAuth 端点与 cli-chat-proxy.grok.com 代理地址', () => {
    expect(isAllowedXaiOAuthEndpoint('https://auth.x.ai/oauth2/token')).toBe(true);
    expect(isAllowedXaiOAuthEndpoint('https://x.ai/oauth2/token')).toBe(true);
    expect(isAllowedXaiOAuthEndpoint('http://auth.x.ai/oauth2/token')).toBe(false);
    expect(isAllowedXaiOAuthEndpoint('https://evil.example.com/oauth2/token')).toBe(false);
    expect(isAllowedXaiOAuthEndpoint('https://user:pass@auth.x.ai/oauth2/token')).toBe(false);
    expect(isAllowedXaiOAuthEndpoint('https://evil\\@auth.x.ai/oauth2/token')).toBe(false);

    expect(isXaiGrokProxyUrl('https://cli-chat-proxy.grok.com/v1')).toBe(true);
    expect(isXaiGrokProxyUrl('https://cli-chat-proxy.grok.com:443/v1')).toBe(true);
    expect(isXaiGrokProxyUrl('https://cli-chat-proxy.grok.com:8443/v1')).toBe(false);
    expect(isXaiGrokProxyUrl('https://api.x.ai/v1')).toBe(false);

    expect(getXaiGrokProxyHeadersFor(DEFAULT_XAI_OAUTH_BASE_URL)).toEqual(XAI_GROK_PROXY_REQUIRED_HEADERS);
    expect(getXaiGrokProxyHeadersFor('https://api.x.ai/v1')).toEqual({});
  });

  it('按 JWT 剩余有效期动态判断刷新窗口', () => {
    const now = 1_700_000_000;
    // 15 分钟短令牌（剩余 10 分钟）：提前 2 分钟刷新，此时不需要刷新
    const shortValid = makeFakeJwt({ exp: now + 600 });
    expect(isXaiAccessTokenExpiring(shortValid, now)).toBe(false);
    // 短令牌剩余 90 秒：进入 120s 刷新窗口
    const shortExpiring = makeFakeJwt({ exp: now + 90 });
    expect(isXaiAccessTokenExpiring(shortExpiring, now)).toBe(true);
    // 6 小时令牌剩余 40 分钟：因 <=45min 使用 120s 窗口，暂不频繁刷新
    const longFar = makeFakeJwt({ exp: now + 5 * 3600 });
    expect(isXaiAccessTokenExpiring(longFar, now)).toBe(false);
    // 6 小时令牌剩余 50 分钟（>45min 但 <=60min）：提前 1 小时刷新
    const longSkew = makeFakeJwt({ exp: now + 50 * 60 });
    expect(isXaiAccessTokenExpiring(longSkew, now)).toBe(true);
  });

  it('原子持久化 OAuth 令牌、输出脱敏状态，并与提供方列表和模型加载联动', () => {
    const dir = makeTempDir();
    expect(getXaiOAuthPublicStatus(dir).authenticated).toBe(false);

    const access = makeFakeJwt({
      sub: 'user-123',
      email: 'supergrok@example.com',
      name: 'SuperGrok User',
      exp: Math.floor(Date.now() / 1000) + 7200,
    });
    saveXaiOAuthState(dir, {
      version: 1,
      auth_mode: 'oauth_device_code',
      tokens: { access_token: access, refresh_token: 'rt_secret_value_123' },
    });

    const stored = readXaiOAuthStoredState(dir);
    expect(stored.source).toBe('antigravity-store');
    expect(stored.state?.tokens.access_token).toBe(access);

    const pub = getXaiOAuthPublicStatus(dir);
    expect(pub.authenticated).toBe(true);
    expect(pub.email).toBe('supergrok@example.com');
    expect(pub.name).toBe('SuperGrok User');
    expect(JSON.stringify(pub)).not.toContain('rt_secret_value_123');
    expect(JSON.stringify(pub)).not.toContain(access);

    const providers = listProviderStates(dir);
    const xaiProvider = providers.find((p) => p.providerId === XAI_OAUTH_PROVIDER_ID);
    expect(xaiProvider).toBeDefined();
    expect(xaiProvider?.hasApiKey).toBe(true);
    expect(xaiProvider?.maskedKey).toBe('supergrok@example.com');

    const discoverySecret = resolveProviderSecretForDiscovery(dir, XAI_OAUTH_PROVIDER_ID, false);
    expect(discoverySecret.apiKey).toBe(access);
    expect(discoverySecret.baseUrl).toBe(DEFAULT_XAI_OAUTH_BASE_URL);
    expect(discoverySecret.headers?.['X-XAI-Token-Auth']).toBe('xai-grok-cli');

    fs.writeFileSync(
      path.join(dir, 'hermes_models.yaml'),
      'providers:\n  xai-oauth:\n    models:\n      grok-4:\n        thinking_levels: [low, high]\n',
      'utf8',
    );
    const snapshot = loadHermesModels(dir);
    expect(snapshot.models.length).toBe(2);
    expect(snapshot.models[0].provider).toBe(XAI_OAUTH_PROVIDER_ID);
    expect(snapshot.models[0].apiKey).toBe(access);
    expect(snapshot.models[0].apiUrl).toBe(DEFAULT_XAI_OAUTH_BASE_URL);

    logoutXaiOAuth(dir);
    expect(getXaiOAuthPublicStatus(dir).authenticated).toBe(false);
  });
});
