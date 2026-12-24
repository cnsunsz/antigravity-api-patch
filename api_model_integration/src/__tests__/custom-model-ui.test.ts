import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const preload = ts.transpileModule(readFileSync(resolve('src/customPreload.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const sampleModel = {
  name: 'models/hermes-openai-gpt-4o',
  displayName: 'GPT-4o (Hermes)',
  provider: 'openai',
  apiFormat: 'openai',
  apiMode: 'chat_completions',
  apiUrl: 'https://api.openai.com/v1',
  apiKey: '********',
  hasApiKey: true,
  externalModelName: 'gpt-4o',
  contextWindow: 128000,
  maxOutputTokens: 16384,
  reasoningEffort: 'medium',
  nativeCatalogId: 'MODEL_PLACEHOLDER_M37',
  enabled: true,
};

const openWindows: JSDOM[] = [];
afterEach(() => {
  for (const dom of openWindows.splice(0)) {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
  }
});
const settle = () => new Promise<void>((done) => setImmediate(done));

async function fixture(
  html = '<section id="settings"><h2>Models &amp; Usage</h2></section>',
  initialModels: Record<string, unknown>[] = [sampleModel],
  url = 'http://127.0.0.1:54321/settings',
  warnings: string[] = [],
) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${html}</body></html>`, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  openWindows.push(dom);
  await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
  let models = structuredClone(initialModels);
  let activeWarnings = [...warnings];
  const yamlPath = 'C:\\Users\\test\\.gemini\\antigravity\\hermes_models.yaml';
  const envPath = 'C:\\Users\\test\\.gemini\\antigravity\\.env';
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    'storage:get-custom-models': () => structuredClone(models),
    'hermes:get-status': () => ({
      success: true,
      dataDirectory: 'C:\\Users\\test\\.gemini\\antigravity',
      yamlPath,
      envPath,
      yamlExists: true,
      envExists: true,
      models: structuredClone(models),
      warnings: [...activeWarnings],
    }),
    'hermes:reload-models': () => ({
      success: true,
      dataDirectory: 'C:\\Users\\test\\.gemini\\antigravity',
      yamlPath,
      envPath,
      yamlExists: true,
      envExists: true,
      models: structuredClone(models),
      warnings: [...activeWarnings],
    }),
    'hermes:open-config-file': (target) => ({
      success: true,
      path: target === 'env' ? envPath : yamlPath,
    }),
  };
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (!handlers[channel]) throw new Error(`Unexpected IPC: ${channel}`);
    return handlers[channel](...args);
  });
  const vendorStorage = Object.freeze({ getItems: vi.fn(), updateItems: vi.fn() });
  const context = dom.getInternalVMContext();
  Object.assign(context, {
    exports: {},
    require: (id: string) => {
      if (id !== 'electron') throw new Error(`Sandbox dependency: ${id}`);
      return { ipcRenderer: { invoke } };
    },
    Response,
    Request,
  });
  Object.assign(dom.window, {
    nativeStorage: vendorStorage,
    fetch: vi.fn(
      async () =>
        new Response(JSON.stringify({ models: {} }), {
          headers: { 'content-type': 'application/json' },
        }),
    ),
    confirm: vi.fn(() => {
      throw new Error('Blocking native confirmation dialogs must not be used.');
    }),
  });
  runInContext(preload, context);
  dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await settle();
  const document = dom.window.document;
  async function click(label: string, within: Element | Document = document) {
    const node = Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find(
      (value) => value.textContent === label,
    );
    expect(node, `Missing button ${label}`).toBeTruthy();
    node!.click();
    await settle();
  }
  return {
    dom,
    document,
    invoke,
    handlers,
    click,
    vendorStorage,
    setModels: (next: Record<string, unknown>[], nextWarnings: string[] = []) => {
      models = structuredClone(next);
      activeWarnings = [...nextWarnings];
    },
  };
}

describe('Hermes standalone model settings panel in customPreload', () => {
  it('mounts under Models & Usage and displays Hermes config paths and loaded models', async () => {
    const f = await fixture();
    await vi.waitFor(() => expect(f.document.getElementById('agy-custom-models-section')).toBeTruthy());
    const section = f.document.getElementById('agy-custom-models-section')!;
    expect(section.textContent).toContain('第三方模型接入');
    expect(f.document.getElementById('agy-hermes-paths')!.textContent).toContain('hermes_models.yaml (已就绪)');
    expect(f.document.getElementById('agy-hermes-paths')!.textContent).toContain('.env (已就绪)');
    const content = f.document.getElementById('agy-custom-models-content')!;
    expect(content.textContent).toContain('GPT-4o (Hermes)');
    expect(content.textContent).toContain('openai · chat_completions');
    expect(content.textContent).toContain('effort=medium');
    expect(content.textContent).toContain('Key 已加载');
  });

  it('shows Option A clean empty state and config warnings honestly', async () => {
    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section>', [], undefined, [
      'Provider openrouter enabled without secret OPENROUTER_API_KEY',
    ]);
    await vi.waitFor(() => expect(f.document.getElementById('agy-custom-models-content')).toBeTruthy());
    const content = f.document.getElementById('agy-custom-models-content')!;
    expect(content.textContent).toContain('当前未启用任何自定义模型');
    expect(content.textContent).toContain('OPENROUTER_API_KEY');
  });

  it('reloads Hermes config on button click and triggers native Refresh', async () => {
    const refreshClick = vi.fn();
    const f = await fixture(
      '<section id="settings"><h2>Models &amp; Usage</h2><button id="native-refresh">Refresh</button></section>',
      [],
    );
    f.document.getElementById('native-refresh')!.addEventListener('click', refreshClick);
    f.setModels([sampleModel]);
    await f.click('重新加载配置');
    await vi.waitFor(() =>
      expect(f.document.getElementById('agy-custom-models-content')!.textContent).toContain('GPT-4o'),
    );
    expect(f.invoke).toHaveBeenCalledWith('hermes:reload-models');
    expect(refreshClick).toHaveBeenCalledTimes(1);
    expect(f.document.getElementById('agy-main-status')!.textContent).toContain('共 1 个模型');
  });

  it('opens hermes_models.yaml and .env config files via IPC buttons', async () => {
    const f = await fixture();
    await f.click('打开 hermes_models.yaml');
    await f.click('打开 .env 密钥文件');
    expect(f.invoke).toHaveBeenCalledWith('hermes:open-config-file', 'yaml');
    expect(f.invoke).toHaveBeenCalledWith('hermes:open-config-file', 'env');
  });

  it('mounts under a div-based Models & Usage heading without a text Refresh button', async () => {
    const f = await fixture(
      '<nav><button><span>Models &amp; Usage</span></button></nav><main class="overflow-y-auto"><div id="settings"><div><span>Models &amp; Usage</span><button aria-label="Refresh quota"></button></div></div></main>',
    );
    expect(f.document.querySelector('#settings > #agy-custom-models-section')).toBeTruthy();
    expect(f.document.querySelector('nav #agy-custom-models-section')).toBeNull();
    expect((f.dom.window as unknown as { nativeStorage: unknown }).nativeStorage).toBe(f.vendorStorage);
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
  });

  it('mounts under Chinese settings headings (模型与用量)', async () => {
    const f = await fixture(
      '<div role="dialog" aria-label="设置"><section id="zh-settings"><h2>模型与用量</h2></section></div>',
      [sampleModel],
      'http://127.0.0.1:54321/c/conversation',
    );
    expect(f.document.querySelector('#zh-settings > #agy-custom-models-section')).toBeTruthy();
  });

  it('reinjects after the settings pane is replaced at the same URL and ignores unrelated panes', async () => {
    const f = await fixture(
      '<section id="settings"><h2>MCP Servers</h2><div><div><button>Refresh</button></div></div></section>',
    );
    f.document.getElementById('settings')!.remove();
    f.document.body.innerHTML = '<nav><button>Models &amp; Usage</button></nav><section><h2>Appearance</h2></section>';
    await new Promise((done) => setTimeout(done, 200));
    expect(f.document.querySelector('#agy-custom-models-section')).toBeNull();
    f.document.body.innerHTML = '<section id="new-settings"><h2>Models &amp; Usage</h2></section>';
    await vi.waitFor(() => expect(f.document.querySelector('#new-settings #agy-custom-models-section')).toBeTruthy());
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
    expect(f.document.querySelectorAll('#agy-manager-style')).toHaveLength(1);
  });

  it.each(['MCP', 'MCP Servers', 'Models & Usage'])(
    'does not interpret chat text %s as a settings heading',
    async (text) => {
      const f = await fixture(
        `<main data-testid="conversation-view"><div data-testid="autoscroll-viewport"><div><div role="article"><p><span>${text}</span></p><h2>${text}</h2></div><div><div><button>Refresh</button><span>Model Context Protocol</span></div></div></div></main></main>`,
      );
      expect(f.document.querySelector('#agy-custom-models-section')).toBeNull();
    },
  );

  it('mounts in the Settings dialog even when the conversation contains MCP first', async () => {
    const f = await fixture(
      '<main data-testid="conversation-view"><div role="article"><span>MCP</span></div></main><div role="dialog" aria-label="Settings"><main class="overflow-y-auto"><div id="model-settings"><h2><span>Models &amp; Usage</span></h2></div></main></div>',
      [sampleModel],
      'http://127.0.0.1:54321/c/conversation?settingsOpen=true',
    );
    expect(f.document.querySelector('#model-settings > #agy-custom-models-section')).toBeTruthy();
    expect(f.document.querySelector('[data-testid="conversation-view"] #agy-custom-models-section')).toBeNull();
  });

  it('removes an existing panel moved into the conversation and remounts it in Settings', async () => {
    const f = await fixture(
      '<section id="settings"><h2>Models &amp; Usage</h2></section><main data-testid="conversation-view"></main>',
    );
    f.document
      .querySelector('[data-testid="conversation-view"]')!
      .append(f.document.getElementById('agy-custom-models-section')!);
    await vi.waitFor(() => expect(f.document.querySelector('#settings > #agy-custom-models-section')).toBeTruthy());
    expect(f.document.querySelector('[data-testid="conversation-view"] #agy-custom-models-section')).toBeNull();
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
  });

  it('removes the panel when its settings heading disappears without replacing the parent', async () => {
    const f = await fixture();
    f.document.querySelector('#settings h2')!.textContent = 'Appearance';
    await vi.waitFor(() => expect(f.document.querySelector('#agy-custom-models-section')).toBeNull());
  });

  it('requires a settings surface before accepting a generic Models & Usage heading', async () => {
    const f = await fixture(
      '<main><h2>Models &amp; Usage</h2></main>',
      [sampleModel],
      'http://127.0.0.1:54321/c/conversation',
    );
    expect(f.document.querySelector('#agy-custom-models-section')).toBeNull();
  });

  it('removes and restores the panel when the Settings dialog is hidden and shown', async () => {
    const f = await fixture(
      '<div role="dialog" aria-label="Settings"><section><h2>Models &amp; Usage</h2></section></div>',
      [sampleModel],
      'http://127.0.0.1:54321/c/conversation',
    );
    const dialog = f.document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.querySelector('#agy-custom-models-section')).toBeTruthy();
    dialog.style.display = 'none';
    await vi.waitFor(() => expect(f.document.querySelector('#agy-custom-models-section')).toBeNull());
    dialog.style.display = '';
    await vi.waitFor(() => expect(dialog.querySelector('#agy-custom-models-section')).toBeTruthy());
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
  });

  it.each(['Models', '模型配置', '模型'])('mounts under split 2.43.0 settings heading %s', async (headingText) => {
    const f = await fixture(
      `<div role="dialog" aria-label="Settings"><div class="overflow-y-auto"><div id="models-page"><h2>${headingText}</h2></div></div></div>`,
      [sampleModel],
      'http://127.0.0.1:54321/c/conversation',
    );
    expect(f.document.querySelector('#models-page > #agy-custom-models-section')).toBeTruthy();
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
  });

  it.each([
    '<div role="dialog" aria-label="Settings"><div class="overflow-y-auto"><div id="usage-page"><h2>Usage</h2></div></div></div>',
    '<div role="dialog" aria-label="设置"><div class="overflow-y-auto"><div id="usage-page"><h2>用量</h2></div></div></div>',
    '<div role="dialog" aria-label="Settings"><div class="overflow-y-auto"><div id="general-page"><h2>General</h2><span>Models</span><div>模型</div></div></div></div>',
  ])('does not mount on non-Models settings pages or plain text matches', async (html) => {
    const f = await fixture(html, [sampleModel], 'http://127.0.0.1:54321/c/conversation');
    expect(f.document.querySelector('#agy-custom-models-section')).toBeNull();
  });

  it('preserves revert-button anti-deadlock protection when generation is active', async () => {
    const f = await fixture(
      '<div data-side-panel-focus-scope="true"><button data-testid="revert-button">Revert</button><button data-testid="input-cancel-button">Stop</button></div>',
      [],
      'http://127.0.0.1:54321/c/conversation',
    );
    const revertBtn = f.document.querySelector<HTMLButtonElement>('[data-testid="revert-button"]')!;
    const cancelBtn = f.document.querySelector<HTMLButtonElement>('[data-testid="input-cancel-button"]')!;
    const events: string[] = [];
    revertBtn.addEventListener('click', () => events.push('revert'));
    cancelBtn.addEventListener('click', () => {
      events.push('cancel');
      cancelBtn.remove();
    });

    const clickEvent = new f.dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    revertBtn.dispatchEvent(clickEvent);

    await vi.waitFor(() => expect(events).toEqual(['cancel', 'revert']), { timeout: 1500 });
  });

  it('injects custom model descriptors into fetchAvailableModels responses', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://127.0.0.1:54321/app',
      runScripts: 'outside-only',
    });
    openWindows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const originalFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ models: {} }), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'storage:get-custom-models') return [sampleModel];
      return [];
    });
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: () => ({ ipcRenderer: { invoke } }),
      Response,
      Request,
    });
    Object.assign(dom.window, { fetch: originalFetch });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    const res = await dom.window.fetch('http://127.0.0.1:54321/v1internal:fetchAvailableModels', {
      method: 'POST',
    });
    const body = (await res.json()) as { models: Record<string, Record<string, unknown>> };
    expect(body.models['custom-gpt-4o']).toMatchObject({
      displayName: 'GPT-4o (Hermes)',
    });
  });

  it('injects multi-level thinkingLevel metadata into fetchAvailableModels responses', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://127.0.0.1:54321/app',
      runScripts: 'outside-only',
    });
    openWindows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const originalFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ models: {} }), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    const expandedVariants = [
      {
        ...sampleModel,
        name: 'models/hermes/xiaomi/mimo-v2.6-pro@low',
        displayName: 'Xiaomi MiMo · mimo-v2.6-pro (Low)',
        supportsThinking: true,
        thinkingLevel: 1,
        nativeCatalogId: 'custom-mimo-low',
        nativeModelId: 'MODEL_PLACEHOLDER_M201',
      },
      {
        ...sampleModel,
        name: 'models/hermes/xiaomi/mimo-v2.6-pro@xhigh',
        displayName: 'Xiaomi MiMo · mimo-v2.6-pro (XHigh)',
        supportsThinking: true,
        thinkingLevel: 100,
        nativeCatalogId: 'custom-mimo-xhigh',
        nativeModelId: 'MODEL_PLACEHOLDER_M202',
      },
    ];
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'storage:get-custom-models') return expandedVariants;
      return [];
    });
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: () => ({ ipcRenderer: { invoke } }),
      Response,
      Request,
    });
    Object.assign(dom.window, { fetch: originalFetch });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    const res = await dom.window.fetch('http://127.0.0.1:54321/v1internal:fetchAvailableModels', {
      method: 'POST',
    });
    const body = (await res.json()) as { models: Record<string, Record<string, unknown>> };
    expect(body.models['custom-mimo-low']).toMatchObject({
      displayName: 'Xiaomi MiMo · mimo-v2.6-pro (Low)',
      supportsThinking: true,
      thinkingLevel: 1,
    });
    expect(body.models['custom-mimo-xhigh']).toMatchObject({
      displayName: 'Xiaomi MiMo · mimo-v2.6-pro (XHigh)',
      supportsThinking: true,
      thinkingLevel: 100,
    });
  });

  it('supports interactive provider key entry, model discovery, Option A selection, and thinking-level controls', async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><section id="settings"><h2>Models &amp; Usage</h2><button id="native-refresh">Refresh</button></section></body></html>',
      { url: 'http://127.0.0.1:54321/settings', runScripts: 'outside-only', pretendToBeVisual: true },
    );
    openWindows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const refreshClicks = vi.fn();
    dom.window.document.getElementById('native-refresh')!.addEventListener('click', refreshClicks);

    const providersState: Array<Record<string, unknown>> = [
      {
        scopeKey: 'nvidia',
        providerId: 'nvidia',
        name: 'NVIDIA NIM',
        description: 'NVIDIA NIM models',
        apiMode: 'chat_completions',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
        isBaseUrlOverridden: false,
        keyEnv: 'NVIDIA_API_KEY',
        keyRequired: true,
        hasApiKey: false,
        maskedKey: '',
        configured: false,
        isCustom: false,
        enabled: true,
        selectedModels: [],
      },
    ];
    let modelsList: Array<Record<string, unknown>> = [];

    const makeStatus = () => ({
      success: true,
      dataDirectory: 'C:\\Users\\test\\.gemini\\antigravity',
      yamlPath: 'C:\\Users\\test\\.gemini\\antigravity\\hermes_models.yaml',
      envPath: 'C:\\Users\\test\\.gemini\\antigravity\\.env',
      yamlExists: true,
      envExists: true,
      models: structuredClone(modelsList),
      warnings: [],
      slotUsage: {
        used: modelsList.length,
        capacity: 651,
        remaining: 651 - modelsList.length,
        activeVariants: modelsList.length,
      },
    });

    const invoke = vi.fn(async (channel: string, arg?: Record<string, unknown>) => {
      if (channel === 'storage:get-custom-models') return structuredClone(modelsList);
      if (channel === 'hermes:get-status' || channel === 'hermes:reload-models') return makeStatus();
      if (channel === 'hermes:get-providers')
        return { success: true, providers: structuredClone(providersState), status: makeStatus() };
      if (channel === 'hermes:save-provider-credentials') {
        providersState[0].hasApiKey = true;
        providersState[0].maskedKey = 'nvap...-999';
        providersState[0].configured = true;
        return {
          success: true,
          provider: providersState[0],
          providers: structuredClone(providersState),
          status: makeStatus(),
        };
      }
      if (channel === 'hermes:discover-models') {
        return {
          success: true,
          scopeKey: 'nvidia',
          models: [
            {
              id: 'deepseek-r1',
              supportsThinking: true,
              supportsVision: false,
              isChatModel: true,
              source: 'live',
              contextWindow: 131072,
            },
            { id: 'nv-embed-qa', supportsThinking: false, supportsVision: false, isChatModel: false, source: 'live' },
          ],
          providers: structuredClone(providersState),
        };
      }
      if (channel === 'hermes:toggle-model') {
        const enabled = arg?.enabled === true;
        if (enabled) {
          providersState[0].selectedModels = [
            {
              modelKey: 'deepseek-r1',
              externalModelName: 'deepseek-r1',
              displayName: 'NVIDIA NIM · deepseek-r1',
              supportsThinking: true,
              supportsVision: false,
              thinkingMode: 'multi',
              thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
              variantCount: 4,
            },
          ];
          modelsList = ['low', 'medium', 'high', 'xhigh'].map((lvl, idx) => ({
            name: `models/hermes/nvidia/deepseek-r1@${lvl}`,
            scopeKey: 'nvidia',
            modelKey: 'deepseek-r1',
            baseDisplayName: 'NVIDIA NIM · deepseek-r1',
            displayName: `NVIDIA NIM · deepseek-r1 (${lvl === 'xhigh' ? 'XHigh' : lvl[0].toUpperCase() + lvl.slice(1)})`,
            provider: 'nvidia',
            apiMode: 'chat_completions',
            apiUrl: 'https://integrate.api.nvidia.com/v1',
            externalModelName: 'deepseek-r1',
            reasoningEffort: lvl,
            thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
            thinkingLevelVariant: lvl,
            thinkingLevel: idx < 3 ? idx + 1 : 100,
            hasApiKey: true,
            enabled: true,
          }));
        } else {
          providersState[0].selectedModels = [];
          modelsList = [];
        }
        return { success: true, providers: structuredClone(providersState), status: makeStatus() };
      }
      if (channel === 'hermes:update-model-thinking') {
        (providersState[0].selectedModels as Array<Record<string, unknown>>)[0] = {
          modelKey: 'deepseek-r1',
          externalModelName: 'deepseek-r1',
          displayName: 'NVIDIA NIM · deepseek-r1',
          supportsThinking: true,
          supportsVision: false,
          thinkingMode: arg?.thinkingMode,
          thinkingLevels: arg?.thinkingMode === 'fixed' ? [arg?.fixedEffort] : ['low', 'medium', 'high', 'xhigh'],
          fixedEffort: arg?.fixedEffort,
          variantCount: arg?.thinkingMode === 'fixed' ? 1 : 4,
        };
        if (arg?.thinkingMode === 'fixed') {
          modelsList = [
            {
              ...modelsList[0],
              name: 'models/hermes/nvidia/deepseek-r1',
              displayName: 'NVIDIA NIM · deepseek-r1',
              reasoningEffort: arg?.fixedEffort,
              thinkingLevels: [arg?.fixedEffort],
            },
          ];
        }
        return { success: true, providers: structuredClone(providersState), status: makeStatus() };
      }
      if (channel === 'hermes:save-custom-provider') {
        providersState.push({
          scopeKey: arg?.name,
          providerId: 'custom',
          name: arg?.name,
          description: '',
          apiMode: arg?.apiMode,
          baseUrl: arg?.baseUrl,
          defaultBaseUrl: '',
          isBaseUrlOverridden: false,
          keyEnv: 'HERMES_CUSTOM_TEST_API_KEY',
          keyRequired: true,
          hasApiKey: true,
          maskedKey: 'sk-c...1234',
          configured: true,
          isCustom: true,
          enabled: true,
          selectedModels: [],
        });
        return {
          success: true,
          provider: providersState[providersState.length - 1],
          providers: structuredClone(providersState),
          status: makeStatus(),
        };
      }
      throw new Error(`Unexpected IPC: ${channel}`);
    });

    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: () => ({ ipcRenderer: { invoke } }),
      Response,
      Request,
    });
    Object.assign(dom.window, {
      fetch: vi.fn(
        async () => new Response(JSON.stringify({ models: {} }), { headers: { 'content-type': 'application/json' } }),
      ),
    });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    const doc = dom.window.document;
    // Switch to providers tab and expand NVIDIA NIM
    doc.querySelector<HTMLButtonElement>('[data-agy-tab="providers"]')!.click();
    await settle();
    doc.querySelector<HTMLButtonElement>('[data-testid="provider-toggle-nvidia"]')!.click();
    await settle();

    const card = doc.querySelector('[data-provider-body="nvidia"]')!;
    card.querySelector<HTMLInputElement>('[data-role="api-key"]')!.value = 'nvapi-secret-key-999';
    const discoverBtn = Array.from(card.querySelectorAll('button')).find((b) => b.textContent === '识别所有模型')!;
    discoverBtn.click();
    await settle();

    expect(invoke).toHaveBeenCalledWith(
      'hermes:save-provider-credentials',
      expect.objectContaining({ scopeKey: 'nvidia', apiKey: 'nvapi-secret-key-999' }),
    );
    expect(invoke).toHaveBeenCalledWith('hermes:discover-models', expect.objectContaining({ scopeKey: 'nvidia' }));
    // Shows all discovered models by default; toggling "仅显示对话模型" hides non-chat models
    const updatedCard = doc.querySelector('[data-provider-body="nvidia"]')!;
    const chatOnlyLabel = Array.from(updatedCard.querySelectorAll('label')).find((l) =>
      l.textContent?.includes('仅显示对话模型'),
    );
    const chatOnlyCb = chatOnlyLabel?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(chatOnlyCb).toBeTruthy();
    expect(chatOnlyCb!.checked).toBe(false);
    expect(doc.querySelector('[data-model-check="deepseek-r1"]')).toBeTruthy();
    expect(doc.querySelector('[data-model-check="nv-embed-qa"]')).toBeTruthy();

    chatOnlyCb!.checked = true;
    chatOnlyCb!.dispatchEvent(new dom.window.Event('change'));
    expect(doc.querySelector('[data-model-check="deepseek-r1"]')).toBeTruthy();
    expect(doc.querySelector('[data-model-check="nv-embed-qa"]')).toBeNull();

    chatOnlyCb!.checked = false;
    chatOnlyCb!.dispatchEvent(new dom.window.Event('change'));
    expect(doc.querySelector('[data-model-check="nv-embed-qa"]')).toBeTruthy();

    // Check deepseek-r1 -> enables Option A 4-level submenu and refreshes native picker
    const cb = doc.querySelector<HTMLInputElement>('[data-model-check="deepseek-r1"] input[type="checkbox"]')!;
    cb.checked = true;
    cb.dispatchEvent(new dom.window.Event('change'));
    await settle();
    expect(invoke).toHaveBeenCalledWith(
      'hermes:toggle-model',
      expect.objectContaining({ scopeKey: 'nvidia', modelId: 'deepseek-r1', enabled: true }),
    );
    expect(refreshClicks).toHaveBeenCalled();

    // Switch back to models tab -> sees 1 grouped card with 4 档自由切换 badge & controls
    doc.querySelector<HTMLButtonElement>('[data-agy-tab="models"]')!.click();
    await settle();
    const content = doc.getElementById('agy-custom-models-content')!;
    expect(content.textContent).toContain('NVIDIA NIM · deepseek-r1');
    expect(content.textContent).toContain('4 档自由切换');

    // Change thinking mode to fixed
    const modeSelect = content.querySelector<HTMLSelectElement>('[data-testid="thinking-mode-select"]')!;
    modeSelect.value = 'fixed';
    modeSelect.dispatchEvent(new dom.window.Event('change'));
    await settle();
    expect(invoke).toHaveBeenCalledWith(
      'hermes:update-model-thinking',
      expect.objectContaining({ scopeKey: 'nvidia', modelKey: 'deepseek-r1', thinkingMode: 'fixed' }),
    );

    // Add a custom provider from providers tab
    doc.querySelector<HTMLButtonElement>('[data-agy-tab="providers"]')!.click();
    await settle();
    doc.querySelector<HTMLButtonElement>('[data-testid="add-custom-provider-btn"]')!.click();
    await settle();
    const form = doc.querySelector('[data-testid="custom-provider-form"]')!;
    form.querySelector<HTMLInputElement>('[data-field="name"]')!.value = 'my-relay';
    form.querySelector<HTMLInputElement>('[data-field="baseUrl"]')!.value = 'https://relay.example.com/v1';
    form.querySelector<HTMLInputElement>('[data-field="apiKey"]')!.value = 'sk-custom-1234';
    Array.from(form.querySelectorAll('button'))
      .find((b) => b.textContent === '保存自定义节点')!
      .click();
    await settle();
    expect(invoke).toHaveBeenCalledWith(
      'hermes:save-custom-provider',
      expect.objectContaining({ name: 'my-relay', baseUrl: 'https://relay.example.com/v1' }),
    );
  });

  it('keeps all 5 effort checkboxes and displays inline route badges for capped or runtime-downgraded efforts', async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><section id="settings"><h2>Models &amp; Usage</h2></section></body></html>',
      { url: 'http://127.0.0.1:54321/settings', runScripts: 'outside-only', pretendToBeVisual: true },
    );
    openWindows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));

    const providersState = [
      {
        scopeKey: 'xiaomi',
        providerId: 'xiaomi',
        name: 'Xiaomi MiMo',
        description: 'Xiaomi MiMo',
        apiMode: 'chat_completions',
        baseUrl: 'https://api.xiaomimimo.com/v1',
        defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
        isBaseUrlOverridden: false,
        keyEnv: 'XIAOMI_API_KEY',
        keyRequired: true,
        hasApiKey: true,
        maskedKey: 'sk-x...demo',
        configured: true,
        isCustom: false,
        enabled: true,
        selectedModels: [
          {
            modelKey: 'mimo-v2.6-pro',
            externalModelName: 'mimo-v2.6-pro',
            displayName: 'Xiaomi MiMo · mimo-v2.6-pro',
            supportsThinking: true,
            supportsVision: true,
            thinkingMode: 'multi',
            thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            variantCount: 5,
            effortRoutes: {
              low: { requested: 'low', effective: 'low', redirected: false, stripped: false, source: 'passthrough' },
              medium: {
                requested: 'medium',
                effective: 'medium',
                redirected: false,
                stripped: false,
                source: 'passthrough',
              },
              high: { requested: 'high', effective: 'high', redirected: false, stripped: false, source: 'passthrough' },
              xhigh: {
                requested: 'xhigh',
                effective: 'high',
                redirected: true,
                stripped: false,
                source: 'static',
                badgeText: '→ High',
                reason: 'Xiaomi MiMo 官方最高支持 high',
              },
              max: {
                requested: 'max',
                effective: 'high',
                redirected: true,
                stripped: false,
                source: 'runtime',
                badgeText: '→ High',
                reason: '接口最高支持 high（HTTP 400 自动降级）',
              },
            },
          },
        ],
      },
    ];

    const modelsList = ['low', 'medium', 'high', 'xhigh', 'max'].map((lvl) => ({
      name: `models/hermes/xiaomi/mimo-v2.6-pro@${lvl}`,
      scopeKey: 'xiaomi',
      modelKey: 'mimo-v2.6-pro',
      baseDisplayName: 'Xiaomi MiMo · mimo-v2.6-pro',
      displayName: `Xiaomi MiMo · mimo-v2.6-pro (${lvl === 'xhigh' ? 'XHigh' : lvl[0].toUpperCase() + lvl.slice(1)})`,
      provider: 'xiaomi',
      apiMode: 'chat_completions',
      apiUrl: 'https://api.xiaomimimo.com/v1',
      externalModelName: 'mimo-v2.6-pro',
      reasoningEffort: lvl,
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      thinkingLevelVariant: lvl,
      thinkingLevel: lvl === 'low' ? 1 : lvl === 'medium' ? 2 : lvl === 'high' ? 3 : 100,
      hasApiKey: true,
      enabled: true,
    }));

    const statusObj = {
      success: true,
      dataDirectory: 'C:\\Users\\test\\.gemini\\antigravity',
      yamlPath: 'C:\\Users\\test\\.gemini\\antigravity\\hermes_models.yaml',
      envPath: 'C:\\Users\\test\\.gemini\\antigravity\\.env',
      yamlExists: true,
      envExists: true,
      models: modelsList,
      warnings: [],
      slotUsage: { used: 5, capacity: 651, remaining: 646, activeVariants: 5 },
    };

    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'storage:get-custom-models') return modelsList;
      if (channel === 'hermes:get-status') return statusObj;
      if (channel === 'hermes:get-providers') return { success: true, providers: providersState, status: statusObj };
      throw new Error(`Unexpected IPC: ${channel}`);
    });

    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: () => ({ ipcRenderer: { invoke } }),
      Response,
      Request,
    });
    Object.assign(dom.window, {
      fetch: vi.fn(
        async () => new Response(JSON.stringify({ models: {} }), { headers: { 'content-type': 'application/json' } }),
      ),
    });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    const doc = dom.window.document;
    for (const lvl of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const cb = doc.querySelector<HTMLInputElement>(`[data-effort-choice="${lvl}"]`);
      expect(cb?.checked).toBe(true);
    }
    const xhighBadge = doc.querySelector('[data-effort-route="xhigh"]');
    const maxBadge = doc.querySelector('[data-effort-route="max"]');
    expect(xhighBadge?.textContent).toBe('→ High');
    expect(xhighBadge?.classList.contains('agy-route-tag-runtime')).toBe(false);
    expect(maxBadge?.textContent).toBe('→ High');
    expect(maxBadge?.classList.contains('agy-route-tag-runtime')).toBe(true);
    expect(doc.querySelector('[data-effort-route="high"]')).toBeNull();
  });

  it('supports inline model renaming and resetting back to default compact name', async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><section id="settings"><h2>Models &amp; Usage</h2><button id="native-refresh">Refresh</button></section></body></html>',
      { url: 'http://127.0.0.1:54321/settings', runScripts: 'outside-only', pretendToBeVisual: true },
    );
    openWindows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const refreshClicks = vi.fn();
    dom.window.document.getElementById('native-refresh')!.addEventListener('click', refreshClicks);

    let currentLabel = 'gemini-4-argon (Vertex)';
    const buildModels = () =>
      ['low', 'medium', 'high'].map((lvl) => ({
        name: `models/hermes/vertex-express/gemini-4-argon@${lvl}`,
        scopeKey: 'vertex_express',
        modelKey: 'gemini-4-argon',
        baseDisplayName: currentLabel,
        displayName: `${currentLabel} (${lvl[0].toUpperCase() + lvl.slice(1)})`,
        provider: 'gemini',
        apiMode: 'gemini_native',
        apiUrl: 'https://aiplatform.googleapis.com/v1beta1/publishers/google',
        externalModelName: 'gemini-4-argon',
        reasoningEffort: lvl,
        thinkingLevels: ['low', 'medium', 'high'],
        thinkingLevelVariant: lvl,
        hasApiKey: true,
        enabled: true,
      }));
    const buildProviders = () => [
      {
        scopeKey: 'vertex_express',
        providerId: 'gemini',
        name: 'Vertex Express (Gemini)',
        description: '',
        apiMode: 'gemini_native',
        baseUrl: 'https://aiplatform.googleapis.com/v1beta1/publishers/google',
        defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        isBaseUrlOverridden: true,
        keyEnv: 'GEMINI_API_KEY',
        keyRequired: true,
        hasApiKey: true,
        maskedKey: 'AQ.A...DEMO',
        configured: true,
        isCustom: false,
        enabled: true,
        selectedModels: [
          {
            modelKey: 'gemini-4-argon',
            externalModelName: 'gemini-4-argon',
            displayName: currentLabel,
            defaultDisplayName: 'gemini-4-argon (Vertex)',
            hasCustomDisplayName: currentLabel !== 'gemini-4-argon (Vertex)',
            supportsThinking: true,
            supportsVision: true,
            thinkingMode: 'multi',
            thinkingLevels: ['low', 'medium', 'high'],
            variantCount: 3,
          },
        ],
      },
    ];
    const buildStatus = () => ({
      success: true,
      dataDirectory: 'C:\\Users\\test\\.gemini\\antigravity',
      yamlPath: 'C:\\Users\\test\\.gemini\\antigravity\\hermes_models.yaml',
      envPath: 'C:\\Users\\test\\.gemini\\antigravity\\.env',
      yamlExists: true,
      envExists: true,
      models: buildModels(),
      warnings: [],
      slotUsage: { used: 3, capacity: 651, remaining: 648, activeVariants: 3 },
    });

    const invoke = vi.fn(async (channel: string, arg?: Record<string, unknown>) => {
      if (channel === 'storage:get-custom-models') return buildModels();
      if (channel === 'hermes:get-status') return buildStatus();
      if (channel === 'hermes:get-providers')
        return { success: true, providers: buildProviders(), status: buildStatus() };
      if (channel === 'hermes:update-model-thinking') {
        const nextName = typeof arg?.displayName === 'string' ? arg.displayName.trim() : '';
        currentLabel = nextName || 'gemini-4-argon (Vertex)';
        return { success: true, providers: buildProviders(), status: buildStatus() };
      }
      throw new Error(`Unexpected IPC: ${channel}`);
    });

    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: () => ({ ipcRenderer: { invoke } }),
      Response,
      Request,
    });
    Object.assign(dom.window, {
      fetch: vi.fn(
        async () => new Response(JSON.stringify({ models: {} }), { headers: { 'content-type': 'application/json' } }),
      ),
    });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    const doc = dom.window.document;
    doc.querySelector<HTMLButtonElement>('[data-testid="rename-model-btn"]')!.click();
    await settle();

    const input = doc.querySelector<HTMLInputElement>('[data-testid="rename-model-input"]')!;
    expect(input.value).toBe('gemini-4-argon (Vertex)');
    input.value = 'Argon4 主力';
    doc.querySelector<HTMLButtonElement>('[data-testid="rename-model-save"]')!.click();
    await settle();

    expect(invoke).toHaveBeenCalledWith(
      'hermes:update-model-thinking',
      expect.objectContaining({ scopeKey: 'vertex_express', modelKey: 'gemini-4-argon', displayName: 'Argon4 主力' }),
    );
    expect(doc.getElementById('agy-custom-models-content')!.textContent).toContain('Argon4 主力');
    expect(refreshClicks).toHaveBeenCalledTimes(1);

    // Reopen rename and reset to default
    doc.querySelector<HTMLButtonElement>('[data-testid="rename-model-btn"]')!.click();
    await settle();
    doc.querySelector<HTMLButtonElement>('[data-testid="rename-model-reset"]')!.click();
    await settle();

    expect(invoke).toHaveBeenCalledWith(
      'hermes:update-model-thinking',
      expect.objectContaining({ scopeKey: 'vertex_express', modelKey: 'gemini-4-argon', displayName: '' }),
    );
    expect(doc.getElementById('agy-custom-models-content')!.textContent).toContain('gemini-4-argon (Vertex)');
  });
});
