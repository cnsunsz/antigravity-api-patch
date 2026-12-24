/**
 * Single source of truth for Hermes-style provider identity, aliases, and wire-mode routing.
 * Ported directly from Hermes Agent (`hermes_cli/auth.py`, `hermes_cli/providers.py`,
 * `hermes_cli/config_providers.py`, `hermes_cli/runtime_provider.py`).
 */

export type ApiFormat = 'openai' | 'anthropic' | 'google' | 'responses';
export type HermesApiMode = 'chat_completions' | 'anthropic_messages' | 'codex_responses' | 'gemini_native';
export type ThinkingLevelKey = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const THINKING_LEVEL_ORDER: readonly ThinkingLevelKey[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_THINKING_LEVELS: readonly ThinkingLevelKey[] = ['low', 'medium', 'high', 'xhigh'];
export const THINKING_LEVEL_SUFFIX: Record<ThinkingLevelKey, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};
export const NATIVE_THINKING_LEVEL_VALUE: Record<ThinkingLevelKey, number> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 100,
  max: 100,
};

export interface HermesProviderDef {
  id: string;
  name: string;
  defaultBaseUrl: string;
  apiKeyEnvVars: readonly string[];
  baseUrlEnvVar?: string;
  apiMode: HermesApiMode;
  keyRequired: boolean;
  defaultHeaders?: Record<string, string>;
  description?: string;
  staticFallbackModels?: readonly string[];
}

const providerDef = (
  id: string,
  name: string,
  defaultBaseUrl: string,
  apiKeyEnvVars: readonly string[],
  baseUrlEnvVar = '',
  apiMode: HermesApiMode = 'chat_completions',
  keyRequired = true,
  defaultHeaders?: Record<string, string>,
  description?: string,
  staticFallbackModels?: readonly string[],
): HermesProviderDef => ({
  id,
  name,
  defaultBaseUrl,
  apiKeyEnvVars,
  baseUrlEnvVar,
  apiMode,
  keyRequired,
  ...(defaultHeaders ? { defaultHeaders } : {}),
  ...(description ? { description } : {}),
  ...(staticFallbackModels?.length ? { staticFallbackModels } : {}),
});

export const VERTEX_EXPRESS_GLOBAL_TEMPLATE_URL =
  'https://aiplatform.googleapis.com/v1beta1/projects/<PROJECT_ID>/locations/global/publishers/google';

const URL_PLACEHOLDER_RE = /<(?:your[_-]?)?(?:gcp[_-]?)?project[_-]?id>|%3c(?:your[_-]?)?(?:gcp[_-]?)?project[_-]?id%3e/i;

export function hasUnreplacedUrlPlaceholder(url?: string): boolean {
  return URL_PLACEHOLDER_RE.test((url || '').trim());
}

const GEMINI_STATIC_MODELS: readonly string[] = [
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.1-pro-preview',
  'gemini-3-pro-preview',
  'gemini-3-flash-preview',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
];

export const HERMES_PROVIDERS: readonly HermesProviderDef[] = [
  providerDef(
    'nvidia',
    'NVIDIA NIM',
    'https://integrate.api.nvidia.com/v1',
    ['NVIDIA_API_KEY'],
    'NVIDIA_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'NVIDIA NIM 托管推理目录（Nemotron / GLM / Kimi / MiniMax 等）',
  ),
  providerDef(
    'ollama-cloud',
    'Ollama Cloud',
    'https://ollama.com/v1',
    ['OLLAMA_API_KEY'],
    'OLLAMA_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'Ollama 官方云端托管模型目录',
  ),
  providerDef(
    'xiaomi',
    'Xiaomi MiMo',
    'https://api.xiaomimimo.com/v1',
    ['XIAOMI_API_KEY'],
    'XIAOMI_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'MiMo-V2.6 与 Xiaomi 自研系列模型',
    ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
  ),
  providerDef(
    'gemini',
    'Google AI Studio',
    'https://generativelanguage.googleapis.com/v1beta',
    ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
    'GEMINI_BASE_URL',
    'gemini_native',
    true,
    undefined,
    'Google AI Studio 原生协议（AIzaSy... 密钥，默认官方接口开箱即用）',
    GEMINI_STATIC_MODELS,
  ),
  providerDef(
    'vertex-express',
    'Google Vertex Express',
    VERTEX_EXPRESS_GLOBAL_TEMPLATE_URL,
    ['VERTEX_EXPRESS_API_KEY', 'VERTEX_AQ_KEY'],
    'VERTEX_EXPRESS_BASE_URL',
    'gemini_native',
    true,
    undefined,
    'Vertex AI Express（AQ. 密钥，将 <PROJECT_ID> 替换为 GCP 项目 ID 即可使用 Gemini 4 全系；仅用 3.8-flash 也可改用无项目短地址）',
    GEMINI_STATIC_MODELS,
  ),
  providerDef(
    'deepseek',
    'DeepSeek',
    'https://api.deepseek.com/v1',
    ['DEEPSEEK_API_KEY'],
    'DEEPSEEK_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'Direct DeepSeek API（V4.1-Flash / V4-Pro）',
    ['deepseek-flash', 'deepseek-v4-pro'],
  ),
  providerDef(
    'anthropic',
    'Anthropic',
    'https://api.anthropic.com',
    ['ANTHROPIC_API_KEY', 'ANTHROPIC_TOKEN'],
    'ANTHROPIC_BASE_URL',
    'anthropic_messages',
    true,
    undefined,
    'Anthropic Claude 官方与 Messages 协议兼容端点',
    ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  ),
  providerDef(
    'openai-api',
    'OpenAI API',
    'https://api.openai.com/v1',
    ['OPENAI_API_KEY'],
    'OPENAI_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'OpenAI 官方 API 与通用 /v1 中转兼容接口',
  ),
  providerDef(
    'openrouter',
    'OpenRouter',
    'https://openrouter.ai/api/v1',
    ['OPENROUTER_API_KEY'],
    'OPENROUTER_BASE_URL',
    'chat_completions',
    true,
    { 'HTTP-Referer': 'https://antigravity.google', 'X-Title': 'Antigravity' },
    'OpenRouter 多模型统一聚合路由',
  ),
  providerDef(
    'kimi-coding',
    'Kimi / Moonshot',
    'https://api.moonshot.ai/v1',
    ['KIMI_API_KEY', 'KIMI_CODING_API_KEY'],
    'KIMI_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'Moonshot / Kimi 国际端点',
  ),
  providerDef(
    'kimi-coding-cn',
    'Kimi / Moonshot (China)',
    'https://api.moonshot.cn/v1',
    ['KIMI_CN_API_KEY'],
    'KIMI_CN_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'Moonshot / Kimi 国内端点',
  ),
  providerDef(
    'zai',
    'Z.AI / GLM',
    'https://api.z.ai/api/paas/v4',
    ['GLM_API_KEY', 'ZAI_API_KEY', 'Z_AI_API_KEY'],
    'GLM_BASE_URL',
    'chat_completions',
    true,
    undefined,
    '智谱 Z.AI / GLM 开放平台',
  ),
  providerDef(
    'minimax',
    'MiniMax',
    'https://api.minimax.io/anthropic',
    ['MINIMAX_API_KEY'],
    'MINIMAX_BASE_URL',
    'anthropic_messages',
    true,
    undefined,
    'MiniMax 国际端（Anthropic Messages 兼容）',
    ['MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M2.5', 'MiniMax-M2.5-highspeed'],
  ),
  providerDef(
    'minimax-cn',
    'MiniMax (China)',
    'https://api.minimaxi.com/anthropic',
    ['MINIMAX_CN_API_KEY'],
    'MINIMAX_CN_BASE_URL',
    'anthropic_messages',
    true,
    undefined,
    'MiniMax 国内端（Anthropic Messages 兼容）',
    ['MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M2.5', 'MiniMax-M2.5-highspeed'],
  ),
  providerDef(
    'alibaba',
    'Qwen Cloud',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    ['DASHSCOPE_API_KEY'],
    'DASHSCOPE_BASE_URL',
    'chat_completions',
    true,
    undefined,
    '阿里云百炼 Qwen 国际兼容模式',
  ),
  providerDef(
    'alibaba-coding-plan',
    'Alibaba Cloud (Coding Plan)',
    'https://coding-intl.dashscope.aliyuncs.com/v1',
    ['ALIBABA_CODING_PLAN_API_KEY', 'DASHSCOPE_API_KEY'],
    'ALIBABA_CODING_PLAN_BASE_URL',
    'chat_completions',
    true,
    undefined,
    '阿里云百炼 Coding Plan 国际版',
  ),
  providerDef(
    'alibaba-coding-plan-cn',
    'Alibaba Cloud (Coding Plan, China)',
    'https://coding.dashscope.aliyuncs.com/v1',
    ['ALIBABA_CODING_PLAN_CN_API_KEY', 'DASHSCOPE_API_KEY'],
    'ALIBABA_CODING_PLAN_CN_BASE_URL',
    'chat_completions',
    true,
    undefined,
    '阿里云百炼 Coding Plan 国内版',
  ),
  providerDef('xai', 'xAI', 'https://api.x.ai/v1', ['XAI_API_KEY'], 'XAI_BASE_URL', 'chat_completions', true, undefined, 'xAI Grok 系列模型'),
  providerDef(
    'xai-oauth',
    'xAI Grok 会员 (SuperGrok)',
    'https://cli-chat-proxy.grok.com/v1',
    [],
    'HERMES_XAI_OAUTH_BASE_URL',
    'chat_completions',
    true,
    {
      'X-XAI-Token-Auth': 'xai-grok-cli',
      'x-authenticateresponse': 'authenticate-response',
      'x-grok-client-mode': 'headless',
      'x-grok-client-version': '1.0.67',
      'x-grok-client-identifier': 'grok-shell',
    },
    'xAI SuperGrok / X Premium+ 会员免密钥 OAuth 登录',
  ),
  providerDef(
    'openai-codex',
    'ChatGPT / Codex Plan (OAuth)',
    'https://chatgpt.com/backend-api/codex',
    [],
    'HERMES_CODEX_BASE_URL',
    'codex_responses',
    true,
    undefined,
    'OpenAI ChatGPT Plus / Pro / Codex 订阅计划一键 Device Code 登录（兼容 ~/.codex/auth.json）',
    ['gpt-5.2-codex', 'gpt-5.1-codex-max', 'gpt-5.1-codex', 'gpt-5-codex', 'gpt-5'],
  ),
  providerDef(
    'minimax-oauth',
    'MiniMax Coding Plan (OAuth)',
    'https://api.minimax.io/anthropic',
    [],
    'MINIMAX_OAUTH_BASE_URL',
    'anthropic_messages',
    true,
    undefined,
    'MiniMax Coding Plan 国际版一键 OAuth 登录（Anthropic Messages 协议）',
    ['MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M2.5', 'MiniMax-M2.5-highspeed'],
  ),
  providerDef(
    'minimax-oauth-cn',
    'MiniMax Coding Plan 国内 (OAuth)',
    'https://api.minimaxi.com/anthropic',
    [],
    'MINIMAX_OAUTH_CN_BASE_URL',
    'anthropic_messages',
    true,
    undefined,
    'MiniMax Coding Plan 国内版一键 OAuth 登录（Anthropic Messages 协议）',
    ['MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M2.5', 'MiniMax-M2.5-highspeed'],
  ),
  providerDef(
    'nous',
    'Nous Portal (OAuth)',
    'https://inference-api.nousresearch.com/v1',
    [],
    'NOUS_INFERENCE_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'Nous Research Portal 订阅计划一键 Device Code 登录',
  ),
  providerDef(
    'qwen-oauth',
    'Qwen Portal (OAuth 兼容)',
    'https://portal.qwen.ai/v1',
    [],
    'HERMES_QWEN_BASE_URL',
    'chat_completions',
    true,
    undefined,
    '兼容本机已有 ~/.qwen/oauth_creds.json 自动刷新（Qwen 官方已停用新 OAuth，新用户请用 Alibaba Cloud Coding Plan）',
  ),
  providerDef('groq', 'Groq', 'https://api.groq.com/openai/v1', ['GROQ_API_KEY'], 'GROQ_BASE_URL', 'chat_completions', true, undefined, 'Groq LPU 极速推理'),
  providerDef('mistral', 'Mistral', 'https://api.mistral.ai/v1', ['MISTRAL_API_KEY'], 'MISTRAL_BASE_URL', 'chat_completions', true, undefined, 'Mistral AI 官方模型'),
  providerDef('together', 'Together AI', 'https://api.together.ai/v1', ['TOGETHER_API_KEY'], 'TOGETHER_BASE_URL', 'chat_completions', true, undefined, 'Together AI 开源模型云'),
  providerDef(
    'fireworks',
    'Fireworks AI',
    'https://api.fireworks.ai/inference/v1',
    ['FIREWORKS_API_KEY'],
    'FIREWORKS_BASE_URL',
    'chat_completions',
    true,
    undefined,
    'Fireworks AI 高速无服务器推理',
  ),
  providerDef('deepinfra', 'DeepInfra', 'https://api.deepinfra.com/v1/openai', ['DEEPINFRA_API_KEY'], 'DEEPINFRA_BASE_URL', 'chat_completions', true, undefined, 'DeepInfra OpenAI 兼容推理目录'),
  providerDef('huggingface', 'Hugging Face', 'https://router.huggingface.co/v1', ['HF_TOKEN'], 'HF_BASE_URL', 'chat_completions', true, undefined, 'Hugging Face Inference Router'),
  providerDef('stepfun', 'StepFun Step Plan', 'https://api.stepfun.ai/step_plan/v1', ['STEPFUN_API_KEY'], 'STEPFUN_BASE_URL', 'chat_completions', true, undefined, '阶跃星辰 StepFun Step Plan'),
  providerDef('arcee', 'Arcee AI', 'https://api.arcee.ai/api/v1', ['ARCEEAI_API_KEY'], 'ARCEE_BASE_URL', 'chat_completions', true, undefined, 'Arcee AI 托管端点'),
  providerDef('gmi', 'GMI Cloud', 'https://api.gmi-serving.com/v1', ['GMI_API_KEY'], 'GMI_BASE_URL', 'chat_completions', true, undefined, 'GMI Cloud 推理服务'),
  providerDef(
    'tencent-tokenhub',
    'Tencent TokenHub',
    'https://tokenhub.tencentmaas.com/v1',
    ['TOKENHUB_API_KEY'],
    'TOKENHUB_BASE_URL',
    'chat_completions',
    true,
    undefined,
    '腾讯云 TokenHub 统一网关',
  ),
  providerDef(
    'tencent-tokenplan',
    'Tencent TokenPlan',
    'https://api.lkeap.cloud.tencent.com/plan/anthropic',
    ['TOKENPLAN_API_KEY'],
    'TOKENPLAN_BASE_URL',
    'anthropic_messages',
    true,
    undefined,
    '腾讯云 TokenPlan（Anthropic Messages 协议）',
  ),
  providerDef('lmstudio', 'LM Studio', 'http://127.0.0.1:1234/v1', ['LM_API_KEY'], 'LM_BASE_URL', 'chat_completions', false, undefined, '本地 LM Studio 服务（无需 API Key）'),
  providerDef('ollama', 'Ollama (Local)', 'http://127.0.0.1:11434/v1', ['OLLAMA_API_KEY'], 'OLLAMA_BASE_URL', 'chat_completions', false, undefined, '本地 Ollama 服务（默认 11434 端口）'),
  providerDef('custom', 'Custom Endpoint', '', ['OPENAI_API_KEY'], 'OPENAI_BASE_URL', 'chat_completions', false),
];

const PROVIDER_MAP = new Map(HERMES_PROVIDERS.map((entry) => [entry.id, entry]));

const PROVIDER_ALIASES: Record<string, string> = {
  openai: 'openai-api',
  google: 'gemini',
  'google-cloudcode': 'gemini',
  'google-ai-studio': 'gemini',
  'google-gemini': 'gemini',
  vertex: 'vertex-express',
  'vertex-ai': 'vertex-express',
  'vertex-express': 'vertex-express',
  vertex_express: 'vertex-express',
  mimo: 'xiaomi',
  'xiaomi-mimo': 'xiaomi',
  'deep-seek': 'deepseek',
  nim: 'nvidia',
  'nvidia-nim': 'nvidia',
  claude: 'anthropic',
  'claude-code': 'anthropic',
  kimi: 'kimi-coding',
  moonshot: 'kimi-coding',
  glm: 'zai',
  'z-ai': 'zai',
  'z.ai': 'zai',
  zhipu: 'zai',
  dashscope: 'alibaba',
  qwen: 'alibaba',
  aliyun: 'alibaba',
  'alibaba-cloud': 'alibaba',
  hf: 'huggingface',
  'hugging-face': 'huggingface',
  local: 'custom',
  vllm: 'custom',
  llamacpp: 'custom',
  'llama.cpp': 'custom',
  'llama-cpp': 'custom',
  'lm-studio': 'lmstudio',
  lm_studio: 'lmstudio',
  'deep-infra': 'deepinfra',
  deep_infra: 'deepinfra',
  'alibaba-coding-plan-china': 'alibaba-coding-plan-cn',
};

const API_MODE_ALIASES: Record<string, HermesApiMode> = {
  openai: 'chat_completions',
  openai_chat: 'chat_completions',
  'openai-chat': 'chat_completions',
  'chat-completions': 'chat_completions',
  chatcompletions: 'chat_completions',
  chat_completions: 'chat_completions',
  anthropic: 'anthropic_messages',
  'anthropic-messages': 'anthropic_messages',
  anthropic_messages: 'anthropic_messages',
  messages: 'anthropic_messages',
  google: 'gemini_native',
  gemini: 'gemini_native',
  'gemini-native': 'gemini_native',
  gemini_native: 'gemini_native',
  responses: 'codex_responses',
  openai_responses: 'codex_responses',
  'openai-responses': 'codex_responses',
  codex_responses: 'codex_responses',
};

export function normalizeProviderId(raw?: string): string {
  const cleaned = (raw || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!cleaned) return '';
  return PROVIDER_ALIASES[cleaned] || cleaned;
}

export function getHermesProvider(id?: string): HermesProviderDef | undefined {
  const norm = normalizeProviderId(id);
  return norm ? PROVIDER_MAP.get(norm) : undefined;
}

export function canonicalApiMode(raw?: string): HermesApiMode | undefined {
  const cleaned = (raw || '').trim().toLowerCase();
  if (!cleaned) return undefined;
  return API_MODE_ALIASES[cleaned];
}

export function isVertexExpressUrl(baseUrl: string): boolean {
  const normalized = (baseUrl || '').trim().toLowerCase();
  return normalized.includes('aiplatform.googleapis.com') && !normalized.includes('/endpoints/');
}

/** Auto-detect Hermes transport mode from base URL (mirrors `runtime_provider._detect_api_mode_for_url`). */
export function detectApiModeForUrl(baseUrl: string): HermesApiMode | undefined {
  const trimmed = (baseUrl || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  let hostname = '';
  let pathname = '';
  try {
    const parsed = new URL(trimmed);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
  } catch {
    return undefined;
  }
  if (hostname === 'generativelanguage.googleapis.com' || isVertexExpressUrl(trimmed)) {
    return pathname.endsWith('/openai') ? 'chat_completions' : 'gemini_native';
  }
  if (hostname === 'api.anthropic.com' || pathname.endsWith('/anthropic') || pathname.endsWith('/anthropic/v1')) {
    return 'anthropic_messages';
  }
  if (hostname === 'api.kimi.com' && trimmed.includes('/coding')) {
    return 'anthropic_messages';
  }
  if (pathname.endsWith('/responses') || pathname.endsWith('/codex') || pathname.includes('/backend-api/codex')) {
    return 'codex_responses';
  }
  return undefined;
}

export function apiModeToFormat(apiMode?: HermesApiMode): ApiFormat {
  if (apiMode === 'gemini_native') return 'google';
  if (apiMode === 'anthropic_messages') return 'anthropic';
  if (apiMode === 'codex_responses') return 'responses';
  return 'openai';
}

export function resolveApiFormat(provider: string, override?: ApiFormat, apiUrl = ''): ApiFormat {
  if (override) return override;
  const detectedMode = detectApiModeForUrl(apiUrl);
  if (detectedMode) return apiModeToFormat(detectedMode);
  const preset = getHermesProvider(provider);
  if (preset) return apiModeToFormat(preset.apiMode);
  if (normalizeProviderId(provider) === 'anthropic') return 'anthropic';
  const norm = normalizeProviderId(provider);
  if (norm === 'gemini' || norm === 'vertex-express') return 'google';
  return 'openai';
}

const THINKING_CANDIDATE_RE =
  /thinking|reasoner|reasoning|\bo1\b|\bo3\b|\bo4\b|\br1\b|deepseek-(?:r1|v3\.2|v4|flash)|mimo-v2|gemini-(?:2\.5|3|4)|argon|carbon|hydrogen|neon|claude-(?:3\.7|3-7|sonnet-4|opus-4|haiku-4|sonnet-5|opus-5|4|5|fable)|kimi-k[23]|glm-[45]|minimax-m[23]|qwen3|qwq|nemotron-3|gpt-oss|gpt-[56]|grok-[34]|step-[345]|mistral-large-4/i;

const VISION_CANDIDATE_RE =
  /vision|\bvl\b|vlm|claude|gemini|gpt-4o|gpt-4\.1|gpt-[56]|mimo-v2|deepseek-(?:flash|v4)|kimi-k2\.5|kimi-k3|glm-4v|glm-5|qwen.*vl|pixtral|llava|gemma-?4|minimax-m3/i;

export function isThinkingModelCandidate(modelId: string, apiFormat?: ApiFormat): boolean {
  const lower = (modelId || '').toLowerCase();
  if (!lower) return false;
  if (THINKING_CANDIDATE_RE.test(lower)) return true;
  if (apiFormat === 'google' && /gemini-(?:2\.5|[3-9])/i.test(lower)) return true;
  if (apiFormat === 'anthropic' && /claude-(?:3\.7|3-7|[4-9]|fable)/i.test(lower)) return true;
  return false;
}

export function isVisionModelCandidate(modelId: string, apiFormat?: ApiFormat): boolean {
  if (apiFormat === 'google' || apiFormat === 'anthropic') return true;
  return VISION_CANDIDATE_RE.test((modelId || '').toLowerCase());
}

export const SHORT_PROVIDER_TAGS: Record<string, string> = {
  xiaomi: 'MiMo',
  nvidia: 'NIM',
  'ollama-cloud': 'Ollama',
  ollama: 'Ollama-Local',
  gemini: 'Gemini',
  'vertex-express': 'Vertex',
  openrouter: 'OR',
  deepseek: 'DS',
  anthropic: 'Claude',
  'openai-api': 'OpenAI',
  alibaba: 'Qwen',
  'alibaba-coding-plan': 'Aliyun',
  'alibaba-coding-plan-cn': 'Aliyun-CN',
  xai: 'xAI',
  'xai-oauth': 'xAI会员',
  'openai-codex': 'Codex',
  'minimax-oauth': 'MiniMax',
  'minimax-oauth-cn': 'MiniMax-CN',
  nous: 'Nous',
  'qwen-oauth': 'Qwen',
  zai: 'ZAI',
  'kimi-coding': 'Kimi',
  'kimi-coding-cn': 'Kimi-CN',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax-CN',
  groq: 'Groq',
  mistral: 'Mistral',
  together: 'Together',
  fireworks: 'FW',
  deepinfra: 'DI',
  huggingface: 'HF',
  stepfun: 'StepFun',
  arcee: 'Arcee',
  gmi: 'GMI',
  'tencent-tokenhub': 'TokenHub',
  'tencent-tokenplan': 'TokenPlan',
  lmstudio: 'LMStudio',
};

function isLoopbackEndpoint(apiUrl: string): boolean {
  try {
    const host = new URL((apiUrl || '').trim()).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0';
  } catch {
    return false;
  }
}

/** Strip redundant `models/` or `vendor/` namespace prefixes when unambiguous. */
export function compactModelName(modelKey: string, preserveNamespace = false): string {
  const clean = (modelKey || '').trim().replace(/^models\//i, '');
  if (!preserveNamespace && clean.includes('/')) {
    const tail = clean.split('/').pop()?.trim();
    if (tail) return tail;
  }
  return clean;
}

export function resolveShortProviderTag(opts: {
  scopeKey?: string;
  providerId?: string;
  providerName?: string;
  apiUrl?: string;
}): string {
  const scope = (opts.scopeKey || '').trim();
  const providerName = (opts.providerName || '').trim();
  const apiUrl = (opts.apiUrl || '').trim();
  const normId = normalizeProviderId(opts.providerId || scope);

  if (isVertexExpressUrl(apiUrl) || /vertex/i.test(scope) || /vertex/i.test(providerName)) {
    return 'Vertex';
  }
  if (normId === 'ollama' || normId === 'lmstudio') {
    return SHORT_PROVIDER_TAGS[normId];
  }
  if (
    isLoopbackEndpoint(apiUrl) ||
    providerName.includes('本地') ||
    /\blocal\b/i.test(providerName) ||
    /^local$/i.test(scope)
  ) {
    return 'local';
  }
  if (normId && SHORT_PROVIDER_TAGS[normId]) {
    return SHORT_PROVIDER_TAGS[normId];
  }
  const fallback = (providerName || scope || opts.providerId || '')
    .replace(/\s*[（(][^）)]*[）)]\s*$/g, '')
    .trim();
  if (!fallback) return '';
  return fallback.length > 12 ? fallback.slice(0, 12).trim() : fallback;
}

export function formatCompactModelDisplayName(opts: {
  modelKey: string;
  scopeKey?: string;
  providerId?: string;
  providerName?: string;
  apiUrl?: string;
  preserveNamespace?: boolean;
}): string {
  const shortModel = compactModelName(opts.modelKey, opts.preserveNamespace);
  const tag = resolveShortProviderTag(opts);
  return tag ? `${shortModel} (${tag})` : shortModel;
}

const NATIVE_TOKEN_CASING: Record<string, string> = {
  gpt: 'GPT',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
  codex: 'Codex',
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  fable: 'Fable',
  gemini: 'Gemini',
  argon: 'Argon',
  carbon: 'Carbon',
  neon: 'Neon',
  hydrogen: 'Hydrogen',
  helium: 'Helium',
  grok: 'Grok',
  xai: 'xAI',
  deepseek: 'DeepSeek',
  mimo: 'MiMo',
  qwen: 'Qwen',
  qwq: 'QwQ',
  glm: 'GLM',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  nemotron: 'Nemotron',
  llama: 'Llama',
  mistral: 'Mistral',
  mixtral: 'Mixtral',
  pixtral: 'Pixtral',
  step: 'Step',
  stepfun: 'StepFun',
  doubao: 'Doubao',
  hunyuan: 'Hunyuan',
  ernie: 'ERNIE',
  baichuan: 'Baichuan',
  yi: 'Yi',
  hermes: 'Hermes',
  nous: 'Nous',
  gemma: 'Gemma',
  pro: 'Pro',
  flash: 'Flash',
  mini: 'Mini',
  nano: 'Nano',
  lite: 'Lite',
  ultra: 'Ultra',
  ultraspeed: 'UltraSpeed',
  highspeed: 'HighSpeed',
  turbo: 'Turbo',
  plus: 'Plus',
  max: 'Max',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  xhigh: 'XHigh',
  thinking: 'Thinking',
  reasoner: 'Reasoner',
  reasoning: 'Reasoning',
  instruct: 'Instruct',
  preview: 'Preview',
  vision: 'Vision',
  vl: 'VL',
  coder: 'Coder',
  code: 'Code',
  seed: 'Seed',
  large: 'Large',
  small: 'Small',
  fast: 'Fast',
  auto: 'Auto',
  latest: 'Latest',
  maverick: 'Maverick',
  scout: 'Scout',
  lightning: 'Lightning',
  command: 'Command',
  sonar: 'Sonar',
  oss: 'OSS',
  it: 'IT',
  fp8: 'FP8',
  fp4: 'FP4',
};

const NATIVE_KNOWN_PROVIDER_TAG_RE =
  /\s*[（(](?:xAI会员|xAI|MiMo|NIM|Ollama|Ollama-Local|LMStudio|Gemini|Vertex|OR|DS|Claude|OpenAI|Codex|ChatGPT|Qwen|Aliyun|Aliyun-CN|ZAI|Kimi|Kimi-CN|MiniMax|MiniMax-CN|Groq|Mistral|Together|FW|DI|HF|StepFun|Arcee|GMI|TokenHub|TokenPlan|Nous|local|Hermes)[）)]\s*/gi;

const NATIVE_EFFORT_PAREN_RE = /\s*[（(](low|medium|high|xhigh|max)(?:\s+thinking)?[）)]\s*$/i;
const NATIVE_EFFORT_WORD_MAP: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

function formatNativeModelToken(token: string): string {
  if (!token) return '';
  const lower = token.toLowerCase();
  if (NATIVE_TOKEN_CASING[lower]) return NATIVE_TOKEN_CASING[lower];
  // e.g. v2.6 -> V2.6, v4 -> V4, m3.1 -> M3.1, k2.5 -> K2.5, r1 -> R1
  if (/^[vmkr]\d+(?:\.\d+)?$/i.test(token)) return token.toUpperCase();
  // e.g. 235b / 70b / 8b / a22b / 4o -> uppercase suffix
  if (/^a?\d+(?:\.\d+)?[bkmo]$/i.test(token)) return token.toUpperCase();
  if (/^\d+(?:\.\d+)?$/.test(token)) return token;
  if (/^[a-z0-9]+$/i.test(token)) {
    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
  }
  return token;
}

/**
 * 将第三方原始模型标签格式化为与 Antigravity 原生一致的标题风格：
 * 例如：`grok-4.7 (xAI会员) High` → `Grok 4.7 High`，`mimo-v2.6-pro (MiMo) (High)` → `MiMo V2.6 Pro High`。
 */
export function formatNativeModelDisplayName(
  rawLabel: string,
  options: { preserveTag?: boolean } = {},
): string {
  let text = String(rawLabel || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  let effortSuffix = '';
  const effortParenMatch = text.match(NATIVE_EFFORT_PAREN_RE);
  if (effortParenMatch) {
    effortSuffix = NATIVE_EFFORT_WORD_MAP[effortParenMatch[1].toLowerCase()] || effortParenMatch[1];
    text = text.slice(0, effortParenMatch.index).trim();
  } else {
    const trailingWordMatch = text.match(/\s+(low|medium|high|xhigh|max)$/i);
    if (trailingWordMatch) {
      effortSuffix = NATIVE_EFFORT_WORD_MAP[trailingWordMatch[1].toLowerCase()] || trailingWordMatch[1];
      text = text.slice(0, trailingWordMatch.index).trim();
    }
  }

  let preservedTag = '';
  if (options.preserveTag) {
    const tagMatch = text.match(NATIVE_KNOWN_PROVIDER_TAG_RE);
    if (tagMatch) preservedTag = tagMatch[0].trim();
  }
  text = text.replace(NATIVE_KNOWN_PROVIDER_TAG_RE, ' ').replace(/\s+/g, ' ').trim();

  // Strip vendor/ namespace prefix (e.g. z-ai/glm-5.3-flash -> glm-5.3-flash) when clean
  if (text.includes('/') && !/\s/.test(text)) {
    const tail = text.split('/').pop()?.trim();
    if (tail) text = tail;
  }

  // Only transform slug-style names (hyphen/underscore/lowercase) so native names like "Gemini 4 Argon" stay untouched
  const isAlreadyPretty =
    !/[-_]/.test(text) && /[A-Z]/.test(text) && !/\b(?:glm|qwen|mimo|deepseek|grok|minimax|nemotron|kimi)\b/.test(text);

  let prettyBase = text;
  if (!isAlreadyPretty) {
    prettyBase = text
      .replace(/^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)(?=$|[-_\s])/i, 'Claude $1 $2.$3')
      .replace(/^(gpt|glm|step)-(\d+(?:\.\d+)?)(?=$|[-_\s])/i, (_m, p: string, ver: string) => {
        const cap = NATIVE_TOKEN_CASING[p.toLowerCase()] || p;
        return `${cap}-${ver}`;
      })
      .replace(/^(qwen)(\d+(?:\.\d+)?)/i, 'Qwen $2')
      .replace(/_/g, '-')
      .split(/\s+/)
      .map((word) => {
        if (/^(?:GPT|GLM|Step)-\d+(?:\.\d+)?$/.test(word)) return word;
        return word
          .split('-')
          .filter(Boolean)
          .map(formatNativeModelToken)
          .join(' ');
      })
      .join(' ')
      .replace(/\b(GPT|GLM|Step)\s+(\d+(?:\.\d+)?)\b/g, '$1-$2')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const parts = [prettyBase];
  if (preservedTag) parts.push(preservedTag);
  if (effortSuffix) parts.push(effortSuffix);
  return parts.join(' ').trim();
}
