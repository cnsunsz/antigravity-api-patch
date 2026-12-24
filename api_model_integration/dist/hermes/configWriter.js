"use strict";
/**
 * Atomic, secret-safe reader/writer for Hermes-style Antigravity configs
 * (`hermes_models.yaml` and `.env`). Never stores raw API keys in YAML or caches,
 * and never exposes raw API keys to the renderer process.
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
exports.maskSecret = maskSecret;
exports.upsertDotEnvVars = upsertDotEnvVars;
exports.serializeYaml = serializeYaml;
exports.listProviderStates = listProviderStates;
exports.resolveProviderSecretForDiscovery = resolveProviderSecretForDiscovery;
exports.saveProviderCredentials = saveProviderCredentials;
exports.saveCustomProvider = saveCustomProvider;
exports.deleteCustomProvider = deleteCustomProvider;
exports.toggleProviderModel = toggleProviderModel;
exports.updateModelConfig = updateModelConfig;
exports.getYamlAndEnvSummary = getYamlAndEnvSummary;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const providerRegistry_1 = require("./providerRegistry");
const geminiNativeAdapter_1 = require("./geminiNativeAdapter");
const dotenv_1 = require("./dotenv");
const yamlParser_1 = require("./yamlParser");
const configLoader_1 = require("./configLoader");
const modelDiscovery_1 = require("./modelDiscovery");
const xaiOAuth_1 = require("./xaiOAuth");
const planOAuth_1 = require("./planOAuth");
const reasoningPolicy_1 = require("./reasoningPolicy");
function maskSecret(secret) {
    const trimmed = (secret || '').trim();
    if (!trimmed)
        return '';
    if (trimmed.length <= 4)
        return '****';
    if (trimmed.length <= 8)
        return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
    return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}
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
function writeFileAtomic(filename, contents, mode = 0o600) {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temp = `${filename}.${(0, node_crypto_1.randomUUID)()}.tmp`;
    try {
        fs.writeFileSync(temp, contents, { encoding: 'utf8', mode, flag: 'wx' });
        fs.renameSync(temp, filename);
        (0, configLoader_1.invalidateHermesModelsCache)(path.dirname(filename));
    }
    finally {
        if (fs.existsSync(temp))
            fs.unlinkSync(temp);
    }
}
function formatEnvValue(value) {
    if (/^[A-Za-z0-9._:/+-]+$/.test(value))
        return value;
    const escaped = value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
    return `"${escaped}"`;
}
function upsertDotEnvVars(dataDirectory, updates) {
    const envPath = path.join(dataDirectory, '.env');
    for (const key of Object.keys(updates)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            throw new Error(`Invalid environment variable name: ${key}`);
        }
    }
    let raw = '';
    try {
        raw = fs.readFileSync(envPath, 'utf8');
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
    const hadBom = raw.startsWith('\uFEFF');
    const body = hadBom ? raw.slice(1) : raw;
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    const lines = body.length > 0 ? body.replace(/\r\n/g, '\n').split('\n') : [];
    if (lines.length && lines[lines.length - 1] === '')
        lines.pop();
    const handled = new Set();
    const nextLines = [];
    for (const line of lines) {
        const trimmed = line.trim();
        const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
        if (match && Object.prototype.hasOwnProperty.call(updates, match[1])) {
            const key = match[1];
            handled.add(key);
            const nextVal = updates[key];
            if (nextVal === null || nextVal.trim() === '') {
                continue;
            }
            nextLines.push(`${key}=${formatEnvValue(nextVal.trim())}`);
            continue;
        }
        nextLines.push(line);
    }
    for (const [key, value] of Object.entries(updates)) {
        if (handled.has(key) || value === null || value.trim() === '')
            continue;
        nextLines.push(`${key}=${formatEnvValue(value.trim())}`);
    }
    const output = (hadBom ? '\uFEFF' : '') + (nextLines.length ? nextLines.join(eol) + eol : '');
    writeFileAtomic(envPath, output, 0o600);
}
const ENV_REF_ONLY_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
function serializeYamlKey(key) {
    if (key === '' ||
        /^\s|\s$/.test(key) ||
        /:\s|:\s*$|["'#{}[\],&*!|>%@`\r\n\t]|^(?:true|false|null|~|-?\d)/.test(key) ||
        key.startsWith('-')) {
        return JSON.stringify(key);
    }
    return key;
}
function serializeYamlScalar(value) {
    if (value === null || value === undefined)
        return 'null';
    if (typeof value === 'boolean' || typeof value === 'number') {
        return Number.isFinite(value) || typeof value === 'boolean' ? String(value) : 'null';
    }
    const str = String(value);
    if (ENV_REF_ONLY_RE.test(str))
        return str;
    if (str === '' ||
        /^\s|\s$/.test(str) ||
        /[\r\n\t"'#{}[\],]|:\s|:\s*$|\s#/.test(str) ||
        /^(?:true|false|null|~|-?(?:0|[1-9]\d*)(?:\.\d+)?)$/i.test(str) ||
        /^[*&!|>%@`-]/.test(str)) {
        return JSON.stringify(str);
    }
    return str;
}
function isSimpleInlineScalar(value) {
    if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number')
        return true;
    if (typeof value === 'string')
        return !/[\r\n]/.test(value) && value.length <= 48;
    return false;
}
function canInlineArray(arr) {
    return arr.length <= 8 && arr.every(isSimpleInlineScalar) && arr.map(serializeYamlScalar).join(', ').length <= 72;
}
function serializeYamlNode(value, indent, lines) {
    const pad = ' '.repeat(indent);
    if (Array.isArray(value)) {
        for (const item of value) {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
                const rec = item;
                const entries = Object.entries(rec).filter(([, v]) => v !== undefined);
                if (entries.length === 0) {
                    lines.push(`${pad}- {}`);
                    continue;
                }
                // Place scalar fields before nested blocks so sequence items serialize cleanly.
                const sortedEntries = [
                    ...entries.filter(([, v]) => v === null || typeof v !== 'object'),
                    ...entries.filter(([, v]) => v !== null && typeof v === 'object'),
                ];
                sortedEntries.forEach(([k, v], idx) => {
                    const prefix = idx === 0 ? `${pad}- ` : `${pad}  `;
                    const keyText = serializeYamlKey(k);
                    if (v && typeof v === 'object' && !Array.isArray(v)) {
                        const subEntries = Object.entries(v).filter(([, sv]) => sv !== undefined);
                        if (subEntries.length === 0) {
                            lines.push(`${prefix}${keyText}: {}`);
                        }
                        else {
                            lines.push(`${prefix}${keyText}:`);
                            serializeYamlNode(v, indent + 4, lines);
                        }
                    }
                    else if (Array.isArray(v)) {
                        if (v.length === 0)
                            lines.push(`${prefix}${keyText}: []`);
                        else if (canInlineArray(v))
                            lines.push(`${prefix}${keyText}: [${v.map(serializeYamlScalar).join(', ')}]`);
                        else {
                            lines.push(`${prefix}${keyText}:`);
                            serializeYamlNode(v, indent + 4, lines);
                        }
                    }
                    else {
                        lines.push(`${prefix}${keyText}: ${serializeYamlScalar(v)}`);
                    }
                });
            }
            else if (Array.isArray(item)) {
                if (item.length === 0)
                    lines.push(`${pad}- []`);
                else if (canInlineArray(item))
                    lines.push(`${pad}- [${item.map(serializeYamlScalar).join(', ')}]`);
                else {
                    lines.push(`${pad}-`);
                    serializeYamlNode(item, indent + 2, lines);
                }
            }
            else {
                lines.push(`${pad}- ${serializeYamlScalar(item)}`);
            }
        }
        return;
    }
    const obj = value;
    for (const [key, val] of Object.entries(obj)) {
        if (val === undefined)
            continue;
        const keyText = serializeYamlKey(key);
        if (Array.isArray(val)) {
            if (val.length === 0)
                lines.push(`${pad}${keyText}: []`);
            else if (canInlineArray(val))
                lines.push(`${pad}${keyText}: [${val.map(serializeYamlScalar).join(', ')}]`);
            else {
                lines.push(`${pad}${keyText}:`);
                serializeYamlNode(val, indent + 2, lines);
            }
        }
        else if (val && typeof val === 'object') {
            const subEntries = Object.entries(val).filter(([, v]) => v !== undefined);
            if (subEntries.length === 0) {
                lines.push(`${pad}${keyText}: {}`);
            }
            else {
                lines.push(`${pad}${keyText}:`);
                serializeYamlNode(val, indent + 2, lines);
            }
        }
        else {
            lines.push(`${pad}${keyText}: ${serializeYamlScalar(val)}`);
        }
    }
}
function serializeYaml(doc) {
    const lines = [];
    const entries = Object.entries(doc).filter(([, v]) => v !== undefined);
    entries.forEach(([key, value], idx) => {
        serializeYamlNode({ [key]: value }, 0, lines);
        if (idx < entries.length - 1)
            lines.push('');
    });
    return lines.join('\n') + '\n';
}
const DEFAULT_YAML_HEADER = [
    '# Antigravity 独立 Hermes 同构模型配置文件',
    '# 密钥统一存放于同目录 .env 文件中；支持在设置页直接管理提供方、自动识别模型与自由切换思考等级。',
    '',
].join('\n');
function extractYamlLeadingComments(raw) {
    const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const comments = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            comments.push(line);
            continue;
        }
        break;
    }
    while (comments.length && !comments[comments.length - 1].trim())
        comments.pop();
    return comments.length ? comments.join('\n') + '\n\n' : '';
}
function resolveWritableYamlPath(dataDirectory) {
    const primary = path.join(dataDirectory, 'hermes_models.yaml');
    const legacyAlt = path.join(dataDirectory, 'models.yaml');
    const target = fs.existsSync(primary) ? primary : fs.existsSync(legacyAlt) ? legacyAlt : primary;
    if (!fs.existsSync(target)) {
        return { yamlPath: target, doc: { providers: {}, custom_providers: [] }, header: DEFAULT_YAML_HEADER };
    }
    const raw = fs.readFileSync(target, 'utf8');
    const parsed = (0, yamlParser_1.parseYaml)(raw);
    const header = extractYamlLeadingComments(raw) || DEFAULT_YAML_HEADER;
    return { yamlPath: target, doc: parsed, header };
}
function writeYamlDoc(yamlPath, doc, header) {
    const ordered = {};
    if (doc.model !== undefined)
        ordered.model = doc.model;
    ordered.providers = asRecord(doc.providers) || {};
    for (const [k, v] of Object.entries(doc)) {
        if (k !== 'model' && k !== 'providers' && k !== 'custom_providers')
            ordered[k] = v;
    }
    ordered.custom_providers = Array.isArray(doc.custom_providers) ? doc.custom_providers : [];
    writeFileAtomic(yamlPath, `${header}${serializeYaml(ordered)}`, 0o600);
}
function expandEnvRefs(raw, dotEnv) {
    return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => (0, dotenv_1.getEnvPreferDotEnv)(name, dotEnv));
}
function customKeyEnvName(scopeKey) {
    const cleaned = (scopeKey || '').trim();
    const slug = cleaned
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
    if (/[^\u0020-\u007e]/.test(cleaned) || !slug) {
        const hash8 = (0, node_crypto_1.createHash)('sha256').update(cleaned).digest('hex').slice(0, 8).toUpperCase();
        return slug ? `HERMES_CUSTOM_${slug}_${hash8}_API_KEY` : `HERMES_CUSTOM_${hash8}_API_KEY`;
    }
    return `HERMES_CUSTOM_${slug}_API_KEY`;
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
const UNREPLACED_PROJECT_ID_ERROR = '请先将 Base URL 中的 <PROJECT_ID> 替换为你的 GCP 项目 ID（若仅使用 gemini-3.8-flash，也可改用 https://aiplatform.googleapis.com/v1beta1/publishers/google）。';
function inferBuiltinProviderId(scopeKey, entry, resolvedUrl = '') {
    const rawProvider = asString(entry?.provider) || scopeKey;
    const normalized = (0, providerRegistry_1.normalizeProviderId)(rawProvider) || 'custom';
    if (normalized === 'gemini' &&
        scopeKey.trim().toLowerCase() !== 'gemini' &&
        ((0, providerRegistry_1.isVertexExpressUrl)(resolvedUrl) || /vertex/i.test(scopeKey) || /vertex/i.test(asString(entry?.name)))) {
        return 'vertex-express';
    }
    return normalized;
}
function collectClaimedEnvs(doc, excludeScopeKey) {
    const claimedKeyEnvs = new Set();
    const claimedBaseEnvs = new Set();
    const providersMap = asRecord(doc.providers);
    if (!providersMap)
        return { claimedKeyEnvs, claimedBaseEnvs };
    for (const [k, rawEntry] of Object.entries(providersMap)) {
        if (excludeScopeKey && k === excludeScopeKey)
            continue;
        const entry = asRecord(rawEntry);
        if (!entry)
            continue;
        const explicitKeyEnv = asString(entry.key_env ?? entry.api_key_env ?? entry.apiKeyEnv);
        if (explicitKeyEnv)
            claimedKeyEnvs.add(explicitKeyEnv);
        const rawBase = asString(entry.base_url ?? entry.baseUrl ?? entry.url ?? entry.api);
        const envRef = rawBase.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
        if (envRef)
            claimedBaseEnvs.add(envRef[1]);
    }
    return { claimedKeyEnvs, claimedBaseEnvs };
}
function resolveKeyEnvForProvider(scopeKey, providerId, entry, dotEnv, isCustom = false, claimedKeyEnvs) {
    const inline = entry ? asString(entry.api_key ?? entry.apiKey) : '';
    const explicitEnv = entry ? asString(entry.key_env ?? entry.api_key_env ?? entry.apiKeyEnv) : '';
    if (explicitEnv) {
        const val = (0, dotenv_1.getEnvPreferDotEnv)(explicitEnv, dotEnv);
        return {
            keyEnv: explicitEnv,
            secret: (0, dotenv_1.hasUsableSecret)(val) ? val : (0, dotenv_1.hasUsableSecret)(inline) ? inline : '',
        };
    }
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    if (preset) {
        const unclaimed = claimedKeyEnvs?.size
            ? preset.apiKeyEnvVars.filter((candidate) => !claimedKeyEnvs.has(candidate))
            : preset.apiKeyEnvVars;
        const candidates = unclaimed.length > 0 ? unclaimed : preset.apiKeyEnvVars;
        for (const candidate of candidates) {
            const val = (0, dotenv_1.getEnvPreferDotEnv)(candidate, dotEnv);
            if ((0, dotenv_1.hasUsableSecret)(val))
                return { keyEnv: candidate, secret: val };
        }
        return {
            keyEnv: candidates[0] || (isCustom ? customKeyEnvName(scopeKey) : 'OPENAI_API_KEY'),
            secret: (0, dotenv_1.hasUsableSecret)(inline) ? inline : '',
        };
    }
    const fallbackEnv = customKeyEnvName(scopeKey);
    const val = (0, dotenv_1.getEnvPreferDotEnv)(fallbackEnv, dotEnv);
    return {
        keyEnv: fallbackEnv,
        secret: (0, dotenv_1.hasUsableSecret)(val) ? val : (0, dotenv_1.hasUsableSecret)(inline) ? inline : '',
    };
}
function normalizeModelsObject(rawModels, defaultModel) {
    const out = {};
    if (Array.isArray(rawModels)) {
        for (const item of rawModels) {
            if (typeof item === 'string' && item.trim()) {
                out[item.trim()] = {};
            }
            else {
                const rec = asRecord(item);
                const id = asString(rec?.id ?? rec?.model ?? rec?.name);
                if (id && rec) {
                    const copy = { ...rec };
                    delete copy.id;
                    out[id] = copy;
                }
            }
        }
    }
    else {
        const map = asRecord(rawModels);
        if (map) {
            for (const [k, v] of Object.entries(map)) {
                if (!k.trim())
                    continue;
                out[k.trim()] = { ...(asRecord(v) || {}) };
            }
        }
    }
    if (defaultModel && !Object.prototype.hasOwnProperty.call(out, defaultModel)) {
        out[defaultModel] = {};
    }
    return out;
}
function summarizeSelectedModel(dataDirectory, modelKey, meta, entry, providerName, apiMode, scopeKey, providerId, baseUrl, preserveNamespace = false) {
    const externalModelName = asString(meta.model ?? meta.external_model_name ?? meta.externalModelName ?? meta.id) || modelKey;
    const format = (0, providerRegistry_1.apiModeToFormat)(apiMode);
    const defaultDisplayName = (0, providerRegistry_1.formatCompactModelDisplayName)({
        modelKey,
        scopeKey,
        providerId,
        providerName,
        apiUrl: baseUrl,
        preserveNamespace,
    });
    const explicitDisplayName = asString(meta.display_name ?? meta.displayName);
    const rawDisplay = explicitDisplayName || defaultDisplayName;
    const rawThinkingLevels = meta.thinking_levels !== undefined
        ? meta.thinking_levels
        : meta.thinkingLevels !== undefined
            ? meta.thinkingLevels
            : entry.thinking_levels !== undefined
                ? entry.thinking_levels
                : entry.thinkingLevels;
    const parsedLevels = (0, configLoader_1.parseThinkingLevels)(rawThinkingLevels);
    const rawEffort = asString(meta.reasoning_effort ?? meta.reasoningEffort ?? entry.reasoning_effort).toLowerCase();
    const explicitThinking = typeof meta.supports_thinking === 'boolean'
        ? meta.supports_thinking
        : typeof entry.supports_thinking === 'boolean'
            ? entry.supports_thinking
            : undefined;
    const explicitVision = typeof meta.supports_vision === 'boolean'
        ? meta.supports_vision
        : typeof entry.supports_vision === 'boolean'
            ? entry.supports_vision
            : undefined;
    let thinkingMode = 'off';
    let thinkingLevels = [];
    let fixedEffort;
    let variantCount = 1;
    let supportsThinking = explicitThinking ?? (0, providerRegistry_1.isThinkingModelCandidate)(externalModelName, format);
    if (parsedLevels.mode === 'off') {
        thinkingMode = 'off';
        supportsThinking = false;
    }
    else if (parsedLevels.mode === 'levels') {
        thinkingLevels = [...parsedLevels.levels];
        supportsThinking = true;
        if (thinkingLevels.length >= 2) {
            thinkingMode = 'multi';
            variantCount = thinkingLevels.length;
        }
        else if (thinkingLevels.length === 1) {
            thinkingMode = 'fixed';
            fixedEffort = thinkingLevels[0];
        }
    }
    else if (rawEffort === 'none') {
        thinkingMode = 'off';
        supportsThinking = false;
    }
    else if (rawEffort === 'low' ||
        rawEffort === 'medium' ||
        rawEffort === 'high' ||
        rawEffort === 'xhigh' ||
        rawEffort === 'max') {
        thinkingMode = 'fixed';
        fixedEffort = rawEffort;
        thinkingLevels = [rawEffort];
        supportsThinking = true;
    }
    else if (rawEffort === 'extra') {
        thinkingMode = 'fixed';
        fixedEffort = 'xhigh';
        thinkingLevels = ['xhigh'];
        supportsThinking = true;
    }
    else if (rawEffort === 'ultra') {
        thinkingMode = 'fixed';
        fixedEffort = 'max';
        thinkingLevels = ['max'];
        supportsThinking = true;
    }
    else if (rawEffort === 'minimal') {
        thinkingMode = 'fixed';
        fixedEffort = 'low';
        thinkingLevels = ['low'];
        supportsThinking = true;
    }
    else {
        thinkingMode = 'off';
    }
    const normalizedBaseUrl = format === 'google' ? (0, geminiNativeAdapter_1.normalizeGeminiBaseUrl)(baseUrl) : (baseUrl || '').trim().replace(/\/+$/, '');
    const discoveredEfforts = (0, modelDiscovery_1.lookupCachedSupportedEfforts)(dataDirectory, normalizedBaseUrl, externalModelName);
    const hasMetaNativeRoles = meta.native_roles !== undefined || meta.nativeRoles !== undefined;
    const nativeRoles = normalizeNativeRoles(hasMetaNativeRoles ? (meta.native_roles ?? meta.nativeRoles) : (entry.native_roles ?? entry.nativeRoles));
    return {
        modelKey,
        externalModelName,
        displayName: thinkingMode === 'multi' ? (0, configLoader_1.stripTrailingThinkingSuffix)(rawDisplay) : rawDisplay,
        defaultDisplayName,
        hasCustomDisplayName: Boolean(explicitDisplayName),
        ...(asPositiveInt(meta.context_length ?? meta.contextLength ?? entry.context_length) !== undefined
            ? { contextWindow: asPositiveInt(meta.context_length ?? meta.contextLength ?? entry.context_length) }
            : {}),
        ...(asPositiveInt(meta.max_output_tokens ?? meta.maxOutputTokens ?? entry.max_output_tokens) !== undefined
            ? { maxOutputTokens: asPositiveInt(meta.max_output_tokens ?? meta.maxOutputTokens ?? entry.max_output_tokens) }
            : {}),
        supportsThinking,
        supportsVision: explicitVision ?? (0, providerRegistry_1.isVisionModelCandidate)(externalModelName, format),
        thinkingMode,
        thinkingLevels,
        ...(fixedEffort ? { fixedEffort } : {}),
        variantCount,
        ...(nativeRoles.length > 0 ? { nativeRoles } : {}),
        effortRoutes: (0, reasoningPolicy_1.getProviderEffortRouteMap)(providerId, externalModelName, normalizedBaseUrl, format, discoveredEfforts),
    };
}
function buildStateFromEntry(dataDirectory, scopeKey, entry, isCustom, dotEnv) {
    const rawYamlUrl = asString(entry.base_url ?? entry.baseUrl ?? entry.url ?? entry.api);
    const expandedYamlUrl = expandEnvRefs(rawYamlUrl, dotEnv);
    const providerId = inferBuiltinProviderId(scopeKey, entry, expandedYamlUrl);
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const { keyEnv, secret } = resolveKeyEnvForProvider(scopeKey, providerId, entry, dotEnv, isCustom);
    const presetBaseOverride = preset?.baseUrlEnvVar ? (0, dotenv_1.getEnvPreferDotEnv)(preset.baseUrlEnvVar, dotEnv) : '';
    const resolvedUrl = expandedYamlUrl || presetBaseOverride || preset?.defaultBaseUrl || '';
    const defaultBaseUrl = preset?.defaultBaseUrl || '';
    const apiMode = (0, providerRegistry_1.canonicalApiMode)(asString(entry.api_mode ?? entry.apiMode)) ||
        (0, providerRegistry_1.detectApiModeForUrl)(resolvedUrl) ||
        preset?.apiMode ||
        'chat_completions';
    const displayName = asString(entry.name) || preset?.name || scopeKey;
    const modelsMap = normalizeModelsObject(entry.models, asString(entry.model ?? entry.default_model ?? entry.defaultModel) || undefined);
    const activeEntries = Object.entries(modelsMap).filter(([, meta]) => meta.enabled !== false);
    const shortSlugCounts = new Map();
    for (const [modelKey] of activeEntries) {
        const shortSlug = (0, providerRegistry_1.compactModelName)(modelKey);
        shortSlugCounts.set(shortSlug, (shortSlugCounts.get(shortSlug) || 0) + 1);
    }
    const selectedModels = activeEntries.map(([modelKey, meta]) => summarizeSelectedModel(dataDirectory, modelKey, meta, entry, displayName, apiMode, scopeKey, providerId, resolvedUrl, (shortSlugCounts.get((0, providerRegistry_1.compactModelName)(modelKey)) || 0) > 1));
    const cache = resolvedUrl ? (0, modelDiscovery_1.readDiscoveryCache)(dataDirectory, scopeKey, resolvedUrl, secret) : undefined;
    const isBaseUrlOverridden = Boolean(resolvedUrl &&
        defaultBaseUrl &&
        resolvedUrl.replace(/\/+$/, '').toLowerCase() !== defaultBaseUrl.replace(/\/+$/, '').toLowerCase());
    const xaiOauthStatus = providerId === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID ? (0, xaiOAuth_1.getXaiOAuthPublicStatus)(dataDirectory) : undefined;
    const planOauthStatus = (0, planOAuth_1.isPlanOAuthProviderId)(providerId) ? (0, planOAuth_1.getPlanOAuthPublicStatus)(dataDirectory, providerId) : undefined;
    const effectiveHasKey = xaiOauthStatus
        ? xaiOauthStatus.authenticated
        : planOauthStatus
            ? planOauthStatus.authenticated
            : Boolean(secret);
    const effectiveMaskedKey = xaiOauthStatus
        ? xaiOauthStatus.authenticated
            ? xaiOauthStatus.email || xaiOauthStatus.name || xaiOauthStatus.maskedToken || '已登录 xAI 会员'
            : ''
        : planOauthStatus
            ? (0, planOAuth_1.formatPlanOAuthMaskedHint)(dataDirectory, providerId)
            : maskSecret(secret);
    return {
        scopeKey,
        providerId,
        name: displayName,
        description: asString(entry.description) ||
            preset?.description ||
            (isCustom ? `自定义中转节点 (${resolvedUrl || '未填 URL'})` : ''),
        apiMode,
        baseUrl: resolvedUrl,
        defaultBaseUrl,
        isBaseUrlOverridden,
        keyEnv,
        keyRequired: preset ? preset.keyRequired : true,
        hasApiKey: effectiveHasKey,
        maskedKey: effectiveMaskedKey,
        configured: effectiveHasKey || selectedModels.length > 0 || isCustom || isBaseUrlOverridden,
        isCustom,
        enabled: entry.enabled !== false,
        selectedModels,
        ...(cache
            ? { cachedModels: cache.models, cachedFetchedAt: cache.fetchedAt, cachedUsedFallback: cache.usedFallback }
            : {}),
    };
}
function listProviderStates(dataDirectory) {
    if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
        (0, reasoningPolicy_1.configureReasoningPolicyStorage)(dataDirectory);
    }
    const dotEnv = (0, dotenv_1.loadHermesDotEnv)(dataDirectory);
    const { doc } = resolveWritableYamlPath(dataDirectory);
    const results = [];
    const coveredBuiltinIds = new Set();
    const seenScopes = new Set();
    const providersMap = asRecord(doc.providers);
    if (providersMap) {
        for (const [scopeKey, rawEntry] of Object.entries(providersMap)) {
            const entry = asRecord(rawEntry);
            if (!entry)
                continue;
            seenScopes.add(scopeKey);
            const state = buildStateFromEntry(dataDirectory, scopeKey, entry, false, dotEnv);
            coveredBuiltinIds.add(state.providerId);
            results.push(state);
        }
    }
    if (Array.isArray(doc.custom_providers)) {
        doc.custom_providers.forEach((rawEntry, index) => {
            const entry = asRecord(rawEntry);
            if (!entry)
                return;
            const scopeKey = asString(entry.name) || `custom-${index + 1}`;
            seenScopes.add(scopeKey);
            results.push(buildStateFromEntry(dataDirectory, scopeKey, entry, true, dotEnv));
        });
    }
    const { claimedKeyEnvs, claimedBaseEnvs } = collectClaimedEnvs(doc);
    const remainingBuiltins = [];
    for (const preset of providerRegistry_1.HERMES_PROVIDERS) {
        if (preset.id === 'custom')
            continue;
        if (coveredBuiltinIds.has(preset.id) || seenScopes.has(preset.id))
            continue;
        const { keyEnv, secret } = resolveKeyEnvForProvider(preset.id, preset.id, undefined, dotEnv, false, claimedKeyEnvs);
        const envBase = preset.baseUrlEnvVar && !claimedBaseEnvs.has(preset.baseUrlEnvVar)
            ? (0, dotenv_1.getEnvPreferDotEnv)(preset.baseUrlEnvVar, dotEnv)
            : '';
        const effectiveUrl = envBase || preset.defaultBaseUrl;
        const xaiOauthStatus = preset.id === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID ? (0, xaiOAuth_1.getXaiOAuthPublicStatus)(dataDirectory) : undefined;
        const planOauthStatus = (0, planOAuth_1.isPlanOAuthProviderId)(preset.id) ? (0, planOAuth_1.getPlanOAuthPublicStatus)(dataDirectory, preset.id) : undefined;
        const effectiveSecret = preset.id === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID
            ? (0, xaiOAuth_1.readXaiOAuthStoredState)(dataDirectory).state?.tokens.access_token || ''
            : (0, planOAuth_1.isPlanOAuthProviderId)(preset.id)
                ? (0, planOAuth_1.readPlanOAuthEntry)(dataDirectory, preset.id).entry?.access_token || ''
                : secret;
        const effectiveHasKey = xaiOauthStatus
            ? xaiOauthStatus.authenticated
            : planOauthStatus
                ? planOauthStatus.authenticated
                : Boolean(effectiveSecret);
        const effectiveMaskedKey = xaiOauthStatus
            ? xaiOauthStatus.authenticated
                ? xaiOauthStatus.email || xaiOauthStatus.name || xaiOauthStatus.maskedToken || '已登录 xAI 会员'
                : ''
            : planOauthStatus
                ? (0, planOAuth_1.formatPlanOAuthMaskedHint)(dataDirectory, preset.id)
                : maskSecret(effectiveSecret);
        const cache = effectiveUrl
            ? (0, modelDiscovery_1.readDiscoveryCache)(dataDirectory, preset.id, effectiveUrl, effectiveSecret)
            : undefined;
        remainingBuiltins.push({
            scopeKey: preset.id,
            providerId: preset.id,
            name: preset.name,
            description: preset.description || '',
            apiMode: preset.apiMode,
            baseUrl: effectiveUrl,
            defaultBaseUrl: preset.defaultBaseUrl,
            isBaseUrlOverridden: Boolean(envBase && envBase.replace(/\/+$/, '') !== preset.defaultBaseUrl.replace(/\/+$/, '')),
            keyEnv,
            keyRequired: preset.keyRequired,
            hasApiKey: effectiveHasKey,
            maskedKey: effectiveMaskedKey,
            configured: effectiveHasKey,
            isCustom: false,
            enabled: true,
            selectedModels: [],
            ...(cache
                ? { cachedModels: cache.models, cachedFetchedAt: cache.fetchedAt, cachedUsedFallback: cache.usedFallback }
                : {}),
        });
    }
    const configuredExtra = remainingBuiltins.filter((p) => p.configured);
    const unconfigured = remainingBuiltins.filter((p) => !p.configured);
    return [...results, ...configuredExtra, ...unconfigured];
}
function resolveProviderSecretForDiscovery(dataDirectory, scopeKey, isCustom = false) {
    const dotEnv = (0, dotenv_1.loadHermesDotEnv)(dataDirectory);
    const { doc } = resolveWritableYamlPath(dataDirectory);
    let entry;
    if (!isCustom) {
        entry = asRecord(asRecord(doc.providers)?.[scopeKey]);
    }
    if (!entry && Array.isArray(doc.custom_providers)) {
        entry = doc.custom_providers.map(asRecord).find((item) => item && asString(item.name) === scopeKey);
    }
    const rawYamlUrl = entry
        ? expandEnvRefs(asString(entry.base_url ?? entry.baseUrl ?? entry.url ?? entry.api), dotEnv)
        : '';
    const providerId = inferBuiltinProviderId(scopeKey, entry, rawYamlUrl);
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const { claimedKeyEnvs, claimedBaseEnvs } = collectClaimedEnvs(doc, scopeKey);
    const { secret } = resolveKeyEnvForProvider(scopeKey, providerId, entry, dotEnv, isCustom, claimedKeyEnvs);
    const envBase = preset?.baseUrlEnvVar && !claimedBaseEnvs.has(preset.baseUrlEnvVar)
        ? (0, dotenv_1.getEnvPreferDotEnv)(preset.baseUrlEnvVar, dotEnv)
        : '';
    const baseUrl = rawYamlUrl || envBase || preset?.defaultBaseUrl || '';
    const apiMode = (entry ? (0, providerRegistry_1.canonicalApiMode)(asString(entry.api_mode ?? entry.apiMode)) : undefined) ||
        (0, providerRegistry_1.detectApiModeForUrl)(baseUrl) ||
        preset?.apiMode ||
        'chat_completions';
    const resolvedPlanEntry = (0, planOAuth_1.isPlanOAuthProviderId)(providerId)
        ? (0, planOAuth_1.readPlanOAuthEntry)(dataDirectory, providerId).entry
        : null;
    const resolvedApiKey = secret ||
        (providerId === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID
            ? (0, xaiOAuth_1.readXaiOAuthStoredState)(dataDirectory).state?.tokens.access_token || ''
            : resolvedPlanEntry?.access_token || '');
    const mergedHeaders = {
        ...(preset?.defaultHeaders || {}),
        ...(providerId === xaiOAuth_1.XAI_OAUTH_PROVIDER_ID ? (0, xaiOAuth_1.getXaiGrokProxyHeadersFor)(baseUrl) : {}),
        ...(resolvedPlanEntry ? (0, planOAuth_1.getPlanOAuthHeadersFor)(providerId, resolvedPlanEntry.access_token) : {}),
        ...(entry ? pickStringRecord(entry.extra_headers ?? entry.extraHeaders) || {} : {}),
    };
    const allowUnauthorized = Boolean(entry && (entry.allow_unauthorized === true || entry.allowUnauthorized === true));
    return {
        providerId,
        apiKey: resolvedApiKey,
        baseUrl,
        apiMode,
        ...(Object.keys(mergedHeaders).length ? { headers: mergedHeaders } : {}),
        ...(allowUnauthorized ? { allowUnauthorized: true } : {}),
    };
}
function locateOrCreateProviderEntry(doc, scopeKey, isCustom, dotEnv) {
    if (isCustom) {
        if (!Array.isArray(doc.custom_providers))
            doc.custom_providers = [];
        const list = doc.custom_providers;
        const found = list.find((item) => item && typeof item === 'object' && asString(item.name) === scopeKey);
        if (found)
            return { entry: found, isNew: false };
        const created = {
            name: scopeKey,
            provider: 'custom',
            base_url: '',
            api_mode: 'chat_completions',
            key_env: customKeyEnvName(scopeKey),
            models: {},
        };
        list.push(created);
        return { entry: created, isNew: true };
    }
    if (!asRecord(doc.providers))
        doc.providers = {};
    const providersMap = doc.providers;
    if (asRecord(providersMap[scopeKey])) {
        return { entry: providersMap[scopeKey], isNew: false };
    }
    const providerId = (0, providerRegistry_1.normalizeProviderId)(scopeKey) || 'custom';
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const { claimedKeyEnvs } = collectClaimedEnvs(doc, scopeKey);
    const { keyEnv } = resolveKeyEnvForProvider(scopeKey, providerId, undefined, dotEnv, false, claimedKeyEnvs);
    const created = {
        name: preset?.name || scopeKey,
        ...(providerId !== scopeKey ? { provider: providerId } : {}),
        ...(preset?.defaultBaseUrl ? { base_url: preset.defaultBaseUrl } : {}),
        api_mode: preset?.apiMode || 'chat_completions',
        key_env: keyEnv,
        models: {},
    };
    providersMap[scopeKey] = created;
    return { entry: created, isNew: true };
}
function isProbablyMaskedInput(candidate, currentSecret) {
    if (!candidate)
        return false;
    if (currentSecret && candidate === maskSecret(currentSecret))
        return true;
    return /^\*{4,}$/.test(candidate);
}
function saveProviderCredentials(dataDirectory, input) {
    const scopeKey = asString(input.scopeKey);
    if (!scopeKey)
        throw new Error('Provider scopeKey is required.');
    const dotEnv = (0, dotenv_1.loadHermesDotEnv)(dataDirectory);
    const { yamlPath, doc, header } = resolveWritableYamlPath(dataDirectory);
    const isCustom = input.isCustom !== undefined
        ? Boolean(input.isCustom)
        : !asRecord(asRecord(doc.providers)?.[scopeKey]) &&
            Array.isArray(doc.custom_providers) &&
            doc.custom_providers.some((item) => asString(asRecord(item)?.name) === scopeKey);
    const { claimedKeyEnvs, claimedBaseEnvs } = collectClaimedEnvs(doc, scopeKey);
    const { entry } = locateOrCreateProviderEntry(doc, scopeKey, isCustom, dotEnv);
    const rawExistingUrl = expandEnvRefs(asString(entry.base_url ?? entry.baseUrl ?? entry.url ?? entry.api), dotEnv);
    const providerId = input.providerId
        ? (0, providerRegistry_1.normalizeProviderId)(input.providerId) || 'custom'
        : inferBuiltinProviderId(scopeKey, entry, input.baseUrl?.trim() || rawExistingUrl);
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const { keyEnv, secret: existingSecret } = resolveKeyEnvForProvider(scopeKey, providerId, entry, dotEnv, isCustom, claimedKeyEnvs);
    if (input.baseUrl !== undefined) {
        const cleanUrl = input.baseUrl.trim().replace(/\/+$/, '');
        if (cleanUrl) {
            if ((0, providerRegistry_1.hasUnreplacedUrlPlaceholder)(cleanUrl)) {
                throw new Error(UNREPLACED_PROJECT_ID_ERROR);
            }
            let parsed;
            try {
                parsed = new URL(cleanUrl);
            }
            catch {
                throw new Error(`Base URL 格式无效: ${cleanUrl}`);
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                throw new Error('Base URL 仅支持 http 或 https 协议。');
            }
        }
    }
    const envUpdates = {};
    if (input.clearApiKey) {
        envUpdates[keyEnv] = null;
        for (const candidateEnv of preset?.apiKeyEnvVars || []) {
            if (!claimedKeyEnvs.has(candidateEnv)) {
                envUpdates[candidateEnv] = null;
            }
        }
        delete entry.api_key;
        delete entry.apiKey;
    }
    else if (typeof input.apiKey === 'string') {
        const trimmedKey = input.apiKey.trim();
        if (trimmedKey && !isProbablyMaskedInput(trimmedKey, existingSecret)) {
            if (!(0, dotenv_1.hasUsableSecret)(trimmedKey)) {
                throw new Error('请输入有效的 API Key（不能为占位符或过短字符串）。');
            }
            envUpdates[keyEnv] = trimmedKey;
            entry.key_env = keyEnv;
            delete entry.api_key;
            delete entry.apiKey;
        }
    }
    if (input.displayName?.trim()) {
        entry.name = input.displayName.trim();
    }
    if (input.apiMode) {
        const normalizedMode = (0, providerRegistry_1.canonicalApiMode)(input.apiMode);
        if (!normalizedMode) {
            throw new Error(`不支持的接口协议模式：${input.apiMode}`);
        }
        entry.api_mode = normalizedMode;
    }
    if (input.baseUrl !== undefined) {
        const cleanUrl = input.baseUrl.trim().replace(/\/+$/, '');
        const rawYamlUrl = asString(entry.base_url);
        const envMatch = rawYamlUrl.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
        if (envMatch) {
            const envVar = envMatch[1];
            if (cleanUrl) {
                envUpdates[envVar] = cleanUrl;
            }
            else {
                envUpdates[envVar] = null;
                if (preset?.defaultBaseUrl)
                    entry.base_url = preset.defaultBaseUrl;
                else
                    delete entry.base_url;
            }
        }
        else {
            if (preset?.baseUrlEnvVar && !claimedBaseEnvs.has(preset.baseUrlEnvVar)) {
                if (cleanUrl && cleanUrl.toLowerCase() !== preset.defaultBaseUrl.replace(/\/+$/, '').toLowerCase()) {
                    envUpdates[preset.baseUrlEnvVar] = cleanUrl;
                }
                else {
                    envUpdates[preset.baseUrlEnvVar] = null;
                }
            }
            if (cleanUrl) {
                entry.base_url = cleanUrl;
            }
            else if (preset?.defaultBaseUrl) {
                entry.base_url = preset.defaultBaseUrl;
            }
            else {
                delete entry.base_url;
            }
        }
    }
    if (Object.keys(envUpdates).length > 0) {
        upsertDotEnvVars(dataDirectory, envUpdates);
    }
    // If clearing credentials on an unconfigured provider with no models, clean up empty stub.
    const modelsCount = Object.keys(normalizeModelsObject(entry.models, asString(entry.model ?? entry.default_model ?? entry.defaultModel) || undefined)).length;
    const updatedDotEnv = (0, dotenv_1.loadHermesDotEnv)(dataDirectory);
    const { secret: nextSecret } = resolveKeyEnvForProvider(scopeKey, providerId, entry, updatedDotEnv, isCustom);
    const nextBase = expandEnvRefs(asString(entry.base_url), updatedDotEnv);
    const isOverridden = Boolean(preset?.defaultBaseUrl &&
        nextBase &&
        nextBase.replace(/\/+$/, '').toLowerCase() !== preset.defaultBaseUrl.replace(/\/+$/, '').toLowerCase());
    if (!isCustom &&
        modelsCount === 0 &&
        !nextSecret &&
        !isOverridden &&
        doc.providers &&
        typeof doc.providers === 'object') {
        delete doc.providers[scopeKey];
    }
    writeYamlDoc(yamlPath, doc, header);
    return listProviderStates(dataDirectory).find((p) => p.scopeKey === scopeKey && p.isCustom === isCustom);
}
function saveCustomProvider(dataDirectory, input) {
    const name = asString(input.name);
    const baseUrl = asString(input.baseUrl).replace(/\/+$/, '');
    if (!name)
        throw new Error('请输入自定义节点名称。');
    if (!baseUrl)
        throw new Error('请输入接口 Base URL。');
    if ((0, providerRegistry_1.hasUnreplacedUrlPlaceholder)(baseUrl))
        throw new Error(UNREPLACED_PROJECT_ID_ERROR);
    let parsed;
    try {
        parsed = new URL(baseUrl);
    }
    catch {
        throw new Error(`Base URL 格式无效: ${baseUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Base URL 仅支持 http 或 https。');
    }
    const dotEnv = (0, dotenv_1.loadHermesDotEnv)(dataDirectory);
    const { yamlPath, doc, header } = resolveWritableYamlPath(dataDirectory);
    if (!Array.isArray(doc.custom_providers))
        doc.custom_providers = [];
    const list = doc.custom_providers;
    const lookupName = asString(input.previousName) || name;
    let existing = list.find((item) => item && typeof item === 'object' && asString(item.name) === lookupName);
    if (!existing) {
        const conflicts = list.some((item) => item && typeof item === 'object' && asString(item.name) === name);
        if (conflicts)
            throw new Error(`已存在同名自定义节点 "${name}"。`);
        const builtInCollision = Boolean(asRecord(doc.providers)?.[name]) || providerRegistry_1.HERMES_PROVIDERS.some((p) => p.id !== 'custom' && p.id === name);
        if (builtInCollision)
            throw new Error(`节点名称 "${name}" 与内置提供方标识冲突，请换用其他名称。`);
        const normalizedMode = input.apiMode ? (0, providerRegistry_1.canonicalApiMode)(input.apiMode) : undefined;
        if (input.apiMode && !normalizedMode) {
            throw new Error(`不支持的接口协议模式：${input.apiMode}`);
        }
        existing = {
            name,
            base_url: baseUrl,
            api_mode: normalizedMode || (0, providerRegistry_1.detectApiModeForUrl)(baseUrl) || 'chat_completions',
            models: {},
        };
        list.push(existing);
    }
    else {
        existing.name = name;
        existing.base_url = baseUrl;
        if (input.apiMode) {
            const normalizedMode = (0, providerRegistry_1.canonicalApiMode)(input.apiMode);
            if (!normalizedMode) {
                throw new Error(`不支持的接口协议模式：${input.apiMode}`);
            }
            existing.api_mode = normalizedMode;
        }
    }
    const keyEnv = asString(existing.key_env) || customKeyEnvName(name);
    existing.key_env = keyEnv;
    if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
        const existingVal = (0, dotenv_1.getEnvPreferDotEnv)(keyEnv, dotEnv);
        if (!isProbablyMaskedInput(input.apiKey.trim(), existingVal)) {
            if (!(0, dotenv_1.hasUsableSecret)(input.apiKey.trim())) {
                throw new Error('请输入有效的 API Key。');
            }
            upsertDotEnvVars(dataDirectory, { [keyEnv]: input.apiKey.trim() });
        }
    }
    writeYamlDoc(yamlPath, doc, header);
    const state = listProviderStates(dataDirectory).find((p) => p.scopeKey === name && p.isCustom);
    if (!state)
        throw new Error('保存自定义节点失败。');
    return state;
}
function deleteCustomProvider(dataDirectory, scopeKey) {
    const targetName = asString(scopeKey);
    if (!targetName)
        return;
    const { yamlPath, doc, header } = resolveWritableYamlPath(dataDirectory);
    if (!Array.isArray(doc.custom_providers))
        return;
    const idx = doc.custom_providers.findIndex((item) => asString(asRecord(item)?.name) === targetName);
    if (idx < 0)
        return;
    const removed = asRecord(doc.custom_providers[idx]);
    doc.custom_providers.splice(idx, 1);
    writeYamlDoc(yamlPath, doc, header);
    const keyEnv = asString(removed?.key_env);
    if (keyEnv && keyEnv.startsWith('HERMES_CUSTOM_')) {
        const stillReferenced = Object.values(asRecord(doc.providers) || {}).some((raw) => asString(asRecord(raw)?.key_env ?? asRecord(raw)?.api_key_env) === keyEnv) ||
            doc.custom_providers.some((raw) => asString(asRecord(raw)?.key_env ?? asRecord(raw)?.api_key_env) === keyEnv);
        if (!stillReferenced) {
            upsertDotEnvVars(dataDirectory, { [keyEnv]: null });
        }
    }
}
function toggleProviderModel(dataDirectory, input) {
    const scopeKey = asString(input.scopeKey);
    const modelId = asString(input.modelId);
    if (!scopeKey || !modelId)
        throw new Error('scopeKey 和 modelId 不能为空。');
    const dotEnv = (0, dotenv_1.loadHermesDotEnv)(dataDirectory);
    const { yamlPath, doc, header } = resolveWritableYamlPath(dataDirectory);
    const isCustom = input.isCustom !== undefined
        ? Boolean(input.isCustom)
        : !asRecord(asRecord(doc.providers)?.[scopeKey]) &&
            Array.isArray(doc.custom_providers) &&
            doc.custom_providers.some((item) => asString(asRecord(item)?.name) === scopeKey);
    const { entry } = locateOrCreateProviderEntry(doc, scopeKey, isCustom, dotEnv);
    const modelsMap = normalizeModelsObject(entry.models, asString(entry.model ?? entry.default_model ?? entry.defaultModel) || undefined);
    delete entry.model;
    delete entry.default_model;
    delete entry.defaultModel;
    const providerId = (0, providerRegistry_1.normalizeProviderId)(asString(entry.provider) || scopeKey) || 'custom';
    const preset = (0, providerRegistry_1.getHermesProvider)(providerId);
    const effectiveUrl = expandEnvRefs(asString(entry.base_url), dotEnv) || preset?.defaultBaseUrl || '';
    const apiMode = (0, providerRegistry_1.canonicalApiMode)(asString(entry.api_mode ?? entry.apiMode)) ||
        (0, providerRegistry_1.detectApiModeForUrl)(effectiveUrl) ||
        preset?.apiMode ||
        'chat_completions';
    const apiFormat = (0, providerRegistry_1.apiModeToFormat)(apiMode);
    if (!input.enabled) {
        delete modelsMap[modelId];
        entry.models = modelsMap;
        writeYamlDoc(yamlPath, doc, header);
        return listProviderStates(dataDirectory).find((p) => p.scopeKey === scopeKey && p.isCustom === isCustom);
    }
    if ((0, providerRegistry_1.hasUnreplacedUrlPlaceholder)(effectiveUrl)) {
        throw new Error(UNREPLACED_PROJECT_ID_ERROR);
    }
    const existingMeta = modelsMap[modelId] || {};
    const meta = { ...existingMeta };
    delete meta.enabled;
    if (input.displayName?.trim())
        meta.display_name = input.displayName.trim();
    if (input.contextWindow && Number.isInteger(input.contextWindow) && input.contextWindow > 0) {
        meta.context_length = input.contextWindow;
    }
    if (input.maxOutputTokens && Number.isInteger(input.maxOutputTokens) && input.maxOutputTokens > 0) {
        meta.max_output_tokens = input.maxOutputTokens;
    }
    const vision = input.supportsVision ?? (0, providerRegistry_1.isVisionModelCandidate)(modelId, apiFormat);
    if (vision)
        meta.supports_vision = true;
    if (input.thinkingLevels && input.thinkingLevels.length > 0) {
        meta.thinking_levels = providerRegistry_1.THINKING_LEVEL_ORDER.filter((l) => input.thinkingLevels.includes(l));
        meta.supports_thinking = true;
    }
    else if (meta.thinking_levels === undefined && meta.reasoning_effort === undefined) {
        // Option A default: discovered/selected thinking models auto-enable 4-level native submenu.
        const shouldThink = input.supportsThinking ?? (0, providerRegistry_1.isThinkingModelCandidate)(modelId, apiFormat);
        if (shouldThink) {
            meta.thinking_levels = [...providerRegistry_1.DEFAULT_THINKING_LEVELS];
            meta.supports_thinking = true;
        }
    }
    modelsMap[modelId] = meta;
    entry.models = modelsMap;
    writeYamlDoc(yamlPath, doc, header);
    return listProviderStates(dataDirectory).find((p) => p.scopeKey === scopeKey && p.isCustom === isCustom);
}
function normalizeNativeRoles(value) {
    if (!Array.isArray(value))
        return [];
    const roles = [];
    for (const item of value) {
        if (typeof item !== 'string')
            continue;
        const role = item.trim().toLowerCase();
        if ((role === 'orchestrator' || role === 'executor') && !roles.includes(role)) {
            roles.push(role);
        }
    }
    const order = ['orchestrator', 'executor'];
    return order.filter((role) => roles.includes(role));
}
function updateModelConfig(dataDirectory, input) {
    const scopeKey = asString(input.scopeKey);
    const modelKey = asString(input.modelKey);
    if (!scopeKey || !modelKey)
        throw new Error('scopeKey 和 modelKey 不能为空。');
    const { yamlPath, doc, header } = resolveWritableYamlPath(dataDirectory);
    const providersMap = asRecord(doc.providers);
    const customList = Array.isArray(doc.custom_providers) ? doc.custom_providers.map(asRecord) : [];
    let entry;
    let resolvedIsCustom = false;
    if (input.isCustom === true) {
        entry = customList.find((item) => item && asString(item.name) === scopeKey);
        resolvedIsCustom = true;
    }
    else if (input.isCustom === false) {
        entry = providersMap ? asRecord(providersMap[scopeKey]) : undefined;
        resolvedIsCustom = false;
    }
    else {
        entry = providersMap ? asRecord(providersMap[scopeKey]) : undefined;
        if (entry) {
            resolvedIsCustom = false;
        }
        else {
            entry = customList.find((item) => item && asString(item.name) === scopeKey);
            resolvedIsCustom = true;
        }
    }
    if (!entry) {
        throw new Error(`未找到提供方配置: ${scopeKey}`);
    }
    const modelsMap = normalizeModelsObject(entry.models, asString(entry.model ?? entry.default_model ?? entry.defaultModel) || undefined);
    delete entry.model;
    delete entry.default_model;
    delete entry.defaultModel;
    const meta = { ...(modelsMap[modelKey] || {}) };
    if (!Object.prototype.hasOwnProperty.call(modelsMap, modelKey)) {
        throw new Error(`未找到模型配置: ${scopeKey}/${modelKey}`);
    }
    if (input.displayName !== undefined) {
        const cleanLabel = (0, configLoader_1.stripTrailingThinkingSuffix)(input.displayName.trim());
        delete meta.displayName;
        if (cleanLabel)
            meta.display_name = cleanLabel;
        else
            delete meta.display_name;
    }
    if (input.nativeRoles !== undefined) {
        delete meta.nativeRoles;
        const normalizedRoles = normalizeNativeRoles(input.nativeRoles);
        const providerHasDefaultRoles = normalizeNativeRoles(entry.native_roles ?? entry.nativeRoles).length > 0;
        if (normalizedRoles.length > 0) {
            meta.native_roles = normalizedRoles;
        }
        else if (providerHasDefaultRoles) {
            meta.native_roles = [];
        }
        else {
            delete meta.native_roles;
        }
    }
    if (input.thinkingMode !== undefined) {
        delete meta.reasoning_effort;
        delete meta.reasoningEffort;
        delete meta.thinking_levels;
        delete meta.thinkingLevels;
        delete meta.supports_thinking;
        delete meta.supportsThinking;
        if (input.thinkingMode === 'off') {
            meta.thinking_levels = 'off';
            meta.supports_thinking = false;
        }
        else if (input.thinkingMode === 'fixed') {
            const chosen = input.fixedEffort && Object.prototype.hasOwnProperty.call(providerRegistry_1.NATIVE_THINKING_LEVEL_VALUE, input.fixedEffort)
                ? input.fixedEffort
                : 'high';
            meta.thinking_levels = [chosen];
            meta.supports_thinking = true;
        }
        else {
            const requested = (input.thinkingLevels || []).filter((lvl) => Object.prototype.hasOwnProperty.call(providerRegistry_1.NATIVE_THINKING_LEVEL_VALUE, lvl));
            const ordered = providerRegistry_1.THINKING_LEVEL_ORDER.filter((lvl) => requested.includes(lvl));
            meta.thinking_levels = ordered.length >= 2 ? ordered : [...providerRegistry_1.DEFAULT_THINKING_LEVELS];
            meta.supports_thinking = true;
        }
    }
    modelsMap[modelKey] = meta;
    entry.models = modelsMap;
    writeYamlDoc(yamlPath, doc, header);
    return listProviderStates(dataDirectory).find((p) => p.scopeKey === scopeKey && p.isCustom === resolvedIsCustom);
}
function getYamlAndEnvSummary(dataDirectory) {
    const snap = (0, configLoader_1.loadHermesModels)(dataDirectory);
    return {
        yamlPath: snap.yamlPath,
        envPath: snap.envPath,
        yamlExists: snap.yamlExists,
        envExists: snap.envExists,
        warnings: snap.warnings,
        models: snap.redactedModels,
    };
}
//# sourceMappingURL=configWriter.js.map