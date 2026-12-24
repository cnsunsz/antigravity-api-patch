"use strict";
/**
 * Multi-protocol automatic model discovery and disk cache (standalone pure TypeScript).
 * Ports Hermes `probe_api_models` + capability inference for OpenAI / Anthropic / Gemini / Ollama.
 * Zero runtime dependency on Hermes Agent or Python; never persists raw secrets in cache.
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
exports.isNonChatModelId = isNonChatModelId;
exports.readDiscoveryCache = readDiscoveryCache;
exports.lookupCachedSupportedEfforts = lookupCachedSupportedEfforts;
exports.discoverProviderModels = discoverProviderModels;
const fs = __importStar(require("node:fs"));
const http = __importStar(require("node:http"));
const https = __importStar(require("node:https"));
const path = __importStar(require("node:path"));
const outboundProxy_1 = require("../proxy/outboundProxy");
const node_crypto_1 = require("node:crypto");
const providerRegistry_1 = require("./providerRegistry");
const geminiNativeAdapter_1 = require("./geminiNativeAdapter");
const anthropicAdapter_1 = require("./anthropicAdapter");
const reasoningPolicy_1 = require("./reasoningPolicy");
const ENDPOINT_SUFFIX_RE = /\/(?:chat\/completions|completions|messages|responses)$/i;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const CACHE_FILENAME = 'provider_models_cache.json';
const NON_CHAT_MODEL_RE = /(?:^|[/:-])(?:text-embedding|embedding|embed|bge-|e5-|rerank|whisper|tts|bark|speech|stable-diffusion|flux|sdxl|dall-e|imagen|veo|sora|moderation|omni-moderation|clip-|vit-|dpt-|birefnet|depth|sam2|audio-gen|realtime|transcribe|nv-embed|neva|cosmos|paligemma)(?:$|[-_:/0-9.])|embedding|rerank|whisper|stable-diffusion|flux|sdxl|dall-e|imagen|moderation/i;
const NON_CHAT_TYPE_RE = /(?:^|[-_:/\s])(?:embedding|embeddings|embed|rerank|reranker|audio|tts|stt|speech|whisper|image|images|video|moderation|transcribe|transcription|realtime)(?:$|[-_:/\s0-9])/i;
function isNonChatModelId(modelId) {
    const cleaned = (modelId || '').trim();
    if (!cleaned)
        return true;
    return NON_CHAT_MODEL_RE.test(cleaned);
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
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
function sanitizeUrlForDisplay(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        parsed.username = '';
        parsed.password = '';
        for (const key of ['key', 'api_key', 'apikey', 'token', 'access_token']) {
            if (parsed.searchParams.has(key))
                parsed.searchParams.set(key, '[REDACTED]');
        }
        return parsed.toString();
    }
    catch {
        return rawUrl;
    }
}
function redactErrorMessage(text) {
    return (text || '')
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=:-]+/gi, 'Bearer [REDACTED]')
        .replace(/\b(?:AIza|AQ\.|ya29\.|sk-|nvap[a-z]*-|gsk_|xai-|hf_|ghp_|github_pat_)[A-Za-z0-9._-]+/gi, '[REDACTED]')
        .replace(/([?&](?:key|api[-_]?key|token|access_token)=)[^&\s"',;)}\]]+/gi, '$1[REDACTED]');
}
function keyFingerprint(apiKey) {
    return (0, node_crypto_1.createHash)('sha256')
        .update(apiKey || '')
        .digest('hex')
        .slice(0, 8);
}
function buildCacheKey(scopeKey, baseUrl, apiKey) {
    const normBase = (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    return `${scopeKey}|${normBase}|${keyFingerprint(apiKey)}`;
}
function readCacheFile(dataDirectory) {
    const filename = path.join(dataDirectory, CACHE_FILENAME);
    try {
        const parsed = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (parsed?.version === 1 &&
            parsed.entries &&
            typeof parsed.entries === 'object' &&
            !Array.isArray(parsed.entries)) {
            return { version: 1, entries: parsed.entries };
        }
    }
    catch {
        /* ignore missing or malformed cache */
    }
    return { version: 1, entries: {} };
}
function writeCacheEntry(dataDirectory, cacheKey, result) {
    try {
        const cache = readCacheFile(dataDirectory);
        const { fromCache: _drop, ...storable } = result;
        void _drop;
        cache.entries[cacheKey] = {
            ...storable,
            ...(storable.probedUrl ? { probedUrl: sanitizeUrlForDisplay(storable.probedUrl) } : {}),
        };
        const keys = Object.keys(cache.entries);
        if (keys.length > 64) {
            keys
                .sort((a, b) => (cache.entries[a]?.fetchedAt || 0) - (cache.entries[b]?.fetchedAt || 0))
                .slice(0, keys.length - 64)
                .forEach((oldKey) => {
                delete cache.entries[oldKey];
            });
        }
        fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
        const filename = path.join(dataDirectory, CACHE_FILENAME);
        const temp = `${filename}.${(0, node_crypto_1.randomUUID)()}.tmp`;
        try {
            fs.writeFileSync(temp, JSON.stringify(cache, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            fs.renameSync(temp, filename);
        }
        finally {
            if (fs.existsSync(temp))
                fs.unlinkSync(temp);
        }
    }
    catch {
        /* non-fatal cache write failure */
    }
}
function readDiscoveryCache(dataDirectory, scopeKey, baseUrl, apiKey = '', ttlMs = DEFAULT_CACHE_TTL_MS) {
    if (!dataDirectory || !baseUrl.trim())
        return undefined;
    const cache = readCacheFile(dataDirectory);
    const entry = cache.entries[buildCacheKey(scopeKey, baseUrl, apiKey)];
    if (!entry || !Array.isArray(entry.models) || typeof entry.fetchedAt !== 'number')
        return undefined;
    if (Date.now() - entry.fetchedAt > ttlMs)
        return undefined;
    return { ...entry, fromCache: true };
}
function normalizeBaseUrlForLookup(urlStr) {
    return (urlStr || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '').toLowerCase();
}
let cachedEffortsIndex;
function lookupCachedSupportedEfforts(dataDirectory, apiUrl, modelId) {
    if (!dataDirectory || !apiUrl.trim() || !modelId.trim())
        return undefined;
    const filename = path.join(dataDirectory, CACHE_FILENAME);
    let stat;
    try {
        stat = fs.statSync(filename);
    }
    catch {
        return undefined;
    }
    if (!cachedEffortsIndex ||
        cachedEffortsIndex.filename !== filename ||
        cachedEffortsIndex.mtimeMs !== stat.mtimeMs ||
        cachedEffortsIndex.size !== stat.size) {
        const cache = readCacheFile(dataDirectory);
        const map = new Map();
        const entries = Object.values(cache.entries).sort((a, b) => (a?.fetchedAt || 0) - (b?.fetchedAt || 0));
        for (const entry of entries) {
            if (!entry?.resolvedBaseUrl || !Array.isArray(entry.models))
                continue;
            const baseKey = normalizeBaseUrlForLookup(entry.resolvedBaseUrl);
            for (const m of entry.models) {
                if (!m?.id || !Array.isArray(m.supportedEfforts) || m.supportedEfforts.length === 0)
                    continue;
                const normalized = reasoningPolicy_1.EFFORT_LADDER.filter((lvl) => m.supportedEfforts.some((raw) => (0, reasoningPolicy_1.normalizeEffortToken)(String(raw)) === lvl));
                if (normalized.length > 0) {
                    const modelKey = m.id
                        .trim()
                        .replace(/^models\//i, '')
                        .toLowerCase();
                    map.set(`${baseKey}::${modelKey}`, normalized);
                }
            }
        }
        cachedEffortsIndex = { filename, mtimeMs: stat.mtimeMs, size: stat.size, map };
    }
    const key = `${normalizeBaseUrlForLookup(apiUrl)}::${modelId
        .trim()
        .replace(/^models\//i, '')
        .toLowerCase()}`;
    return cachedEffortsIndex.map.get(key);
}
function fetchJsonOnce(urlStr, headers, timeoutMs, allowUnauthorized, initialOrigin, redirectsRemaining) {
    return new Promise((resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(urlStr);
        }
        catch {
            reject(new Error(`URL 无效: ${sanitizeUrlForDisplay(urlStr)}`));
            return;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            reject(new Error(`仅支持 http/https 协议: ${parsed.protocol}`));
            return;
        }
        const requestHeaders = { ...headers };
        if (parsed.origin !== initialOrigin) {
            for (const name of Object.keys(requestHeaders)) {
                if (['authorization', 'x-api-key', 'x-goog-api-key', 'cookie', 'proxy-authorization'].includes(name.toLowerCase())) {
                    delete requestHeaders[name];
                }
            }
        }
        const transport = parsed.protocol === 'https:' ? https : http;
        const agent = (0, outboundProxy_1.resolveOutboundAgent)(parsed, { freshSocket: true });
        const req = transport.request(parsed, {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                'User-Agent': 'Antigravity-Hermes/1.0',
                ...requestHeaders,
            },
            agent: agent ?? false,
            timeout: timeoutMs,
            ...(parsed.protocol === 'https:' ? { rejectUnauthorized: !allowUnauthorized } : {}),
        }, (res) => {
            const status = res.statusCode || 0;
            const location = res.headers.location;
            if ([301, 302, 303, 307, 308].includes(status) && location && redirectsRemaining > 0) {
                res.resume();
                const nextUrl = new URL(location, parsed).toString();
                fetchJsonOnce(nextUrl, headers, timeoutMs, allowUnauthorized, initialOrigin, redirectsRemaining - 1).then(resolve, reject);
                return;
            }
            const chunks = [];
            let total = 0;
            let overflow = false;
            res.on('data', (chunk) => {
                if (overflow)
                    return;
                const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += bytes.length;
                if (total > MAX_RESPONSE_BYTES) {
                    overflow = true;
                    req.destroy();
                    reject(new Error(`响应体超过 ${(MAX_RESPONSE_BYTES / 1024 / 1024).toFixed(0)}MB 上限`));
                    return;
                }
                chunks.push(bytes);
            });
            res.on('end', () => {
                if (overflow)
                    return;
                const body = Buffer.concat(chunks).toString('utf8');
                let json;
                try {
                    const parsedJson = JSON.parse(body);
                    if (Array.isArray(parsedJson))
                        json = { data: parsedJson };
                    else if (parsedJson && typeof parsedJson === 'object')
                        json = parsedJson;
                }
                catch {
                    /* non-JSON body */
                }
                resolve({ status, body, json });
            });
            res.on('error', (err) => reject(err));
        });
        req.on('timeout', () => {
            req.destroy(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`));
        });
        req.on('error', (err) => reject(err));
        req.end();
    });
}
async function httpGetJson(urlStr, headers, timeoutMs, allowUnauthorized) {
    const initialOrigin = new URL(urlStr).origin;
    return fetchJsonOnce(urlStr, headers, timeoutMs, allowUnauthorized, initialOrigin, MAX_REDIRECTS);
}
function summarizeHttpError(status, body) {
    let detail = '';
    try {
        const parsed = JSON.parse(body);
        if (typeof parsed?.error === 'string')
            detail = parsed.error;
        else if (typeof parsed?.error?.message === 'string')
            detail = parsed.error.message;
        else if (typeof parsed?.message === 'string')
            detail = parsed.message;
    }
    catch {
        detail = body.slice(0, 180).replace(/\s+/g, ' ').trim();
    }
    const cleanDetail = redactErrorMessage(detail);
    return cleanDetail ? `HTTP ${status}: ${cleanDetail}` : `HTTP ${status}`;
}
function parseOpenAiModelList(json, format) {
    const rawItems = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const results = [];
    const seen = new Set();
    for (const raw of rawItems) {
        if (typeof raw === 'string') {
            const id = raw.trim();
            if (!id || seen.has(id))
                continue;
            seen.add(id);
            results.push({
                id,
                supportsThinking: (0, providerRegistry_1.isThinkingModelCandidate)(id, format),
                supportsVision: (0, providerRegistry_1.isVisionModelCandidate)(id, format),
                isChatModel: !isNonChatModelId(id),
                source: 'live',
            });
            continue;
        }
        const item = asRecord(raw);
        if (!item)
            continue;
        const rawId = typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : '';
        const id = rawId.trim();
        if (!id || seen.has(id))
            continue;
        seen.add(id);
        const topProvider = asRecord(item.top_provider);
        const architecture = asRecord(item.architecture);
        const effortObj = asRecord(item.effort);
        const reasoningObj = asRecord(item.reasoning);
        const thinkingObj = asRecord(item.thinking);
        const inputModalities = Array.isArray(architecture?.input_modalities)
            ? architecture.input_modalities
            : Array.isArray(item.input_modalities)
                ? item.input_modalities
                : [];
        const outputModalities = Array.isArray(architecture?.output_modalities)
            ? architecture.output_modalities
            : Array.isArray(item.output_modalities)
                ? item.output_modalities
                : [];
        const supportedParams = Array.isArray(item.supported_parameters) ? item.supported_parameters : [];
        const rawEffortLevels = Array.isArray(effortObj?.supported_levels)
            ? effortObj.supported_levels
            : Array.isArray(item.supported_reasoning_efforts)
                ? item.supported_reasoning_efforts
                : Array.isArray(reasoningObj?.supported_levels)
                    ? reasoningObj.supported_levels
                    : Array.isArray(thinkingObj?.supported_levels)
                        ? thinkingObj.supported_levels
                        : [];
        const parsedEffortSet = new Set();
        for (const rawLvl of rawEffortLevels) {
            if (typeof rawLvl !== 'string')
                continue;
            const tok = (0, reasoningPolicy_1.normalizeEffortToken)(rawLvl);
            if (tok)
                parsedEffortSet.add(tok);
        }
        const supportedEfforts = reasoningPolicy_1.EFFORT_LADDER.filter((lvl) => parsedEffortSet.has(lvl));
        const modality = typeof architecture?.modality === 'string' ? architecture.modality.toLowerCase() : '';
        const itemType = typeof item.type === 'string' ? item.type.toLowerCase() : '';
        const contextWindow = asPositiveInt(item.context_length ??
            item.context_window ??
            item.max_model_len ??
            topProvider?.context_length ??
            item.inputTokenLimit);
        const maxOutputTokens = asPositiveInt(item.max_output_tokens ??
            item.max_completion_tokens ??
            topProvider?.max_completion_tokens ??
            item.outputTokenLimit);
        const hasReasoningParam = supportedParams.some((p) => typeof p === 'string' && (p === 'reasoning' || p === 'include_reasoning' || p === 'reasoning_effort')) || rawEffortLevels.length > 0;
        const hasImageInput = inputModalities.some((m) => typeof m === 'string' && m.toLowerCase() === 'image') ||
            modality.includes('image') ||
            item.supports_vision === true;
        const outputModalityStrings = outputModalities.filter((m) => typeof m === 'string' && m.trim().length > 0);
        const isNonChatType = Boolean(itemType && NON_CHAT_TYPE_RE.test(itemType)) ||
            (outputModalityStrings.length > 0 &&
                !outputModalityStrings.some((m) => /(?:^|[/\s_-])(?:text|chat)(?:$|[/\s_-])/i.test(m.trim())));
        const rawDisplayName = typeof item.display_name === 'string' && item.display_name.trim()
            ? item.display_name.trim()
            : typeof item.name === 'string' && item.name.trim() && item.name.trim() !== id
                ? item.name.trim()
                : undefined;
        results.push({
            id,
            ...(rawDisplayName ? { displayName: rawDisplayName } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
            supportsThinking: hasReasoningParam || item.supports_thinking === true || (0, providerRegistry_1.isThinkingModelCandidate)(id, format),
            supportsVision: hasImageInput || (0, providerRegistry_1.isVisionModelCandidate)(id, format),
            isChatModel: !isNonChatType && !isNonChatModelId(id),
            ...(supportedEfforts.length > 0 ? { supportedEfforts } : {}),
            source: 'live',
        });
    }
    return results;
}
function parseGeminiModelList(json) {
    const rawItems = Array.isArray(json?.models) ? json.models : Array.isArray(json?.data) ? json.data : [];
    const results = [];
    const seen = new Set();
    for (const raw of rawItems) {
        const item = asRecord(raw);
        if (!item)
            continue;
        const rawName = typeof item.name === 'string' ? item.name : typeof item.id === 'string' ? item.id : '';
        const id = rawName.trim().replace(/^models\//i, '');
        if (!id || seen.has(id))
            continue;
        seen.add(id);
        const methods = Array.isArray(item.supportedGenerationMethods) ? item.supportedGenerationMethods : undefined;
        const supportsGenerateContent = !methods || methods.some((m) => typeof m === 'string' && /generateContent/i.test(m));
        const contextWindow = asPositiveInt(item.inputTokenLimit);
        const maxOutputTokens = asPositiveInt(item.outputTokenLimit);
        results.push({
            id,
            ...(typeof item.displayName === 'string' && item.displayName.trim()
                ? { displayName: item.displayName.trim() }
                : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
            supportsThinking: (0, providerRegistry_1.isThinkingModelCandidate)(id, 'google'),
            supportsVision: (0, providerRegistry_1.isVisionModelCandidate)(id, 'google'),
            isChatModel: supportsGenerateContent && !isNonChatModelId(id),
            source: 'live',
        });
    }
    return results;
}
function buildStaticFallbackModels(staticIds, format) {
    if (!staticIds?.length)
        return [];
    return staticIds.map((id) => ({
        id,
        ...(format === 'google' ? { contextWindow: 1048576, maxOutputTokens: 65536 } : {}),
        ...(format === 'anthropic' ? { contextWindow: 200000, maxOutputTokens: (0, anthropicAdapter_1.getAnthropicMaxOutput)(id) } : {}),
        supportsThinking: (0, providerRegistry_1.isThinkingModelCandidate)(id, format),
        supportsVision: (0, providerRegistry_1.isVisionModelCandidate)(id, format),
        isChatModel: true,
        source: 'static-fallback',
    }));
}
async function discoverProviderModels(options) {
    const { dataDirectory, scopeKey, providerId: rawProviderId, baseUrl: rawBaseUrl, apiKey = '', apiMode: explicitApiMode, headers = {}, allowUnauthorized = false, forceRefresh = false, timeoutMs = DEFAULT_TIMEOUT_MS, ttlMs = DEFAULT_CACHE_TTL_MS, } = options;
    const providerId = (0, providerRegistry_1.normalizeProviderId)(rawProviderId || scopeKey) || 'custom';
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const cleanBase = (rawBaseUrl || preset?.defaultBaseUrl || '').trim().replace(/\/+$/, '');
    const now = Date.now();
    if (!cleanBase) {
        return {
            success: false,
            scopeKey,
            providerId,
            models: [],
            resolvedBaseUrl: '',
            fetchedAt: now,
            error: '缺少 Base URL，请先填写接口地址。',
        };
    }
    if ((0, providerRegistry_1.hasUnreplacedUrlPlaceholder)(cleanBase)) {
        return {
            success: false,
            scopeKey,
            providerId,
            models: [],
            resolvedBaseUrl: cleanBase,
            fetchedAt: now,
            error: '请先将 Base URL 中的 <PROJECT_ID> 替换为你的 GCP 项目 ID（若仅使用 gemini-3.8-flash，也可改用 https://aiplatform.googleapis.com/v1beta1/publishers/google）。',
        };
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(cleanBase);
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            return {
                success: false,
                scopeKey,
                providerId,
                models: [],
                resolvedBaseUrl: cleanBase,
                fetchedAt: now,
                error: `无效的协议 (${parsedUrl.protocol})，仅支持 http/https。`,
            };
        }
    }
    catch {
        return {
            success: false,
            scopeKey,
            providerId,
            models: [],
            resolvedBaseUrl: cleanBase,
            fetchedAt: now,
            error: `Base URL 格式无效: ${cleanBase}`,
        };
    }
    if (dataDirectory && !forceRefresh) {
        const cached = readDiscoveryCache(dataDirectory, scopeKey, cleanBase, apiKey, ttlMs);
        if (cached && cached.models.length > 0 && !cached.usedFallback) {
            return cached;
        }
    }
    const detectedMode = (0, providerRegistry_1.detectApiModeForUrl)(cleanBase);
    const apiMode = explicitApiMode || detectedMode || preset?.apiMode || 'chat_completions';
    const format = (0, providerRegistry_1.apiModeToFormat)(apiMode);
    const extraHeaders = { ...(preset?.defaultHeaders || {}), ...headers };
    let lastError = '';
    let lastStatus = 0;
    let lastProbedUrl = '';
    const finishLive = (models, resolvedBase, probedUrl) => {
        const result = {
            success: true,
            scopeKey,
            providerId,
            models,
            resolvedBaseUrl: sanitizeUrlForDisplay(resolvedBase),
            probedUrl: sanitizeUrlForDisplay(probedUrl),
            usedFallback: false,
            fromCache: false,
            fetchedAt: Date.now(),
        };
        (0, reasoningPolicy_1.clearRuntimeEffortCapsForUrl)(resolvedBase);
        if (cleanBase !== resolvedBase)
            (0, reasoningPolicy_1.clearRuntimeEffortCapsForUrl)(cleanBase);
        (0, reasoningPolicy_1.syncDiscoveredModelEfforts)(resolvedBase, models);
        if (cleanBase !== resolvedBase)
            (0, reasoningPolicy_1.syncDiscoveredModelEfforts)(cleanBase, models);
        if (dataDirectory && models.length > 0) {
            writeCacheEntry(dataDirectory, buildCacheKey(scopeKey, cleanBase, apiKey), result);
        }
        return result;
    };
    if (apiMode === 'gemini_native') {
        const normalizedGeminiBase = (0, geminiNativeAdapter_1.normalizeGeminiBaseUrl)(cleanBase);
        const sanitizedGeminiBase = sanitizeUrlForDisplay(normalizedGeminiBase);
        const listUrl = `${normalizedGeminiBase}/models?pageSize=200`;
        const attempts = [
            {
                url: listUrl,
                reqHeaders: { ...extraHeaders, ...(apiKey ? { 'x-goog-api-key': apiKey } : {}) },
            },
        ];
        if (apiKey) {
            attempts.push({
                url: `${listUrl}&key=${encodeURIComponent(apiKey)}`,
                reqHeaders: { ...extraHeaders },
            });
        }
        for (const attempt of attempts) {
            lastProbedUrl = sanitizeUrlForDisplay(attempt.url);
            try {
                const res = await httpGetJson(attempt.url, attempt.reqHeaders, timeoutMs, allowUnauthorized);
                lastStatus = res.status;
                if (res.status >= 200 && res.status < 300 && res.json) {
                    const models = parseGeminiModelList(res.json);
                    if (models.length > 0) {
                        return finishLive(models, normalizedGeminiBase, attempt.url);
                    }
                }
                lastError = summarizeHttpError(res.status, res.body);
                if (res.status === 401 || res.status === 403)
                    break;
            }
            catch (error) {
                lastError = redactErrorMessage(error instanceof Error ? error.message : String(error));
            }
        }
        const vertexListOauthOnly = ((0, providerRegistry_1.isVertexExpressUrl)(cleanBase) || providerId === 'vertex-express') &&
            Boolean(apiKey.trim()) &&
            lastStatus === 401 &&
            /api keys are not supported by this api|expected oauth2 access token/i.test(lastError);
        const authRejected = !vertexListOauthOnly &&
            (lastStatus === 401 ||
                lastStatus === 403 ||
                lastStatus === 0 ||
                /api[_\s-]*key[_\s-]*(?:invalid|not valid)|permission[_\s-]*denied|unauthorized|forbidden/i.test(lastError));
        const fallback = buildStaticFallbackModels(preset?.staticFallbackModels, format);
        if (fallback.length > 0 &&
            !authRejected &&
            (vertexListOauthOnly || [404, 405, 501].includes(lastStatus) || (0, providerRegistry_1.isVertexExpressUrl)(cleanBase))) {
            return {
                success: true,
                scopeKey,
                providerId,
                models: fallback,
                resolvedBaseUrl: sanitizedGeminiBase,
                probedUrl: lastProbedUrl,
                usedFallback: true,
                fromCache: false,
                fetchedAt: Date.now(),
                error: vertexListOauthOnly
                    ? 'Vertex AI Express 的 /models 列举接口仅支持 OAuth2（不影响 AQ. 密钥正常对话），已自动加载常用 Gemini 模型清单（也可下方手动输入模型 ID）。'
                    : '该端点未开放 /models 枚举接口，已加载常用模型清单（也可下方手动输入模型 ID）。',
            };
        }
        return {
            success: false,
            scopeKey,
            providerId,
            models: [],
            resolvedBaseUrl: sanitizedGeminiBase,
            probedUrl: lastProbedUrl,
            fetchedAt: Date.now(),
            error: lastError || '未能识别任何 Gemini 模型。',
        };
    }
    if (apiMode === 'anthropic_messages') {
        const baseClean = cleanBase.replace(/\/+$/, '').replace(ENDPOINT_SUFFIX_RE, '');
        const sanitizedBase = sanitizeUrlForDisplay(baseClean);
        const candidates = baseClean.endsWith('/v1')
            ? [`${baseClean}/models`]
            : [`${baseClean}/v1/models`, `${baseClean}/models`];
        const reqHeaders = {
            ...extraHeaders,
            'anthropic-version': '2023-06-01',
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
        };
        for (const url of candidates) {
            lastProbedUrl = sanitizeUrlForDisplay(url);
            try {
                const res = await httpGetJson(url, reqHeaders, timeoutMs, allowUnauthorized);
                lastStatus = res.status;
                if (res.status >= 200 && res.status < 300 && res.json) {
                    const models = parseOpenAiModelList(res.json, 'anthropic').map((m) => ({
                        ...m,
                        maxOutputTokens: m.maxOutputTokens ?? (0, anthropicAdapter_1.getAnthropicMaxOutput)(m.id),
                        contextWindow: m.contextWindow ?? 200000,
                    }));
                    if (models.length > 0) {
                        return finishLive(models, baseClean, url);
                    }
                }
                lastError = summarizeHttpError(res.status, res.body);
                if (res.status === 401 || res.status === 403)
                    break;
            }
            catch (error) {
                lastError = redactErrorMessage(error instanceof Error ? error.message : String(error));
            }
        }
        const fallback = buildStaticFallbackModels(preset?.staticFallbackModels, 'anthropic');
        if (fallback.length > 0 && [404, 405, 501].includes(lastStatus)) {
            return {
                success: true,
                scopeKey,
                providerId,
                models: fallback,
                resolvedBaseUrl: sanitizedBase,
                probedUrl: lastProbedUrl,
                usedFallback: true,
                fromCache: false,
                fetchedAt: Date.now(),
                error: '该 Anthropic 兼容端点未开放 /models 枚举接口，已加载内置推荐模型清单（可手动补充模型 ID）。',
            };
        }
        return {
            success: false,
            scopeKey,
            providerId,
            models: [],
            resolvedBaseUrl: sanitizedBase,
            probedUrl: lastProbedUrl,
            fetchedAt: Date.now(),
            error: lastError || '未能拉取模型列表。',
        };
    }
    // OpenAI Chat Completions / Codex Responses / Ollama
    const modelsBase = cleanBase.replace(ENDPOINT_SUFFIX_RE, '');
    const sanitizedCleanBase = sanitizeUrlForDisplay(modelsBase);
    const baseCandidates = [modelsBase];
    const alternateBase = modelsBase.endsWith('/v1') ? modelsBase.slice(0, -3).replace(/\/+$/, '') : `${modelsBase}/v1`;
    if (alternateBase && alternateBase !== modelsBase) {
        baseCandidates.push(alternateBase);
    }
    const reqHeaders = {
        ...extraHeaders,
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    for (const candidateBase of baseCandidates) {
        const url = `${candidateBase}/models`;
        lastProbedUrl = sanitizeUrlForDisplay(url);
        try {
            const res = await httpGetJson(url, reqHeaders, timeoutMs, allowUnauthorized);
            lastStatus = res.status;
            if (res.status >= 200 && res.status < 300 && res.json) {
                const models = parseOpenAiModelList(res.json, format);
                if (models.length > 0) {
                    return finishLive(models, candidateBase, url);
                }
            }
            lastError = summarizeHttpError(res.status, res.body);
            if (res.status === 401 || res.status === 403)
                break;
        }
        catch (error) {
            lastError = redactErrorMessage(error instanceof Error ? error.message : String(error));
        }
    }
    if (lastStatus !== 401 &&
        lastStatus !== 403 &&
        (providerId === 'ollama' || providerId === 'ollama-cloud' || /11434|ollama/i.test(cleanBase))) {
        const tagsUrl = `${parsedUrl.origin}/api/tags`;
        lastProbedUrl = sanitizeUrlForDisplay(tagsUrl);
        try {
            const res = await httpGetJson(tagsUrl, reqHeaders, timeoutMs, allowUnauthorized);
            lastStatus = res.status;
            if (res.status >= 200 && res.status < 300 && res.json) {
                const models = parseOpenAiModelList(res.json, format);
                if (models.length > 0) {
                    return finishLive(models, cleanBase, tagsUrl);
                }
            }
            else {
                lastError = summarizeHttpError(res.status, res.body);
            }
        }
        catch (error) {
            lastError = redactErrorMessage(error instanceof Error ? error.message : String(error));
        }
    }
    const fallback = buildStaticFallbackModels(preset?.staticFallbackModels, format);
    if (fallback.length > 0 && [404, 405, 501].includes(lastStatus)) {
        return {
            success: true,
            scopeKey,
            providerId,
            models: fallback,
            resolvedBaseUrl: sanitizedCleanBase,
            probedUrl: lastProbedUrl,
            usedFallback: true,
            fromCache: false,
            fetchedAt: Date.now(),
            error: '该端点未开放 /models 接口，已加载常用模型清单（可手动补充模型 ID）。',
        };
    }
    return {
        success: false,
        scopeKey,
        providerId,
        models: [],
        resolvedBaseUrl: sanitizedCleanBase,
        probedUrl: lastProbedUrl,
        fetchedAt: Date.now(),
        error: lastError || '未能拉取模型列表，请检查 API Key、Base URL 与网络连通性。',
    };
}
//# sourceMappingURL=modelDiscovery.js.map