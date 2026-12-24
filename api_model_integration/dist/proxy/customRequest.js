"use strict";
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
exports.StreamUsageTracker = void 0;
exports.clearCompatibilityCache = clearCompatibilityCache;
exports.getProxyMetrics = getProxyMetrics;
exports.stopCustomRequests = stopCustomRequests;
exports.summarizeUpstreamErrorForLog = summarizeUpstreamErrorForLog;
exports.sanitizePayloadForDump = sanitizePayloadForDump;
exports.buildFallbackChain = buildFallbackChain;
exports.runCustomModelRequest = runCustomModelRequest;
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const electron_log_1 = __importDefault(require("electron-log"));
const crypto_1 = require("crypto");
const string_decoder_1 = require("string_decoder");
const providerRegistry_1 = require("../hermes/providerRegistry");
const geminiNativeAdapter_1 = require("../hermes/geminiNativeAdapter");
const diagnostics_1 = require("../diagnostics");
const registry = __importStar(require("./registry"));
const circuitBreaker_1 = require("./circuitBreaker");
const requestOptions_1 = require("./requestOptions");
const reasoningPolicy_1 = require("../hermes/reasoningPolicy");
const shared_1 = require("./shared");
const utils_1 = require("./translators/utils");
const google_1 = require("./translators/google");
const anthropic_1 = require("./translators/anthropic");
const artifactMetadata_1 = require("./artifactMetadata");
const images_1 = require("./translators/images");
const modelUtils_1 = require("./modelUtils");
const subagentRouting_1 = require("./subagentRouting");
const subagentModels_1 = require("./subagentModels");
const reasoningReplay_1 = require("./reasoningReplay");
const outboundProxy_1 = require("./outboundProxy");
const xaiOAuth_1 = require("../hermes/xaiOAuth");
const planOAuth_1 = require("../hermes/planOAuth");
const hasResponsesSubstantiveItem = (item) => {
    if (!item || typeof item !== 'object')
        return false;
    if (item.type === 'function_call')
        return true;
    if (Array.isArray(item.content)) {
        for (const part of item.content) {
            if (part && ((typeof part.text === 'string' && part.text.length > 0) || (typeof part.refusal === 'string' && part.refusal.length > 0))) {
                return true;
            }
        }
    }
    if (Array.isArray(item.summary)) {
        for (const part of item.summary) {
            if (part && typeof part.text === 'string' && part.text.length > 0)
                return true;
        }
    }
    return false;
};
const circuits = new circuitBreaker_1.CircuitBreaker();
const MAX_COMPAT_CACHE_ENTRIES = 512;
const endpointCompatCache = new Map();
function getEndpointCompatFlags(key) {
    const existing = endpointCompatCache.get(key);
    if (existing)
        return existing;
    return {};
}
function updateEndpointCompatFlags(key, patch) {
    const next = { ...getEndpointCompatFlags(key), ...patch };
    endpointCompatCache.delete(key);
    while (endpointCompatCache.size >= MAX_COMPAT_CACHE_ENTRIES) {
        const oldest = endpointCompatCache.keys().next().value;
        if (oldest === undefined)
            break;
        endpointCompatCache.delete(oldest);
    }
    endpointCompatCache.set(key, next);
    return next;
}
function clearCompatibilityCache() {
    endpointCompatCache.clear();
}
const controllers = new Set();
const counts = {
    requests: 0,
    active: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    upstreamAttempts: 0,
    retries: 0,
    signatureSentinelRetries: 0,
    fallbacks: 0,
    circuitSkips: 0,
};
function getProxyMetrics() {
    return { ...counts, circuits: circuits.snapshot() };
}
function stopCustomRequests() {
    for (const controller of controllers)
        controller.abort();
    reasoningReplay_1.reasoningReplayCache.clear();
    endpointCompatCache.clear();
}
class StreamReasoningRetryError extends Error {
    constructor() {
        super('Retry request after reasoning effort downgrade.');
        this.name = 'StreamReasoningRetryError';
    }
}
class UpstreamError extends Error {
    constructor(message, status = 502, retryable = true, retryAfter = 0, mayFallback = true) {
        super(message);
        this.status = status;
        this.retryable = retryable;
        this.retryAfter = retryAfter;
        this.mayFallback = mayFallback;
    }
}
function asUpstreamError(error) {
    if (error instanceof subagentRouting_1.SubagentRoutingError)
        return new UpstreamError(error.message, error.status, false, 0, false);
    return error instanceof UpstreamError ? error : new UpstreamError('Upstream connection failed.');
}
function clearRequestState(key) {
    shared_1.activeStreamContexts.delete(key);
    shared_1.modelReasoningContent.delete(key);
    shared_1.modelToolCallIds.delete(key);
    for (const timestamps of Object.values(shared_1.stateTimestamps))
        timestamps.delete(key);
}
function envelope(value, cloud) {
    return cloud ? { response: value, traceId: '', metadata: {} } : value;
}
function validateToolArguments(value) {
    let parsed = value;
    try {
        if (typeof value === 'string')
            parsed = JSON.parse(value || '{}');
    }
    catch {
        throw new UpstreamError('Upstream returned incomplete tool arguments.', 502, false, 0, false);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new UpstreamError('Upstream returned invalid tool arguments.', 502, false, 0, false);
}
/** Read only a bounded error body for classification; never expose or persist its contents. */
async function boundedErrorBody(upstream) {
    const chunks = [];
    let size = 0;
    const limit = 16 * 1024;
    const timer = setTimeout(() => upstream.destroy(), 1000);
    timer.unref();
    try {
        for await (const chunk of upstream) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const bounded = bytes.subarray(0, limit - size);
            chunks.push(bounded);
            size += bounded.length;
            if (size >= limit)
                break;
        }
    }
    catch {
        // Diagnostics must not replace the original HTTP status on a broken response.
    }
    finally {
        clearTimeout(timer);
        upstream.destroy();
    }
    return Buffer.concat(chunks).toString('utf8').trim();
}
/** Classify schema errors without returning provider text, credentials or echoed prompts. */
function toolSchemaErrorHint(body) {
    let message = body;
    if (message.startsWith('{') || message.startsWith('[')) {
        try {
            const data = JSON.parse(message);
            message = [
                data?.message,
                data?.error?.message,
                ...(Array.isArray(data?.errors) ? data.errors.map((item) => item?.message) : []),
            ]
                .filter((value) => typeof value === 'string')
                .join('\n');
        }
        catch {
            return '';
        }
    }
    if (!/\b(?:schema|parameters)\b/i.test(message) || !/\b(?:invalid|rejected|not of type|must be)\b/i.test(message))
        return '';
    const bounds = [
        'minLength',
        'maxLength',
        'minItems',
        'maxItems',
        'minProperties',
        'maxProperties',
        'minContains',
        'maxContains',
    ].filter((keyword) => new RegExp(`\\b${keyword}\\b`).test(message));
    return bounds.length
        ? ` Tool schema rejected; check non-negative integer constraints (${bounds.join(', ')}).`
        : ' Tool schema rejected; check the declared parameter types and constraints.';
}
const MAX_ERROR_LOG_LENGTH = 400;
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
function nonNegativeFinite(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function redactSensitiveText(text) {
    return text
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=:-]+/gi, 'Bearer [REDACTED]')
        .replace(/\bAIza[A-Za-z0-9_-]+/g, '[REDACTED]')
        .replace(/\bAQ\.[A-Za-z0-9._-]+/g, '[REDACTED]')
        .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
        .replace(/\b1\/\/[A-Za-z0-9._-]+/g, '[REDACTED]')
        .replace(/\bGOCSPX-[A-Za-z0-9._-]+/g, '[REDACTED]')
        .replace(/\b(?:sk|nvapi|gsk|xai|hf|ghp|github_pat)[-_][A-Za-z0-9_-]+/g, '[REDACTED]')
        .replace(/([?&](?:key|api[-_]?key|access_token|token)=)[^&\s"',;)}\][]+/gi, '$1[REDACTED]')
        .replace(/("(?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|authorization|token|secret)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi, '$1[REDACTED]$3');
}
/** Parse structured provider error metadata or truncate plain text while redacting secrets. */
function summarizeUpstreamErrorForLog(errorBody) {
    const trimmed = (errorBody || '').trim();
    if (!trimmed)
        return '(body not captured)';
    let summary;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            const parsed = asRecord(JSON.parse(trimmed));
            if (parsed) {
                const errObj = asRecord(parsed.error);
                const code = errObj?.code ?? parsed.code;
                const status = errObj?.status ?? parsed.status;
                const type = errObj?.type ?? parsed.type;
                const detailText = typeof parsed.detail === 'string'
                    ? parsed.detail
                    : Array.isArray(parsed.detail)
                        ? parsed.detail
                            .map((item) => {
                            const entry = asRecord(item);
                            return (typeof entry?.msg === 'string' && entry.msg) || (typeof entry?.message === 'string' && entry.message) || '';
                        })
                            .filter(Boolean)
                            .join('; ')
                        : '';
                const rawMessage = (typeof errObj?.message === 'string' && errObj.message) ||
                    (typeof parsed.error === 'string' && parsed.error) ||
                    (typeof parsed.message === 'string' && parsed.message) ||
                    detailText;
                const meta = [
                    code !== undefined && code !== null ? `code=${String(code)}` : '',
                    typeof status === 'string' && status ? `status=${status}` : '',
                    typeof type === 'string' && type ? `type=${type}` : '',
                ].filter(Boolean);
                const parts = [...meta, rawMessage].filter(Boolean);
                if (parts.length)
                    summary = parts.join(' ');
            }
        }
        catch {
            // Fall through to redacted plain-text truncation.
        }
    }
    const collapsed = redactSensitiveText(summary ?? trimmed)
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (collapsed.length <= MAX_ERROR_LOG_LENGTH)
        return collapsed;
    return `${collapsed.slice(0, MAX_ERROR_LOG_LENGTH - 3)}...`;
}
/** Return a copy of an outgoing request payload with inlineData base64 blobs stripped. */
function sanitizePayloadForDump(value) {
    if (Array.isArray(value))
        return value.map(sanitizePayloadForDump);
    const record = asRecord(value);
    if (!record)
        return value;
    const copy = {};
    for (const [key, entry] of Object.entries(record)) {
        if (key === 'inlineData') {
            const inline = asRecord(entry);
            if (inline && typeof inline.data === 'string' && inline.data.length > 0) {
                copy[key] = { ...inline, data: `<omitted ${inline.data.length} chars>` };
                continue;
            }
        }
        if (key === 'image_url') {
            const img = asRecord(entry);
            if (img && typeof img.url === 'string' && /^data:/i.test(img.url)) {
                copy[key] = { ...img, url: `<omitted ${img.url.length} chars>` };
                continue;
            }
        }
        if (key === 'fileData') {
            const fileData = asRecord(entry);
            if (fileData && typeof fileData.fileUri === 'string' && /^data:/i.test(fileData.fileUri)) {
                copy[key] = { ...fileData, fileUri: `<omitted ${fileData.fileUri.length} chars>` };
                continue;
            }
        }
        if (key === 'source') {
            const src = asRecord(entry);
            if (src && src.type === 'base64' && typeof src.data === 'string' && src.data.length > 0) {
                copy[key] = { ...src, data: `<omitted ${src.data.length} chars>` };
                continue;
            }
        }
        copy[key] = sanitizePayloadForDump(entry);
    }
    return copy;
}
/** Accumulates provider usage across streaming SSE events (including null-mapped usage chunks). */
class StreamUsageTracker {
    constructor() {
        this.hasData = false;
        this.googleMeta = {};
    }
    observe(chunk, format) {
        if (format === 'google') {
            const meta = asRecord(chunk.usageMetadata);
            if (!meta)
                return false;
            this.hasData = true;
            this.format = 'google';
            Object.assign(this.googleMeta, meta);
            return true;
        }
        if (format === 'openai') {
            const u = asRecord(chunk.usage);
            if (!u)
                return false;
            const p = nonNegativeFinite(u.prompt_tokens);
            const c = nonNegativeFinite(u.completion_tokens);
            const t = nonNegativeFinite(u.total_tokens);
            const cached = nonNegativeFinite(asRecord(u.prompt_tokens_details)?.cached_tokens) ??
                nonNegativeFinite(u.prompt_cache_hit_tokens);
            if (p === undefined && c === undefined && t === undefined && cached === undefined)
                return false;
            this.hasData = true;
            this.format = 'openai';
            if (p !== undefined)
                this.prompt = p;
            if (c !== undefined)
                this.candidates = c;
            if (cached !== undefined)
                this.cached = cached;
            if (t !== undefined)
                this.total = t;
            else if (p !== undefined || c !== undefined)
                this.total = (this.prompt ?? 0) + (this.candidates ?? 0);
            return true;
        }
        if (format === 'responses') {
            const response = asRecord(chunk.response);
            const u = asRecord(response?.usage) ?? asRecord(chunk.usage);
            if (!u)
                return false;
            const input = nonNegativeFinite(u.input_tokens);
            const output = nonNegativeFinite(u.output_tokens);
            const total = nonNegativeFinite(u.total_tokens);
            const cached = nonNegativeFinite(asRecord(u.input_tokens_details)?.cached_tokens);
            if (input === undefined && output === undefined && total === undefined && cached === undefined) {
                return false;
            }
            this.hasData = true;
            this.format = 'openai';
            if (input !== undefined)
                this.prompt = input;
            if (output !== undefined)
                this.candidates = output;
            if (cached !== undefined)
                this.cached = cached;
            if (total !== undefined)
                this.total = total;
            else if (input !== undefined || output !== undefined)
                this.total = (this.prompt ?? 0) + (this.candidates ?? 0);
            return true;
        }
        const u = asRecord(chunk.usage) ?? asRecord(asRecord(chunk.message)?.usage);
        if (!u)
            return false;
        const input = nonNegativeFinite(u.input_tokens);
        const cacheRead = nonNegativeFinite(u.cache_read_input_tokens);
        const cacheCreate = nonNegativeFinite(u.cache_creation_input_tokens);
        const output = nonNegativeFinite(u.output_tokens);
        if (input === undefined && cacheRead === undefined && cacheCreate === undefined && output === undefined) {
            return false;
        }
        this.hasData = true;
        this.format = 'anthropic';
        if (input !== undefined)
            this.anthInput = input;
        if (cacheRead !== undefined) {
            this.anthCacheRead = cacheRead;
            this.cached = cacheRead;
        }
        if (cacheCreate !== undefined)
            this.anthCacheCreate = cacheCreate;
        if (input !== undefined || cacheRead !== undefined || cacheCreate !== undefined) {
            this.prompt = (this.anthInput ?? 0) + (this.anthCacheRead ?? 0) + (this.anthCacheCreate ?? 0);
        }
        if (output !== undefined)
            this.candidates = output;
        this.total = (this.prompt ?? 0) + (this.candidates ?? 0);
        return true;
    }
    snapshot() {
        if (!this.hasData)
            return undefined;
        if (this.format === 'google')
            return { ...this.googleMeta };
        const promptTokenCount = this.prompt ?? 0;
        const candidatesTokenCount = this.candidates ?? 0;
        const result = {
            promptTokenCount,
            candidatesTokenCount,
            totalTokenCount: this.total ?? promptTokenCount + candidatesTokenCount,
        };
        if (this.cached !== undefined)
            result.cachedContentTokenCount = this.cached;
        return result;
    }
    hasCompletionUsage() {
        return (this.candidates ?? 0) > 0;
    }
}
exports.StreamUsageTracker = StreamUsageTracker;
function delay(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new Error('Cancelled'));
            return;
        }
        const abort = () => {
            clearTimeout(timer);
            reject(new Error('Cancelled'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort);
            resolve();
        }, ms);
        signal.addEventListener('abort', abort, { once: true });
    });
}
function waitForDrain(res) {
    if (!res.writableNeedDrain)
        return Promise.resolve();
    return new Promise((resolve, reject) => {
        const drain = () => {
            res.removeListener('close', closed);
            resolve();
        };
        const closed = () => {
            res.removeListener('drain', drain);
            reject(new Error('Cancelled'));
        };
        res.once('drain', drain);
        res.once('close', closed);
    });
}
function buildFallbackChain(primary, allModels) {
    const names = new Set([primary.name]);
    const chain = [primary];
    for (const name of primary.fallbackModels || []) {
        const model = allModels.find((candidate) => candidate.name === name && candidate.enabled !== false);
        if (model && !names.has(name)) {
            names.add(name);
            chain.push(model);
        }
    }
    return chain;
}
/** The sole retry/fallback owner; nothing is retried after any model output was received. */
async function runCustomModelRequest(res, primary, originalBody, isStream, allModels, cloudEnvelope = true, kind = 'request', preparedRequest) {
    const resolveSubagent = (selector) => (0, subagentModels_1.resolveConfiguredSubagentModel)(allModels, selector)?.name;
    let prepared;
    try {
        prepared = preparedRequest
            ? { ...preparedRequest, body: originalBody }
            : subagentRouting_1.subagentRouting.prepareRequest(originalBody, resolveSubagent);
        originalBody = prepared.body;
        if (prepared.modelName)
            primary = (0, subagentModels_1.resolveConfiguredSubagentModel)(allModels, prepared.modelName);
    }
    catch (error) {
        res.writeHead(error instanceof subagentRouting_1.SubagentRoutingError ? error.status : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            error: { message: error instanceof subagentRouting_1.SubagentRoutingError ? error.message : 'Invalid subagent routing request.' },
        }));
        return;
    }
    // Resolve once before trimming/translating; retries and fallback providers
    // must preserve the primary model's choice for this compaction operation.
    const compactionEffort = (0, requestOptions_1.isAntigravityCompactionRequest)(originalBody) ? primary.compactionReasoningEffort : undefined;
    const toolSchemas = (0, utils_1.collectToolSchemas)(originalBody);
    const artifactContext = (0, artifactMetadata_1.collectArtifactContext)(originalBody, toolSchemas);
    const controller = new AbortController();
    const { signal } = controller;
    controllers.add(controller);
    counts.requests += 1;
    counts.active += 1;
    const onClose = () => {
        if (!res.writableEnded)
            controller.abort();
    };
    res.once('close', onClose);
    let completed = false;
    let upstreamOutput = false;
    const deadline = Date.now() + (primary.retryBudgetMs ?? Math.max(primary.timeout ?? 120000, 120000));
    let failure = new UpstreamError('No configured model is currently available.', 503);
    let effectiveModel = primary;
    // One-shot recovery: once the upstream rejects replayed thought signatures,
    // every later attempt for this request sends the skip-sentinel form instead.
    let forceSignatureSentinel = false;
    // One-shot recovery: once an Anthropic-compatible gateway rejects prompt
    // caching breakpoints (`cache_control` / array `system`), strip them for retries.
    let disableAnthropicCacheControl = false;
    // Request-local flags combined with process-level per-(format, url, model) compatibility cache.
    let disableOpenAIStreamOptions = false;
    let disablePromptCacheKey = false;
    let disableUnsupportedTemperature = false;
    const diagnostic = (0, diagnostics_1.beginDiagnosticRequest)({
        model: primary.name,
        provider: primary.provider,
        stream: isStream,
        kind,
    });
    const writeCandidate = (candidate, usageMetadata) => {
        if (signal.aborted || res.destroyed)
            throw new Error('Cancelled');
        prepared.context.modelName = effectiveModel.name;
        const routed = subagentRouting_1.subagentRouting.rewriteCandidate(candidate, prepared.context, resolveSubagent);
        if (!res.headersSent)
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'X-Accel-Buffering': 'no',
            });
        res.write(`data: ${JSON.stringify(envelope({ candidates: [routed], ...(usageMetadata ? { usageMetadata } : {}) }, cloudEnvelope))}\n\n`);
    };
    try {
        const chain = buildFallbackChain(primary, allModels);
        modelLoop: for (let modelIndex = 0; modelIndex < chain.length; modelIndex++) {
            const model = chain[modelIndex];
            if (signal.aborted)
                break;
            if (Date.now() >= deadline) {
                failure = new UpstreamError('Request retry budget exhausted.', 504, false);
                break;
            }
            // Only enforce circuit-breaker skipping when a fallback model exists in the chain
            // or the user explicitly enabled circuit breaking; skipping the sole configured model
            // would otherwise turn transient errors into misleading 503s ("No configured model...").
            const useCircuitBreaker = model.circuitBreaker?.enabled === true ||
                (model.circuitBreaker?.enabled !== false && chain.length > 1);
            // Include transport configuration so editing a broken endpoint does not retain its open circuit.
            const circuitKey = JSON.stringify([model.name, model.apiUrl, model.apiFormat || model.provider]);
            if (useCircuitBreaker && !circuits.acquire(circuitKey, model.circuitBreaker)) {
                counts.circuitSkips += 1;
                electron_log_1.default.warn(`[Proxy] Circuit open, skipping custom model ${model.name}`);
                continue;
            }
            if (modelIndex > 0)
                counts.fallbacks += 1;
            let modelFailed = false;
            let reasoningOverride = undefined;
            let reasoningDowngradeRetries = 0;
            let genericReasoningProbes = 0;
            let pendingRuntimeCap = undefined;
            const MAX_REASONING_DOWNGRADE_RETRIES = 5;
            const MAX_GENERIC_REASONING_PROBES = 2;
            const retries = kind === 'generation-test' ? 0 : Math.min(5, Math.max(0, model.maxRetries ?? 3));
            for (let attempt = 0; attempt <= retries; attempt++) {
                const stateKey = (0, crypto_1.randomUUID)();
                let replayReasoning = '';
                const replayCalls = [];
                let replayOverflow = false;
                const observeCandidate = (candidate) => {
                    const parts = candidate?.content?.parts;
                    for (const part of parts || []) {
                        if (replayOverflow)
                            break;
                        if (part.thought === true && typeof part.text === 'string')
                            replayReasoning += part.text;
                        if (part.functionCall)
                            replayCalls.push(part);
                        if (replayReasoning.length > 256 * 1024 || replayCalls.length > 128) {
                            replayOverflow = true;
                            replayReasoning = '';
                            replayCalls.length = 0;
                        }
                    }
                };
                let request;
                let totalTimer;
                let loggedHttpError = false;
                let retriedXaiOAuthRefresh = false;
                const abort = () => request?.destroy(new Error('Cancelled'));
                try {
                    if (signal.aborted)
                        break;
                    const remaining = deadline - Date.now();
                    if (remaining <= 0)
                        throw new UpstreamError('Request retry budget exhausted.', 504, false);
                    effectiveModel = model;
                    diagnostic.resetUsage();
                    const format = (0, providerRegistry_1.resolveApiFormat)(model.provider, model.apiFormat, model.apiUrl);
                    const externalName = model.externalModelName || model.name.replace(/^models\//, '');
                    const compatKey = JSON.stringify([format, model.apiUrl, externalName]);
                    const cachedCompat = getEndpointCompatFlags(compatKey);
                    const effectiveDisableStreamOptions = disableOpenAIStreamOptions || Boolean(cachedCompat.disableStreamOptions);
                    const effectiveDisablePromptCacheKey = disablePromptCacheKey || Boolean(cachedCompat.disablePromptCacheKey);
                    const effectiveDisableTemperature = disableUnsupportedTemperature || Boolean(cachedCompat.disableTemperature);
                    let payload;
                    let lastEffortResolution;
                    let url;
                    let headers;
                    try {
                        const outputBudget = model.maxOutputTokens ??
                            Number(originalBody.generationConfig?.maxOutputTokens ||
                                (model.contextWindow ? Math.min(4000, Math.max(1, Math.floor(model.contextWindow / 4))) : 0));
                        const history = format === 'openai' ? reasoningReplay_1.reasoningReplayCache.restore(originalBody, model) : originalBody;
                        const prompted = (0, requestOptions_1.appendModelSystemPrompt)(history, model.systemPrompt);
                        const guardedBody = format === 'google'
                            ? prompted
                            : (0, images_1.omitUnsupportedToolImages)(prompted, (0, modelUtils_1.detectModelCapabilities)(model).supportsImages);
                        const body = (0, requestOptions_1.trimContext)(guardedBody, model.contextWindow, outputBudget);
                        const applied = (0, requestOptions_1.applyRequestOptionsWithRouting)(registry.translateRequest(model.provider, body, externalName, format, stateKey, model.apiUrl), model, format, isStream, compactionEffort, reasoningOverride);
                        payload = applied.payload;
                        const bodyRecord = originalBody;
                        const labelsRecord = asRecord(bodyRecord.labels);
                        const conversationIdentity = labelsRecord?.cascade_id ?? bodyRecord.conversationId ?? bodyRecord.sessionId;
                        if (format === 'responses') {
                            if (!effectiveDisablePromptCacheKey && payload.prompt_cache_key === undefined) {
                                const cacheSeed = conversationIdentity
                                    ? String(conversationIdentity)
                                    : (0, crypto_1.createHash)('sha256')
                                        .update(JSON.stringify({ instructions: payload.instructions, tools: payload.tools }))
                                        .digest('hex');
                                payload.prompt_cache_key = (0, crypto_1.createHash)('sha256')
                                    .update(`antigravity-responses:${model.name}:${cacheSeed}`)
                                    .digest('hex')
                                    .slice(0, 64);
                            }
                        }
                        else if (format === 'openai') {
                            // Do not globally inject prompt_cache_key on OpenAI Chat Completions because many
                            // OpenAI-compatible gateways reject unknown top-level fields with HTTP 400.
                            if (isStream && !effectiveDisableStreamOptions && payload.stream_options === undefined) {
                                payload.stream_options = { include_usage: true };
                            }
                        }
                        lastEffortResolution = applied.effortResolution;
                        const target = model.rawUrl
                            ? model.apiUrl
                            : registry.getProviderUrl(model.apiUrl, externalName, isStream, registry.getTranslator(model.provider, format, model.apiUrl));
                        url = new URL(target);
                        if (!['http:', 'https:'].includes(url.protocol))
                            throw new Error('Unsupported endpoint protocol');
                        headers = {
                            'Accept-Encoding': 'identity',
                            ...registry.getProviderHeaders(model.provider, model.apiKey, format, model.apiUrl),
                        };
                        if ((0, planOAuth_1.isPlanOAuthProviderId)(model.provider)) {
                            const planHome = (process.platform === 'win32' ? process.env.USERPROFILE || process.env.HOME : process.env.HOME) ||
                                os.homedir();
                            const planDataDir = path.join(planHome, '.gemini', 'antigravity');
                            const resolvedPlan = await (0, planOAuth_1.resolvePlanOAuthAccessToken)(planDataDir, model.provider);
                            // MiniMax Anthropic OAuth 使用 Bearer 令牌，移除 x-api-key 避免鉴权冲突
                            if (model.provider === planOAuth_1.MINIMAX_OAUTH_PROVIDER_ID ||
                                model.provider === planOAuth_1.MINIMAX_OAUTH_CN_PROVIDER_ID) {
                                delete headers['x-api-key'];
                            }
                            headers['Authorization'] = `Bearer ${resolvedPlan.accessToken}`;
                            for (const [hk, hv] of Object.entries(resolvedPlan.headers)) {
                                const exists = Object.keys(headers).some((k) => k.toLowerCase() === hk.toLowerCase());
                                if (!exists)
                                    headers[hk] = hv;
                            }
                        }
                        if (model.provider === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID || (0, xaiOAuth_1.isXaiGrokProxyUrl)(url.href)) {
                            const xaiHome = (process.platform === 'win32' ? process.env.USERPROFILE || process.env.HOME : process.env.HOME) ||
                                os.homedir();
                            const xaiDataDir = path.join(xaiHome, '.gemini', 'antigravity');
                            if (model.provider === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID) {
                                const resolvedOAuth = await (0, xaiOAuth_1.resolveXaiOAuthAccessToken)(xaiDataDir);
                                headers['Authorization'] = `Bearer ${resolvedOAuth.accessToken}`;
                            }
                            const requiredGrokHeaders = (0, xaiOAuth_1.getXaiGrokProxyHeadersFor)(url.href);
                            for (const [hk, hv] of Object.entries(requiredGrokHeaders)) {
                                const exists = Object.keys(headers).some((k) => k.toLowerCase() === hk.toLowerCase());
                                if (!exists)
                                    headers[hk] = hv;
                            }
                        }
                        if (model.gateway) {
                            const identity = conversationIdentity;
                            if (typeof identity === 'string' && identity.trim()) {
                                headers['x-antigravity-conversation-id'] = (0, crypto_1.createHash)('sha256').update(identity).digest('hex');
                            }
                        }
                        for (const [key, value] of Object.entries(model.customHeaders || {})) {
                            if (/^(host|content-length|connection|transfer-encoding)$/i.test(key))
                                throw new Error('Reserved HTTP header');
                            if (/^accept-encoding$/i.test(key))
                                continue;
                            http.validateHeaderName(key);
                            http.validateHeaderValue(key, value);
                            headers[key] = value;
                        }
                    }
                    catch (error) {
                        throw new UpstreamError(`Invalid model configuration: ${error.message}`, 400, false, 0, false);
                    }
                    if (forceSignatureSentinel && format === 'google')
                        (0, google_1.forceThoughtSignatureSentinel)(payload);
                    if (disableAnthropicCacheControl && format === 'anthropic')
                        (0, anthropic_1.stripAnthropicCacheControl)(payload);
                    if (effectiveDisableStreamOptions && format === 'openai')
                        delete payload.stream_options;
                    if (effectiveDisablePromptCacheKey && (format === 'responses' || format === 'openai')) {
                        delete payload.prompt_cache_key;
                    }
                    if (effectiveDisableTemperature && (format === 'openai' || format === 'responses')) {
                        delete payload.temperature;
                    }
                    const evaluateReasoningDowngrade = (errorStatus, errorBody, sourceLabel) => {
                        if ((errorStatus !== 400 && errorStatus !== 422) || compactionEffort !== undefined)
                            return false;
                        if (reasoningOverride === null)
                            return false;
                        const currentSent = (reasoningOverride !== undefined ? reasoningOverride : undefined) ??
                            lastEffortResolution?.effective ??
                            model.reasoningEffort;
                        const hasActiveReasoning = Boolean(lastEffortResolution?.adaptiveOnly || currentSent || model.thinkingBudget !== undefined);
                        if (!hasActiveReasoning)
                            return false;
                        const explicitMatch = (0, reasoningPolicy_1.isReasoningRejectionError)(errorStatus, errorBody);
                        const genericMatch = !explicitMatch &&
                            genericReasoningProbes < MAX_GENERIC_REASONING_PROBES &&
                            (0, reasoningPolicy_1.isAmbiguousGenericBadRequest)(errorStatus, errorBody);
                        if (!explicitMatch && !genericMatch)
                            return false;
                        if (reasoningDowngradeRetries >= MAX_REASONING_DOWNGRADE_RETRIES)
                            return false;
                        const channelText = sourceLabel === 'stream' ? '流内' : sourceLabel === 'json' ? '响应体' : 'HTTP';
                        if (lastEffortResolution?.adaptiveOnly) {
                            reasoningDowngradeRetries += 1;
                            if (genericMatch)
                                genericReasoningProbes += 1;
                            reasoningOverride = null;
                            pendingRuntimeCap = {
                                unsupported: true,
                                reason: `接口返回 ${channelText} ${errorStatus} 拒绝自适应思考参数，已自动剥离`,
                            };
                            electron_log_1.default.warn(`[Proxy] Upstream rejected adaptive reasoning (${sourceLabel} ${errorStatus}) for ${model.name}; retrying without reasoning parameter`);
                            return true;
                        }
                        if (currentSent) {
                            const next = explicitMatch
                                ? (0, reasoningPolicy_1.computeNextDowngradeAttempt)(currentSent, errorBody)
                                : (0, reasoningPolicy_1.computeGenericBadRequestDowngrade)(currentSent);
                            reasoningDowngradeRetries += 1;
                            if (genericMatch)
                                genericReasoningProbes += 1;
                            if (next.strip) {
                                reasoningOverride = null;
                                pendingRuntimeCap = {
                                    unsupported: true,
                                    reason: `接口返回 ${channelText} ${errorStatus} 拒绝思考强度参数，已自动剥离`,
                                };
                                electron_log_1.default.warn(`[Proxy] Upstream rejected reasoning effort (${currentSent}, ${sourceLabel} ${errorStatus}${genericMatch ? ', generic' : ''}) for ${model.name}; retrying without reasoning parameter`);
                                return true;
                            }
                            if (next.nextEffort) {
                                reasoningOverride = next.nextEffort;
                                const safeAllowed = next.learnedAllowed ??
                                    (currentSent === 'high' || currentSent === 'xhigh' || currentSent === 'max'
                                        ? (0, reasoningPolicy_1.levelsUpTo)(next.nextEffort)
                                        : undefined);
                                pendingRuntimeCap = {
                                    ...(safeAllowed ? { allowedLevels: safeAllowed } : {}),
                                    reason: `接口最高支持 ${next.nextEffort}（${channelText} ${errorStatus} 自动降级）`,
                                };
                                electron_log_1.default.warn(`[Proxy] Upstream rejected reasoning effort '${currentSent}' (${sourceLabel} ${errorStatus}${genericMatch ? ', generic' : ''}) for ${model.name}; retrying with '${next.nextEffort}'`);
                                return true;
                            }
                            return false;
                        }
                        if (model.thinkingBudget !== undefined) {
                            reasoningDowngradeRetries += 1;
                            if (genericMatch)
                                genericReasoningProbes += 1;
                            reasoningOverride = null;
                            pendingRuntimeCap = {
                                unsupported: true,
                                reason: `接口返回 ${channelText} ${errorStatus} 拒绝 thinkingBudget 参数，已自动剥离`,
                            };
                            electron_log_1.default.warn(`[Proxy] Upstream rejected thinkingBudget (${sourceLabel} ${errorStatus}) for ${model.name}; retrying without reasoning parameter`);
                            return true;
                        }
                        return false;
                    };
                    const commitPendingRuntimeCap = () => {
                        if (!pendingRuntimeCap)
                            return;
                        const cap = pendingRuntimeCap;
                        pendingRuntimeCap = undefined;
                        if (cap.unsupported || cap.allowedLevels?.length) {
                            (0, reasoningPolicy_1.recordRuntimeEffortCap)(model.apiUrl, externalName, cap);
                        }
                    };
                    const sendUpstreamRequest = async (reqPayload, freshSocket, isContinuationHop = false) => {
                        counts.upstreamAttempts += 1;
                        const idleTimeoutMs = model.idleTimeout ?? model.timeout ?? 120000;
                        let activeUpstreamRes;
                        const upstreamRes = await new Promise((resolve, reject) => {
                            const agent = (0, outboundProxy_1.resolveOutboundAgent)(url, { freshSocket });
                            request = (url.protocol === 'https:' ? https : http).request(url, {
                                method: 'POST',
                                headers,
                                rejectUnauthorized: !model.allowUnauthorized,
                                ...(agent !== undefined ? { agent } : {}),
                            }, (resMsg) => {
                                activeUpstreamRes = resMsg;
                                resolve(resMsg);
                            });
                            request.once('error', reject);
                            request.setTimeout(idleTimeoutMs, () => {
                                const err = new UpstreamError('Upstream idle timeout.', 504);
                                activeUpstreamRes?.destroy(err);
                                request?.destroy(err);
                            });
                            const totalTimeoutMs = isContinuationHop
                                ? (model.timeout ?? 120000)
                                : Math.min(model.timeout ?? 120000, Math.max(1, deadline - Date.now()));
                            totalTimer = setTimeout(() => {
                                const err = new UpstreamError('Upstream request timeout.', 504);
                                activeUpstreamRes?.destroy(err);
                                request?.destroy(err);
                            }, totalTimeoutMs);
                            signal.addEventListener('abort', abort, { once: true });
                            request.end(JSON.stringify(reqPayload));
                        });
                        const statusCode = upstreamRes.statusCode || 502;
                        if (statusCode < 200 || statusCode >= 300) {
                            const errorBody = await boundedErrorBody(upstreamRes);
                            const retryAfter = (0, requestOptions_1.parseRetryAfter)(upstreamRes.headers['retry-after']);
                            const hint = statusCode === 400 || statusCode === 422 ? toolSchemaErrorHint(errorBody) : '';
                            try {
                                loggedHttpError = true;
                                electron_log_1.default.warn(`[Proxy] Upstream HTTP ${statusCode} for custom model ${model.name}: ${summarizeUpstreamErrorForLog(errorBody)}`);
                            }
                            catch (diagnosticError) {
                                electron_log_1.default.warn(`[Proxy] Failed to write upstream diagnostics: ${diagnosticError.message}`);
                            }
                            if (statusCode === 401 &&
                                !retriedXaiOAuthRefresh &&
                                (model.provider === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID || (0, planOAuth_1.isPlanOAuthProviderId)(model.provider))) {
                                retriedXaiOAuthRefresh = true;
                                try {
                                    const oauthHome = (process.platform === 'win32' ? process.env.USERPROFILE || process.env.HOME : process.env.HOME) ||
                                        os.homedir();
                                    const oauthDataDir = path.join(oauthHome, '.gemini', 'antigravity');
                                    const refreshed = model.provider === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID
                                        ? await (0, xaiOAuth_1.resolveXaiOAuthAccessToken)(oauthDataDir, { forceRefresh: true })
                                        : await (0, planOAuth_1.resolvePlanOAuthAccessToken)(oauthDataDir, model.provider, { forceRefresh: true });
                                    if (model.provider === planOAuth_1.MINIMAX_OAUTH_PROVIDER_ID ||
                                        model.provider === planOAuth_1.MINIMAX_OAUTH_CN_PROVIDER_ID) {
                                        delete headers['x-api-key'];
                                    }
                                    headers['Authorization'] = `Bearer ${refreshed.accessToken}`;
                                    for (const [hk, hv] of Object.entries(refreshed.headers || {})) {
                                        headers[hk] = hv;
                                    }
                                    electron_log_1.default.warn(`[Proxy] OAuth token rejected (HTTP 401) for ${model.name} (${model.provider}); refreshed token and retrying once`);
                                    upstreamRes.destroy();
                                    return { retry: true };
                                }
                                catch (refreshErr) {
                                    electron_log_1.default.warn(`[Proxy] OAuth token refresh failed after HTTP 401 for ${model.provider}: ${refreshErr.message}`);
                                }
                            }
                            if (statusCode === 400 &&
                                !forceSignatureSentinel &&
                                format === 'google' &&
                                /thought[_\s-]*signature/i.test(errorBody) &&
                                (0, google_1.forceThoughtSignatureSentinel)(reqPayload)) {
                                forceSignatureSentinel = true;
                                counts.signatureSentinelRetries += 1;
                                electron_log_1.default.warn(`[Proxy] Upstream rejected replayed thought signatures for custom model ${model.name}; retrying once with the skip sentinel`);
                                upstreamRes.destroy();
                                return { retry: true };
                            }
                            if ((statusCode === 400 || statusCode === 422) &&
                                !disableAnthropicCacheControl &&
                                format === 'anthropic' &&
                                /cache_control|ephemeral|system\b[^\n]{0,80}\bstring/i.test(errorBody) &&
                                (0, anthropic_1.stripAnthropicCacheControl)(reqPayload)) {
                                disableAnthropicCacheControl = true;
                                electron_log_1.default.warn(`[Proxy] Upstream rejected Anthropic cache_control for custom model ${model.name}; retrying once without prompt caching breakpoints`);
                                upstreamRes.destroy();
                                return { retry: true };
                            }
                            if ((statusCode === 400 || statusCode === 422) &&
                                !disableOpenAIStreamOptions &&
                                format === 'openai' &&
                                reqPayload.stream_options !== undefined &&
                                /stream_options|include_usage/i.test(errorBody)) {
                                disableOpenAIStreamOptions = true;
                                updateEndpointCompatFlags(compatKey, { disableStreamOptions: true });
                                delete reqPayload.stream_options;
                                electron_log_1.default.warn(`[Proxy] Upstream rejected stream_options for custom model ${model.name}; caching compatibility fallback and retrying without include_usage`);
                                upstreamRes.destroy();
                                return { retry: true };
                            }
                            if ((statusCode === 400 || statusCode === 422) &&
                                !disablePromptCacheKey &&
                                (format === 'responses' || format === 'openai') &&
                                reqPayload.prompt_cache_key !== undefined &&
                                /prompt_cache_key/i.test(errorBody)) {
                                disablePromptCacheKey = true;
                                updateEndpointCompatFlags(compatKey, { disablePromptCacheKey: true });
                                delete reqPayload.prompt_cache_key;
                                electron_log_1.default.warn(`[Proxy] Upstream rejected prompt_cache_key for custom model ${model.name}; caching compatibility fallback and retrying without it`);
                                upstreamRes.destroy();
                                return { retry: true };
                            }
                            if ((statusCode === 400 || statusCode === 422) &&
                                !disableUnsupportedTemperature &&
                                (format === 'openai' || format === 'responses') &&
                                reqPayload.temperature !== undefined &&
                                /\btemperature\b/i.test(errorBody) &&
                                /unsupported|not\s+supported|unknown|unrecognized|extra|disallowed|must\s+be|invalid|cannot\s+be\s+used|not\s+allowed|only\s+1/i.test(errorBody)) {
                                disableUnsupportedTemperature = true;
                                updateEndpointCompatFlags(compatKey, { disableTemperature: true });
                                delete reqPayload.temperature;
                                electron_log_1.default.warn(`[Proxy] Upstream rejected temperature for custom model ${model.name}; caching compatibility fallback and retrying without temperature`);
                                upstreamRes.destroy();
                                return { retry: true };
                            }
                            if (evaluateReasoningDowngrade(statusCode, errorBody, 'http')) {
                                upstreamRes.destroy();
                                return { retry: true };
                            }
                            try {
                                const enableDump = process.env.ANTIGRAVITY_DEBUG_400_DUMP === '1' &&
                                    !process.env.VITEST &&
                                    process.env.NODE_ENV !== 'test';
                                if ((statusCode === 400 || statusCode === 422) && enableDump) {
                                    const dumpDir = path.join(os.homedir(), '.gemini', 'antigravity');
                                    if (fs.existsSync(dumpDir)) {
                                        const dumpPath = path.join(dumpDir, 'last_custom_400_payload.json');
                                        fs.writeFileSync(dumpPath, JSON.stringify(sanitizePayloadForDump(reqPayload), null, 2), { mode: 0o600 });
                                        electron_log_1.default.warn(`[Proxy] Outgoing payload dumped to ${dumpPath} for schema diagnosis`);
                                    }
                                }
                            }
                            catch (dumpError) {
                                electron_log_1.default.warn(`[Proxy] Failed to write upstream payload dump: ${dumpError.message}`);
                            }
                            upstreamRes.destroy();
                            const surfaceGuidance = format === 'google'
                                ? (0, geminiNativeAdapter_1.describeGeminiSurfaceError)(statusCode, errorBody, model.apiUrl, model.apiKey)
                                : undefined;
                            throw new UpstreamError(`${surfaceGuidance || `Upstream returned HTTP ${statusCode}.`}${hint}`, statusCode, statusCode === 408 || statusCode === 429 || statusCode >= 500, retryAfter, statusCode !== 400 && statusCode !== 422);
                        }
                        // Once an SSE stream starts flowing, align with native Google forwarding (proxy.ts):
                        // cancel the fixed wall-clock totalTimer and rely on socket idleTimeout so healthy
                        // long-thinking / long-generation streams are never killed mid-flight.
                        if (isStream && String(upstreamRes.headers['content-type']).includes('text/event-stream') && totalTimer) {
                            clearTimeout(totalTimer);
                            totalTimer = undefined;
                        }
                        return {
                            retry: false,
                            upstream: upstreamRes,
                        };
                    };
                    const firstResult = await sendUpstreamRequest(payload, attempt > 0);
                    if (firstResult.retry) {
                        attempt -= 1;
                        continue;
                    }
                    if (pendingRuntimeCap) {
                        // Prepare route notice for this downgraded attempt, but defer persisting runtime cap
                        // until upstream actually delivers valid output (prevents false-positive cache poisoning).
                        lastEffortResolution = {
                            requested: model.reasoningEffort ??
                                pendingRuntimeCap.allowedLevels?.[pendingRuntimeCap.allowedLevels.length - 1] ??
                                'high',
                            ...(reasoningOverride !== null && reasoningOverride !== undefined ? { effective: reasoningOverride } : {}),
                            stripped: reasoningOverride === null,
                            redirected: true,
                            source: 'runtime',
                            wireMode: lastEffortResolution?.wireMode ?? 'reasoning_effort',
                            reason: pendingRuntimeCap.reason,
                        };
                    }
                    let pendingRouteNotice = kind === 'request' && compactionEffort === undefined && lastEffortResolution?.redirected
                        ? (0, reasoningPolicy_1.formatEffortRouteNotice)(lastEffortResolution)
                        : undefined;
                    const withRouteNotice = (candidate) => {
                        if (!pendingRouteNotice || !candidate || typeof candidate !== 'object')
                            return candidate;
                        const rec = candidate;
                        const existingParts = Array.isArray(rec.content?.parts) ? rec.content.parts : [];
                        const notice = pendingRouteNotice;
                        pendingRouteNotice = undefined;
                        return {
                            ...rec,
                            content: {
                                ...(rec.content || { role: 'model' }),
                                parts: [{ text: notice, thought: true }, ...existingParts],
                            },
                        };
                    };
                    const upstream = firstResult.upstream;
                    const longDecodeBudget = format === 'google' ? (0, geminiNativeAdapter_1.longDecodeMaxOutputTokens)(externalName, model.reasoningEffort) : undefined;
                    const maxLongDecodeHops = longDecodeBudget ? (0, geminiNativeAdapter_1.longDecodeHops)(longDecodeBudget) : 1;
                    if (isStream && String(upstream.headers['content-type']).includes('text/event-stream')) {
                        const hopUsage = [];
                        let currentUpstream = upstream;
                        let hopCount = 0;
                        let emitted = false;
                        let finalReason = false;
                        let terminal = false;
                        const usageTracker = new StreamUsageTracker();
                        let usageEmitted = false;
                        let pendingTerminal;
                        const emitCandidate = (candidate, usage) => {
                            commitPendingRuntimeCap();
                            writeCandidate(candidate, usage);
                            if (usage)
                                usageEmitted = true;
                        };
                        const flushPendingTerminal = () => {
                            if (pendingTerminal === undefined)
                                return;
                            const candidate = withRouteNotice(pendingTerminal);
                            pendingTerminal = undefined;
                            emitCandidate(candidate, usageEmitted ? undefined : usageTracker.snapshot());
                        };
                        while (true) {
                            const decoder = new string_decoder_1.StringDecoder('utf8');
                            let buffer = '';
                            let dataLines = [];
                            let nextContinuationToken;
                            terminal = false;
                            const event = () => {
                                const data = dataLines.join('\n');
                                dataLines = [];
                                if (!data)
                                    return;
                                let chunk;
                                if (data.trim() === '[DONE]') {
                                    terminal = true;
                                    flushPendingTerminal();
                                    if (format !== 'openai' || finalReason || !shared_1.activeStreamContexts.has(stateKey))
                                        return;
                                    chunk = { choices: [{ delta: {}, finish_reason: 'stop' }] };
                                }
                                else {
                                    try {
                                        chunk = JSON.parse(data);
                                    }
                                    catch {
                                        throw new UpstreamError('Upstream sent malformed SSE JSON.');
                                    }
                                }
                                if (chunk.error || chunk.type === 'error' || (format === 'responses' && chunk.type === 'response.failed')) {
                                    loggedHttpError = true;
                                    const streamErrJson = JSON.stringify(chunk);
                                    electron_log_1.default.warn(`[Proxy] Upstream stream error for custom model ${model.name}: ${summarizeUpstreamErrorForLog(streamErrJson)}`);
                                    if (!emitted && !upstreamOutput && hopCount === 0) {
                                        const streamErrInfo = (0, reasoningPolicy_1.extractStreamErrorInfo)(chunk);
                                        if (streamErrInfo && evaluateReasoningDowngrade(streamErrInfo.status, streamErrInfo.body, 'stream')) {
                                            currentUpstream.destroy();
                                            throw new StreamReasoningRetryError();
                                        }
                                        if (streamErrInfo && (streamErrInfo.status === 400 || streamErrInfo.status === 422)) {
                                            throw new UpstreamError('Upstream reported a stream error.', streamErrInfo.status, false, 0, false);
                                        }
                                    }
                                    throw new UpstreamError('Upstream reported a stream error.');
                                }
                                if (format === 'google' && maxLongDecodeHops > 1) {
                                    const split = (0, geminiNativeAdapter_1.splitStreamContinuation)(chunk, hopUsage);
                                    chunk = split.event;
                                    if (split.token)
                                        nextContinuationToken = split.token;
                                }
                                diagnostic.observe(chunk, format);
                                const observedUsage = usageTracker.observe(chunk, format);
                                const choice0 = chunk.choices?.[0];
                                const delta = choice0?.delta;
                                if (observedUsage ||
                                    choice0?.finish_reason ||
                                    delta?.content ||
                                    delta?.reasoning_content ||
                                    delta?.reasoning ||
                                    delta?.tool_calls?.length ||
                                    chunk.candidates?.length ||
                                    chunk.type) {
                                    flushPendingTerminal();
                                }
                                const chunkDelta = asRecord(chunk.delta);
                                if (delta?.content ||
                                    delta?.reasoning_content ||
                                    delta?.reasoning ||
                                    delta?.tool_calls?.length ||
                                    chunk.content_block?.type === 'tool_use' ||
                                    chunkDelta?.text ||
                                    chunkDelta?.thinking ||
                                    chunkDelta?.partial_json ||
                                    (format === 'responses' &&
                                        ((typeof chunk.delta === 'string' && chunk.delta.length > 0) ||
                                            ((chunk.type === 'response.output_item.added' || chunk.type === 'response.output_item.done') &&
                                                hasResponsesSubstantiveItem(chunk.item)))) ||
                                    chunk.candidates?.[0]?.content?.parts?.length)
                                    upstreamOutput = true;
                                if (chunk.type === 'message_stop' ||
                                    chunk.choices?.[0]?.finish_reason ||
                                    chunk.candidates?.[0]?.finishReason)
                                    terminal = true;
                                if ((chunk.type === 'message_delta' && chunkDelta?.stop_reason === 'tool_use') ||
                                    chunk.choices?.[0]?.finish_reason ||
                                    (format === 'responses' &&
                                        (chunk.type === 'response.completed' || chunk.type === 'response.incomplete'))) {
                                    const pending = shared_1.activeStreamContexts.get(stateKey)?.toolCalls || {};
                                    const completed = new Map(Object.entries(pending).map(([index, tool]) => [index, tool.arguments]));
                                    if (format === 'openai' && Array.isArray(delta?.tool_calls)) {
                                        for (const tool of delta.tool_calls) {
                                            const index = String(tool.index ?? 0);
                                            completed.set(index, (completed.get(index) || '') + (tool.function?.arguments || ''));
                                        }
                                    }
                                    if (format === 'responses' && Array.isArray(chunk.response?.output)) {
                                        const seenCallIds = new Set(Object.values(pending).map((tool) => tool.id).filter(Boolean));
                                        chunk.response.output.forEach((item, idx) => {
                                            if (item?.type !== 'function_call')
                                                return;
                                            const callId = item.call_id || item.id || '';
                                            if (callId ? seenCallIds.has(callId) : completed.has(String(idx)))
                                                return;
                                            if (typeof item.arguments === 'string')
                                                completed.set(`resp:${idx}`, item.arguments);
                                        });
                                    }
                                    for (const args of completed.values())
                                        validateToolArguments(args);
                                }
                                let mapped;
                                try {
                                    mapped = registry.translateStreamChunk(model.provider, chunk, stateKey, format, stateKey, toolSchemas, artifactContext, model.apiUrl);
                                }
                                catch (translateErr) {
                                    loggedHttpError = true;
                                    const rawErrMsg = translateErr?.message || 'Upstream reported a stream error.';
                                    electron_log_1.default.warn(`[Proxy] Upstream stream translation error for custom model ${model.name}: ${redactSensitiveText(rawErrMsg)}`);
                                    const canRetryOrFallback = !emitted && !upstreamOutput;
                                    throw new UpstreamError('Upstream reported a stream error.', 502, canRetryOrFallback, 0, canRetryOrFallback);
                                }
                                if (mapped) {
                                    if (format === 'openai' || format === 'responses')
                                        observeCandidate(mapped);
                                    if (mapped.content?.parts?.length)
                                        emitted = true;
                                    const terminalCandidate = Boolean(mapped.finishReason && mapped.finishReason !== 'OTHER');
                                    if (terminalCandidate)
                                        finalReason = true;
                                    if (terminalCandidate && format === 'responses')
                                        terminal = true;
                                    const chunkUsage = format === 'google'
                                        ? chunk.usageMetadata && typeof chunk.usageMetadata === 'object'
                                            ? chunk.usageMetadata
                                            : undefined
                                        : terminalCandidate && !usageEmitted && (format !== 'openai' || usageTracker.hasCompletionUsage())
                                            ? usageTracker.snapshot()
                                            : undefined;
                                    if (emitted) {
                                        if (format === 'openai' && terminalCandidate && !chunkUsage && !usageEmitted)
                                            pendingTerminal = mapped;
                                        else
                                            emitCandidate(withRouteNotice(mapped), chunkUsage);
                                    }
                                }
                            };
                            const drain = () => {
                                let index;
                                while ((index = buffer.indexOf('\n')) >= 0) {
                                    const line = buffer.slice(0, index).replace(/\r$/, '');
                                    buffer = buffer.slice(index + 1);
                                    if (!line)
                                        event();
                                    else if (line.startsWith('data:'))
                                        dataLines.push(line.slice(5).replace(/^ /, ''));
                                }
                            };
                            for await (const bytes of currentUpstream) {
                                if (signal.aborted)
                                    throw new Error('Cancelled');
                                buffer += decoder.write(bytes);
                                if (buffer.length + dataLines.join('').length > 2 * 1024 * 1024)
                                    throw new UpstreamError('Upstream SSE event is too large.', 502, false);
                                drain();
                                await waitForDrain(res);
                            }
                            buffer += decoder.end();
                            if (buffer)
                                buffer += '\n';
                            drain();
                            event();
                            if (nextContinuationToken && hopCount + 1 < maxLongDecodeHops) {
                                hopCount += 1;
                                if (totalTimer) {
                                    clearTimeout(totalTimer);
                                    totalTimer = undefined;
                                }
                                signal.removeEventListener('abort', abort);
                                const hopPayload = { ...payload, continuationToken: nextContinuationToken };
                                const hopResult = await sendUpstreamRequest(hopPayload, false, true);
                                if (hopResult.retry || !hopResult.upstream) {
                                    throw new UpstreamError('Long-decode continuation hop failed.');
                                }
                                currentUpstream = hopResult.upstream;
                                continue;
                            }
                            break;
                        }
                        if (!emitted)
                            throw new UpstreamError('Upstream returned an empty stream.');
                        if (!terminal)
                            throw new UpstreamError('Upstream stream ended before completion.', 502, false);
                        flushPendingTerminal();
                        if (!finalReason)
                            emitCandidate({ content: { parts: [], role: 'model' }, finishReason: 'STOP', index: 0 }, usageEmitted ? undefined : usageTracker.snapshot());
                    }
                    else {
                        const readJsonBody = async (streamRes, allowReasoningRetry = false) => {
                            let size = 0;
                            const chunks = [];
                            for await (const bytes of streamRes) {
                                size += bytes.length;
                                if (size > 20 * 1024 * 1024)
                                    throw new UpstreamError('Upstream response exceeds 20 MB.', 502, false);
                                chunks.push(bytes);
                            }
                            let parsedBody;
                            try {
                                parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                            }
                            catch {
                                throw new UpstreamError('Upstream returned invalid JSON.');
                            }
                            if (parsedBody.error) {
                                const jsonErrInfo = (0, reasoningPolicy_1.extractStreamErrorInfo)(parsedBody);
                                if (allowReasoningRetry &&
                                    jsonErrInfo &&
                                    evaluateReasoningDowngrade(jsonErrInfo.status, jsonErrInfo.body, 'json')) {
                                    throw new StreamReasoningRetryError();
                                }
                                if (jsonErrInfo && (jsonErrInfo.status === 400 || jsonErrInfo.status === 422)) {
                                    throw new UpstreamError('Upstream returned an error response.', jsonErrInfo.status, false, 0, false);
                                }
                                throw new UpstreamError('Upstream returned an error response.');
                            }
                            return parsedBody;
                        };
                        let parsed = await readJsonBody(upstream, true);
                        if (format === 'google' && maxLongDecodeHops > 1) {
                            const hops = [parsed];
                            let token = (0, geminiNativeAdapter_1.extractContinuationToken)(parsed);
                            let hopCount = 0;
                            while (token && hopCount + 1 < maxLongDecodeHops) {
                                hopCount += 1;
                                if (totalTimer) {
                                    clearTimeout(totalTimer);
                                    totalTimer = undefined;
                                }
                                signal.removeEventListener('abort', abort);
                                const hopResult = await sendUpstreamRequest({ ...payload, continuationToken: token }, false, true);
                                if (hopResult.retry || !hopResult.upstream)
                                    break;
                                const nextParsed = await readJsonBody(hopResult.upstream);
                                hops.push(nextParsed);
                                token = (0, geminiNativeAdapter_1.extractContinuationToken)(nextParsed);
                            }
                            if (hops.length > 1) {
                                const lastHop = hops[hops.length - 1];
                                const lastCand = lastHop.candidates?.[0] || {};
                                const allParts = hops.flatMap((h) => h.candidates?.[0]?.content?.parts || []);
                                parsed = {
                                    ...lastHop,
                                    candidates: [{ ...lastCand, content: { ...(lastCand.content || {}), role: 'model', parts: allParts } }],
                                    usageMetadata: (0, geminiNativeAdapter_1.mergeHopUsage)(hops.map((h) => h.usageMetadata || {})),
                                };
                            }
                        }
                        diagnostic.observe(parsed, format);
                        if ((format === 'openai' && !parsed.choices?.[0]?.message) ||
                            (format === 'anthropic' && !Array.isArray(parsed.content)) ||
                            (format === 'responses' && !Array.isArray(parsed.output)))
                            throw new UpstreamError('Upstream returned an invalid completion.');
                        if (parsed.choices?.[0]?.message?.tool_calls?.length) {
                            upstreamOutput = true;
                            for (const tool of parsed.choices[0].message.tool_calls)
                                validateToolArguments(tool.function?.arguments);
                        }
                        if (format === 'responses' && Array.isArray(parsed.output)) {
                            for (const item of parsed.output) {
                                if (item?.type === 'function_call') {
                                    upstreamOutput = true;
                                    validateToolArguments(item.arguments);
                                }
                            }
                        }
                        const mapped = registry.translateResponse(model.provider, parsed, stateKey, format, toolSchemas, artifactContext, model.apiUrl);
                        if (!mapped?.candidates?.length)
                            throw new UpstreamError('Upstream returned no candidates.');
                        if (format === 'openai' || format === 'responses') {
                            for (const candidate of mapped.candidates)
                                observeCandidate(candidate);
                        }
                        if (kind === 'generation-test' &&
                            !mapped.candidates.some((candidate) => {
                                const content = candidate
                                    ?.content;
                                return (Array.isArray(content?.parts) &&
                                    content.parts.some((part) => part?.thought !== true && typeof part?.text === 'string' && part.text.trim()));
                            })) {
                            throw new UpstreamError('The provider did not return generated text. Check the model and test output budget.', 502, false, 0, false);
                        }
                        const parsedUsage = format === 'google' && parsed.usageMetadata && typeof parsed.usageMetadata === 'object'
                            ? parsed.usageMetadata
                            : (format === 'openai' || format === 'anthropic' || format === 'responses') &&
                                parsed.usage &&
                                typeof parsed.usage === 'object'
                                ? (() => {
                                    const tracker = new StreamUsageTracker();
                                    tracker.observe({ usage: parsed.usage }, format);
                                    return tracker.snapshot();
                                })()
                                : undefined;
                        if (isStream) {
                            const lastIdx = mapped.candidates.length - 1;
                            for (let i = 0; i < mapped.candidates.length; i++) {
                                writeCandidate(i === 0 ? withRouteNotice(mapped.candidates[i]) : mapped.candidates[i], i === lastIdx ? parsedUsage : undefined);
                            }
                        }
                        else {
                            if (pendingRouteNotice && mapped.candidates.length > 0) {
                                mapped.candidates[0] = withRouteNotice(mapped.candidates[0]);
                            }
                            prepared.context.modelName = effectiveModel.name;
                            const routed = subagentRouting_1.subagentRouting.rewriteResponse(mapped, prepared.context, resolveSubagent);
                            if (parsedUsage) {
                                routed.usageMetadata = { ...(asRecord(routed.usageMetadata) || {}), ...parsedUsage };
                            }
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify(envelope(routed, cloudEnvelope)));
                        }
                    }
                    commitPendingRuntimeCap();
                    if (format === 'openai' && !replayOverflow && !signal.aborted)
                        reasoningReplay_1.reasoningReplayCache.record(originalBody, model, [
                            { text: replayReasoning, thought: true },
                            ...replayCalls,
                        ]);
                    if (useCircuitBreaker)
                        circuits.succeed(circuitKey);
                    completed = true;
                    counts.succeeded += 1;
                    res.end();
                    return;
                }
                catch (error) {
                    if (error instanceof StreamReasoningRetryError) {
                        attempt -= 1;
                        continue;
                    }
                    failure = asUpstreamError(error);
                    if (!loggedHttpError && !signal.aborted) {
                        const errDetail = error instanceof UpstreamError || error instanceof subagentRouting_1.SubagentRoutingError
                            ? failure.message
                            : redactSensitiveText(error?.message || failure.message);
                        electron_log_1.default.warn(`[Proxy] Upstream attempt ${attempt + 1} failed for custom model ${model.name} (HTTP ${failure.status}): ${errDetail}`);
                    }
                    if (signal.aborted) {
                        if (useCircuitBreaker)
                            circuits.cancel(circuitKey);
                        break modelLoop;
                    }
                    if (res.headersSent || upstreamOutput) {
                        if (useCircuitBreaker)
                            circuits.fail(circuitKey, model.circuitBreaker);
                        break modelLoop;
                    }
                    if (failure.retryable && attempt < retries && Date.now() < deadline) {
                        counts.retries += 1;
                        request?.destroy();
                        if (totalTimer)
                            clearTimeout(totalTimer);
                        signal.removeEventListener('abort', abort);
                        await delay(Math.min(failure.retryAfter || 500 * 2 ** attempt, Math.max(1, deadline - Date.now())), signal);
                    }
                    else {
                        modelFailed = true;
                        break;
                    }
                }
                finally {
                    if (totalTimer)
                        clearTimeout(totalTimer);
                    signal.removeEventListener('abort', abort);
                    request?.destroy();
                    clearRequestState(stateKey);
                }
            }
            if (useCircuitBreaker) {
                if (modelFailed)
                    circuits.fail(circuitKey, model.circuitBreaker);
                else
                    circuits.cancel(circuitKey);
            }
            if (!failure.mayFallback)
                break;
        }
        if (!signal.aborted && !res.writableEnded && !res.destroyed) {
            if (res.headersSent)
                res.write(`event: error\ndata: ${JSON.stringify({ error: { message: failure.message, code: failure.status } })}\n\n`);
            else {
                res.writeHead(failure.status, { 'Content-Type': 'application/json' });
                res.write(JSON.stringify({ error: { message: failure.message } }));
            }
            res.end();
        }
    }
    catch {
        if (!signal.aborted && !res.writableEnded && !res.destroyed) {
            if (!res.headersSent)
                res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Model request failed.' } }));
        }
    }
    finally {
        res.removeListener('close', onClose);
        controllers.delete(controller);
        counts.active -= 1;
        diagnostic.finish({
            outcome: signal.aborted ? 'cancelled' : completed ? 'succeeded' : 'failed',
            status: signal.aborted ? undefined : completed ? 200 : failure.status,
            model: effectiveModel.name,
            provider: effectiveModel.provider,
        });
        if (!completed) {
            if (signal.aborted)
                counts.cancelled += 1;
            else
                counts.failed += 1;
        }
    }
}
//# sourceMappingURL=customRequest.js.map