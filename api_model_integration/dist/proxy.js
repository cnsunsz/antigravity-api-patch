"use strict";
/**
 * Antigravity Local Proxy Server.
 * Routes requests to Google, OpenAI, Anthropic, Ollama, and custom provider endpoints.
 * Intercepts model lists to inject user-defined custom models.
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
exports.markLocalCatalogFastRefresh = markLocalCatalogFastRefresh;
exports.setLanguageServerPortResolver = setLanguageServerPortResolver;
exports.getDataDirectory = getDataDirectory;
exports.getHermesConfigSnapshot = getHermesConfigSnapshot;
exports.loadCustomModels = loadCustomModels;
exports.classifyCloudCodeSignatureError = classifyCloudCodeSignatureError;
exports.rewriteAnthropicThinkingSignatures = rewriteAnthropicThinkingSignatures;
exports.ensureCloudCodeFunctionCallSignatures = ensureCloudCodeFunctionCallSignatures;
exports.startProxy = startProxy;
exports.stopProxy = stopProxy;
exports.getProxyPort = getProxyPort;
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const crypto_1 = require("crypto");
const electron_log_1 = __importDefault(require("electron-log"));
// ─── Imports ──────────────────────────────────────────────────────────────
let server = null;
let proxyPort = 0;
let startingProxy = null;
let stoppingProxy = null;
let serviceDataDirectory;
const DEFAULT_SHUTDOWN_GRACE_MS = 1500;
let shutdownGraceMs = DEFAULT_SHUTDOWN_GRACE_MS;
let cloudCodeRouting;
let lastNativeCloudCodeCatalog;
let lastCatalogEnabledRoleCandidates;
let lastOrchestratorRoleLog = '';
let warnedMissingOrchestratorRoleFlag = false;
let localCatalogFastRefreshUntil = 0;
const upstreamRequests = new Set();
/**
 * Allow the next `/v1internal:fetchAvailableModels` request within `ttlMs` to merge
 * updated local Hermes models onto the already-cached native Cloud Code catalog without
 * waiting for an upstream round-trip. Falls back to normal upstream forwarding when no
 * cached native catalog exists yet.
 */
function markLocalCatalogFastRefresh(ttlMs = 10000) {
    const bounded = Number.isFinite(ttlMs) ? Math.max(0, Math.min(30000, Math.floor(ttlMs))) : 10000;
    localCatalogFastRefreshUntil = bounded > 0 ? Date.now() + bounded : 0;
    (0, configLoader_1.invalidateHermesModelsCache)?.();
}
function trackUpstream(request) {
    upstreamRequests.add(request);
    request.once('close', () => upstreamRequests.delete(request));
    if (stoppingProxy)
        request.destroy();
}
/** 按需加载出站代理适配模块，兼容未 stub 该模块的 vm 单元测试。 */
function getOutboundAgentForTarget(targetUrl, freshSocket = false) {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const mod = require('./proxy/outboundProxy');
        return mod.resolveOutboundAgent(targetUrl, { freshSocket });
    }
    catch {
        return freshSocket ? false : undefined;
    }
}
function stopUpstreams() {
    for (const request of upstreamRequests)
        request.destroy();
}
function rejectDuringShutdown(res) {
    if (!stoppingProxy)
        return false;
    if (!res.destroyed && !res.writableEnded) {
        res.writeHead(503, { Connection: 'close', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Proxy is shutting down' }));
    }
    return true;
}
// Shared cross-turn state
const shared_1 = require("./proxy/shared");
// Model configuration & capability detection
const modelUtils_1 = require("./proxy/modelUtils");
const cloudCodeRouting_1 = require("./proxy/cloudCodeRouting");
const modelCatalog_1 = require("./proxy/modelCatalog");
const modelIdentity_1 = require("./modelIdentity");
const configLoader_1 = require("./hermes/configLoader");
// Custom request transport
const customRequest_1 = require("./proxy/customRequest");
const listen_1 = require("./proxy/listen");
const subagentRouting_1 = require("./proxy/subagentRouting");
const subagentModels_1 = require("./proxy/subagentModels");
const loopbackSecurity_1 = require("./proxy/loopbackSecurity");
const nativeSubagentResponse_1 = require("./proxy/nativeSubagentResponse");
let languageServerPortResolver;
let languageServerRoutingEnabled = false;
/** Registered by the desktop with its own live language-server port getter. */
function setLanguageServerPortResolver(resolve) {
    languageServerPortResolver = resolve;
}
function currentLanguageServerPort() {
    if (!languageServerRoutingEnabled)
        return undefined;
    try {
        return languageServerPortResolver?.();
    }
    catch {
        return undefined;
    }
}
// ─── Model Helpers ────────────────────────────────────────────────────────
function redactUrlForLog(rawUrl) {
    return (rawUrl || '').replace(/([?&](?:key|api[-_]?key|access_token|token)=)[^&#\s]+/gi, '$1[REDACTED]');
}
function getDataDirectory() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    return serviceDataDirectory || path.join(require('electron').app.getPath('home'), '.gemini', 'antigravity');
}
function writeJsonAtomic(filename, value) {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temporary = `${filename}.${(0, crypto_1.randomUUID)()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, filename);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
}
function modelIdentities(models, upstream) {
    try {
        return new Map((0, modelIdentity_1.allocateModelIdentities)(getDataDirectory(), models, upstream).map((identity) => [identity.name, identity]));
    }
    catch (error) {
        electron_log_1.default.error('[Proxy] Native model identities unavailable; custom models remain accessible by their direct aliases:', error);
        return new Map(models.map((model) => [model.name, { name: model.name, catalogId: (0, modelCatalog_1.catalogModelSlug)(model, models) }]));
    }
}
function matchCustomModel(models, ...selectors) {
    const identities = modelIdentities(models);
    // Named aliases remain available even when the finite native enum pool is exhausted.
    for (const selector of selectors) {
        if (typeof selector !== 'string')
            continue;
        const exact = models.find((model) => model.name === selector);
        if (exact)
            return exact;
        const normalizedSelector = selector.replace(/^models\//, '');
        const named = models.find((model) => identities.get(model.name)?.catalogId === normalizedSelector ||
            (0, modelCatalog_1.localModelSlug)(model) === normalizedSelector ||
            (0, modelCatalog_1.legacyLocalModelSlug)(model) === normalizedSelector);
        if (named)
            return named;
    }
    return models.find((model) => {
        const identity = identities.get(model.name);
        return (identity?.placeholderId &&
            selectors.some((selector) => selector === identity.placeholderId ||
                selector === `models/${identity.placeholderId}` ||
                selector === identity.placeholderValue));
    });
}
function extractUpstream512kCheckpointer(upstream) {
    if (!upstream || typeof upstream !== 'object' || Array.isArray(upstream))
        return undefined;
    const modelsObj = upstream.models;
    if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj))
        return undefined;
    for (const entry of Object.values(modelsObj)) {
        const experiments = entry
            ?.modelExperiments?.experiments;
        const rawStr = experiments?.CASCADE_USE_EXPERIMENT_CHECKPOINTER?.stringValue;
        if (typeof rawStr === 'string' && rawStr.includes('"512000"')) {
            return {
                experiments: {
                    CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: rawStr },
                },
            };
        }
    }
    return undefined;
}
function resolveNativeThinkingLevel(model) {
    if (typeof model.nativeThinkingLevel === 'number' &&
        Number.isInteger(model.nativeThinkingLevel) &&
        model.nativeThinkingLevel > 0) {
        return model.nativeThinkingLevel;
    }
    switch (model.reasoningEffort) {
        case 'low':
            return 1;
        case 'medium':
            return 2;
        case 'high':
            return 3;
        case 'xhigh':
        case 'max':
            return 100;
        default:
            return undefined;
    }
}
function customCloudCodeCatalog(upstream = {}) {
    const models = loadCustomModels();
    const identities = modelIdentities(models, upstream);
    const labels = (0, modelCatalog_1.catalogDisplayNames)(models, upstream);
    const upstream512kExperiments = extractUpstream512kCheckpointer(upstream);
    const emittedMeta = [];
    const catalogEntries = models
        .filter((model) => identities.get(model.name)?.placeholderId)
        .map((model) => {
        const identity = identities.get(model.name);
        const slug = identity.catalogId;
        const label = labels.get(model.name) || model.displayName || model.name;
        emittedMeta.push({ name: model.name, slug, displayName: label });
        const cap = (0, modelUtils_1.detectModelCapabilities)(model);
        const nativeCap = (0, modelUtils_1.nativeCatalogCapabilities)(model);
        const modelExperiments = (0, modelUtils_1.nativeModelExperiments)(model) || (cap.maxTokens >= 512000 ? upstream512kExperiments : undefined);
        const thinkingLevel = resolveNativeThinkingLevel(model);
        const capabilities = {
            ...getAdvertisedModelCapabilities(model),
            ...(thinkingLevel !== undefined ? { supportsThinking: true } : {}),
        };
        return {
            slug,
            mapEntry: {
                displayName: label,
                ...capabilities,
                recommended: true,
                maxTokens: nativeCap.maxTokens,
                maxOutputTokens: cap.maxOutputTokens,
                tokenizerType: 'LLAMA_WITH_SPECIAL',
                model: identity.placeholderId,
                apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                modelProvider: 'MODEL_PROVIDER_GOOGLE',
                ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
                // IDE 2.5.5 otherwise summarizes custom chats with its built-in M50.
                // Use its per-model checkpoint configuration so the selected custom
                // model receives the native summary request and its effort override.
                ...(modelExperiments ? { modelExperiments } : {}),
            },
            listEntry: {
                name: 'models/' + slug,
                version: '1.0',
                displayName: label,
                description: model.description,
                ...capabilities,
                inputTokenLimit: cap.maxTokens,
                outputTokenLimit: cap.maxOutputTokens,
                supportedGenerationMethods: ['generateContent', 'countTokens'],
            },
        };
    });
    const merged = (0, modelCatalog_1.mergeCloudCodeCatalog)(upstream, catalogEntries, (0, modelCatalog_1.buildCustomGroupedModels)(emittedMeta), {
        ensureOrchestratorContainer: true,
    });
    lastCatalogEnabledRoleCandidates = (0, modelCatalog_1.extractEnabledCatalogRoleCandidates)(merged);
    return merged;
}
function getAdvertisedModelCapabilities(model) {
    const cap = (0, modelUtils_1.detectModelCapabilities)(model);
    const nativeGoogle = !model.gateway &&
        (model.apiFormat === 'google' ||
            (!model.apiFormat &&
                ['google', 'gemini', 'google-cloudcode', 'vertex', 'vertex-ai', 'vertex-express'].includes(model.provider)));
    return {
        supportsImages: cap.supportsImages,
        supportsThinking: cap.isThinking,
        supportsVideo: false,
        supportedMimeTypes: {
            ...(cap.supportsImages
                ? {
                    'image/png': true,
                    'image/jpeg': true,
                    'image/webp': true,
                    'image/gif': true,
                    ...(nativeGoogle ? { 'image/heic': true, 'image/heif': true } : {}),
                }
                : {}),
            'text/plain': true,
            'text/markdown': true,
            'text/html': true,
            'text/css': true,
            'text/xml': true,
            'text/csv': true,
            'application/json': true,
            'application/pdf': true,
            'application/x-javascript': true,
            'application/x-typescript': true,
            'application/x-python-code': true,
            'application/x-ipynb+json': true,
        },
    };
}
// ─── Model Loading (Hermes YAML + .env) ───────────────────────────────────
function getHermesConfigSnapshot(dataDirectory = getDataDirectory()) {
    return (0, configLoader_1.loadHermesModels)(dataDirectory);
}
function loadCustomModels() {
    try {
        const snapshot = (0, configLoader_1.loadHermesModels)(getDataDirectory());
        for (const warning of snapshot.warnings) {
            electron_log_1.default.warn(`[Proxy/Hermes] ${warning}`);
        }
        return snapshot.models;
    }
    catch (e) {
        electron_log_1.default.error('[Proxy/Hermes] Failed to load Hermes model configuration', e);
        return [];
    }
}
// ─── Google Proxy ─────────────────────────────────────────────────────────
function forwardingHeaders(source) {
    const headers = { ...source };
    const nominated = String(headers.connection || '')
        .split(',')
        .map((name) => name.trim().toLowerCase());
    for (const name of [
        ...nominated,
        'connection',
        'keep-alive',
        'transfer-encoding',
        'te',
        'trailer',
        'upgrade',
        'proxy-authenticate',
        'proxy-authorization',
    ]) {
        delete headers[name];
    }
    return headers;
}
function hasSubagentTool(body) {
    return (body.tools?.some((group) => {
        const declarations = group?.functionDeclarations;
        return Array.isArray(declarations) && declarations.some((tool) => tool?.name === 'invoke_subagent');
    }) ||
        body.contents?.some((content) => content.parts?.some((part) => part.functionCall?.name === 'invoke_subagent')) ||
        false);
}
function hasNativeCatalogModels(catalog) {
    if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog))
        return false;
    for (const key of ['models', 'availableModels', 'available_models']) {
        const collection = catalog[key];
        if (Array.isArray(collection) && collection.length > 0)
            return true;
        if (collection &&
            typeof collection === 'object' &&
            !Array.isArray(collection) &&
            Object.keys(collection).length > 0) {
            return true;
        }
    }
    return false;
}
function isTestRuntime() {
    return Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test';
}
function saveNativeCatalogCache(catalog) {
    lastNativeCloudCodeCatalog = catalog;
    if (isTestRuntime() || typeof fs.writeFileSync !== 'function')
        return;
    try {
        const cachePath = path.join(getDataDirectory(), 'last_native_catalog.json');
        writeJsonAtomic(cachePath, catalog);
    }
    catch {
        /* Non-fatal: in-memory cache still protects the running session. */
    }
}
function getCachedNativeCatalog() {
    if (lastNativeCloudCodeCatalog && hasNativeCatalogModels(lastNativeCloudCodeCatalog)) {
        return lastNativeCloudCodeCatalog;
    }
    if (isTestRuntime() || typeof fs.readFileSync !== 'function' || typeof fs.existsSync !== 'function') {
        return undefined;
    }
    try {
        const cachePath = path.join(getDataDirectory(), 'last_native_catalog.json');
        if (!fs.existsSync(cachePath))
            return undefined;
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (hasNativeCatalogModels(parsed)) {
            lastNativeCloudCodeCatalog = parsed;
            return parsed;
        }
    }
    catch {
        /* Ignore corrupted or missing disk cache. */
    }
    return undefined;
}
function isRetryableTransportError(error) {
    if (!error || typeof error !== 'object')
        return false;
    const err = error;
    const code = typeof err.code === 'string' ? err.code : '';
    const message = typeof err.message === 'string' ? err.message : '';
    return (code === 'ECONNRESET' ||
        code === 'EPIPE' ||
        code === 'ECONNABORTED' ||
        /socket hang up|read ECONNRESET|write EPIPE|socket disconnected before secure TLS/i.test(message));
}
/** Forward the native model catalog and add saved models; reuse the last good native catalog on transient failures. */
function forwardCloudCodeCatalog(req, res, body, targetUrl, retriedTransport = false) {
    const parsedUrl = new URL(req.url, targetUrl);
    const fwdHeaders = forwardingHeaders(req.headers);
    fwdHeaders['host'] = parsedUrl.host;
    fwdHeaders['content-length'] = String(body.length);
    delete fwdHeaders['accept-encoding'];
    let responded = false;
    const reply = (catalog = {}, failure) => {
        if (responded || res.headersSent || res.writableEnded || res.destroyed || res.socket?.destroyed)
            return;
        responded = true;
        let effectiveCatalog = catalog;
        if (!failure && hasNativeCatalogModels(catalog)) {
            saveNativeCatalogCache(catalog);
        }
        else if (!hasNativeCatalogModels(catalog)) {
            const reason = failure || 'empty catalog';
            const cached = getCachedNativeCatalog();
            if (cached) {
                effectiveCatalog = cached;
                electron_log_1.default.warn(`[Proxy] Native model catalog unavailable from ${parsedUrl.host} (${reason}); reusing cached native catalog with saved models.`);
            }
            else {
                // Log the reason: otherwise a missing native list only shows up as a picker with saved models.
                electron_log_1.default.warn(`[Proxy] Native model catalog unavailable from ${parsedUrl.host} (${reason}); listing saved models only.`);
            }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(customCloudCodeCatalog(effectiveCatalog)));
    };
    let responseReceived = false;
    const catalogAgent = getOutboundAgentForTarget(parsedUrl, retriedTransport);
    const googleReq = https.request(parsedUrl, {
        method: req.method,
        headers: fwdHeaders,
        ...(catalogAgent !== undefined ? { agent: catalogAgent } : {}),
    }, (googleRes) => {
        responseReceived = true;
        const chunks = [];
        let length = 0;
        googleRes.on('data', (chunk) => {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            length += bytes.length;
            if (length > 8 * 1024 * 1024) {
                reply({}, 'response larger than 8 MB');
                googleReq.destroy();
                return;
            }
            chunks.push(bytes);
        });
        googleRes.on('error', () => reply({}, 'response error'));
        googleRes.on('aborted', () => reply({}, 'response aborted'));
        googleRes.on('end', () => {
            if (!googleRes.statusCode || googleRes.statusCode < 200 || googleRes.statusCode >= 300) {
                reply({}, `HTTP ${googleRes.statusCode || 'unknown'}`);
                return;
            }
            try {
                reply(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            }
            catch {
                reply({}, 'unreadable response');
            }
        });
    });
    // Install before headers arrive: an upstream that never sends headers still gets a bounded fallback.
    googleReq.setTimeout(30000, () => {
        reply({}, 'timed out');
        googleReq.destroy();
    });
    googleReq.on('error', (error) => {
        if (!retriedTransport &&
            !responseReceived &&
            !responded &&
            !stoppingProxy &&
            !res.destroyed &&
            !res.writableEnded &&
            !res.headersSent &&
            isRetryableTransportError(error)) {
            electron_log_1.default.warn(`[Proxy] Retrying native model catalog fetch from ${parsedUrl.host} on a fresh connection after ${error.message}`);
            forwardCloudCodeCatalog(req, res, body, targetUrl, true);
            return;
        }
        reply({}, error.message);
    });
    trackUpstream(googleReq);
    if (body.length > 0)
        googleReq.write(body);
    googleReq.end();
}
/**
 * Catalog IDs to expose in the native Orchestrator/Executor role pickers:
 * always includes extra built-in Antigravity models, plus any enabled custom
 * models that opted in. Identity allocation is still skipped while no enabled
 * custom model opts in, because the language server polls `/v1internal:listExperiments`
 * continuously.
 */
function optedInOrchestratorRoleIds() {
    const models = loadCustomModels();
    const baseRoles = !models.some((model) => model.enabled !== false && Array.isArray(model.nativeRoles) && model.nativeRoles.length > 0)
        ? (0, modelCatalog_1.withBuiltInOrchestratorRoles)({ orchestrators: [], executors: [] })
        : (0, modelCatalog_1.withBuiltInOrchestratorRoles)((0, modelCatalog_1.collectOptedInOrchestratorRoleIds)(models, modelIdentities(models)));
    return (0, modelCatalog_1.ensureNonEmptyCatalogRoleIntersection)(baseRoles, lastCatalogEnabledRoleCandidates);
}
function decodeExperimentsBody(rawBody, encodingHeader) {
    const encoding = Array.isArray(encodingHeader) ? encodingHeader.join(',') : String(encodingHeader || '');
    const normalized = encoding.trim().toLowerCase();
    if (!normalized || normalized === 'identity')
        return rawBody;
    try {
        // Lazily load zlib so existing vm-based proxy tests without zlib stubs stay unaffected.
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const zlib = require('zlib');
        const opts = { maxOutputLength: MAX_BUFFERED_RESPONSE_BYTES };
        if (normalized === 'gzip' || normalized === 'x-gzip')
            return zlib.gunzipSync(rawBody, opts);
        if (normalized === 'deflate')
            return zlib.inflateSync(rawBody, opts);
        if (normalized === 'br' && typeof zlib.brotliDecompressSync === 'function') {
            return zlib.brotliDecompressSync(rawBody, opts);
        }
    }
    catch {
        return undefined;
    }
    return undefined;
}
/** Forward `/v1internal:listExperiments` and append opted-in catalog IDs to `orchestrator-model-roles` only. */
function forwardCloudCodeExperiments(req, res, body, targetUrl, roleIds) {
    const parsedUrl = new URL(req.url, targetUrl);
    const fwdHeaders = forwardingHeaders(req.headers);
    fwdHeaders['host'] = parsedUrl.host;
    fwdHeaders['content-length'] = String(body.length);
    delete fwdHeaders['accept-encoding'];
    let responded = false;
    const fail = (status, message) => {
        if (responded || stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed)
            return;
        responded = true;
        if (res.headersSent) {
            res.destroy();
            return;
        }
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message } }));
    };
    const experimentsAgent = getOutboundAgentForTarget(parsedUrl);
    const googleReq = https.request(parsedUrl, {
        method: req.method,
        headers: fwdHeaders,
        ...(experimentsAgent !== undefined ? { agent: experimentsAgent } : {}),
    }, (googleRes) => {
        const chunks = [];
        let length = 0;
        let overflow = false;
        googleRes.on('data', (chunk) => {
            if (overflow)
                return;
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            length += bytes.length;
            if (length > 8 * 1024 * 1024) {
                overflow = true;
                fail(502, 'Upstream experiments response exceeded 8 MB');
                googleReq.destroy();
                return;
            }
            chunks.push(bytes);
        });
        googleRes.on('error', () => fail(502, 'Upstream experiments response error'));
        googleRes.on('aborted', () => fail(502, 'Upstream experiments response aborted'));
        googleRes.on('end', () => {
            if (overflow || responded || stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed) {
                return;
            }
            responded = true;
            const rawBody = Buffer.concat(chunks);
            const resHeaders = forwardingHeaders(googleRes.headers);
            let outBody = rawBody;
            resHeaders['content-length'] = String(rawBody.length);
            if (googleRes.statusCode && googleRes.statusCode >= 200 && googleRes.statusCode < 300) {
                const decoded = decodeExperimentsBody(rawBody, googleRes.headers['content-encoding']);
                if (decoded) {
                    try {
                        const parsed = JSON.parse(decoded.toString('utf8'));
                        const roleMerge = (0, modelCatalog_1.mergeOrchestratorModelRoles)(parsed, roleIds);
                        const selectionMerge = (0, modelCatalog_1.ensureOrchestratorSelectionFlag)(roleMerge.payload);
                        const i18nMerge = (0, modelCatalog_1.ensureNativeI18nFlag)(selectionMerge.payload);
                        if (roleMerge.changed || selectionMerge.changed || i18nMerge.changed) {
                            outBody = Buffer.from(JSON.stringify(i18nMerge.payload), 'utf8');
                            delete resHeaders['content-encoding'];
                            resHeaders['content-length'] = String(outBody.length);
                            const signature = `${roleIds.orchestrators.join(',')}|${roleIds.executors.join(',')}`;
                            if (signature !== lastOrchestratorRoleLog) {
                                lastOrchestratorRoleLog = signature;
                                electron_log_1.default.info(`[Proxy] Added native role IDs: orchestrators=${roleIds.orchestrators.join(',') || '-'} executors=${roleIds.executors.join(',') || '-'}`);
                            }
                        }
                        else if (!warnedMissingOrchestratorRoleFlag) {
                            warnedMissingOrchestratorRoleFlag = true;
                            electron_log_1.default.warn('[Proxy] listExperiments did not expose the orchestrator-model-roles flag; custom models stay out of the role pickers.');
                        }
                    }
                    catch {
                        /* Malformed or non-JSON upstream responses pass through unchanged. */
                    }
                }
            }
            res.writeHead(googleRes.statusCode || 502, resHeaders);
            res.end(outBody);
        });
    });
    googleReq.setTimeout(30000, () => {
        fail(502, 'Upstream experiments request timed out');
        googleReq.destroy();
    });
    googleReq.on('error', (error) => fail(502, error.message));
    trackUpstream(googleReq);
    if (body.length > 0)
        googleReq.write(body);
    googleReq.end();
}
function proxyToGoogle(req, res, reqBody, nativeSubagent) {
    const generation = req.url.includes('generateContent') || req.url.includes('streamGenerateContent');
    const cloudCode = req.url.includes('v1internal') || req.url.includes('daily-cloudcode');
    if (!cloudCodeRouting || !cloudCode || !generation) {
        forwardToGoogle(req, res, reqBody, nativeSubagent);
        return;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    void cloudCodeRouting
        .resolveForGeneration(req.headers, reqBody, controller.signal)
        .then((origin) => {
        if (!res.destroyed && !res.writableEnded)
            forwardToGoogle(req, res, reqBody, nativeSubagent, origin);
    })
        .catch(() => {
        if (res.destroyed || res.writableEnded)
            return;
        electron_log_1.default.warn('[Proxy] Could not determine the native Cloud Code account route.');
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            error: { message: 'Could not determine the native Cloud Code account route. Please retry.' },
        }));
    })
        .finally(() => res.off('close', cancel));
}
const CLOUD_CODE_SIGNATURE_SENTINEL = 'skip_thought_signature_validator';
const ANTHROPIC_OMITTED_THINKING_PLACEHOLDER = '[thinking omitted]';
const ANTHROPIC_STRIP_SESSION_LIMIT = 256;
const anthropicStripThinkingSessions = new Map();
const ANTHROPIC_INVALID_THINKING_SIGNATURE_RE = /invalid\s+[`'"]?signature[`'"]?\s+in\s+[`'"]?(?:redacted_)?thinking[`'"]?\s+block/i;
const ANTHROPIC_THINKING_UNMODIFIED_RE = /[`'"]?(?:redacted_)?thinking[`'"]?(?:\s+or\s+[`'"]?redacted_thinking[`'"]?)?\s+blocks?\s+(?:in\s+the\s+latest\s+assistant\s+message\s+)?(?:cannot\s+be\s+modified|must\s+remain\s+unmodified)/i;
const ANTHROPIC_EXPECTED_THINKING_RE = /expected\s+[`'"]?thinking[`'"]?\s+or\s+[`'"]?redacted_thinking[`'"]?,\s+but\s+found\s+[`'"]?(?:tool_use|text)[`'"]?/i;
function extractCloudCodeModelName(parsed) {
    const reqObj = parsed.request && typeof parsed.request === 'object' && !Array.isArray(parsed.request)
        ? parsed.request
        : undefined;
    for (const candidate of [
        parsed.model,
        parsed.modelId,
        parsed.model_id,
        reqObj?.model,
        reqObj?.modelId,
        reqObj?.model_id,
    ]) {
        if (typeof candidate === 'string' && candidate.trim())
            return candidate.trim();
    }
    return '';
}
function isCloudCodeClaudeModel(modelName) {
    return /(?:claude|anthropic|fable)/i.test(modelName);
}
function deriveCloudCodeSessionKey(parsed) {
    const reqObj = parsed.request && typeof parsed.request === 'object' && !Array.isArray(parsed.request)
        ? parsed.request
        : parsed;
    for (const candidate of [
        parsed.conversationId,
        parsed.sessionId,
        parsed.sessionID,
        reqObj.conversationId,
        reqObj.sessionId,
        reqObj.sessionID,
    ]) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return `sid:${candidate.trim()}`;
        }
    }
    const contents = Array.isArray(reqObj.contents) ? reqObj.contents : undefined;
    if (contents && contents.length > 0) {
        const firstUser = contents.find((entry) => entry && typeof entry === 'object' && entry.role === 'user');
        const seed = firstUser ?? contents[0];
        if (seed && typeof seed === 'object') {
            const digest = (0, crypto_1.createHash)('sha256').update(JSON.stringify(seed).slice(0, 4096)).digest('hex').slice(0, 24);
            return `prefix:${digest}`;
        }
    }
    const messages = Array.isArray(reqObj.messages)
        ? reqObj.messages
        : Array.isArray(parsed.messages)
            ? parsed.messages
            : undefined;
    if (messages && messages.length > 0) {
        const firstUser = messages.find((entry) => entry && typeof entry === 'object' && entry.role === 'user');
        const seed = firstUser ?? messages[0];
        if (seed && typeof seed === 'object') {
            const digest = (0, crypto_1.createHash)('sha256').update(JSON.stringify(seed).slice(0, 4096)).digest('hex').slice(0, 24);
            return `prefix:${digest}`;
        }
    }
    return undefined;
}
function markAnthropicStripSession(sessionKey) {
    anthropicStripThinkingSessions.delete(sessionKey);
    anthropicStripThinkingSessions.set(sessionKey, Date.now());
    while (anthropicStripThinkingSessions.size > ANTHROPIC_STRIP_SESSION_LIMIT) {
        const oldest = anthropicStripThinkingSessions.keys().next().value;
        if (oldest === undefined)
            break;
        anthropicStripThinkingSessions.delete(oldest);
    }
}
function hasAnthropicStripSession(sessionKey) {
    if (!anthropicStripThinkingSessions.has(sessionKey))
        return false;
    anthropicStripThinkingSessions.delete(sessionKey);
    anthropicStripThinkingSessions.set(sessionKey, Date.now());
    return true;
}
function classifyCloudCodeSignatureError(status, bodyText) {
    if (status !== 400 || !bodyText)
        return null;
    if (ANTHROPIC_INVALID_THINKING_SIGNATURE_RE.test(bodyText) ||
        ANTHROPIC_THINKING_UNMODIFIED_RE.test(bodyText) ||
        ANTHROPIC_EXPECTED_THINKING_RE.test(bodyText) ||
        (/\bredacted_thinking\b/i.test(bodyText) && /\bsignature\b/i.test(bodyText)) ||
        (/messages\.\d+\.content\.\d+/i.test(bodyText) && /\bthinking\b/i.test(bodyText) && /\bsignature\b/i.test(bodyText))) {
        return 'anthropic';
    }
    if (/thought[_\s-]*signature/i.test(bodyText)) {
        return 'gemini';
    }
    return null;
}
function disableThinkingConfigOnPayload(root) {
    let removed = false;
    const targets = [root];
    if (root.request && typeof root.request === 'object' && !Array.isArray(root.request)) {
        targets.push(root.request);
    }
    for (const target of targets) {
        if ('thinking' in target && target.thinking !== undefined) {
            delete target.thinking;
            removed = true;
        }
        const genConfig = target.generationConfig;
        if (genConfig && typeof genConfig === 'object' && !Array.isArray(genConfig)) {
            const cfg = genConfig;
            if ('thinkingConfig' in cfg && cfg.thinkingConfig !== undefined) {
                delete cfg.thinkingConfig;
                removed = true;
            }
        }
    }
    return removed;
}
/**
 * Strip Anthropic/Claude thinking blocks and thought signatures from a cloned
 * request payload without ever writing Gemini's `skip_thought_signature_validator`
 * sentinel. Supports both Cloud Code `contents[].parts[]` envelopes and native
 * Anthropic `messages[].content[]` payloads.
 */
function rewriteAnthropicThinkingSignatures(payload, options = {}) {
    const scope = options.scope ?? 'all';
    const disableThinkingIfTailMissing = options.disableThinkingIfTailMissing === true;
    const cloned = JSON.parse(JSON.stringify(payload));
    let changed = false;
    let strippedCount = 0;
    let disabledThinking = false;
    let strippedInActiveToolChain = false;
    let tailToolTurnMissingThinking = false;
    const reqNode = cloned.request && typeof cloned.request === 'object' && !Array.isArray(cloned.request)
        ? cloned.request
        : cloned;
    // 1. Cloud Code Gemini-wrapped envelope (`request.contents[].parts[]` or `contents[].parts[]`)
    if (Array.isArray(reqNode.contents)) {
        const contents = reqNode.contents;
        let lastRealUserIdx = -1;
        for (let i = contents.length - 1; i >= 0; i--) {
            const entry = contents[i];
            if (!entry || typeof entry !== 'object' || entry.role !== 'user')
                continue;
            const parts = Array.isArray(entry.parts) ? entry.parts : [];
            const hasFunctionResponse = parts.length > 0 &&
                parts.some((p) => p && typeof p === 'object' && Boolean(p.functionResponse));
            if (!hasFunctionResponse) {
                lastRealUserIdx = i;
                break;
            }
        }
        const tailStart = lastRealUserIdx + 1;
        let hasActiveToolChain = false;
        for (let i = tailStart; i < contents.length; i++) {
            const entry = contents[i];
            if (!entry || typeof entry !== 'object' || entry.role !== 'model' || !Array.isArray(entry.parts))
                continue;
            const hasCall = entry.parts.some((p) => p && typeof p === 'object' && Boolean(p.functionCall));
            if (hasCall) {
                hasActiveToolChain = true;
                const hasThought = entry.parts.some((p) => p && typeof p === 'object' && p.thought === true);
                if (!hasThought)
                    tailToolTurnMissingThinking = true;
            }
        }
        for (let i = 0; i < contents.length; i++) {
            const entry = contents[i];
            if (!entry || typeof entry !== 'object' || entry.role !== 'model' || !Array.isArray(entry.parts))
                continue;
            if (scope === 'completed_only' && i >= lastRealUserIdx)
                continue;
            if (entry.parts.length === 0)
                continue;
            let entryChanged = false;
            const newParts = [];
            for (const rawPart of entry.parts) {
                if (!rawPart || typeof rawPart !== 'object') {
                    newParts.push(rawPart);
                    continue;
                }
                const part = rawPart;
                if (part.thought === true) {
                    strippedCount += 1;
                    entryChanged = true;
                    continue;
                }
                if ('thoughtSignature' in part || 'thought_signature' in part) {
                    const copy = { ...part };
                    delete copy.thoughtSignature;
                    delete copy.thought_signature;
                    strippedCount += 1;
                    entryChanged = true;
                    newParts.push(copy);
                    continue;
                }
                newParts.push(part);
            }
            if (entryChanged) {
                if (newParts.length === 0) {
                    newParts.push({ text: ANTHROPIC_OMITTED_THINKING_PLACEHOLDER });
                }
                entry.parts = newParts;
                changed = true;
                if (i >= tailStart && hasActiveToolChain) {
                    strippedInActiveToolChain = true;
                }
            }
        }
    }
    // 2. Native Anthropic Messages format (`messages[].content[]` or `request.messages[].content[]`)
    const msgContainer = Array.isArray(reqNode.messages) ? reqNode : Array.isArray(cloned.messages) ? cloned : undefined;
    if (msgContainer && Array.isArray(msgContainer.messages)) {
        const messages = msgContainer.messages;
        let lastRealUserIdx = -1;
        for (let i = messages.length - 1; i >= 0; i--) {
            const entry = messages[i];
            if (!entry || typeof entry !== 'object' || entry.role !== 'user')
                continue;
            const content = entry.content;
            const hasToolResult = Array.isArray(content) &&
                content.length > 0 &&
                content.some((b) => b && typeof b === 'object' && b.type === 'tool_result');
            if (!hasToolResult) {
                lastRealUserIdx = i;
                break;
            }
        }
        const tailStart = lastRealUserIdx + 1;
        let hasActiveToolChain = false;
        for (let i = tailStart; i < messages.length; i++) {
            const entry = messages[i];
            if (!entry || typeof entry !== 'object' || entry.role !== 'assistant' || !Array.isArray(entry.content))
                continue;
            const hasToolUse = entry.content.some((b) => b && typeof b === 'object' && b.type === 'tool_use');
            if (hasToolUse) {
                hasActiveToolChain = true;
                const first = entry.content[0];
                const startsWithThinking = Boolean(first && typeof first === 'object' && (first.type === 'thinking' || first.type === 'redacted_thinking'));
                if (!startsWithThinking)
                    tailToolTurnMissingThinking = true;
            }
        }
        for (let i = 0; i < messages.length; i++) {
            const entry = messages[i];
            if (!entry || typeof entry !== 'object' || entry.role !== 'assistant' || !Array.isArray(entry.content))
                continue;
            if (scope === 'completed_only' && i >= lastRealUserIdx)
                continue;
            if (entry.content.length === 0)
                continue;
            let entryChanged = false;
            const newBlocks = [];
            for (const rawBlock of entry.content) {
                if (!rawBlock || typeof rawBlock !== 'object') {
                    newBlocks.push(rawBlock);
                    continue;
                }
                const block = rawBlock;
                if (block.type === 'thinking' || block.type === 'redacted_thinking') {
                    strippedCount += 1;
                    entryChanged = true;
                    continue;
                }
                newBlocks.push(block);
            }
            if (entryChanged) {
                if (newBlocks.length === 0) {
                    newBlocks.push({ type: 'text', text: ANTHROPIC_OMITTED_THINKING_PLACEHOLDER });
                }
                entry.content = newBlocks;
                changed = true;
                if (i >= tailStart && hasActiveToolChain) {
                    strippedInActiveToolChain = true;
                }
            }
        }
    }
    if ((scope === 'all' && strippedInActiveToolChain) || (disableThinkingIfTailMissing && tailToolTurnMissingThinking)) {
        if (disableThinkingConfigOnPayload(cloned)) {
            disabledThinking = true;
            changed = true;
        }
    }
    return {
        payload: changed ? cloned : payload,
        changed,
        strippedCount,
        disabledThinking,
    };
}
/**
 * Ensure every model turn with functionCall parts in a Gemini Cloud Code payload has
 * at least one thoughtSignature. Genuine signatures are preserved untouched so
 * native multi-turn tool loops never lose their reasoning context; only
 * unsigned tool turns (e.g. replayed from an OpenAI/Anthropic model) receive
 * the skip sentinel on their first functionCall part.
 *
 * Native Claude requests routed through Cloud Code MUST NOT be stamped with
 * Gemini's `skip_thought_signature_validator` sentinel — Claude attaches its
 * cryptographic signature to `thought: true` parts rather than `functionCall`
 * parts, and Cloud Code forwarding that sentinel to Anthropic/Vertex triggers
 * HTTP 400 `Invalid \`signature\` in \`thinking\` block`.
 */
function ensureCloudCodeFunctionCallSignatures(reqBody) {
    try {
        const parsed = JSON.parse(reqBody.toString('utf8'));
        if (!parsed || typeof parsed !== 'object')
            return reqBody;
        const modelName = extractCloudCodeModelName(parsed);
        if (modelName && isCloudCodeClaudeModel(modelName))
            return reqBody;
        const reqObj = (parsed.request && typeof parsed.request === 'object' ? parsed.request : parsed);
        if (!reqObj || !Array.isArray(reqObj.contents))
            return reqBody;
        let changed = false;
        reqObj.contents = reqObj.contents.map((entry) => {
            if (!entry || typeof entry !== 'object' || entry.role !== 'model')
                return entry;
            const content = entry;
            if (!Array.isArray(content.parts) || !content.parts.length)
                return entry;
            const callParts = content.parts.filter((p) => p && typeof p === 'object' && Boolean(p.functionCall));
            if (!callParts.length)
                return entry;
            const hasSig = callParts.some((p) => (typeof p.thoughtSignature === 'string' && p.thoughtSignature.length > 0) ||
                (typeof p.thought_signature === 'string' && p.thought_signature.length > 0));
            if (hasSig)
                return entry;
            const hasThoughtPartSig = content.parts.some((p) => {
                if (!p || typeof p !== 'object')
                    return false;
                const part = p;
                return (part.thought === true &&
                    ((typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) ||
                        (typeof part.thought_signature === 'string' && part.thought_signature.length > 0)));
            });
            if (hasThoughtPartSig)
                return entry;
            let stamped = false;
            const newParts = content.parts.map((p) => {
                if (!stamped && p && typeof p === 'object' && Boolean(p.functionCall)) {
                    stamped = true;
                    changed = true;
                    return { ...p, thoughtSignature: CLOUD_CODE_SIGNATURE_SENTINEL };
                }
                return p;
            });
            return { ...content, parts: newParts };
        });
        return changed ? Buffer.from(JSON.stringify(parsed), 'utf8') : reqBody;
    }
    catch {
        return reqBody;
    }
}
/**
 * One-shot recovery when Cloud Code rejects foreign/stale thought signatures
 * (e.g. after switching from Vertex Gemini 4 Argon to native Cloud Code):
 * strip stale signature/thought fields and stamp the skip sentinel on the first
 * functionCall part of each model turn.
 */
function rewriteCloudCodeThoughtSignatures(reqBody) {
    try {
        const parsed = JSON.parse(reqBody.toString('utf8'));
        const reqObj = (parsed && typeof parsed === 'object' ? parsed.request || parsed : null);
        if (!reqObj || !Array.isArray(reqObj.contents))
            return undefined;
        let changed = false;
        reqObj.contents = reqObj.contents.map((entry) => {
            if (!entry || typeof entry !== 'object')
                return entry;
            const content = entry;
            if (!Array.isArray(content.parts) || !content.parts.length)
                return entry;
            const isModelTurn = content.role === 'model';
            let entryChanged = false;
            let stampedFirst = false;
            const newParts = [];
            for (const p of content.parts) {
                if (!p || typeof p !== 'object') {
                    newParts.push(p);
                    continue;
                }
                const source = p;
                const isCall = Boolean(source.functionCall);
                const hadSig = 'thoughtSignature' in source || 'thought_signature' in source;
                const hadThought = source.thought === true;
                const stampsHere = isModelTurn && isCall;
                if (!hadSig && !hadThought && !stampsHere) {
                    newParts.push(source);
                    continue;
                }
                const copy = { ...source };
                delete copy.thoughtSignature;
                delete copy.thought_signature;
                if (hadThought) {
                    delete copy.thought;
                }
                if ((hadThought || hadSig) &&
                    !isCall &&
                    !copy.functionResponse &&
                    !copy.inlineData &&
                    !copy.fileData &&
                    !copy.executableCode &&
                    !copy.codeExecutionResult &&
                    (typeof copy.text !== 'string' || !copy.text.trim())) {
                    entryChanged = true;
                    continue;
                }
                if (stampsHere && !stampedFirst) {
                    stampedFirst = true;
                    copy.thoughtSignature = CLOUD_CODE_SIGNATURE_SENTINEL;
                }
                const partChanged = hadThought ||
                    'thought_signature' in source ||
                    source.thoughtSignature !== copy.thoughtSignature ||
                    'thoughtSignature' in source !== 'thoughtSignature' in copy;
                if (partChanged) {
                    entryChanged = true;
                    newParts.push(copy);
                }
                else {
                    newParts.push(source);
                }
            }
            if (isModelTurn && newParts.length === 0) {
                newParts.push({ text: '...' });
                entryChanged = true;
            }
            if (entryChanged) {
                changed = true;
                return { ...content, parts: newParts };
            }
            return entry;
        });
        return changed ? Buffer.from(JSON.stringify(parsed), 'utf8') : undefined;
    }
    catch {
        return undefined;
    }
}
const MAX_BUFFERED_RESPONSE_BYTES = 16 * 1024 * 1024;
function decompressBoundedBody(body, contentEncoding) {
    // Keep zlib lazy so minimal VM test harnesses without `zlib` can still load proxy.ts.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const zlib = require('zlib');
    const options = { maxOutputLength: MAX_BUFFERED_RESPONSE_BYTES };
    const decompressed = contentEncoding === 'gzip'
        ? zlib.gunzipSync(body, options)
        : contentEncoding === 'br'
            ? zlib.brotliDecompressSync(body, options)
            : zlib.inflateSync(body, options);
    return decompressed.toString('utf8');
}
function forwardToGoogle(req, res, reqBody, nativeSubagent, cloudCodeOrigin, retriedSignatureSentinel = false, retriedTransport = false) {
    const isCloudCodeUrl = req.url.includes('v1internal') || req.url.includes('daily-cloudcode');
    const isGeneration = req.url.includes('generateContent') || req.url.includes('streamGenerateContent');
    if (isCloudCodeUrl && isGeneration && !retriedSignatureSentinel && !retriedTransport) {
        reqBody = ensureCloudCodeFunctionCallSignatures(reqBody);
        if (anthropicStripThinkingSessions.size > 0) {
            try {
                const parsed = JSON.parse(reqBody.toString('utf8'));
                const modelName = extractCloudCodeModelName(parsed);
                if (!modelName || isCloudCodeClaudeModel(modelName)) {
                    const sessionKey = deriveCloudCodeSessionKey(parsed);
                    if (sessionKey && hasAnthropicStripSession(sessionKey)) {
                        const cleaned = rewriteAnthropicThinkingSignatures(parsed, {
                            scope: 'completed_only',
                            disableThinkingIfTailMissing: true,
                        });
                        if (cleaned.changed) {
                            reqBody = Buffer.from(JSON.stringify(cleaned.payload), 'utf8');
                            electron_log_1.default.warn(`[Proxy] Proactively cleaned Cloud Code Claude thinking history (strippedCount=${cleaned.strippedCount}, disabledThinking=${cleaned.disabledThinking}, proactive=true)`);
                        }
                    }
                }
            }
            catch {
                /* ignore malformed non-JSON body */
            }
        }
    }
    const targetUrl = isCloudCodeUrl
        ? cloudCodeOrigin || cloudCodeRouting?.resolve(req.headers) || 'https://daily-cloudcode-pa.googleapis.com'
        : 'https://generativelanguage.googleapis.com';
    const parsedUrl = new URL(req.url, targetUrl);
    const headers = forwardingHeaders(req.headers);
    headers['host'] = parsedUrl.host;
    // Incoming request bodies have already been buffered and decoded by Node.
    // Never replay their chunked wire framing together with a content length.
    headers['content-length'] = String(reqBody.length);
    const shouldBufferAndModify = isCloudCodeUrl && !isGeneration;
    if (shouldBufferAndModify) {
        delete headers['accept-encoding'];
    }
    if (nativeSubagent)
        headers['accept-encoding'] = 'identity';
    const forwardAgent = getOutboundAgentForTarget(parsedUrl, isGeneration || retriedTransport);
    const options = {
        method: req.method,
        headers: headers,
        // Generation streams often wait tens of seconds during thinking; use a fresh
        // socket so pooled idle connections dropped by TUN/NAT nodes never stall turns.
        ...(forwardAgent !== undefined ? { agent: forwardAgent } : {}),
    };
    let nativeResponse;
    let responseReceived = false;
    const failForwarding = (status, message) => {
        if (stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed)
            return;
        if (res.headersSent) {
            res.destroy();
            return;
        }
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message } }));
    };
    const proxyReq = https.request(parsedUrl, options, (proxyRes) => {
        responseReceived = true;
        if (isCloudCodeUrl && isGeneration && !retriedSignatureSentinel && proxyRes.statusCode === 400) {
            const chunks = [];
            let bytes = 0;
            let interrupted = false;
            const failErrorBody = () => {
                if (interrupted)
                    return;
                interrupted = true;
                failForwarding(502, 'Google quota response was interrupted.');
                proxyRes.destroy();
            };
            proxyRes.once('error', failErrorBody);
            proxyRes.once('aborted', failErrorBody);
            proxyRes.on('data', (chunk) => {
                bytes += chunk.length;
                if (bytes > 64 * 1024)
                    failErrorBody();
                else
                    chunks.push(chunk);
            });
            proxyRes.once('end', () => {
                if (interrupted)
                    return;
                const original = Buffer.concat(chunks);
                let errorText = original.toString('utf8');
                const encoding = String(proxyRes.headers['content-encoding'] || '').toLowerCase();
                if (encoding === 'gzip' || encoding === 'br' || encoding === 'deflate') {
                    try {
                        errorText = decompressBoundedBody(original, encoding);
                    }
                    catch {
                        /* keep raw utf8 fallback */
                    }
                }
                const signatureErrorKind = classifyCloudCodeSignatureError(proxyRes.statusCode || 400, errorText);
                if (signatureErrorKind === 'gemini') {
                    const rewritten = rewriteCloudCodeThoughtSignatures(reqBody);
                    if (rewritten) {
                        electron_log_1.default.warn('[Proxy] Cloud Code rejected replayed thought signatures; retrying once with skip_thought_signature_validator');
                        forwardToGoogle(req, res, rewritten, nativeSubagent, cloudCodeOrigin, true);
                        return;
                    }
                }
                else if (signatureErrorKind === 'anthropic') {
                    try {
                        const parsed = JSON.parse(reqBody.toString('utf8'));
                        const cleaned = rewriteAnthropicThinkingSignatures(parsed, {
                            scope: 'all',
                            disableThinkingIfTailMissing: true,
                        });
                        if (cleaned.changed) {
                            const sessionKey = deriveCloudCodeSessionKey(parsed);
                            if (sessionKey)
                                markAnthropicStripSession(sessionKey);
                            electron_log_1.default.warn(`[Proxy] Cloud Code rejected Anthropic thinking signature; retrying once (strippedCount=${cleaned.strippedCount}, disabledThinking=${cleaned.disabledThinking}, proactive=false)`);
                            forwardToGoogle(req, res, Buffer.from(JSON.stringify(cleaned.payload), 'utf8'), nativeSubagent, cloudCodeOrigin, true);
                            return;
                        }
                    }
                    catch {
                        /* fall through and return original 400 */
                    }
                }
                if (stoppingProxy || res.destroyed || res.writableEnded)
                    return;
                const responseHeaders = forwardingHeaders(proxyRes.headers);
                delete responseHeaders['transfer-encoding'];
                responseHeaders['content-length'] = String(original.length);
                res.writeHead(proxyRes.statusCode || 400, responseHeaders);
                res.end(original);
            });
            return;
        }
        if (nativeSubagent && isGeneration) {
            nativeResponse = proxyRes;
            const streamHint = req.url.includes('streamGenerateContent') || req.url.includes('alt=sse');
            void (0, nativeSubagentResponse_1.forwardNativeGeneration)(proxyRes, res, nativeSubagent, streamHint).catch((error) => {
                electron_log_1.default.error('[Proxy] Native generation forwarding failed:', error);
                failForwarding(502, 'Native generation forwarding failed.');
            });
            return;
        }
        if (shouldBufferAndModify) {
            const responseChunks = [];
            let responseBytes = 0;
            let interruptedOrOverflowed = false;
            const failBufferedResponse = (message) => {
                if (interruptedOrOverflowed)
                    return;
                interruptedOrOverflowed = true;
                responseChunks.length = 0;
                proxyRes.destroy();
                failForwarding(502, message);
            };
            proxyRes.once('error', (err) => {
                electron_log_1.default.error('[Proxy] Buffered upstream response error:', err);
                failBufferedResponse('Upstream buffered response failed.');
            });
            proxyRes.once('aborted', () => failBufferedResponse('Upstream buffered response was interrupted.'));
            proxyRes.on('data', (chunk) => {
                if (interruptedOrOverflowed)
                    return;
                responseBytes += chunk.length;
                if (responseBytes > MAX_BUFFERED_RESPONSE_BYTES) {
                    electron_log_1.default.warn(`[Proxy] Buffered response for ${req.url} exceeded ${MAX_BUFFERED_RESPONSE_BYTES} bytes`);
                    failBufferedResponse('Upstream response exceeded 16 MB limit.');
                    return;
                }
                responseChunks.push(chunk);
            });
            proxyRes.on('end', () => {
                if (interruptedOrOverflowed || stoppingProxy || res.destroyed || res.writableEnded)
                    return;
                const fullResBody = Buffer.concat(responseChunks);
                let text;
                const encoding = String(proxyRes.headers['content-encoding'] || '').toLowerCase();
                if (encoding === 'gzip' || encoding === 'br' || encoding === 'deflate') {
                    try {
                        text = decompressBoundedBody(fullResBody, encoding);
                    }
                    catch (e) {
                        electron_log_1.default.error(`[Proxy] ${encoding} decompress failed:`, e);
                        failForwarding(502, 'Failed to decompress upstream response.');
                        return;
                    }
                }
                else {
                    text = fullResBody.toString('utf-8');
                }
                electron_log_1.default.info(`[Proxy] Response for ${redactUrlForLog(req.url)} (status: ${proxyRes.statusCode}, encoding: ${encoding}, length: ${text.length})`);
                // P0-3: Response body content is NOT logged to disk. Only metadata.
                if (cloudCodeRouting && parsedUrl.pathname === '/v1internal:loadCodeAssist') {
                    try {
                        cloudCodeRouting.observe(req.headers, proxyRes.statusCode || 500, JSON.parse(text));
                    }
                    catch {
                        /* Invalid responses must not change the account's upstream routing. */
                    }
                }
                const proxyHost = req.headers.host || 'localhost';
                text = text.replace(/https:(\/\/)daily-cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
                text = text.replace(/https:(\/\/)cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
                text = text.replace(/https:(\/\/)generativelanguage\.googleapis\.com/g, `http:$1${proxyHost}`);
                const modifiedHeaders = forwardingHeaders(proxyRes.headers);
                delete modifiedHeaders['content-encoding'];
                delete modifiedHeaders['transfer-encoding'];
                const modifiedBuffer = Buffer.from(text, 'utf-8');
                modifiedHeaders['content-length'] = String(modifiedBuffer.length);
                res.writeHead(proxyRes.statusCode || 200, modifiedHeaders);
                res.end(modifiedBuffer);
            });
        }
        else {
            res.writeHead(proxyRes.statusCode || 200, forwardingHeaders(proxyRes.headers));
            proxyRes.pipe(res);
        }
    });
    proxyReq.on?.('socket', (socket) => {
        socket?.setKeepAlive?.(true, 15000);
    });
    proxyReq.on('error', (err) => {
        if (!retriedTransport &&
            !responseReceived &&
            !nativeResponse &&
            !stoppingProxy &&
            !res.destroyed &&
            !res.writableEnded &&
            !res.headersSent &&
            isRetryableTransportError(err)) {
            electron_log_1.default.warn(`[Proxy] Retrying Google forwarding to ${parsedUrl.host} on a fresh connection after ${err.message}`);
            forwardToGoogle(req, res, reqBody, nativeSubagent, cloudCodeOrigin, retriedSignatureSentinel, true);
            return;
        }
        electron_log_1.default.error('[Proxy] Google Forwarding Error:', err);
        if (nativeResponse) {
            nativeResponse.destroy(err);
            return;
        }
        failForwarding(502, 'Proxy forwarding failed: ' + err.message);
    });
    // Gemini 4 high thinking can take over a minute before the first byte arrives;
    // the 60s idle limit killed those streams mid-flight (socket hang up). Match the
    // custom request pipeline's 120s default instead.
    proxyReq.setTimeout(120000, () => {
        electron_log_1.default.error('[Proxy] Google proxy request timed out after 120s');
        if (nativeResponse)
            nativeResponse.destroy(new Error('Google API request timed out'));
        else
            failForwarding(504, 'Google API request timed out');
        proxyReq.destroy();
    });
    const abortUpstream = () => {
        if (!res.writableFinished)
            proxyReq.destroy();
    };
    req.once?.('aborted', abortUpstream);
    res.once('close', abortUpstream);
    proxyReq.once('close', () => {
        req.off?.('aborted', abortUpstream);
        res.off?.('close', abortUpstream);
    });
    trackUpstream(proxyReq);
    if (reqBody) {
        proxyReq.write(reqBody);
    }
    proxyReq.end();
}
// ─── File Data Resolver ────────────────────────────────────────────────────
function fileUriToLocalPath(uri) {
    let nodeFileURLToPath;
    try {
        // Keep `url` lazy so minimal VM test harnesses without `url` can load proxy.ts.
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        nodeFileURLToPath = require('url').fileURLToPath;
    }
    catch {
        /* Minimal test VMs omit `url`; fall back to global WHATWG URL parsing below. */
    }
    if (nodeFileURLToPath) {
        try {
            return nodeFileURLToPath(uri);
        }
        catch {
            // Fall back for non-canonical file:// strings (e.g. missing third slash on Windows).
            return uri.replace(/^file:\/\//, '').replace(/\//g, path.sep);
        }
    }
    try {
        const parsed = new URL(uri);
        if (process.platform === 'win32' && /^[A-Za-z]:$/.test(parsed.hostname)) {
            return `${parsed.hostname}${decodeURIComponent(parsed.pathname).replace(/\//g, path.sep)}`;
        }
        let pathname = decodeURIComponent(parsed.pathname);
        if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(pathname))
            pathname = pathname.slice(1);
        return parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost' && process.platform === 'win32'
            ? `\\\\${parsed.hostname}${pathname.replace(/\//g, path.sep)}`
            : pathname.replace(/\//g, path.sep);
    }
    catch {
        return uri.replace(/^file:\/\//, '').replace(/\//g, path.sep);
    }
}
async function resolveFileData(body, reqHeaders, downstream) {
    const contents = body.contents;
    if (!contents)
        return;
    const authHeader = (reqHeaders['authorization'] || reqHeaders['Authorization'] || '');
    for (const item of contents) {
        if (!item.parts)
            continue;
        for (let i = 0; i < item.parts.length; i++) {
            if (stoppingProxy || downstream.destroyed || downstream.writableEnded)
                return;
            const p = item.parts[i];
            const fd = p.fileData;
            if (!fd?.fileUri)
                continue;
            // Keep image bytes/URLs intact for the wire-format translator. In particular,
            // never decode a binary image as UTF-8 or send incoming Google credentials
            // to an arbitrary image URL. Remote images must be accessible to the provider.
            if ((typeof fd.mimeType === 'string' && /^image\//i.test(fd.mimeType.trim())) ||
                /^data:image\//i.test(fd.fileUri))
                continue;
            try {
                const uri = fd.fileUri;
                let fileContent = '';
                if (uri.startsWith('file://')) {
                    const fp = fileUriToLocalPath(uri);
                    if (fs.existsSync(fp))
                        fileContent = fs.readFileSync(fp, 'utf-8');
                }
                else if (authHeader && (0, loopbackSecurity_1.authenticatedGoogleFileUrl)(uri)) {
                    fileContent = await downloadFileContent(uri, authHeader);
                }
                if (fileContent) {
                    item.parts[i] = { text: '[File content]:\n\n' + fileContent };
                }
            }
            catch (e) {
                electron_log_1.default.warn('[Proxy] File resolve failed:', e.message);
            }
        }
    }
}
function downloadFileContent(url, authHeader) {
    return new Promise((resolve, reject) => {
        const u = (0, loopbackSecurity_1.authenticatedGoogleFileUrl)(url);
        if (!u) {
            reject(new Error('Authenticated file downloads require a Google API HTTPS URL'));
            return;
        }
        const downloadAgent = getOutboundAgentForTarget(u);
        const request = https.request({
            hostname: u.hostname,
            ...(u.port ? { port: u.port } : {}),
            path: u.pathname + u.search,
            method: 'GET',
            headers: { Authorization: authHeader },
            timeout: 30000,
            ...(downloadAgent !== undefined ? { agent: downloadAgent } : {}),
        }, (res) => {
            res.on('error', reject);
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error('HTTP ' + res.statusCode));
                return;
            }
            let d = '';
            res.on('data', (c) => (d += c.toString()));
            res.on('end', () => resolve(d));
        });
        request.on('error', reject);
        request.on('timeout', () => request.destroy(new Error('File download timed out')));
        trackUpstream(request);
        request.end();
    });
}
// ─── Custom Model Request Handler ─────────────────────────────────────────
function handleCustomModelRequest(res, model, body, isStream, cloudEnvelope = true, preparedRequest) {
    if (res.destroyed || res.writableEnded || rejectDuringShutdown(res))
        return;
    void (0, customRequest_1.runCustomModelRequest)(res, model, body, isStream, loadCustomModels(), cloudEnvelope, 'request', preparedRequest);
}
function readVarint(buf, offset) {
    let result = 0;
    let shift = 0;
    let bytes = 0;
    while (offset + bytes < buf.length) {
        const byte = buf[offset + bytes];
        result |= (byte & 0x7f) << shift;
        bytes++;
        if (!(byte & 0x80))
            break;
        shift += 7;
    }
    return { value: result >>> 0, bytes };
}
function encodeVarint(value) {
    const parts = [];
    let v = value >>> 0;
    do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v !== 0)
            b |= 0x80;
        parts.push(b);
    } while (v !== 0);
    return Buffer.from(parts);
}
function parseProto(buf, offset, end) {
    const fields = [];
    let pos = offset;
    while (pos < end) {
        const start = pos;
        const tagVarint = readVarint(buf, pos);
        const tag = tagVarint.value;
        const wireType = tag & 0x07;
        const fieldNum = tag >>> 3;
        pos += tagVarint.bytes;
        if (wireType === 0) {
            const v = readVarint(buf, pos);
            fields.push({ tag, wireType, fieldNum, value: v.value, start, end: pos + v.bytes });
            pos += v.bytes;
        }
        else if (wireType === 2) {
            const lenVarint = readVarint(buf, pos);
            pos += lenVarint.bytes;
            const len = lenVarint.value;
            const children = parseProto(buf, pos, pos + len);
            const hasChildren = children.length > 0;
            fields.push({
                tag,
                wireType,
                fieldNum,
                value: hasChildren ? children : buf.subarray(pos, pos + len),
                start,
                end: pos + len,
            });
            pos += len;
        }
        else if (wireType === 1) {
            fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 8), start, end: pos + 8 });
            pos += 8;
        }
        else if (wireType === 5) {
            fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 4), start, end: pos + 4 });
            pos += 4;
        }
        else {
            break;
        }
    }
    return fields;
}
function encodeProtoBuf(fields) {
    const parts = [];
    for (const field of fields) {
        const tagBuf = encodeVarint(field.tag);
        const data = field.value;
        const lenBuf = encodeVarint(data.length);
        parts.push(tagBuf, lenBuf, data);
    }
    return Buffer.concat(parts);
}
function findModelEntryFieldTag(fields) {
    const tagCounts = new Map();
    for (const f of fields) {
        if (f.wireType === 2) {
            tagCounts.set(f.tag, (tagCounts.get(f.tag) || 0) + 1);
        }
    }
    let bestTag = null;
    let bestCount = 0;
    for (const [tag, count] of tagCounts) {
        if (count > bestCount) {
            bestCount = count;
            bestTag = tag;
        }
    }
    if (bestTag !== null && bestCount >= 2) {
        // Verify it has nested messages
        const sample = fields.find((f) => f.tag === bestTag && Array.isArray(f.value));
        if (sample)
            return bestTag;
    }
    return bestTag;
}
function extractFieldMapping(entry) {
    const mapping = new Map();
    for (const f of entry) {
        if (f.wireType === 2 && Buffer.isBuffer(f.value)) {
            mapping.set(f.fieldNum, 'string');
        }
        else if (f.wireType === 0) {
            mapping.set(f.fieldNum, 'varint');
        }
        else if (f.wireType === 2 && Array.isArray(f.value)) {
            mapping.set(f.fieldNum, 'bytes');
        }
    }
    return mapping;
}
function encodeModelEntryForGetModels(name, displayName, mapping) {
    const fields = [];
    for (const [fieldNum, protoType] of mapping) {
        if (protoType === 'string') {
            const tag = (fieldNum << 3) | 2;
            if (fieldNum === 1) {
                fields.push({ tag, value: Buffer.from(name, 'utf-8') });
            }
            else if (fieldNum === 2) {
                fields.push({ tag, value: Buffer.from(displayName, 'utf-8') });
            }
            else {
                fields.push({ tag, value: Buffer.alloc(0) });
            }
        }
        else if (protoType === 'varint') {
            const tag = (fieldNum << 3) | 0;
            fields.push({ tag, value: encodeVarint(0) });
        }
        else {
            const tag = (fieldNum << 3) | 2;
            fields.push({ tag, value: Buffer.alloc(0) });
        }
    }
    return encodeProtoBuf(fields);
}
// ─── GetAvailableModels Proxy Handler ───────────────────────────────────────
function handleGetAvailableModelsProxy(res, reqBody, lsUrl) {
    const lsParsed = (0, loopbackSecurity_1.languageServerModelsUrl)(lsUrl, currentLanguageServerPort());
    if (!lsParsed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'URL must target the active local language server model-list endpoint' } }));
        return;
    }
    const client = lsParsed.protocol === 'https:' ? https : http;
    const options = {
        method: 'POST',
        hostname: lsParsed.hostname,
        port: lsParsed.port || (lsParsed.protocol === 'https:' ? '443' : '80'),
        path: lsParsed.pathname + lsParsed.search,
        headers: {
            'Content-Type': 'application/grpc-web+proto',
            Accept: 'application/grpc-web+proto',
            'Content-Length': String(reqBody.length),
        },
        // The app's own loopback language server uses a self-signed certificate.
        // This exception is reachable only after matching its trusted port and RPC path.
        rejectUnauthorized: false,
    };
    const lsReq = client.request(options, (lsRes) => {
        const chunks = [];
        lsRes.on('data', (chunk) => chunks.push(chunk));
        lsRes.on('end', () => {
            const responseBuf = Buffer.concat(chunks);
            const customModels = loadCustomModels();
            const identities = modelIdentities(customModels);
            let modifiedBuf = responseBuf;
            if (customModels.length > 0 && responseBuf.length > 6) {
                try {
                    const flags = responseBuf[0];
                    const msgLen = responseBuf.readUInt32BE(1);
                    if (5 + msgLen <= responseBuf.length) {
                        const msgBody = responseBuf.subarray(5, 5 + msgLen);
                        const parsed = parseProto(msgBody, 0, msgBody.length);
                        const modelTag = findModelEntryFieldTag(parsed);
                        if (modelTag !== null) {
                            const sampleEntry = parsed.find((f) => f.tag === modelTag && Array.isArray(f.value));
                            if (sampleEntry && Array.isArray(sampleEntry.value)) {
                                const fieldMapping = extractFieldMapping(sampleEntry.value);
                                const newParts = [msgBody];
                                for (const m of customModels) {
                                    const placeholderId = identities.get(m.name)?.placeholderId;
                                    if (!placeholderId)
                                        continue;
                                    const entry = encodeModelEntryForGetModels('models/' + placeholderId, m.displayName, fieldMapping);
                                    const tagBuf = encodeVarint(modelTag);
                                    const lenBuf = encodeVarint(entry.length);
                                    newParts.push(tagBuf, lenBuf, entry);
                                    electron_log_1.default.info(`[Proxy] Injected into GetAvailableModels: ${m.displayName} => ${placeholderId}`);
                                }
                                const newMsgBody = Buffer.concat(newParts);
                                const newHeader = Buffer.alloc(5);
                                newHeader[0] = flags;
                                newHeader.writeUInt32BE(newMsgBody.length, 1);
                                modifiedBuf = Buffer.concat([newHeader, newMsgBody]);
                            }
                        }
                    }
                }
                catch (err) {
                    electron_log_1.default.error('[Proxy] Failed to inject models into GetAvailableModels:', err);
                }
            }
            res.writeHead(lsRes.statusCode || 200, {
                'Content-Type': 'application/grpc-web+proto',
                'Content-Length': String(modifiedBuf.length),
            });
            res.end(modifiedBuf);
        });
        lsRes.on('error', (err) => {
            if (stoppingProxy || res.destroyed || res.socket?.destroyed)
                return;
            electron_log_1.default.error('[Proxy] LS error for GetAvailableModels:', err.message);
            if (!res.headersSent) {
                res.writeHead(502);
                res.end();
            }
        });
    });
    lsReq.setTimeout(30000, () => {
        electron_log_1.default.error('[Proxy] GetAvailableModels forward timed out');
        lsReq.destroy();
        if (!res.headersSent) {
            res.writeHead(504);
            res.end();
        }
    });
    lsReq.on('error', (err) => {
        if (stoppingProxy || res.destroyed || res.socket?.destroyed)
            return;
        electron_log_1.default.error('[Proxy] GetAvailableModels forward error:', err.message);
        if (!res.headersSent) {
            res.writeHead(502);
            res.end();
        }
    });
    trackUpstream(lsReq);
    lsReq.write(reqBody);
    lsReq.end();
}
// ─── Main Request Handler ─────────────────────────────────────────────────
function handleRequest(req, res) {
    let requestUrl;
    try {
        req.url = (req.url || '/').replace(/^.*\/dummy_path_padding/, '');
        // Strip binary patch padding (from LS hostname replacement)
        req.url = req.url.replace(/\/v1internal\/x{7}/, '');
        // This listener routes fixed upstreams; authority-form targets must never replace them.
        if (!req.url.startsWith('/') || /^[\\/]{2}/.test(req.url))
            throw new Error('Invalid target');
        requestUrl = new URL(req.url, 'http://localhost');
    }
    catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid request target' } }));
        return;
    }
    // Health check
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
        const memUsage = process.memoryUsage();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            status: 'ok',
            uptime: process.uptime(),
            port: proxyPort,
            memory: {
                rssMB: Math.round(memUsage.rss / 1024 / 1024),
                heapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024),
                heapTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
            },
            state: {
                activeStreamContexts: shared_1.activeStreamContexts.size,
                modelToolCallIds: shared_1.modelToolCallIds.size,
                translatedToolCalls: shared_1.translatedToolCalls.size,
                modelReasoningContent: shared_1.modelReasoningContent.size,
            },
            timestamp: new Date().toISOString(),
        }));
        return;
    }
    if (req.method === 'GET' && requestUrl.pathname === '/metrics') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify((0, customRequest_1.getProxyMetrics)()));
        return;
    }
    // P0-4: Enforce maximum request body size to prevent memory exhaustion DoS while
    // allowing large multimodal payloads (high-resolution images, attachments).
    const MAX_BODY_SIZE = 100 * 1024 * 1024; // 100 MB
    let bodyLength = 0;
    let bodyRejected = false;
    const bodyChunks = [];
    req.on('data', (chunk) => {
        bodyLength += chunk.length;
        if (bodyLength > MAX_BODY_SIZE) {
            if (!bodyRejected) {
                bodyRejected = true;
                electron_log_1.default.warn(`[Proxy] Request body exceeds ${MAX_BODY_SIZE / 1024 / 1024}MB limit (${req.method} ${req.url})`);
                if (!res.headersSent) {
                    res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
                    res.end(JSON.stringify({ error: { message: `Request body too large. Maximum: ${MAX_BODY_SIZE / 1024 / 1024}MB` } }));
                }
                req.destroy();
            }
            return;
        }
        bodyChunks.push(chunk);
    });
    req.on('end', () => {
        if (bodyRejected || rejectDuringShutdown(res))
            return;
        const fullBody = Buffer.concat(bodyChunks);
        const bodyStr = fullBody.toString('utf-8');
        electron_log_1.default.info(`[Proxy] Request: ${req.method} ${redactUrlForLog(req.url)}`);
        // 0. Intercept GetAvailableModels (redirected from Electron webRequest)
        if (req.url.startsWith('/GetAvailableModels')) {
            const gavParsed = new URL(req.url, 'http://127.0.0.1');
            const lsUrl = gavParsed.searchParams.get('ls');
            if (lsUrl) {
                handleGetAvailableModelsProxy(res, fullBody, lsUrl);
                return;
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Missing ls parameter' }));
            return;
        }
        // 1. Intercept /v1internal:fetchAvailableModels
        if (req.url.includes('/v1internal:fetchAvailableModels')) {
            electron_log_1.default.info('[Proxy] Intercepting fetchAvailableModels request');
            if (localCatalogFastRefreshUntil > Date.now()) {
                const cachedNative = getCachedNativeCatalog();
                if (cachedNative) {
                    localCatalogFastRefreshUntil = 0;
                    electron_log_1.default.info('[Proxy] Fast-refreshing model catalog from cached native catalog + latest local Hermes models');
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(customCloudCodeCatalog(cachedNative)));
                    return;
                }
            }
            const routing = cloudCodeRouting;
            if (!routing) {
                forwardCloudCodeCatalog(req, res, fullBody, 'https://daily-cloudcode-pa.googleapis.com');
                return;
            }
            // Ask Google for the catalog on the same account endpoint as generation. Without a
            // known route (for example after a proxy restart) a daily-tier account would be sent
            // to production and could lose its native models. A failed lookup keeps the old default.
            const controller = new AbortController();
            const cancel = () => controller.abort();
            res.once('close', cancel);
            void routing
                .resolveForGeneration(req.headers, fullBody, controller.signal)
                .catch(() => routing.resolve(req.headers))
                .then((origin) => {
                res.off('close', cancel);
                if (!res.destroyed && !res.writableEnded)
                    forwardCloudCodeCatalog(req, res, fullBody, origin);
            });
            return;
        }
        // 1b. Expose opted-in custom models to the native Orchestrator/Executor pickers.
        if (req.url.includes('/v1internal:listExperiments')) {
            const roleIds = optedInOrchestratorRoleIds();
            if (roleIds.orchestrators.length > 0 || roleIds.executors.length > 0) {
                electron_log_1.default.info('[Proxy] Intercepting listExperiments request for opted-in Orchestrator/Executor roles');
                const routing = cloudCodeRouting;
                if (!routing) {
                    forwardCloudCodeExperiments(req, res, fullBody, 'https://daily-cloudcode-pa.googleapis.com', roleIds);
                    return;
                }
                const controller = new AbortController();
                const cancel = () => controller.abort();
                res.once('close', cancel);
                void routing
                    .resolveForGeneration(req.headers, fullBody, controller.signal)
                    .catch(() => routing.resolve(req.headers))
                    .then((origin) => {
                    res.off('close', cancel);
                    if (!res.destroyed && !res.writableEnded) {
                        forwardCloudCodeExperiments(req, res, fullBody, origin, roleIds);
                    }
                });
                return;
            }
        }
        // 2. Intercept /v1beta/models or /v1/models list request
        if (req.method === 'GET' && (req.url.endsWith('/models') || req.url.includes('/models?'))) {
            electron_log_1.default.info('[Proxy] Intercepting models list request');
            const targetUrl = 'https://generativelanguage.googleapis.com';
            const parsedUrl = new URL(req.url, targetUrl);
            const mdlHeaders = {
                ...req.headers,
            };
            mdlHeaders['host'] = 'generativelanguage.googleapis.com';
            delete mdlHeaders['connection'];
            delete mdlHeaders['accept-encoding'];
            const mdlAgent = getOutboundAgentForTarget(parsedUrl);
            const mdlOptions = {
                method: 'GET',
                headers: mdlHeaders,
                ...(mdlAgent !== undefined ? { agent: mdlAgent } : {}),
            };
            const canWriteModelsResponse = () => !stoppingProxy && !res.headersSent && !res.writableEnded && !res.destroyed && !res.socket?.destroyed;
            const sendCustomModelsFallback = () => {
                if (!canWriteModelsResponse())
                    return;
                const customModels = loadCustomModels();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    models: customModels.map((m) => ({
                        name: m.name,
                        displayName: m.displayName,
                        description: m.description,
                        ...getAdvertisedModelCapabilities(m),
                        supportedGenerationMethods: ['generateContent'],
                    })),
                }));
            };
            const googleReq = https.request(parsedUrl, mdlOptions, (googleRes) => {
                let googleBody = '';
                googleRes.on('error', (err) => {
                    electron_log_1.default.error('[Proxy] Google models list response error:', err);
                    sendCustomModelsFallback();
                });
                googleRes.on('data', (chunk) => (googleBody += chunk));
                googleRes.on('end', () => {
                    if (!canWriteModelsResponse())
                        return;
                    try {
                        const googleJson = JSON.parse(googleBody);
                        const customModels = loadCustomModels();
                        const mappedCustom = customModels.map((m) => ({
                            name: m.name,
                            version: '1.0',
                            displayName: m.displayName,
                            description: m.description,
                            ...getAdvertisedModelCapabilities(m),
                            inputTokenLimit: (0, modelUtils_1.detectModelCapabilities)(m).maxTokens,
                            outputTokenLimit: (0, modelUtils_1.detectModelCapabilities)(m).maxOutputTokens,
                            supportedGenerationMethods: ['generateContent', 'countTokens'],
                            temperature: 0.7,
                            topP: 0.9,
                            topK: 40,
                        }));
                        if (googleJson.models) {
                            googleJson.models = [...mappedCustom, ...googleJson.models];
                        }
                        else {
                            electron_log_1.default.warn(`[Proxy] Google model list returned no models (HTTP ${googleRes.statusCode || 'unknown'}); listing saved models only.`);
                            googleJson.models = mappedCustom;
                        }
                        if (!canWriteModelsResponse())
                            return;
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(googleJson));
                    }
                    catch (err) {
                        electron_log_1.default.error('[Proxy] Google list models failed, returning custom models list only:', err);
                        if (!canWriteModelsResponse())
                            return;
                        const customModels = loadCustomModels();
                        const mappedCustom = customModels.map((m) => ({
                            name: m.name,
                            version: '1.0',
                            displayName: m.displayName,
                            description: m.description,
                            ...getAdvertisedModelCapabilities(m),
                            inputTokenLimit: (0, modelUtils_1.detectModelCapabilities)(m).maxTokens,
                            outputTokenLimit: (0, modelUtils_1.detectModelCapabilities)(m).maxOutputTokens,
                            supportedGenerationMethods: ['generateContent', 'countTokens'],
                        }));
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ models: mappedCustom }));
                    }
                });
            });
            // P0-5: Register timeout outside the response callback so DNS/TCP/TLS stalls are bounded.
            googleReq.setTimeout(30000, () => {
                electron_log_1.default.error('[Proxy] Models list forward request timed out');
                googleReq.destroy();
                sendCustomModelsFallback();
            });
            googleReq.on('error', (err) => {
                electron_log_1.default.error('[Proxy] Google models list request error:', err);
                sendCustomModelsFallback();
            });
            trackUpstream(googleReq);
            googleReq.end();
            return;
        }
        // 3. Intercept Cloud Code generation stream or non-stream requests
        const isCloudCodeStream = req.url.includes('/v1internal:streamGenerateContent') || req.url.includes('/v1internal:generateContent');
        if (req.method === 'POST' && isCloudCodeStream) {
            try {
                const reqJson = JSON.parse(bodyStr);
                const modelName = reqJson.model;
                const modelId = reqJson.modelId ?? reqJson.model_id;
                electron_log_1.default.info(`[Proxy] Cloud Code generation request model: ${modelName}, modelId: ${modelId}, url: ${redactUrlForLog(req.url)}, bodyKeys: ${Object.keys(reqJson).join(',')}`);
                {
                    const customModels = loadCustomModels();
                    const actualGeminiBody = { ...(reqJson.request || reqJson) };
                    if (typeof reqJson.sessionId === 'string')
                        actualGeminiBody.sessionId = reqJson.sessionId;
                    if (typeof reqJson.conversationId === 'string')
                        actualGeminiBody.conversationId = reqJson.conversationId;
                    if (!actualGeminiBody.labels && reqJson.labels && typeof reqJson.labels === 'object')
                        actualGeminiBody.labels = reqJson.labels;
                    const prepared = subagentRouting_1.subagentRouting.prepareRequest(actualGeminiBody, (selector) => (0, subagentModels_1.resolveConfiguredSubagentModel)(customModels, selector)?.name);
                    const matchedCustomModel = prepared.modelName
                        ? (0, subagentModels_1.resolveConfiguredSubagentModel)(customModels, prepared.modelName)
                        : matchCustomModel(customModels, modelName, modelId);
                    if (matchedCustomModel) {
                        electron_log_1.default.info(`[Proxy] Intercepting Cloud Code generation for custom model: ${modelName} => ${matchedCustomModel.displayName}`);
                        const isStream = req.url.includes('streamGenerateContent') || req.url.includes('alt=sse');
                        // Resolve fileData URIs then route to translator
                        resolveFileData(prepared.body, req.headers, res).then(() => {
                            handleCustomModelRequest(res, matchedCustomModel, prepared.body, isStream, true, prepared);
                        });
                        return;
                    }
                    // Restore history and expose custom subagent selectors to native parents,
                    // preserving the original placement of Cloud Code envelope metadata.
                    const nativeBody = {
                        ...(reqJson.request || reqJson),
                        contents: prepared.body.contents,
                        tools: prepared.body.tools,
                    };
                    const forwarded = reqJson.request ? { ...reqJson, request: nativeBody } : { ...reqJson, ...nativeBody };
                    proxyToGoogle(req, res, Buffer.from(JSON.stringify(forwarded)), hasSubagentTool(actualGeminiBody)
                        ? {
                            context: prepared.context,
                            resolve: (selector) => (0, subagentModels_1.resolveConfiguredSubagentModel)(customModels, selector)?.name,
                        }
                        : undefined);
                    return;
                }
            }
            catch (err) {
                if (err instanceof subagentRouting_1.SubagentRoutingError) {
                    res.writeHead(err.status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: err.message } }));
                    return;
                }
                electron_log_1.default.error('[Proxy] Failed to parse Cloud Code stream body:', err);
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Invalid Cloud Code generation request body' } }));
                return;
            }
        }
        // 4. Intercept standard generateContent / streamGenerateContent request
        const generateMatch = req.url.match(/\/(?:v1|v1beta)\/(models\/[^:]+):generateContent/);
        const streamMatch = req.url.match(/\/(?:v1|v1beta)\/(models\/[^:]+):streamGenerateContent/);
        const isGenerate = !!generateMatch;
        const isStandardStream = !!streamMatch;
        if (req.method === 'POST' && (isGenerate || isStandardStream)) {
            let matchedModelName;
            try {
                matchedModelName = decodeURIComponent(isGenerate ? generateMatch[1] : streamMatch[1]);
            }
            catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Invalid model URL encoding' } }));
                return;
            }
            const customModels = loadCustomModels();
            try {
                const geminiBody = JSON.parse(bodyStr);
                const prepared = subagentRouting_1.subagentRouting.prepareRequest(geminiBody, (selector) => (0, subagentModels_1.resolveConfiguredSubagentModel)(customModels, selector)?.name);
                const matchedCustomModel = prepared.modelName
                    ? (0, subagentModels_1.resolveConfiguredSubagentModel)(customModels, prepared.modelName)
                    : matchCustomModel(customModels, matchedModelName);
                if (matchedCustomModel) {
                    resolveFileData(prepared.body, req.headers, res).then(() => {
                        handleCustomModelRequest(res, matchedCustomModel, prepared.body, isStandardStream, false, prepared);
                    });
                    return;
                }
                proxyToGoogle(req, res, Buffer.from(JSON.stringify({ ...geminiBody, contents: prepared.body.contents, tools: prepared.body.tools })), hasSubagentTool(geminiBody)
                    ? {
                        context: prepared.context,
                        resolve: (selector) => (0, subagentModels_1.resolveConfiguredSubagentModel)(customModels, selector)?.name,
                    }
                    : undefined);
                return;
            }
            catch (e) {
                electron_log_1.default.error('[Proxy] JSON parse error in request body:', e);
                res.writeHead(e instanceof subagentRouting_1.SubagentRoutingError ? e.status : 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    error: { message: e instanceof subagentRouting_1.SubagentRoutingError ? e.message : 'Invalid JSON request body' },
                }));
                return;
            }
        }
        // 5. Fallback: transparent proxy to Google
        proxyToGoogle(req, res, fullBody);
    });
}
// ─── Server Start/Stop ────────────────────────────────────────────────────
async function startProxy(options = {}) {
    if (stoppingProxy)
        await stoppingProxy;
    if (server?.listening && proxyPort)
        return proxyPort;
    if (startingProxy)
        return startingProxy;
    if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) {
        throw new Error('Proxy port must be an integer between 1 and 65535');
    }
    if (options.shutdownGraceMs !== undefined &&
        (!Number.isInteger(options.shutdownGraceMs) || options.shutdownGraceMs < 0 || options.shutdownGraceMs > 60000)) {
        throw new Error('Proxy shutdown grace must be an integer between 0 and 60000 milliseconds');
    }
    serviceDataDirectory = options.dataDirectory ? path.resolve(options.dataDirectory) : undefined;
    languageServerRoutingEnabled = options.allowLanguageServerRouting !== false;
    shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    cloudCodeRouting = options.ideCloudCodeRouting ? new cloudCodeRouting_1.CloudCodeRouting() : undefined;
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const requiredPort = options.port ?? (0, listen_1.getRequiredProxyPort)(require('electron').app.getAppPath());
    const newServer = http.createServer((req, res) => {
        if (!(0, loopbackSecurity_1.guardLoopbackRequest)(req, res, currentLanguageServerPort()))
            return;
        // Already-connected clients can pipeline another request while the listener drains.
        // Do not start new upstream work after cancellation has begun.
        if (rejectDuringShutdown(res))
            return;
        if (!options.handleManagement?.(req, res))
            handleRequest(req, res);
    });
    server = newServer;
    (0, shared_1.startCleanupInterval)();
    startingProxy = (0, listen_1.listenProxy)(newServer, requiredPort ?? 50999, requiredPort === undefined)
        .then((port) => {
        proxyPort = port;
        electron_log_1.default.info(`[Proxy] Server listening on http://127.0.0.1:${proxyPort}`);
        return proxyPort;
    })
        .catch((error) => {
        (0, shared_1.stopCleanupInterval)();
        server = null;
        proxyPort = 0;
        electron_log_1.default.error('[Proxy] Startup failed:', error);
        throw error;
    })
        .finally(() => {
        startingProxy = null;
    });
    return startingProxy;
}
function stopProxy() {
    if (stoppingProxy)
        return stoppingProxy;
    stoppingProxy = (async () => {
        // A shutdown requested during startup must also close the listener once ready.
        if (startingProxy) {
            try {
                await startingProxy;
            }
            catch {
                // A failed start already cleared its server and cleanup interval.
            }
        }
        (0, shared_1.stopCleanupInterval)();
        (0, customRequest_1.stopCustomRequests)();
        cloudCodeRouting?.clear();
        anthropicStripThinkingSessions.clear();
        (0, configLoader_1.invalidateHermesModelsCache)?.();
        lastNativeCloudCodeCatalog = undefined;
        lastCatalogEnabledRoleCandidates = undefined;
        localCatalogFastRefreshUntil = 0;
        if (server) {
            const closingServer = server;
            await new Promise((resolve) => {
                // Native upstream streams and incomplete HTTP bodies are not necessarily
                // canceled by stopCustomRequests. Never let them hold application quit open.
                const timer = setTimeout(() => {
                    closingServer.closeAllConnections();
                    stopUpstreams();
                }, shutdownGraceMs);
                timer.unref();
                closingServer.close(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
            electron_log_1.default.info('[Proxy] Server stopped');
        }
        // A disconnected downstream or buffered catalogue response may leave an
        // upstream alive even after the inbound listener has finished closing.
        stopUpstreams();
        // Final native responses may create routing markers while shutdown drains.
        subagentRouting_1.subagentRouting.clear();
        server = null;
        proxyPort = 0;
    })().finally(() => {
        stoppingProxy = null;
    });
    return stoppingProxy;
}
function getProxyPort() {
    return proxyPort;
}
//# sourceMappingURL=proxy.js.map