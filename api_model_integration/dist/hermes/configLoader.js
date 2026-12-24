"use strict";
/**
 * Standalone Hermes-style model configuration loader.
 * Reads `~/.gemini/antigravity/hermes_models.yaml` (or `models.yaml`) and `.env`.
 * Zero runtime dependency on Hermes Agent installation or Python.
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.getHermesConfigCacheStats = getHermesConfigCacheStats;
exports.invalidateHermesModelsCache = invalidateHermesModelsCache;
exports.stripTrailingThinkingSuffix = stripTrailingThinkingSuffix;
exports.parseThinkingLevels = parseThinkingLevels;
exports.loadHermesModels = loadHermesModels;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const dotenv_1 = require("./dotenv");
const xaiOAuth_1 = require("./xaiOAuth");
const planOAuth_1 = require("./planOAuth");
const providerRegistry_1 = require("./providerRegistry");
const yamlParser_1 = require("./yamlParser");
const geminiNativeAdapter_1 = require("./geminiNativeAdapter");
const anthropicAdapter_1 = require("./anthropicAdapter");
const modelDiscovery_1 = require("./modelDiscovery");
const reasoningPolicy_1 = require("./reasoningPolicy");
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
function asString(value) {
    return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}
function asPositiveInt(value) {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0)
        return value;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
        const parsed = Number(value.trim());
        return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    }
    return undefined;
}
function asBool(value) {
    return typeof value === 'boolean' ? value : undefined;
}
/** Parse `native_roles` / `nativeRoles` into a deduplicated, validated role list. */
function parseNativeRoles(value) {
    if (!Array.isArray(value))
        return undefined;
    const roles = [];
    for (const item of value) {
        if (typeof item !== 'string')
            continue;
        const role = item.trim().toLowerCase();
        if ((role === 'orchestrator' || role === 'executor') && !roles.includes(role))
            roles.push(role);
    }
    return roles.length > 0 ? roles : undefined;
}
function isLoopbackOrPrivateUrl(urlStr) {
    try {
        const parsed = new URL(urlStr);
        const host = parsed.hostname.toLowerCase();
        return (host === 'localhost' ||
            host === '127.0.0.1' ||
            host === '::1' ||
            host === '0.0.0.0' ||
            host.startsWith('192.168.') ||
            host.startsWith('10.') ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(host));
    }
    catch {
        return false;
    }
}
const HERMES_CONFIG_CACHE_LIMIT = 8;
const hermesConfigCache = new Map();
let hermesConfigCacheHits = 0;
let hermesConfigCacheMisses = 0;
/** Diagnostic counters for verifying `loadHermesModels` cache effectiveness. */
function getHermesConfigCacheStats() {
    return {
        entries: hermesConfigCache.size,
        hits: hermesConfigCacheHits,
        misses: hermesConfigCacheMisses,
    };
}
function singleFileStatSignature(filePath) {
    try {
        const st = fs.statSync(filePath);
        return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    }
    catch {
        return 'missing';
    }
}
function computeConfigFilesSignature(resolvedDir) {
    return [
        singleFileStatSignature(path.join(resolvedDir, 'hermes_models.yaml')),
        singleFileStatSignature(path.join(resolvedDir, 'models.yaml')),
        singleFileStatSignature(path.join(resolvedDir, '.env')),
        singleFileStatSignature(path.join(resolvedDir, 'provider_models_cache.json')),
        singleFileStatSignature(path.join(resolvedDir, 'xai_oauth.json')),
        singleFileStatSignature(path.join(resolvedDir, 'plan_oauth.json')),
    ].join('|');
}
function readEnvWithTracking(key, dotEnv, touchedEnv) {
    const trimmedKey = key.trim();
    if (trimmedKey && touchedEnv && !touchedEnv.has(trimmedKey)) {
        touchedEnv.set(trimmedKey, (process.env[trimmedKey] || '').trim());
    }
    return (0, dotenv_1.getEnvPreferDotEnv)(trimmedKey, dotEnv);
}
function matchesTouchedProcessEnv(touchedEnv) {
    for (const [key, expected] of touchedEnv) {
        if ((process.env[key] || '').trim() !== expected)
            return false;
    }
    return true;
}
/** Clear cached `loadHermesModels` snapshots (all directories when omitted, or one directory). */
function invalidateHermesModelsCache(dataDirectory) {
    if (!dataDirectory) {
        hermesConfigCache.clear();
        return;
    }
    hermesConfigCache.delete(path.resolve(dataDirectory));
}
function expandEnvPlaceholders(raw, dotEnv, touchedEnv) {
    return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
        return readEnvWithTracking(name, dotEnv, touchedEnv);
    });
}
function slugSegment(raw) {
    const cleaned = (raw || '').trim().replace(/^models\//i, '');
    const ascii = cleaned
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase();
    if (/[^\u0020-\u007e]/.test(cleaned) || !ascii) {
        const hash8 = (0, node_crypto_1.createHash)('sha256').update(cleaned).digest('hex').slice(0, 8);
        return ascii ? `${ascii}-${hash8}` : `u-${hash8}`;
    }
    return ascii;
}
function resolveYamlPath(dataDirectory) {
    const primary = path.join(dataDirectory, 'hermes_models.yaml');
    if (fs.existsSync(primary))
        return { yamlPath: primary, exists: true };
    const legacyAlt = path.join(dataDirectory, 'models.yaml');
    if (fs.existsSync(legacyAlt))
        return { yamlPath: legacyAlt, exists: true };
    return { yamlPath: primary, exists: false };
}
function resolveCredential(dataDirectory, providerId, entry, dotEnv, touchedEnv) {
    const inlineKey = asString(entry.api_key ?? entry.apiKey);
    if ((0, dotenv_1.hasUsableSecret)(inlineKey)) {
        return { apiKey: inlineKey };
    }
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const baseUrlOverride = preset?.baseUrlEnvVar ? readEnvWithTracking(preset.baseUrlEnvVar, dotEnv, touchedEnv) : '';
    if (providerId === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID) {
        const stored = (0, xaiOAuth_1.readXaiOAuthStoredState)(dataDirectory).state;
        const oauthAccess = stored?.tokens.access_token?.trim() || '';
        return {
            apiKey: oauthAccess,
            ...(baseUrlOverride ? { baseUrlOverride } : stored?.base_url ? { baseUrlOverride: stored.base_url } : {}),
        };
    }
    if ((0, planOAuth_1.isPlanOAuthProviderId)(providerId)) {
        const stored = (0, planOAuth_1.readPlanOAuthEntry)(dataDirectory, providerId).entry;
        const oauthAccess = stored?.access_token?.trim() || '';
        return {
            apiKey: oauthAccess,
            ...(baseUrlOverride ? { baseUrlOverride } : stored?.base_url ? { baseUrlOverride: stored.base_url } : {}),
        };
    }
    const explicitEnvKey = asString(entry.key_env ?? entry.api_key_env ?? entry.apiKeyEnv);
    if (explicitEnvKey) {
        const val = readEnvWithTracking(explicitEnvKey, dotEnv, touchedEnv);
        if ((0, dotenv_1.hasUsableSecret)(val)) {
            return { apiKey: val, ...(baseUrlOverride ? { baseUrlOverride } : {}) };
        }
    }
    if (preset) {
        for (const envVar of preset.apiKeyEnvVars) {
            const val = readEnvWithTracking(envVar, dotEnv, touchedEnv);
            if ((0, dotenv_1.hasUsableSecret)(val)) {
                return { apiKey: val, ...(baseUrlOverride ? { baseUrlOverride } : {}) };
            }
        }
        return { apiKey: '', ...(baseUrlOverride ? { baseUrlOverride } : {}) };
    }
    return { apiKey: '' };
}
function inferDefaultsForModel(externalModelName, format) {
    const lower = externalModelName.toLowerCase();
    const [gemMajor] = (0, geminiNativeAdapter_1.getGeminiVersion)(lower);
    if (format === 'google' || gemMajor >= 2) {
        return {
            contextWindow: 1048576,
            maxOutputTokens: 65536,
            supportsThinking: gemMajor >= 3 || lower.includes('2.5') || lower.includes('thinking'),
            supportsVision: true,
        };
    }
    if (format === 'anthropic' || lower.includes('claude')) {
        return {
            contextWindow: 200000,
            maxOutputTokens: (0, anthropicAdapter_1.getAnthropicMaxOutput)(externalModelName),
            supportsThinking: /claude-(?:3-7|sonnet-4|opus-4|haiku-4|4|5|fable)/i.test(lower),
            supportsVision: true,
        };
    }
    return {};
}
function normalizeEffort(raw) {
    const val = asString(raw).toLowerCase();
    if (val === 'none' ||
        val === 'minimal' ||
        val === 'low' ||
        val === 'medium' ||
        val === 'high' ||
        val === 'xhigh' ||
        val === 'max') {
        return val;
    }
    if (val === 'extra')
        return 'xhigh';
    if (val === 'ultra')
        return 'max';
    return undefined;
}
function pickStringRecord(raw) {
    const rec = asRecord(raw);
    if (!rec)
        return undefined;
    const out = {};
    for (const [k, v] of Object.entries(rec)) {
        if (typeof v === 'string' && v.trim())
            out[k] = v.trim();
    }
    return Object.keys(out).length ? out : undefined;
}
const TRAILING_THINKING_SUFFIX_RE = /\s*\((low|medium|high|xhigh|max)(?:\s+thinking)?\)\s*$/i;
function stripTrailingThinkingSuffix(label) {
    return (label || '').replace(TRAILING_THINKING_SUFFIX_RE, '').trim() || label;
}
function normalizeThinkingLevelToken(raw) {
    const val = asString(raw).toLowerCase();
    if (!val)
        return undefined;
    if (val === 'off' || val === 'none' || val === 'false' || val === 'disabled')
        return 'off';
    if (val === 'extra')
        return 'xhigh';
    if (val === 'ultra')
        return 'max';
    if (val === 'low' || val === 'medium' || val === 'high' || val === 'xhigh' || val === 'max')
        return val;
    return undefined;
}
function parseThinkingLevels(raw) {
    if (raw === undefined || raw === null)
        return { mode: 'inherit' };
    if (raw === false)
        return { mode: 'off' };
    if (typeof raw === 'string') {
        const val = raw.trim().toLowerCase();
        if (!val)
            return { mode: 'inherit' };
        if (val === 'auto' || val === 'all' || val === 'default' || val === 'multi') {
            return { mode: 'levels', levels: [...providerRegistry_1.DEFAULT_THINKING_LEVELS] };
        }
        const norm = normalizeThinkingLevelToken(val);
        if (norm === 'off')
            return { mode: 'off' };
        if (norm)
            return { mode: 'levels', levels: [norm] };
        return { mode: 'inherit' };
    }
    if (Array.isArray(raw)) {
        if (raw.length === 0)
            return { mode: 'off' };
        const set = new Set();
        for (const item of raw) {
            const norm = normalizeThinkingLevelToken(item);
            if (norm && norm !== 'off')
                set.add(norm);
        }
        if (set.size === 0)
            return { mode: 'off' };
        const levels = providerRegistry_1.THINKING_LEVEL_ORDER.filter((lvl) => set.has(lvl));
        return { mode: 'levels', levels };
    }
    return { mode: 'inherit' };
}
function parseExplicitSupportedEfforts(raw) {
    if (!Array.isArray(raw))
        return undefined;
    const set = new Set();
    for (const item of raw) {
        if (typeof item !== 'string')
            continue;
        const tok = (0, reasoningPolicy_1.normalizeEffortToken)(item);
        if (tok)
            set.add(tok);
    }
    const out = reasoningPolicy_1.EFFORT_LADDER.filter((lvl) => set.has(lvl));
    return out.length > 0 ? out : undefined;
}
function buildCustomModels(args) {
    const { dataDirectory, scopeKey, modelKey, externalModelName, providerId, apiUrl, apiKey, explicitApiMode, entryOverrides, providerDefaults, preserveNamespace, source, } = args;
    const detectedMode = (0, providerRegistry_1.detectApiModeForUrl)(apiUrl);
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const apiMode = explicitApiMode || detectedMode || preset?.apiMode || 'chat_completions';
    const apiFormat = (0, providerRegistry_1.apiModeToFormat)(apiMode);
    const normalizedUrl = apiFormat === 'google' ? (0, geminiNativeAdapter_1.normalizeGeminiBaseUrl)(apiUrl) : apiUrl.replace(/\/+$/, '');
    const supportedEfforts = parseExplicitSupportedEfforts(entryOverrides.supported_efforts ?? entryOverrides.supportedEfforts) ??
        (0, modelDiscovery_1.lookupCachedSupportedEfforts)(dataDirectory, normalizedUrl, externalModelName);
    const inferred = inferDefaultsForModel(externalModelName, apiFormat);
    const contextWindow = asPositiveInt(entryOverrides.context_length ?? entryOverrides.contextLength) ??
        asPositiveInt(providerDefaults.context_length ?? providerDefaults.contextLength) ??
        inferred.contextWindow;
    const explicitMaxOutputTokens = asPositiveInt(entryOverrides.max_output_tokens ?? entryOverrides.maxOutputTokens) ??
        asPositiveInt(providerDefaults.max_output_tokens ?? providerDefaults.maxOutputTokens) ??
        inferred.maxOutputTokens;
    const baseReasoningEffort = normalizeEffort(entryOverrides.reasoning_effort ?? entryOverrides.reasoningEffort) ??
        normalizeEffort(providerDefaults.reasoning_effort ?? providerDefaults.reasoningEffort);
    const thinkingBudget = asPositiveInt(entryOverrides.thinking_budget ?? entryOverrides.thinkingBudget) ??
        asPositiveInt(providerDefaults.thinking_budget ?? providerDefaults.thinkingBudget);
    const explicitSupportsThinking = asBool(entryOverrides.supports_thinking ?? entryOverrides.supportsThinking) ??
        asBool(providerDefaults.supports_thinking ?? providerDefaults.supportsThinking);
    const supportsVision = asBool(entryOverrides.supports_vision ?? entryOverrides.supportsVision) ??
        asBool(providerDefaults.supports_vision ?? providerDefaults.supportsVision) ??
        inferred.supportsVision;
    const allowUnauthorized = asBool(entryOverrides.allow_unauthorized ?? entryOverrides.allowUnauthorized) ??
        asBool(providerDefaults.allow_unauthorized ?? providerDefaults.allowUnauthorized) ??
        false;
    const hasEntryNativeRoles = entryOverrides.native_roles !== undefined || entryOverrides.nativeRoles !== undefined;
    const nativeRoles = hasEntryNativeRoles
        ? parseNativeRoles(entryOverrides.native_roles ?? entryOverrides.nativeRoles)
        : parseNativeRoles(providerDefaults.native_roles ?? providerDefaults.nativeRoles);
    const extraBody = {
        ...(asRecord(providerDefaults.extra_body ?? providerDefaults.extraBody) || {}),
        ...(asRecord(entryOverrides.extra_body ?? entryOverrides.extraBody) || {}),
    };
    const customHeaders = {
        ...(preset?.defaultHeaders || {}),
        ...(pickStringRecord(providerDefaults.extra_headers ?? providerDefaults.extraHeaders) || {}),
        ...(pickStringRecord(entryOverrides.extra_headers ?? entryOverrides.extraHeaders) || {}),
    };
    const displayName = asString(entryOverrides.display_name ?? entryOverrides.displayName) ||
        (0, providerRegistry_1.formatCompactModelDisplayName)({
            modelKey,
            scopeKey,
            providerId,
            providerName: asString(providerDefaults.name),
            apiUrl: normalizedUrl,
            preserveNamespace,
        });
    const description = asString(entryOverrides.description) || asString(providerDefaults.description) || `Hermes (${source}: ${scopeKey})`;
    const timeout = asPositiveInt(entryOverrides.timeout ?? entryOverrides.request_timeout_seconds) ??
        asPositiveInt(providerDefaults.timeout ?? providerDefaults.request_timeout_seconds);
    const idleTimeout = asPositiveInt(entryOverrides.idle_timeout ?? entryOverrides.idleTimeout) ??
        asPositiveInt(providerDefaults.idle_timeout ?? providerDefaults.idleTimeout);
    const systemPrompt = asString(entryOverrides.system_prompt ?? entryOverrides.systemPrompt) ||
        asString(providerDefaults.system_prompt ?? providerDefaults.systemPrompt);
    const uniqueName = `models/hermes/${slugSegment(scopeKey)}/${slugSegment(modelKey)}`;
    const resolvedProvider = providerId || (apiFormat === 'google' ? 'gemini' : apiFormat === 'anthropic' ? 'anthropic' : 'custom');
    const rawThinkingLevels = entryOverrides.thinking_levels !== undefined
        ? entryOverrides.thinking_levels
        : entryOverrides.thinkingLevels !== undefined
            ? entryOverrides.thinkingLevels
            : providerDefaults.thinking_levels !== undefined
                ? providerDefaults.thinking_levels
                : providerDefaults.thinkingLevels;
    const thinkingSpec = parseThinkingLevels(rawThinkingLevels);
    const inferredThinkingCandidate = thinkingSpec.mode === 'off'
        ? false
        : thinkingSpec.mode === 'levels'
            ? true
            : (explicitSupportsThinking ??
                (baseReasoningEffort !== undefined
                    ? baseReasoningEffort !== 'none'
                    : (inferred.supportsThinking ?? (0, providerRegistry_1.isThinkingModelCandidate)(externalModelName, apiFormat))));
    let maxOutputTokens = explicitMaxOutputTokens;
    if (maxOutputTokens === undefined &&
        (apiFormat === 'openai' || apiFormat === 'responses') &&
        inferredThinkingCandidate) {
        // Reasoning models can easily consume 4000 tokens in thought alone before emitting answer text.
        const baseDefault = providerId === 'nvidia' || normalizedUrl.toLowerCase().includes('integrate.api.nvidia.com') ? 16384 : 32768;
        maxOutputTokens =
            contextWindow !== undefined ? Math.min(baseDefault, Math.max(4096, Math.floor(contextWindow / 2))) : baseDefault;
    }
    const makeEntry = (opts) => {
        const model = {
            name: opts.name,
            displayName: opts.label,
            description,
            provider: resolvedProvider,
            apiFormat,
            apiUrl: normalizedUrl,
            apiKey,
            externalModelName,
            enabled: true,
            allowUnauthorized,
            ...(nativeRoles ? { nativeRoles } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
            ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
            ...(opts.budget !== undefined ? { thinkingBudget: opts.budget } : {}),
            ...(opts.supportsThinking !== undefined ? { supportsThinking: opts.supportsThinking } : {}),
            ...(opts.nativeThinkingLevel !== undefined ? { nativeThinkingLevel: opts.nativeThinkingLevel } : {}),
            ...(supportedEfforts ? { supportedEfforts } : {}),
            ...(supportsVision !== undefined ? { supportsVision } : {}),
            ...(timeout !== undefined ? { timeout: timeout < 1000 ? timeout * 1000 : timeout } : {}),
            ...(idleTimeout !== undefined ? { idleTimeout: idleTimeout < 1000 ? idleTimeout * 1000 : idleTimeout } : {}),
            ...(systemPrompt ? { systemPrompt } : {}),
            ...(Object.keys(extraBody).length ? { extraBody } : {}),
            ...(Object.keys(customHeaders).length ? { customHeaders } : {}),
        };
        const redacted = {
            name: model.name,
            displayName: model.displayName,
            baseDisplayName: opts.baseDisplayName,
            scopeKey,
            modelKey,
            provider: model.provider,
            apiFormat: model.apiFormat || 'openai',
            apiMode,
            apiUrl: model.apiUrl,
            externalModelName: model.externalModelName,
            contextWindow: model.contextWindow,
            maxOutputTokens: model.maxOutputTokens,
            reasoningEffort: model.reasoningEffort,
            thinkingBudget: model.thinkingBudget,
            ...(opts.thinkingLevels !== undefined ? { thinkingLevels: opts.thinkingLevels } : {}),
            ...(opts.thinkingLevelVariant !== undefined ? { thinkingLevelVariant: opts.thinkingLevelVariant } : {}),
            ...(opts.nativeThinkingLevel !== undefined ? { nativeThinkingLevel: opts.nativeThinkingLevel } : {}),
            supportsThinking: model.supportsThinking,
            supportsVision: model.supportsVision,
            hasApiKey: Boolean(apiKey),
            ...(nativeRoles ? { nativeRoles } : {}),
            source,
        };
        return { model, redacted };
    };
    if (thinkingSpec.mode === 'off') {
        return [
            makeEntry({
                name: uniqueName,
                label: displayName,
                baseDisplayName: stripTrailingThinkingSuffix(displayName),
                supportsThinking: false,
                thinkingLevels: [],
            }),
        ];
    }
    if (thinkingSpec.mode === 'levels') {
        const levels = thinkingSpec.levels;
        if (levels.length === 1) {
            const lvl = levels[0];
            const effort = lvl;
            const nativeLevel = providerRegistry_1.NATIVE_THINKING_LEVEL_VALUE[lvl];
            return [
                makeEntry({
                    name: uniqueName,
                    label: displayName,
                    baseDisplayName: stripTrailingThinkingSuffix(displayName),
                    reasoningEffort: effort,
                    supportsThinking: true,
                    budget: thinkingBudget,
                    thinkingLevels: [lvl],
                    thinkingLevelVariant: lvl,
                    nativeThinkingLevel: nativeLevel,
                }),
            ];
        }
        const baseLabel = stripTrailingThinkingSuffix(displayName);
        return levels.map((lvl) => {
            const effort = lvl;
            const nativeLevel = providerRegistry_1.NATIVE_THINKING_LEVEL_VALUE[lvl];
            return makeEntry({
                name: `${uniqueName}@${lvl}`,
                label: `${baseLabel} (${providerRegistry_1.THINKING_LEVEL_SUFFIX[lvl]})`,
                baseDisplayName: baseLabel,
                reasoningEffort: effort,
                supportsThinking: true,
                budget: thinkingBudget,
                thinkingLevels: [...levels],
                thinkingLevelVariant: lvl,
                nativeThinkingLevel: nativeLevel,
            });
        });
    }
    const supportsThinking = explicitSupportsThinking ??
        (baseReasoningEffort !== undefined ? baseReasoningEffort !== 'none' : inferred.supportsThinking);
    return [
        makeEntry({
            name: uniqueName,
            label: displayName,
            baseDisplayName: stripTrailingThinkingSuffix(displayName),
            reasoningEffort: baseReasoningEffort,
            supportsThinking,
            budget: thinkingBudget,
        }),
    ];
}
function expandProviderBlock(dataDirectory, scopeKey, entry, source, dotEnv, warnings, models, redactedModels, seenNames, touchedEnv) {
    if (entry.enabled === false)
        return;
    const rawProvider = asString(entry.provider) || scopeKey;
    const providerId = (0, providerRegistry_1.normalizeProviderId)(rawProvider) || 'custom';
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const { apiKey, baseUrlOverride } = resolveCredential(dataDirectory, providerId, entry, dotEnv, touchedEnv);
    const rawBaseUrl = expandEnvPlaceholders(asString(entry.base_url ?? entry.baseUrl ?? entry.url ?? entry.api) ||
        baseUrlOverride ||
        preset?.defaultBaseUrl ||
        '', dotEnv, touchedEnv);
    if (!rawBaseUrl) {
        warnings.push(`[${scopeKey}] 缺少 base_url，已跳过该服务商配置。`);
        return;
    }
    try {
        const parsed = new URL(rawBaseUrl);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            warnings.push(`[${scopeKey}] base_url 协议无效 (${rawBaseUrl})，仅支持 http/https。`);
            return;
        }
    }
    catch {
        warnings.push(`[${scopeKey}] base_url 格式无效 (${rawBaseUrl})。`);
        return;
    }
    const rawMode = asString(entry.api_mode ?? entry.apiMode ?? entry.transport);
    const explicitApiMode = rawMode ? (0, providerRegistry_1.canonicalApiMode)(rawMode) : undefined;
    if (rawMode && !explicitApiMode) {
        warnings.push(`[${scopeKey}] 未识别的 api_mode "${rawMode}"，将按 URL 自动推断。`);
    }
    // Collect model definitions from `models:` map/array and optional default `model:` / `default_model:`
    const collected = new Map();
    const modelsNode = entry.models;
    if (Array.isArray(modelsNode)) {
        for (const item of modelsNode) {
            if (typeof item === 'string' && item.trim()) {
                const key = item.trim();
                collected.set(key, { externalModelName: key, overrides: {} });
            }
            else {
                const rec = asRecord(item);
                const id = asString(rec?.id ?? rec?.model ?? rec?.name);
                if (id) {
                    collected.set(id, {
                        externalModelName: asString(rec?.model ?? rec?.external_model_name) || id,
                        overrides: rec || {},
                    });
                }
            }
        }
    }
    else {
        const modelsMap = asRecord(modelsNode);
        if (modelsMap) {
            for (const [modelKey, rawMeta] of Object.entries(modelsMap)) {
                if (!modelKey.trim())
                    continue;
                const meta = asRecord(rawMeta) || {};
                if (meta.enabled === false)
                    continue;
                const externalModelName = asString(meta.model ?? meta.external_model_name ?? meta.externalModelName ?? meta.id) || modelKey.trim();
                collected.set(modelKey.trim(), { externalModelName, overrides: meta });
            }
        }
    }
    const defaultModel = asString(entry.model ?? entry.default_model ?? entry.defaultModel);
    if (defaultModel && !collected.has(defaultModel)) {
        collected.set(defaultModel, { externalModelName: defaultModel, overrides: {} });
    }
    // Provider credentials/URL saved with 0 selected models yet: skip quietly without emitting spurious warnings.
    if (collected.size === 0) {
        return;
    }
    const keyRequired = preset ? preset.keyRequired : !isLoopbackOrPrivateUrl(rawBaseUrl);
    if (keyRequired && !apiKey && !isLoopbackOrPrivateUrl(rawBaseUrl)) {
        const hintKey = asString(entry.key_env ?? entry.api_key_env) || preset?.apiKeyEnvVars[0] || 'API_KEY';
        warnings.push(`[${scopeKey}] 未在 .env 或配置中找到可用密钥 (${hintKey})，请求可能会返回 401/403。`);
    }
    const shortSlugCounts = new Map();
    for (const modelKey of collected.keys()) {
        const shortSlug = (0, providerRegistry_1.compactModelName)(modelKey);
        shortSlugCounts.set(shortSlug, (shortSlugCounts.get(shortSlug) || 0) + 1);
    }
    for (const [modelKey, spec] of collected.entries()) {
        const preserveNamespace = (shortSlugCounts.get((0, providerRegistry_1.compactModelName)(modelKey)) || 0) > 1;
        const variants = buildCustomModels({
            dataDirectory,
            scopeKey,
            modelKey,
            externalModelName: spec.externalModelName,
            providerId,
            apiUrl: rawBaseUrl,
            apiKey,
            explicitApiMode,
            entryOverrides: spec.overrides,
            providerDefaults: entry,
            preserveNamespace,
            source,
        });
        for (const { model, redacted } of variants) {
            if (seenNames.has(model.name)) {
                warnings.push(`模型标识 ${model.name} 重复，已跳过后续定义。`);
                continue;
            }
            seenNames.add(model.name);
            models.push(model);
            redactedModels.push(redacted);
        }
    }
}
function loadHermesModels(dataDirectory) {
    if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
        (0, reasoningPolicy_1.configureReasoningPolicyStorage)(dataDirectory);
    }
    const cacheKey = path.resolve(dataDirectory);
    const filesSignature = computeConfigFilesSignature(cacheKey);
    const cached = hermesConfigCache.get(cacheKey);
    if (cached &&
        cached.filesSignature === filesSignature &&
        cached.snapshot.dataDirectory === dataDirectory &&
        matchesTouchedProcessEnv(cached.touchedProcessEnv)) {
        hermesConfigCacheHits += 1;
        // Refresh LRU recency so active directories stay resident.
        hermesConfigCache.delete(cacheKey);
        hermesConfigCache.set(cacheKey, cached);
        return structuredClone(cached.snapshot);
    }
    hermesConfigCacheMisses += 1;
    const { yamlPath, exists: yamlExists } = resolveYamlPath(dataDirectory);
    const envPath = path.join(dataDirectory, '.env');
    const envExists = fs.existsSync(envPath);
    const warnings = [];
    const models = [];
    const redactedModels = [];
    const touchedProcessEnv = new Map();
    let transientReadError = false;
    const cacheAndReturn = (snapshot) => {
        if (!transientReadError) {
            hermesConfigCache.delete(cacheKey);
            hermesConfigCache.set(cacheKey, {
                filesSignature,
                touchedProcessEnv,
                snapshot: structuredClone(snapshot),
            });
            while (hermesConfigCache.size > HERMES_CONFIG_CACHE_LIMIT) {
                const oldest = hermesConfigCache.keys().next().value;
                if (oldest === undefined)
                    break;
                hermesConfigCache.delete(oldest);
            }
        }
        return snapshot;
    };
    let dotEnv = {};
    try {
        dotEnv = (0, dotenv_1.loadHermesDotEnv)(dataDirectory);
    }
    catch (error) {
        transientReadError = true;
        warnings.push(`读取 .env 失败: ${error.message}`);
    }
    if (!yamlExists) {
        return cacheAndReturn({
            dataDirectory,
            yamlPath,
            envPath,
            yamlExists,
            envExists,
            models,
            redactedModels,
            warnings,
        });
    }
    let doc;
    try {
        const rawYaml = fs.readFileSync(yamlPath, 'utf8');
        doc = (0, yamlParser_1.parseYaml)(rawYaml);
    }
    catch (error) {
        transientReadError = true;
        warnings.push(`解析 ${path.basename(yamlPath)} 失败: ${error.message}`);
        return { dataDirectory, yamlPath, envPath, yamlExists, envExists, models, redactedModels, warnings };
    }
    const seenNames = new Set();
    // 1. Optional primary `model:` section (matching Hermes `model: default / provider / base_url / api_mode`)
    const modelSection = asRecord(doc.model);
    if (modelSection) {
        const defaultModel = asString(modelSection.default ?? modelSection.name ?? modelSection.model);
        const rawProvider = asString(modelSection.provider) || 'custom';
        if (defaultModel) {
            const beforeCount = redactedModels.length;
            expandProviderBlock(dataDirectory, 'primary', {
                ...modelSection,
                provider: rawProvider,
                model: defaultModel,
                name: asString(modelSection.display_name) || 'Default',
            }, 'providers', dotEnv, warnings, models, redactedModels, seenNames, touchedProcessEnv);
            for (let i = beforeCount; i < redactedModels.length; i++) {
                redactedModels[i].source = 'model';
            }
        }
    }
    // 2. Named `providers:` dictionary
    const providersSection = asRecord(doc.providers);
    if (providersSection) {
        for (const [providerKey, rawEntry] of Object.entries(providersSection)) {
            const entry = asRecord(rawEntry);
            if (!entry)
                continue;
            expandProviderBlock(dataDirectory, providerKey, entry, 'providers', dotEnv, warnings, models, redactedModels, seenNames, touchedProcessEnv);
        }
    }
    // 3. `custom_providers:` list
    if (Array.isArray(doc.custom_providers)) {
        doc.custom_providers.forEach((rawEntry, index) => {
            const entry = asRecord(rawEntry);
            if (!entry)
                return;
            const scopeKey = asString(entry.name) || `custom-${index + 1}`;
            expandProviderBlock(dataDirectory, scopeKey, entry, 'custom_providers', dotEnv, warnings, models, redactedModels, seenNames, touchedProcessEnv);
        });
    }
    return cacheAndReturn({ dataDirectory, yamlPath, envPath, yamlExists, envExists, models, redactedModels, warnings });
}
//# sourceMappingURL=configLoader.js.map