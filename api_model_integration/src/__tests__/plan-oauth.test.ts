import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractCodexAccountHeaders,
  formatPlanOAuthMaskedHint,
  getPlanOAuthPublicStatus,
  isPlanOAuthProviderId,
  logoutPlanOAuth,
  MINIMAX_OAUTH_CN_INFERENCE,
  MINIMAX_OAUTH_CN_PROVIDER_ID,
  MINIMAX_OAUTH_GLOBAL_INFERENCE,
  MINIMAX_OAUTH_PROVIDER_ID,
  NOUS_OAUTH_PROVIDER_ID,
  OPENAI_CODEX_PROVIDER_ID,
  readPlanOAuthEntry,
  resolveMiniMaxExpiryMs,
  savePlanOAuthEntry,
  validateNousInferenceUrl,
  DEFAULT_CODEX_BASE_URL,
  DEFAULT_NOUS_INFERENCE_URL,
} from '../hermes/planOAuth';
import { loadHermesModels } from '../hermes/configLoader';
import { listProviderStates, resolveProviderSecretForDiscovery } from '../hermes/configWriter';
import { formatNativeModelDisplayName } from '../hermes/providerRegistry';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plan-oauth-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('multi-provider Plan OAuth helpers', () => {
  it('identifies supported Plan OAuth provider IDs', () => {
    expect(isPlanOAuthProviderId(OPENAI_CODEX_PROVIDER_ID)).toBe(true);
    expect(isPlanOAuthProviderId(MINIMAX_OAUTH_PROVIDER_ID)).toBe(true);
    expect(isPlanOAuthProviderId(MINIMAX_OAUTH_CN_PROVIDER_ID)).toBe(true);
    expect(isPlanOAuthProviderId(NOUS_OAUTH_PROVIDER_ID)).toBe(true);
    expect(isPlanOAuthProviderId('qwen-oauth')).toBe(true);
    expect(isPlanOAuthProviderId('openai-api')).toBe(false);
    expect(isPlanOAuthProviderId('xai-oauth')).toBe(false);
  });

  it('extracts Codex ChatGPT-Account-ID and residency headers from JWT', () => {
    const jwt = makeFakeJwt({
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'dev@example.com',
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct_123456',
        chatgpt_data_residency: 'us',
      },
    });
    expect(extractCodexAccountHeaders(jwt)).toEqual({
      'ChatGPT-Account-ID': 'acct_123456',
      'x-openai-internal-codex-residency': 'us',
    });
    expect(extractCodexAccountHeaders('opaque-token')).toEqual({});
  });

  it('validates Nous inference host allowlist strictly', () => {
    expect(validateNousInferenceUrl('https://inference-api.nousresearch.com/v1/')).toBe(
      'https://inference-api.nousresearch.com/v1',
    );
    expect(validateNousInferenceUrl('https://welcome-api.nousresearch.com/v1')).toBe(
      'https://welcome-api.nousresearch.com/v1',
    );
    expect(validateNousInferenceUrl('https://evil.example.com/v1')).toBe(DEFAULT_NOUS_INFERENCE_URL);
    expect(validateNousInferenceUrl('http://inference-api.nousresearch.com/v1')).toBe(
      DEFAULT_NOUS_INFERENCE_URL,
    );
    expect(validateNousInferenceUrl('https://user:pass@inference-api.nousresearch.com/v1')).toBe(
      DEFAULT_NOUS_INFERENCE_URL,
    );
  });

  it('resolves MiniMax expired_in for both unix-ms timestamps and TTL seconds', () => {
    const now = 1_760_000_000_000;
    expect(resolveMiniMaxExpiryMs(now + 900_000, now)).toBe(now + 900_000);
    expect(resolveMiniMaxExpiryMs(900, now)).toBe(now + 900_000);
    expect(resolveMiniMaxExpiryMs(0, now)).toBeUndefined();
  });

  it('persists, redacts, loads into config, and logs out Plan OAuth entries', () => {
    const dir = makeTempDir();
    const codexJwt = makeFakeJwt({
      exp: Math.floor(Date.now() / 1000) + 7200,
      email: 'plus@openai.test',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_codex_1' },
    });

    expect(getPlanOAuthPublicStatus(dir, OPENAI_CODEX_PROVIDER_ID).authenticated).toBe(false);

    savePlanOAuthEntry(dir, {
      provider: OPENAI_CODEX_PROVIDER_ID,
      access_token: codexJwt,
      refresh_token: 'rt_codex_secret',
      base_url: DEFAULT_CODEX_BASE_URL,
    });
    savePlanOAuthEntry(dir, {
      provider: MINIMAX_OAUTH_PROVIDER_ID,
      access_token: 'mm-global-access-token',
      refresh_token: 'mm-global-refresh-token',
      base_url: MINIMAX_OAUTH_GLOBAL_INFERENCE,
      expires_at_ms: Date.now() + 900_000,
    });
    savePlanOAuthEntry(dir, {
      provider: MINIMAX_OAUTH_CN_PROVIDER_ID,
      access_token: 'mm-cn-access-token',
      refresh_token: 'mm-cn-refresh-token',
      base_url: MINIMAX_OAUTH_CN_INFERENCE,
      expires_at_ms: Date.now() + 900_000,
    });

    const stored = readPlanOAuthEntry(dir, OPENAI_CODEX_PROVIDER_ID);
    expect(stored.source).toBe('antigravity-store');
    expect(stored.entry?.access_token).toBe(codexJwt);

    const status = getPlanOAuthPublicStatus(dir, OPENAI_CODEX_PROVIDER_ID);
    expect(status.authenticated).toBe(true);
    expect(status.email).toBe('plus@openai.test');
    expect(status.accountId).toBe('acct_codex_1');
    expect(formatPlanOAuthMaskedHint(dir, OPENAI_CODEX_PROVIDER_ID)).toBe('plus@openai.test');

    const providers = listProviderStates(dir);
    const codexState = providers.find((p) => p.providerId === OPENAI_CODEX_PROVIDER_ID);
    expect(codexState?.hasApiKey).toBe(true);
    expect(codexState?.maskedKey).toBe('plus@openai.test');

    const discovery = resolveProviderSecretForDiscovery(dir, OPENAI_CODEX_PROVIDER_ID, false);
    expect(discovery.apiKey).toBe(codexJwt);
    expect(discovery.baseUrl).toBe(DEFAULT_CODEX_BASE_URL);
    expect(discovery.headers?.['ChatGPT-Account-ID']).toBe('acct_codex_1');

    fs.writeFileSync(
      path.join(dir, 'hermes_models.yaml'),
      [
        'providers:',
        '  openai-codex:',
        '    models:',
        '      gpt-5.2-codex:',
        '        thinking_levels: [high]',
      ].join('\n'),
      'utf8',
    );
    const snapshot = loadHermesModels(dir);
    expect(snapshot.models).toHaveLength(1);
    expect(snapshot.models[0].provider).toBe(OPENAI_CODEX_PROVIDER_ID);
    expect(snapshot.models[0].apiFormat).toBe('responses');
    expect(snapshot.models[0].apiKey).toBe(codexJwt);

    logoutPlanOAuth(dir, OPENAI_CODEX_PROVIDER_ID);
    expect(getPlanOAuthPublicStatus(dir, OPENAI_CODEX_PROVIDER_ID).authenticated).toBe(false);
  });

  it('formats custom model display names into clean Antigravity native Title Case', () => {
    expect(formatNativeModelDisplayName('grok-4.7 (xAI会员) High')).toBe('Grok 4.7 High');
    expect(formatNativeModelDisplayName('grok-4 (xAI会员) (High)')).toBe('Grok 4 High');
    expect(formatNativeModelDisplayName('mimo-v2.6-pro (MiMo) High')).toBe('MiMo V2.6 Pro High');
    expect(formatNativeModelDisplayName('deepseek-v4 (DS) (Medium)')).toBe('DeepSeek V4 Medium');
    expect(formatNativeModelDisplayName('gpt-5.2-codex (Codex) High')).toBe('GPT-5.2 Codex High');
    expect(formatNativeModelDisplayName('z-ai/glm-5.3-flash (NIM)')).toBe('GLM-5.3 Flash');
    expect(formatNativeModelDisplayName('minimax-m3.1-flash (MiniMax)')).toBe('MiniMax M3.1 Flash');
    expect(formatNativeModelDisplayName('qwen3-235b-a22b')).toBe('Qwen 3 235B A22B');
    expect(formatNativeModelDisplayName('claude-opus-5-5 (Claude) High')).toBe('Claude Opus 5.5 High');
    expect(formatNativeModelDisplayName('Gemini 4 Argon High')).toBe('Gemini 4 Argon High');
    expect(formatNativeModelDisplayName('grok-4.7 (xAI会员) High', { preserveTag: true })).toBe(
      'Grok 4.7 (xAI会员) High',
    );
  });
});
