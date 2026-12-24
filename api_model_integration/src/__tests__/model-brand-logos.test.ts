import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';

const runtimeSource = readFileSync(resolve('theme-patch/core/runtime.js'), 'utf8');
const doms: JSDOM[] = [];

function mountRuntime(html: string) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${html}</body></html>`, {
    url: 'http://127.0.0.1:54321/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  doms.push(dom);
  const ctx = dom.getInternalVMContext();
  ctx.__AG_BOOT_PAYLOAD__ = {
    version: '20261224-test',
    preset: 'native',
    darkPreset: 'native',
    config: {},
    features: { i18n: false, metrics: false, customJs: false },
    themeCss: '',
    i18nDict: {},
  };
  runInContext(runtimeSource, ctx);
  const patchCtx = dom.window.__AG_PATCH_CTX__ as {
    detectAiBrand: (text: string) => string | null;
    formatNativeModelDisplayName: (text: string, opts?: { preserveTag?: boolean }) => string;
    syncAllModelBrandLogos: (root?: Document | Element) => void;
  };
  return { dom, patchCtx };
}

afterEach(() => {
  for (const dom of doms.splice(0)) {
    const fns = (dom.window as unknown as { __ag_cleanup_fns?: Array<() => void> }).__ag_cleanup_fns || [];
    for (const fn of fns.splice(0)) fn();
    dom.window.close();
  }
});

describe('model selector AI brand logos', () => {
  it('recognizes all major AI brands accurately', () => {
    const { patchCtx } = mountRuntime('<div id="root"></div>');
    const cases: Array<[string, string]> = [
      ['Claude Opus 5.5 High', 'anthropic'],
      ['grok-4.7 (xAI会员) High', 'xai'],
      ['deepseek-r1 (NVIDIA)', 'deepseek'],
      ['GPT-5 Codex', 'openai'],
      ['o3-mini High', 'openai'],
      ['mimo-v2.6-pro High', 'xiaomi'],
      ['Qwen3-235B', 'qwen'],
      ['GLM-5 Flash', 'zhipu'],
      ['Kimi-K2.5', 'moonshot'],
      ['MiniMax-M3', 'minimax'],
      ['Nemotron-3 70B', 'nvidia'],
      ['Llama-4 Maverick', 'meta'],
      ['Mistral Large 4', 'mistral'],
      ['Step-3.5', 'stepfun'],
      ['Doubao-Seed-1.6', 'bytedance'],
      ['Command-R+', 'cohere'],
      ['Sonar Pro (Perplexity)', 'perplexity'],
      ['Hunyuan-Turbo', 'hunyuan'],
      ['ERNIE-4.5', 'baidu'],
      ['Baichuan-4', 'baichuan'],
      ['Yi-Lightning', 'yi'],
      ['Groq Llama-3', 'meta'],
      ['Groq Fast', 'groq'],
      ['Ollama Local', 'ollama'],
      ['HuggingFace Endpoint', 'huggingface'],
      ['OpenRouter Auto', 'openrouter'],
      ['Gemini Helium High', 'gemini'],
      ['Gemini 4 Argon', 'gemini'],
    ];
    for (const [label, expected] of cases) {
      expect(patchCtx.detectAiBrand(label), `label="${label}"`).toBe(expected);
    }
  });

  it('replaces native icon non-destructively on trigger and restores cleanly on cleanup', () => {
    const { dom, patchCtx } = mountRuntime(`
      <button data-testid="model-selector-trigger" data-model-label="Gemini Helium High">
        <img data-icon="" data-testid="model-selector-icon" src="https://www.gstatic.com/antigravity/logos/gemini-model-icon.png" width="14" height="14">
        <span data-testid="model-selector-trigger-label">Gemini Helium High</span>
      </button>
    `);
    const trigger = dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!;
    const nativeImg = trigger.querySelector('img[data-testid="model-selector-icon"]') as HTMLImageElement;

    // Gemini 保留原生彩色图标
    expect(trigger.querySelector('[data-ag-model-logo]')).toBeNull();
    expect(nativeImg.style.display).toBe('');

    // 切换为 xAI Grok 后无损隐藏原生 img 并注入 xai SVG 图标
    trigger.setAttribute('data-model-label', 'grok-4.7 (xAI会员) High');
    patchCtx.syncAllModelBrandLogos(dom.window.document);
    const logo = trigger.querySelector('[data-ag-model-logo="xai"]');
    expect(logo).not.toBeNull();
    expect(logo?.querySelector('svg')).not.toBeNull();
    expect(nativeImg.style.display).toBe('none');
    expect(nativeImg.getAttribute('data-ag-logo-replaced')).toBe('1');

    // 卸载清理后 100% 恢复原生图标
    const fns = (dom.window as unknown as { __ag_cleanup_fns: Array<() => void> }).__ag_cleanup_fns;
    for (const fn of fns.splice(0)) fn();
    expect(trigger.querySelector('[data-ag-model-logo]')).toBeNull();
    expect(nativeImg.style.display).toBe('');
    expect(nativeImg.getAttribute('data-ag-logo-replaced')).toBeNull();
  });

  it('injects logos into model selector panel rows while ignoring non-model menus and role rows', () => {
    const { dom } = mountRuntime(`
      <div data-testid="model-selector-panel" role="menu">
        <div role="menuitem" data-testid="model-selector-orchestrator"><span>Orchestrator</span></div>
        <div role="menuitem" data-model-label="Claude Sonnet 5.5"><span>Claude Sonnet 5.5</span></div>
        <div role="menuitem" data-model-label="DeepSeek V4"><span>DeepSeek V4</span></div>
        <div role="menuitem" data-model-label="mimo-v2.6-pro"><span>mimo-v2.6-pro</span></div>
      </div>
      <div role="menu" data-testid="title-menu-bar">
        <div role="menuitem"><span>Claude Settings Export</span></div>
      </div>
    `);
    const panel = dom.window.document.querySelector('[data-testid="model-selector-panel"]')!;
    expect(panel.querySelector('[data-testid="model-selector-orchestrator"] [data-ag-model-logo]')).toBeNull();
    expect(panel.querySelector('[data-model-label="Claude Sonnet 5.5"] [data-ag-model-logo="anthropic"]')).not.toBeNull();
    expect(panel.querySelector('[data-model-label="DeepSeek V4"] [data-ag-model-logo="deepseek"]')).not.toBeNull();
    expect(panel.querySelector('[data-model-label="mimo-v2.6-pro"] [data-ag-model-logo="xiaomi"]')).not.toBeNull();

    // 非模型菜单不会被误注入
    const titleMenu = dom.window.document.querySelector('[data-testid="title-menu-bar"]')!;
    expect(titleMenu.querySelector('[data-ag-model-logo]')).toBeNull();
  });

  it('unifies model display names to native style, disambiguates duplicates, and restores on cleanup', () => {
    const { dom, patchCtx } = mountRuntime(`
      <button data-testid="model-selector-trigger" data-model-label="grok-4.7 (xAI会员) High">
        <span data-testid="model-selector-trigger-label">grok-4.7 (xAI会员) High</span>
      </button>
      <div data-testid="model-selector-panel" role="menu">
        <div role="menuitem" data-model-label="mimo-v2.6-pro (MiMo) High"><span>mimo-v2.6-pro (MiMo) High</span></div>
        <div role="menuitem" data-model-label="deepseek-v4 (DS) High"><span>deepseek-v4 (DS) High</span></div>
        <div role="menuitem" data-model-label="deepseek-v4 (NIM) High"><span>deepseek-v4 (NIM) High</span></div>
      </div>
    `);
    expect(patchCtx.formatNativeModelDisplayName('grok-4.7 (xAI会员) High')).toBe('Grok 4.7 High');
    expect(patchCtx.formatNativeModelDisplayName('gpt-5.2-codex (Codex) (High)')).toBe('GPT-5.2 Codex High');

    const triggerLabel = dom.window.document.querySelector('[data-testid="model-selector-trigger-label"]')!;
    expect(triggerLabel.textContent).toBe('Grok 4.7 High');

    const panel = dom.window.document.querySelector('[data-testid="model-selector-panel"]')!;
    expect(panel.querySelector('[data-model-label="mimo-v2.6-pro (MiMo) High"]')?.textContent?.trim()).toBe(
      'MiMo V2.6 Pro High',
    );
    // 重名模型保留简短来源标签以区分渠道
    expect(panel.querySelector('[data-model-label="deepseek-v4 (DS) High"]')?.textContent?.trim()).toBe(
      'DeepSeek V4 (DS) High',
    );
    expect(panel.querySelector('[data-model-label="deepseek-v4 (NIM) High"]')?.textContent?.trim()).toBe(
      'DeepSeek V4 (NIM) High',
    );

    // 卸载清理后恢复原始显示文本
    const fns = (dom.window as unknown as { __ag_cleanup_fns: Array<() => void> }).__ag_cleanup_fns;
    for (const fn of fns.splice(0)) fn();
    expect(triggerLabel.textContent).toBe('grok-4.7 (xAI会员) High');
  });
});
