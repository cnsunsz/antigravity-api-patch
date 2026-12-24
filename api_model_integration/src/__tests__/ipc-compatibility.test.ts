import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { allocateModelIdentities, NATIVE_MODEL_CAPACITY } from '../modelIdentity';
import { loadHermesModels } from '../hermes/configLoader';
import * as hermesConfigWriter from '../hermes/configWriter';
import { discoverProviderModels } from '../hermes/modelDiscovery';
import * as providerRegistry from '../hermes/providerRegistry';
import * as modelUtils from '../proxy/modelUtils';

const fixtureHomes: string[] = [];
afterEach(() => {
  for (const home of fixtureHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Handler = (...args: unknown[]) => unknown;
type State = { type: string; update?: { version: string } };

// Execute the production CommonJS modules with an explicit Electron boundary.
// No app, updater, shell or network operation runs here; model files use isolated temporary homes.
const compiled = new Map(
  ['updater', 'ipcHandlers', 'customIpc', 'preload', 'customPreload'].map((name) => [
    name,
    ts.transpileModule(readFileSync(path.resolve('src', `${name}.ts`), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    }).outputText,
  ]),
);

function loadModule(name: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as Record<string, Handler> };
  runInNewContext(compiled.get(name)!, {
    module,
    exports: module.exports,
    require: (id: string) => {
      if (!Object.hasOwn(dependencies, id)) throw new Error(`Unexpected dependency: ${id}`);
      return dependencies[id];
    },
    process,
    console,
    URL,
    ...globals,
  });
  return module.exports;
}

function createFixture(customOnly = false) {
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Set<Handler>>();
  const exposed: Record<string, Record<string, Handler>> = {};
  const stat = vi.fn();
  const homePath = mkdtempSync(path.join(tmpdir(), 'antigravity-ipc-'));
  fixtureHomes.push(homePath);
  let savedModels = '{"models":[]}';
  const readFile = vi.fn(async () => savedModels);
  const writeFile = vi.fn(async (_filename: string, contents: string) => {
    savedModels = contents;
  });
  const mkdir = vi.fn();
  const showOpenDialog = vi.fn();
  const showItemInFolder = vi.fn();
  const openPath = vi.fn(async () => '');
  let responseStatus = 200;
  const request = vi.fn((_options: unknown, onResponse: (response: unknown) => void) => ({
    setTimeout: vi.fn(),
    on: vi.fn(),
    end: () => onResponse({ statusCode: responseStatus, resume: vi.fn() }),
  }));
  const idePath = path.resolve('fixture', 'Antigravity IDE');
  const send = vi.fn((channel: string, ...args: unknown[]) => {
    for (const callback of listeners.get(channel) || []) callback({}, ...args);
  });
  const electron = {
    app: { isPackaged: false, getPath: () => homePath },
    BrowserWindow: { getAllWindows: () => [{ webContents: { send } }] },
    dialog: { showOpenDialog },
    shell: { showItemInFolder, openPath },
    ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`No handler registered for ${channel}`);
        return handler({}, ...args);
      },
      on: (channel: string, callback: Handler) => {
        if (!listeners.has(channel)) listeners.set(channel, new Set());
        listeners.get(channel)!.add(callback);
      },
      removeListener: (channel: string, callback: Handler) => listeners.get(channel)?.delete(callback),
    },
    contextBridge: {
      exposeInMainWorld: (name: string, api: Record<string, Handler>) => {
        exposed[name] = api;
      },
    },
    webFrame: {},
  };
  const dependencies = {
    electron,
    fs,
    'node:fs': fs,
    path,
    'node:path': path,
    './modelIdentity': { allocateModelIdentities, NATIVE_MODEL_CAPACITY },
    './hermes/configLoader': { loadHermesModels },
    './hermes/configWriter': hermesConfigWriter,
    './hermes/modelDiscovery': { discoverProviderModels },
    './hermes/providerRegistry': providerRegistry,
    './proxy/modelUtils': modelUtils,
    child_process: {},
    'electron-updater': { autoUpdater: {} },
    'electron-log/main': {},
    'fs/promises': { stat, readFile, writeFile, mkdir },
    http: { request },
    https: { request },
    './customScheme': { extensionAuthorities: new Map() },
    './tray': {},
  };
  const updater = loadModule('updater', dependencies);
  const customIpc = loadModule('customIpc', dependencies);
  if (customOnly) {
    customIpc.registerCustomModelHandlers();
  } else {
    const ipc = loadModule('ipcHandlers', { ...dependencies, './updater': updater, './customIpc': customIpc });
    ipc.registerIpcHandlers({});
  }
  const globals = { window: { addEventListener: vi.fn() } };
  const customPreload = loadModule('customPreload', dependencies, globals);
  if (!customOnly) loadModule('preload', { ...dependencies, './customPreload': customPreload }, globals);
  return {
    handlers,
    invoke: electron.ipcRenderer.invoke,
    readFile,
    writeFile,
    mkdir,
    homePath,
    exposed,
    updater,
    stat,
    showOpenDialog,
    showItemInFolder,
    openPath,
    idePath,
    send,
    request,
    setResponseStatus: (status: number) => {
      responseStatus = status;
    },
  };
}

describe('renderer compatibility IPC contracts', () => {
  let fixture: ReturnType<typeof createFixture>;
  beforeEach(() => {
    fixture = createFixture();
  });

  it('resolves the renderer startup state before an updater event has occurred', async () => {
    await expect(fixture.exposed.electronUpdater.getState()).resolves.toEqual({ type: 'idle' });
  });

  it('recovers missed updater events and returns independent state snapshots', async () => {
    const state = { type: 'ready', update: { version: '2.12.2' } };
    fixture.updater.broadcastState(state);
    state.update.version = 'mutated input';
    const snapshot = (await fixture.exposed.electronUpdater.getState()) as State;
    expect(snapshot).toEqual({ type: 'ready', update: { version: '2.12.2' } });
    snapshot.update!.version = 'mutated snapshot';
    await expect(fixture.exposed.electronUpdater.getState()).resolves.toEqual({
      type: 'ready',
      update: { version: '2.12.2' },
    });
  });

  it('preserves subscriptions, unsubscribe, and the existing apply API', async () => {
    const changed = vi.fn();
    const unsubscribe = fixture.exposed.electronUpdater.onStateChanged(changed) as () => void;
    await fixture.exposed.electronUpdater.applyUpdate();
    expect(changed).toHaveBeenCalledWith({ type: 'ready' });
    await expect(fixture.exposed.electronUpdater.getState()).resolves.toEqual({ type: 'ready' });
    unsubscribe();
    fixture.updater.broadcastState({ type: 'idle' });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('returns all selected workspaces while preserving the singular API', async () => {
    const folders = [path.resolve('first folder'), path.resolve('second folder')];
    fixture.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: folders });
    await expect(fixture.exposed.dialog.showOpenMultipleFolderDialog()).resolves.toEqual(folders);
    expect(fixture.showOpenDialog).toHaveBeenLastCalledWith({
      properties: ['openDirectory', 'createDirectory', 'multiSelections'],
      title: 'Open workspaces',
    });
    await expect(fixture.exposed.dialog.showOpenDialog()).resolves.toBe(folders[0]);
    expect(fixture.showOpenDialog.mock.lastCall![0].properties).not.toContain('multiSelections');
  });

  it.each([
    { canceled: true, filePaths: [path.resolve('ignored')] },
    { canceled: false, filePaths: [] },
  ])('returns undefined for a canceled or empty folder selection: %j', async (result) => {
    fixture.showOpenDialog.mockResolvedValue(result);
    await expect(fixture.exposed.dialog.showOpenMultipleFolderDialog()).resolves.toBeUndefined();
  });

  it('reveals an existing absolute path without executing a command', async () => {
    const filename = path.resolve('fixture', 'folder with spaces', 'report.txt');
    fixture.stat.mockResolvedValue({ isDirectory: () => false });
    await expect(fixture.exposed.electronNative.revealInFilePicker(filename)).resolves.toBeUndefined();
    expect(fixture.stat).toHaveBeenCalledWith(filename);
    expect(fixture.showItemInFolder).toHaveBeenCalledWith(filename);
  });

  it.each(['', '   ', 'relative/path', 'https://example.com/file', `bad\0path`, null, 42])(
    'rejects an invalid reveal argument before accessing the filesystem: %j',
    async (filename) => {
      await expect(fixture.exposed.electronNative.revealInFilePicker(filename)).rejects.toThrow(
        'absolute filesystem path',
      );
      expect(fixture.stat).not.toHaveBeenCalled();
      expect(fixture.showItemInFolder).not.toHaveBeenCalled();
    },
  );

  it('does not reveal a missing file', async () => {
    fixture.stat.mockRejectedValue(Object.assign(new Error('File not found'), { code: 'ENOENT' }));
    await expect(fixture.exposed.electronNative.revealInFilePicker(path.resolve('missing'))).rejects.toThrow(
      'File not found',
    );
    expect(fixture.showItemInFolder).not.toHaveBeenCalled();
  });

  it('reports IDE installation as disabled after standalone Hermes refactor', async () => {
    await expect(fixture.exposed.ide.isInstalled()).resolves.toBe(false);
    expect(fixture.stat).not.toHaveBeenCalled();
  });
});

describe('standalone Hermes addon', () => {
  it('registers Hermes management channels and exposes no replacement renderer APIs', () => {
    const fixture = createFixture(true);
    expect([...fixture.handlers.keys()]).toEqual([
      'storage:get-custom-models',
      'hermes:get-status',
      'hermes:reload-models',
      'hermes:sync-live-models',
      'hermes:open-config-file',
      'hermes:get-providers',
      'hermes:save-provider-credentials',
      'hermes:save-custom-provider',
      'hermes:delete-custom-provider',
      'hermes:discover-models',
      'hermes:toggle-model',
      'hermes:update-model-thinking',
      'hermes:xai-oauth-status',
      'hermes:xai-oauth-start',
      'hermes:xai-oauth-poll',
      'hermes:xai-oauth-cancel',
      'hermes:xai-oauth-logout',
      'hermes:plan-oauth-status',
      'hermes:plan-oauth-start',
      'hermes:plan-oauth-poll',
      'hermes:plan-oauth-cancel',
      'hermes:plan-oauth-logout',
      'hermes:check-patch-update',
      'hermes:apply-patch-update',
    ]);
    expect(fixture.exposed).toEqual({});
  });

  it('loads and redacts Hermes models from hermes_models.yaml and .env without legacy custom_models.json', async () => {
    const fixture = createFixture(true);
    const dataDir = path.join(fixture.homePath, '.gemini', 'antigravity');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      path.join(dataDir, '.env'),
      'OPENAI_API_KEY=secret-hermes-key-1234\n',
      'utf8',
    );
    writeFileSync(
      path.join(dataDir, 'hermes_models.yaml'),
      [
        'providers:',
        '  openai:',
        '    enabled: true',
        '    models:',
        '      gpt-4o:',
        '        display_name: "GPT-4o (Hermes)"',
      ].join('\n'),
      'utf8',
    );

    const status = (await fixture.invoke('hermes:get-status')) as {
      success: boolean;
      yamlExists: boolean;
      envExists: boolean;
      models: Array<Record<string, unknown>>;
    };
    expect(status.success).toBe(true);
    expect(status.yamlExists).toBe(true);
    expect(status.envExists).toBe(true);
    expect(status.models).toHaveLength(1);
    expect(status.models[0]).toMatchObject({
      displayName: 'GPT-4o (Hermes)',
      provider: 'openai-api',
      externalModelName: 'gpt-4o',
      hasApiKey: true,
      enabled: true,
    });
    expect(status.models[0].apiKey).toBeUndefined();
    expect(existsSync(path.join(dataDir, 'custom_models.json'))).toBe(false);

    const reloaded = (await fixture.invoke('hermes:reload-models')) as typeof status;
    expect(reloaded.models).toHaveLength(1);

    const list = (await fixture.invoke('storage:get-custom-models')) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0].apiKey).toBeUndefined();
    expect(list[0].hasApiKey).toBe(true);
  });

  it('opens existing hermes_models.yaml and .env files and reports missing ones cleanly', async () => {
    const fixture = createFixture(true);
    const missing = (await fixture.invoke('hermes:open-config-file', 'yaml')) as {
      success: boolean;
      error?: string;
    };
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('hermes_models.yaml');

    const dataDir = path.join(fixture.homePath, '.gemini', 'antigravity');
    mkdirSync(dataDir, { recursive: true });
    const envPath = path.join(dataDir, '.env');
    writeFileSync(envPath, 'OPENAI_API_KEY=\n', 'utf8');
    const opened = (await fixture.invoke('hermes:open-config-file', 'env')) as {
      success: boolean;
      path?: string;
    };
    expect(opened).toEqual({ success: true, path: envPath });
    expect(fixture.openPath).toHaveBeenCalledWith(envPath);
  });

  it('masks secrets in hermes:get-providers, applies Option A thinking expansion, and switches modes via IPC', async () => {
    const fixture = createFixture(true);
    const dataDir = path.join(fixture.homePath, '.gemini', 'antigravity');

    const saveCreds = (await fixture.invoke('hermes:save-provider-credentials', {
      scopeKey: 'xiaomi',
      apiKey: 'sk-xiaomi-secret-9876',
      baseUrl: 'https://api.xiaomimimo.com/v1',
    })) as {
      success: boolean;
      providers: Array<{ scopeKey: string; hasApiKey: boolean; maskedKey: string; apiKey?: string }>;
    };
    expect(saveCreds.success).toBe(true);

    const provRes = (await fixture.invoke('hermes:get-providers')) as {
      success: boolean;
      providers: Array<{ scopeKey: string; hasApiKey: boolean; maskedKey: string; apiKey?: string }>;
      status: { slotUsage: { used: number; capacity: number; remaining: number } };
    };
    expect(provRes.success).toBe(true);
    expect(provRes.status.slotUsage.capacity).toBe(NATIVE_MODEL_CAPACITY);
    const xiaomi = provRes.providers.find((p) => p.scopeKey === 'xiaomi')!;
    expect(xiaomi.hasApiKey).toBe(true);
    expect(xiaomi.maskedKey).toBe('sk-x...9876');
    expect(xiaomi.apiKey).toBeUndefined();
    expect(JSON.stringify(provRes)).not.toContain('sk-xiaomi-secret-9876');
    expect(readFileSync(path.join(dataDir, '.env'), 'utf8')).toContain('XIAOMI_API_KEY=sk-xiaomi-secret-9876');
    expect(readFileSync(path.join(dataDir, 'hermes_models.yaml'), 'utf8')).not.toContain('sk-xiaomi-secret-9876');

    // Toggle a thinking model -> Option A auto-expands to 4 native submenu variants + effortRoutes metadata
    const toggled = (await fixture.invoke('hermes:toggle-model', {
      scopeKey: 'xiaomi',
      modelId: 'mimo-v2.6-pro',
      enabled: true,
      supportsThinking: true,
    })) as {
      success: boolean;
      providers: Array<{
        scopeKey: string;
        selectedModels: Array<{ modelKey: string; effortRoutes?: Record<string, Record<string, unknown>> }>;
      }>;
      status: { models: Array<{ displayName: string; thinkingLevel?: number; reasoningEffort?: string }> };
    };
    expect(toggled.success).toBe(true);
    const xiaomiSelected = toggled.providers.find((p) => p.scopeKey === 'xiaomi')?.selectedModels[0];
    expect(xiaomiSelected?.effortRoutes?.xhigh).toMatchObject({
      effective: 'high',
      redirected: true,
      badgeText: '→ High',
      source: 'static',
    });
    expect(xiaomiSelected?.effortRoutes?.max).toMatchObject({
      effective: 'high',
      redirected: true,
      badgeText: '→ High',
      source: 'static',
    });
    expect(xiaomiSelected?.effortRoutes?.high).toMatchObject({
      effective: 'high',
      redirected: false,
    });
    expect(toggled.status.models).toHaveLength(4);
    expect(toggled.status.models.map((m) => [m.displayName, m.thinkingLevel])).toEqual([
      ['mimo-v2.6-pro (MiMo) (Low)', 1],
      ['mimo-v2.6-pro (MiMo) (Medium)', 2],
      ['mimo-v2.6-pro (MiMo) (High)', 3],
      ['mimo-v2.6-pro (MiMo) (XHigh)', 100],
    ]);

    // Rename without touching thinking levels, then reset back to default compact name
    const renamed = (await fixture.invoke('hermes:update-model-thinking', {
      scopeKey: 'xiaomi',
      modelKey: 'mimo-v2.6-pro',
      displayName: '我的 MiMo Pro',
    })) as typeof toggled;
    expect(renamed.status.models.map((m) => [m.displayName, m.thinkingLevel])).toEqual([
      ['我的 MiMo Pro (Low)', 1],
      ['我的 MiMo Pro (Medium)', 2],
      ['我的 MiMo Pro (High)', 3],
      ['我的 MiMo Pro (XHigh)', 100],
    ]);

    const resetName = (await fixture.invoke('hermes:update-model-thinking', {
      scopeKey: 'xiaomi',
      modelKey: 'mimo-v2.6-pro',
      displayName: '',
    })) as typeof toggled;
    expect(resetName.status.models.map((m) => m.displayName)).toEqual([
      'mimo-v2.6-pro (MiMo) (Low)',
      'mimo-v2.6-pro (MiMo) (Medium)',
      'mimo-v2.6-pro (MiMo) (High)',
      'mimo-v2.6-pro (MiMo) (XHigh)',
    ]);

    // Non-thinking model -> remains a single entry
    const toggledPlain = (await fixture.invoke('hermes:toggle-model', {
      scopeKey: 'xiaomi',
      modelId: 'legacy-plain-chat',
      enabled: true,
      supportsThinking: false,
    })) as typeof toggled;
    expect(toggledPlain.status.models).toHaveLength(5);

    // Switch thinking model to fixed -> single entry with fixed effort
    const fixedRes = (await fixture.invoke('hermes:update-model-thinking', {
      scopeKey: 'xiaomi',
      modelKey: 'mimo-v2.6-pro',
      thinkingMode: 'fixed',
      fixedEffort: 'medium',
    })) as typeof toggled;
    expect(fixedRes.status.models.filter((m) => m.displayName.includes('mimo-v2.6-pro'))).toEqual([
      expect.objectContaining({
        displayName: 'mimo-v2.6-pro (MiMo)',
        reasoningEffort: 'medium',
        thinkingLevel: 2,
      }),
    ]);

    // Switch thinking model to off -> supportsThinking: false
    const offRes = (await fixture.invoke('hermes:update-model-thinking', {
      scopeKey: 'xiaomi',
      modelKey: 'mimo-v2.6-pro',
      thinkingMode: 'off',
    })) as {
      status: { models: Array<{ displayName: string; supportsThinking?: boolean; reasoningEffort?: string }> };
    };
    const offEntry = offRes.status.models.find((m) => m.displayName.includes('mimo-v2.6-pro'))!;
    expect(offEntry.supportsThinking).toBe(false);
    expect(offEntry.reasoningEffort).toBeUndefined();

    // Custom provider create & delete
    const customSave = (await fixture.invoke('hermes:save-custom-provider', {
      name: 'relay-station',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay-123456',
      apiMode: 'chat_completions',
    })) as { success: boolean; providers: Array<{ scopeKey: string; isCustom: boolean; maskedKey: string }> };
    expect(customSave.success).toBe(true);
    const customRow = customSave.providers.find((p) => p.scopeKey === 'relay-station');
    expect(customRow).toMatchObject({ isCustom: true, maskedKey: 'sk-r...3456' });

    const customDel = (await fixture.invoke('hermes:delete-custom-provider', 'relay-station')) as typeof customSave;
    expect(customDel.providers.some((p) => p.scopeKey === 'relay-station')).toBe(false);
    expect(readFileSync(path.join(dataDir, '.env'), 'utf8')).not.toContain('sk-relay-123456');
  });
});
