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
Object.defineProperty(exports, "__esModule", { value: true });
exports.MENDEL_POLLER_CLEANUP_SCRIPT = exports.MENDEL_POLLER_TRIGGER_SCRIPT = exports.ORCHESTRATOR_ROLE_PROBE_SCRIPT = exports.RENDERER_MODEL_REFRESH_SCRIPT = void 0;
exports.configureLiveModelRefresh = configureLiveModelRefresh;
exports.buildRendererRefreshScript = buildRendererRefreshScript;
exports.buildOrchestratorRoleProbeScript = buildOrchestratorRoleProbeScript;
exports.buildMendelPollerTriggerScript = buildMendelPollerTriggerScript;
exports.buildMendelPollerCleanupScript = buildMendelPollerCleanupScript;
exports.scheduleStartupOrchestratorRoleSync = scheduleStartupOrchestratorRoleSync;
exports.refreshLiveAntigravityModels = refreshLiveAntigravityModels;
exports.registerCustomModelHandlers = registerCustomModelHandlers;
/** Hermes-style model configuration IPC channels (status, credentials, discovery, thinking levels, open config). */
const electron = __importStar(require("electron"));
const electron_1 = require("electron");
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const modelIdentity_1 = require("./modelIdentity");
const configLoader_1 = require("./hermes/configLoader");
const configWriter_1 = require("./hermes/configWriter");
const modelDiscovery_1 = require("./hermes/modelDiscovery");
const providerRegistry_1 = require("./hermes/providerRegistry");
const modelUtils_1 = require("./proxy/modelUtils");
/**
 * Bounded retry schedule for the cold-start Orchestrator/Executor role sync.
 *
 * `MendelExperimentProvider` only fetches `GetMendelFlags` at boot (while the
 * language server may still be inside its 10 s `State refresh` window) and then
 * re-polls on a 300,000 ms (5 minute) `setInterval`. Until `enable-orchestrator-model-selection`
 * lands in the renderer's `stateProvider`, the model menu renders the raw, un-collapsed
 * `Orchestrator (Neon) / (Carbon) / (Argon)` rows and the native role pickers stay
 * empty. Whenever `probeOrchestratorRoleState` sees `gateOpen === false`, this ladder
 * invokes the captured 300,000 ms Mendel poller callback so the renderer re-fetches
 * `GetMendelFlags` over its native WebSocket as soon as `/v1internal:listExperiments` completes.
 */
const STARTUP_ROLE_SYNC_DELAYS_MS = [2000, 6000, 12000, 20000, 30000, 60000, 120000];
const LS_REFRESH_TIMEOUT_MS = 8000;
const UI_REFRESH_TIMEOUT_MS = 5000;
let liveRefreshRuntime = {};
let activeLiveRefresh = null;
let pendingLiveRefresh = false;
const pendingRefreshSenders = new Set();
function configureLiveModelRefresh(runtime) {
    liveRefreshRuntime = { ...liveRefreshRuntime, ...runtime };
}
function getRuntimeLsPort() {
    try {
        const port = liveRefreshRuntime.getLsPort?.();
        if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535)
            return port;
    }
    catch {
        /* ignore */
    }
    return 0;
}
function getRuntimeLsCsrfToken() {
    try {
        const token = liveRefreshRuntime.getLsCsrfToken?.();
        if (typeof token === 'string' && token.trim())
            return token.trim();
    }
    catch {
        /* ignore */
    }
    return '';
}
function getRuntimeLsProtocol() {
    try {
        const baseUrl = liveRefreshRuntime.getLsBaseUrl?.();
        if (typeof baseUrl === 'string' && baseUrl.startsWith('http://'))
            return 'http:';
    }
    catch {
        /* ignore */
    }
    return 'https:';
}
function markProxyFastRefresh() {
    try {
        if (typeof liveRefreshRuntime.markFastRefresh === 'function') {
            liveRefreshRuntime.markFastRefresh(10000);
            return;
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const proxyMod = require('./proxy');
        proxyMod.markLocalCatalogFastRefresh?.(10000);
    }
    catch {
        /* Optional when loaded in isolated unit-test VMs without ./proxy */
    }
}
function forceRefreshLanguageServerModels(port, csrfToken, protocol) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (result) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        let transport;
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            transport = require(protocol === 'http:' ? 'http' : 'https');
        }
        catch {
            done({ ok: false, reason: 'transport-unavailable' });
            return;
        }
        if (!transport || typeof transport.request !== 'function') {
            done({ ok: false, reason: 'transport-unavailable' });
            return;
        }
        const payload = JSON.stringify({ forceRefresh: true });
        let req;
        const timer = setTimeout(() => {
            try {
                req?.destroy();
            }
            catch {
                /* ignore */
            }
            done({ ok: false, reason: 'ls-refresh-timeout' });
        }, LS_REFRESH_TIMEOUT_MS);
        timer.unref?.();
        try {
            req = transport.request({
                hostname: '127.0.0.1',
                port,
                path: '/exa.language_server_pb.LanguageServerService/GetAvailableModels',
                method: 'POST',
                ...(protocol === 'https:' ? { rejectUnauthorized: false } : {}),
                agent: false,
                headers: {
                    'content-type': 'application/json',
                    'connect-protocol-version': '1',
                    ...(csrfToken ? { 'x-codeium-csrf-token': csrfToken } : {}),
                    'content-length': String(payload.length),
                },
            }, (res) => {
                const status = res.statusCode || 0;
                res.resume();
                if (status >= 200 && status < 300) {
                    done({ ok: true });
                }
                else {
                    done({ ok: false, reason: `ls-http-${status}` });
                }
            });
            req.on('error', (err) => done({ ok: false, reason: err instanceof Error ? err.message : String(err) }));
            req.end(payload);
        }
        catch (err) {
            done({ ok: false, reason: err instanceof Error ? err.message : String(err) });
        }
    });
}
const DEFAULT_RENDERER_ORCHESTRATOR_ROLES = {
    orchestrators: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'claude-opus-5-5'],
    executors: ['gemini-4-hydrogen', 'gemini-4-neon', 'claude-sonnet-5-5'],
};
function buildRendererRefreshScript(roleIds) {
    const serializedRoles = roleIds ? JSON.stringify(roleIds) : 'null';
    const defaultRoles = JSON.stringify(DEFAULT_RENDERER_ORCHESTRATOR_ROLES);
    return `(async function () {
  try {
    var rootEl = document.getElementById('root') || (document.body && document.body.firstElementChild) || document.body;
    if (!rootEl) return { ok: false, reason: 'no-root' };

    var customRoles = ${serializedRoles};
    var defaultNativeRoles = ${defaultRoles};

    var mergeRolesJson = function (rawStr) {
      var active = window.__agCustomOrchestratorRoles;
      if (!active || !Array.isArray(active.orchestrators) || !Array.isArray(active.executors)) {
        return rawStr;
      }
      var parsed = null;
      if (typeof rawStr === 'string' && rawStr.trim()) {
        try {
          var obj = JSON.parse(rawStr);
          if (obj && typeof obj === 'object' && Array.isArray(obj.orchestrators) && Array.isArray(obj.executors)) {
            parsed = obj;
          }
        } catch (_e) {}
      }
      var base = parsed || {
        orchestrators: defaultNativeRoles.orchestrators.slice(),
        executors: defaultNativeRoles.executors.slice(),
      };
      var mergeList = function (existing, additions) {
        var out = [];
        var seen = Object.create(null);
        for (var i = 0; i < existing.length; i++) {
          var id = existing[i];
          if (typeof id !== 'string' || !id) continue;
          if (id.indexOf('custom-') === 0) continue;
          if (!seen[id]) {
            seen[id] = true;
            out.push(id);
          }
        }
        for (var j = 0; j < additions.length; j++) {
          var cid = additions[j];
          if (typeof cid !== 'string' || !cid || seen[cid]) continue;
          seen[cid] = true;
          out.push(cid);
        }
        return out;
      };
      var nextObj = {};
      for (var k in base) {
        if (Object.prototype.hasOwnProperty.call(base, k)) nextObj[k] = base[k];
      }
      nextObj.orchestrators = mergeList(base.orchestrators, active.orchestrators);
      nextObj.executors = mergeList(base.executors, active.executors);
      return JSON.stringify(nextObj);
    };

    var isRoleProvider = function (val) {
      if (!val || typeof val !== 'object') return false;
      if (typeof val.getState !== 'function' || typeof val.onDidChange !== 'function') return false;
      if (val.__agRoleProviderPatched) return true;
      try {
        var st = val.getState();
        if (typeof st !== 'string' || st.indexOf('orchestrators') === -1) return false;
        var parsed = JSON.parse(st);
        return Boolean(parsed && typeof parsed === 'object' && Array.isArray(parsed.orchestrators) && Array.isArray(parsed.executors));
      } catch (_e) {
        return false;
      }
    };

    var findFiber = function (el) {
      if (!el) return null;
      var keys = Object.keys(el);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf('__reactContainer$') === 0) {
          var v = el[k];
          if (v && v.stateNode && v.stateNode.current) return v.stateNode.current;
          if (v && (v.child || v.memoizedProps !== undefined)) return v;
        }
        if (k.indexOf('__reactFiber$') === 0) {
          return el[k];
        }
      }
      return null;
    };

    var startFiber = findFiber(rootEl) || findFiber(document.body);
    if (!startFiber && document.body && document.body.children) {
      for (var c = 0; c < document.body.children.length && !startFiber; c++) {
        startFiber = findFiber(document.body.children[c]);
      }
    }
    if (!startFiber) return { ok: false, reason: 'no-react-fiber' };
    while (startFiber.return) startFiber = startFiber.return;

    var refreshModelsFn = null;
    var agentService = null;
    var reduxStore = null;
    var lsClient = null;
    var roleProviders = [];
    var seenProviders = typeof Set === 'function' ? new Set() : null;
    var stack = [startFiber];
    var visited = 0;
    var MAX_NODES = 30000;

    while (stack.length > 0 && visited < MAX_NODES) {
      var fiber = stack.pop();
      if (!fiber) continue;
      visited++;

      var props = fiber.memoizedProps;
      if (props && typeof props === 'object') {
        if (
          !refreshModelsFn &&
          typeof props.refreshModels === 'function' &&
          ('modelOptions' in props || 'userStatus' in props)
        ) {
          refreshModelsFn = props.refreshModels;
        }
        var val = props.value;
        if (val && typeof val === 'object') {
          if (!agentService && typeof val.getUserStatus === 'function') {
            agentService = val;
          }
          if (!lsClient && typeof val.getMendelFlags === 'function') {
            lsClient = val;
          }
          if (
            !reduxStore &&
            val.store &&
            typeof val.store.dispatch === 'function' &&
            typeof val.store.getState === 'function'
          ) {
            try {
              var st = val.store.getState();
              if (st && typeof st === 'object' && 'userStatus' in st) {
                reduxStore = val.store;
              }
            } catch (_e) {}
          }
        }
      }

      if (customRoles) {
        var hook = fiber.memoizedState;
        var hDepth = 0;
        while (hook && hDepth < 40) {
          var ms = hook.memoizedState;
          var candidate = Array.isArray(ms) ? ms[0] : ms;
          if (isRoleProvider(candidate)) {
            if (!seenProviders || !seenProviders.has(candidate)) {
              if (seenProviders) seenProviders.add(candidate);
              roleProviders.push(candidate);
            }
          }
          hook = hook.next;
          hDepth++;
        }
      }

      if (!customRoles && refreshModelsFn) break;
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }

    if (customRoles) {
      window.__agCustomOrchestratorRoles = customRoles;
      for (var pIdx = 0; pIdx < roleProviders.length; pIdx++) {
        (function (rp) {
          if (!rp.__agRoleProviderPatched) {
            var origGetState = rp.getState.bind(rp);
            var origOnDidChange = rp.onDidChange.bind(rp);
            var listeners = typeof Set === 'function' ? new Set() : null;
            rp.__agRoleProviderPatched = true;
            rp.__agOrigGetState = origGetState;
            rp.__agRoleListeners = listeners;
            rp.getState = function () {
              return mergeRolesJson(origGetState());
            };
            rp.onDidChange = function (listener) {
              var wrapped =
                typeof listener === 'function'
                  ? function (arg) {
                      return listener(typeof arg === 'string' ? mergeRolesJson(arg) : arg);
                    }
                  : listener;
              var disp = origOnDidChange(wrapped);
              if (listeners && typeof listener === 'function') listeners.add(listener);
              return {
                dispose: function () {
                  if (listeners && typeof listener === 'function') listeners.delete(listener);
                  if (disp && typeof disp.dispose === 'function') return disp.dispose();
                },
              };
            };
          }
          var nextJson = rp.getState();
          if (rp.__agRoleListeners && typeof rp.__agRoleListeners.forEach === 'function') {
            rp.__agRoleListeners.forEach(function (cb) {
              try {
                cb(nextJson);
              } catch (_e) {}
            });
          }
        })(roleProviders[pIdx]);
      }
      if (lsClient && !lsClient.__agMendelPatched && typeof lsClient.getMendelFlags === 'function') {
        var origGetMendel = lsClient.getMendelFlags.bind(lsClient);
        lsClient.__agMendelPatched = true;
        lsClient.getMendelFlags = async function () {
          var resp = await origGetMendel.apply(this, arguments);
          try {
            var exps = resp && resp.experimentConfig && resp.experimentConfig.experiments;
            if (Array.isArray(exps)) {
              var curActive = window.__agCustomOrchestratorRoles;
              var hasActiveRoles = Boolean(
                curActive &&
                  ((Array.isArray(curActive.orchestrators) && curActive.orchestrators.length > 0) ||
                    (Array.isArray(curActive.executors) && curActive.executors.length > 0)),
              );
              var found = null;
              var selectionFound = null;
              for (var eIdx = 0; eIdx < exps.length; eIdx++) {
                var expEntry = exps[eIdx];
                if (!expEntry) continue;
                if (expEntry.keyString === 'orchestrator-model-roles') {
                  found = expEntry;
                } else if (expEntry.keyString === 'enable-orchestrator-model-selection') {
                  selectionFound = expEntry;
                }
              }
              if (found && found.payload && found.payload.case === 'string') {
                found.disabled = false;
                found.payload = { case: 'string', value: mergeRolesJson(found.payload.value) };
              } else if (!found && hasActiveRoles) {
                exps.push({
                  keyString: 'orchestrator-model-roles',
                  disabled: false,
                  payload: { case: 'string', value: mergeRolesJson('') },
                });
              }
              if (hasActiveRoles) {
                if (selectionFound) {
                  selectionFound.disabled = false;
                  if (!selectionFound.payload || typeof selectionFound.payload !== 'object') {
                    selectionFound.payload = {};
                  }
                } else {
                  exps.push({
                    keyString: 'enable-orchestrator-model-selection',
                    disabled: false,
                    payload: {},
                  });
                }
              }
            }
          } catch (_e) {}
          return resp;
        };
      }
    }

    if (typeof refreshModelsFn === 'function') {
      await refreshModelsFn();
      return { ok: true, method: 'refreshModels' };
    }
    if (agentService && reduxStore) {
      var res = await agentService.getUserStatus();
      if (res && res.userStatus) {
        reduxStore.dispatch({ type: 'userStatus/setUserStatus', payload: res.userStatus });
        return { ok: true, method: 'agentService+redux' };
      }
      return { ok: false, reason: 'empty-user-status' };
    }
    return { ok: false, reason: 'no-refresh-hook' };
  } catch (err) {
    return { ok: false, reason: err && err.message ? String(err.message) : String(err) };
  }
})()`;
}
/**
 * Renderer-side probe that reports whether the native Orchestrator/Executor role
 * pickers are actually usable, plus whether the `enable-orchestrator-model-selection`
 * experiment gate is open in the live feature manager.
 *
 * `isVisible('orchestratorModel')` is the exact gate Antigravity uses to decide
 * whether to collapse the role pickers; when it is false the model menu falls back
 * to the raw, un-collapsed `Orchestrator (Neon) / (Carbon) / (Argon)` rows.
 */
function buildOrchestratorRoleProbeScript() {
    return `(async function () {
  try {
    var rootEl = document.getElementById('root') || (document.body && document.body.firstElementChild) || document.body;
    if (!rootEl) return { ok: false, reason: 'no-root' };

    var fiberKey = null;
    for (var k in rootEl) {
      if (k.indexOf('__reactContainer$') === 0 || k.indexOf('__reactFiber$') === 0) {
        fiberKey = k;
        break;
      }
    }
    if (!fiberKey) return { ok: false, reason: 'no-react-fiber' };

    var seen = new Set();
    var stack = [rootEl[fiberKey]];
    var featureManager = null;
    var modelSelector = null;
    var visited = 0;
    while (stack.length > 0 && visited < 30000) {
      var fiber = stack.pop();
      if (!fiber || seen.has(fiber)) continue;
      visited++;
      var props = fiber.memoizedProps;
      var val = props && props.value;
      if (val && typeof val === 'object') {
        if (!featureManager && typeof val.getGatingCustomFlags === 'function' && val.settings && typeof val.settings.isVisible === 'function') {
          featureManager = val;
        }
        if (!modelSelector && val.orchestratorPlanners && Array.isArray(val.orchestratorPlanners)) {
          modelSelector = val;
        }
      }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }

    var gateOpen = false;
    var gatingFlags = [];
    if (featureManager) {
      try {
        gateOpen = featureManager.settings.isVisible('orchestratorModel') === true;
        gatingFlags = featureManager.getGatingCustomFlags('orchestratorModel') || [];
      } catch (_e) {}
    }
    return {
      ok: true,
      gateOpen: gateOpen,
      gatingFlags: gatingFlags,
      plannerCount: modelSelector ? modelSelector.orchestratorPlanners.length : 0,
      executorCount: modelSelector ? modelSelector.orchestratorExecutors.length : 0,
      hasOrchestratorPick: modelSelector ? modelSelector.orchestratorPick !== undefined : false,
    };
  } catch (err) {
    return { ok: false, reason: err && err.message ? String(err.message) : String(err) };
  }
})()`;
}
exports.RENDERER_MODEL_REFRESH_SCRIPT = buildRendererRefreshScript();
exports.ORCHESTRATOR_ROLE_PROBE_SCRIPT = buildOrchestratorRoleProbeScript();
/**
 * Invoke any captured 300,000 ms Mendel poller callbacks in the Hub main world
 * so `MendelExperimentProvider` immediately re-fetches `GetMendelFlags`.
 */
function buildMendelPollerTriggerScript() {
    return `(async function () {
  try {
    var pollers = window.__agMendelPollers;
    if (!Array.isArray(pollers) || pollers.length === 0) {
      return { ok: true, triggered: 0 };
    }
    var snapshot = pollers.slice();
    var triggered = 0;
    for (var i = 0; i < snapshot.length; i++) {
      var entry = snapshot[i];
      if (entry && typeof entry.fn === 'function') {
        try {
          entry.fn();
          triggered++;
        } catch (_e) {}
      }
    }
    return { ok: true, triggered: triggered };
  } catch (err) {
    return { ok: false, reason: err && err.message ? String(err.message) : String(err) };
  }
})()`;
}
/**
 * Clean up the preload Mendel poller capture hooks and release captured references.
 */
function buildMendelPollerCleanupScript() {
    return `(async function () {
  try {
    if (typeof window.__agMendelPollerCleanup === 'function') {
      window.__agMendelPollerCleanup();
    } else if (Array.isArray(window.__agMendelPollers)) {
      window.__agMendelPollers.length = 0;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err && err.message ? String(err.message) : String(err) };
  }
})()`;
}
exports.MENDEL_POLLER_TRIGGER_SCRIPT = buildMendelPollerTriggerScript();
exports.MENDEL_POLLER_CLEANUP_SCRIPT = buildMendelPollerCleanupScript();
function isSameOriginHubWebContents(wc, lsPort) {
    try {
        if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()))
            return false;
        if (typeof wc.executeJavaScript !== 'function')
            return false;
        const type = typeof wc.getType === 'function' ? wc.getType() : '';
        if (type === 'webview' || type === 'devtools' || type === 'backgroundPage')
            return false;
        const rawUrl = typeof wc.getURL === 'function' ? wc.getURL() : '';
        if (!rawUrl)
            return false;
        const parsed = new URL(rawUrl);
        if (!['http:', 'https:'].includes(parsed.protocol))
            return false;
        if (!['127.0.0.1', 'localhost'].includes(parsed.hostname))
            return false;
        return Number(parsed.port) === lsPort;
    }
    catch {
        return false;
    }
}
function collectTargetHubWebContents(senders, lsPort) {
    const targets = new Map();
    const add = (wc) => {
        if (!wc)
            return;
        if (typeof wc.isDestroyed === 'function' && wc.isDestroyed())
            return;
        if (typeof wc.executeJavaScript !== 'function')
            return;
        const key = typeof wc.id === 'number' ? wc.id : wc;
        if (!targets.has(key))
            targets.set(key, wc);
    };
    for (const sender of senders)
        add(sender);
    try {
        const wcApi = electron
            .webContents;
        const all = typeof wcApi?.getAllWebContents === 'function' ? wcApi.getAllWebContents() : [];
        for (const wc of all) {
            if (isSameOriginHubWebContents(wc, lsPort))
                add(wc);
        }
    }
    catch {
        /* ignore */
    }
    return [...targets.values()];
}
function resolveCurrentOrchestratorRoleIds() {
    try {
        if (!electron_1.app || typeof electron_1.app.getPath !== 'function')
            return undefined;
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const catalogMod = require('./proxy/modelCatalog');
        if (typeof catalogMod.collectOptedInOrchestratorRoleIds !== 'function')
            return undefined;
        const withBuiltIns = typeof catalogMod.withBuiltInOrchestratorRoles === 'function'
            ? catalogMod.withBuiltInOrchestratorRoles
            : (roles) => roles;
        const dataDirectory = getDataDirectory();
        const snapshot = (0, configLoader_1.loadHermesModels)(dataDirectory);
        const hasOptIn = snapshot.models.some((model) => model.enabled !== false && Array.isArray(model.nativeRoles) && model.nativeRoles.length > 0);
        if (!hasOptIn)
            return withBuiltIns({ orchestrators: [], executors: [] });
        const identities = new Map((0, modelIdentity_1.allocateModelIdentities)(dataDirectory, snapshot.models).map((id) => [id.name, id]));
        return withBuiltIns(catalogMod.collectOptedInOrchestratorRoleIds(snapshot.models, identities));
    }
    catch {
        return undefined;
    }
}
async function runRendererRefreshOnTarget(wc, roleIds) {
    let timer;
    try {
        const script = roleIds ? buildRendererRefreshScript(roleIds) : exports.RENDERER_MODEL_REFRESH_SCRIPT;
        const res = await Promise.race([
            wc.executeJavaScript(script, false),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve({ ok: false, reason: 'ui-refresh-timeout' }), UI_REFRESH_TIMEOUT_MS);
                timer.unref?.();
            }),
        ]);
        return {
            ok: Boolean(res && res.ok),
            ...(res?.method ? { method: res.method } : {}),
            ...(res?.reason ? { reason: res.reason } : {}),
        };
    }
    catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
/** Read the live renderer state of the native Orchestrator/Executor role pickers. */
async function probeOrchestratorRoleState(wc) {
    let timer;
    try {
        const res = await Promise.race([
            wc.executeJavaScript(exports.ORCHESTRATOR_ROLE_PROBE_SCRIPT, false),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve({ ok: false, reason: 'probe-timeout' }), UI_REFRESH_TIMEOUT_MS);
                timer.unref?.();
            }),
        ]);
        return res && typeof res === 'object' ? res : { ok: false, reason: 'probe-invalid' };
    }
    catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
async function triggerMendelPollers(wc) {
    let timer;
    try {
        const res = await Promise.race([
            wc.executeJavaScript(exports.MENDEL_POLLER_TRIGGER_SCRIPT, false),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve({ ok: false, reason: 'mendel-trigger-timeout' }), UI_REFRESH_TIMEOUT_MS);
                timer.unref?.();
            }),
        ]);
        return res && typeof res === 'object' ? res : { ok: false, reason: 'mendel-trigger-invalid' };
    }
    catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
async function cleanupMendelPollers(wc) {
    let timer;
    try {
        await Promise.race([
            wc.executeJavaScript(exports.MENDEL_POLLER_CLEANUP_SCRIPT, false),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(), UI_REFRESH_TIMEOUT_MS);
                timer.unref?.();
            }),
        ]);
    }
    catch {
        /* ignore */
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
/**
 * On cold startup / window reload, proactively sync opted-in Orchestrator/Executor
 * custom role IDs into the Hub renderer once React mounts, so Settings and the model
 * menu display custom roles immediately even if `language_server` served a cached
 * Mendel snapshot before the first proxied `/v1internal:listExperiments` round-trip.
 */
function scheduleStartupOrchestratorRoleSync(wc) {
    const lsPort = getRuntimeLsPort();
    if (!lsPort || !isSameOriginHubWebContents(wc, lsPort))
        return;
    const roleIds = resolveCurrentOrchestratorRoleIds();
    if (!roleIds || (!roleIds.orchestrators.length && !roleIds.executors.length))
        return;
    let stopped = false;
    // Tracks how far the ladder has progressed, so each attempt lands on its
    // intended absolute offset even when a previous attempt took a while.
    let elapsedMs = 0;
    const runAttempt = async () => {
        if (stopped)
            return true;
        if (!isSameOriginHubWebContents(wc, getRuntimeLsPort())) {
            stopped = true;
            return true;
        }
        const latestRoles = resolveCurrentOrchestratorRoleIds();
        if (!latestRoles || (!latestRoles.orchestrators.length && !latestRoles.executors.length))
            return false;
        // Re-patch the role provider first so opted-in custom roles are present even
        // when the native gate is still closed.
        await runRendererRefreshOnTarget(wc, latestRoles);
        // Then report whether the native experiment gate has opened and the native
        // role pickers are populated. Only a fully green probe stops the ladder.
        const probe = await probeOrchestratorRoleState(wc);
        if (!probe.ok)
            return false;
        if (probe.gateOpen && (probe.plannerCount ?? 0) > 0) {
            stopped = true;
            await cleanupMendelPollers(wc);
            return true;
        }
        if (!probe.gateOpen) {
            await triggerMendelPollers(wc);
        }
        return false;
    };
    // The ladder uses absolute offsets from the moment the Hub finished loading, so a
    // slow attempt can never push the whole schedule past the language server's
    // 60 s `listExperiments` repoll.
    const schedule = (index) => {
        if (index >= STARTUP_ROLE_SYNC_DELAYS_MS.length) {
            if (isSameOriginHubWebContents(wc, getRuntimeLsPort())) {
                void cleanupMendelPollers(wc);
            }
            return;
        }
        const targetMs = STARTUP_ROLE_SYNC_DELAYS_MS[index];
        const waitMs = Math.max(0, targetMs - elapsedMs);
        const timer = setTimeout(() => {
            elapsedMs = targetMs;
            void runAttempt().then((done) => {
                if (done)
                    return;
                schedule(index + 1);
            });
        }, waitMs);
        timer.unref?.();
    };
    // First attempt runs as soon as the Hub finishes loading, then the bounded
    // ladder keeps retrying until the experiment gate opens.
    schedule(0);
}
async function performLiveModelRefresh(senders) {
    const lsPort = getRuntimeLsPort();
    if (!lsPort) {
        return {
            attempted: false,
            refreshed: false,
            lsRefreshed: false,
            uiRefreshed: false,
            reason: 'ls-port-unavailable',
        };
    }
    markProxyFastRefresh();
    const lsResult = await forceRefreshLanguageServerModels(lsPort, getRuntimeLsCsrfToken(), getRuntimeLsProtocol());
    if (!lsResult.ok) {
        return {
            attempted: true,
            refreshed: false,
            lsRefreshed: false,
            uiRefreshed: false,
            reason: lsResult.reason || 'ls-refresh-failed',
        };
    }
    const targets = collectTargetHubWebContents(senders, lsPort);
    if (!targets.length) {
        return {
            attempted: true,
            refreshed: false,
            lsRefreshed: true,
            uiRefreshed: false,
            reason: 'no-hub-webcontents',
        };
    }
    const roleIds = resolveCurrentOrchestratorRoleIds();
    const results = await Promise.all(targets.map((wc) => runRendererRefreshOnTarget(wc, roleIds)));
    const succeeded = results.find((r) => r.ok);
    if (succeeded) {
        return {
            attempted: true,
            refreshed: true,
            lsRefreshed: true,
            uiRefreshed: true,
            ...(succeeded.method ? { uiMethod: succeeded.method } : {}),
        };
    }
    return {
        attempted: true,
        refreshed: false,
        lsRefreshed: true,
        uiRefreshed: false,
        reason: results.find((r) => r.reason)?.reason || 'ui-refresh-failed',
    };
}
/**
 * Force-refresh Language Server's model catalog and push updated UserStatus into the
 * Antigravity Hub React/Redux store. Concurrent edits coalesce via single-flight + trailing rerun
 * so rapid checkbox toggling never races or drops the final state.
 */
async function refreshLiveAntigravityModels(sender) {
    if (sender)
        pendingRefreshSenders.add(sender);
    if (activeLiveRefresh) {
        pendingLiveRefresh = true;
        return activeLiveRefresh;
    }
    let lastResult = {
        attempted: false,
        refreshed: false,
        lsRefreshed: false,
        uiRefreshed: false,
    };
    const run = (async () => {
        try {
            do {
                pendingLiveRefresh = false;
                const batch = new Set(pendingRefreshSenders);
                pendingRefreshSenders.clear();
                lastResult = await performLiveModelRefresh(batch);
            } while (pendingLiveRefresh);
            return lastResult;
        }
        finally {
            if (activeLiveRefresh === run)
                activeLiveRefresh = null;
        }
    })();
    activeLiveRefresh = run;
    return run;
}
function getDataDirectory() {
    return path.join(electron_1.app.getPath('home'), '.gemini', 'antigravity');
}
function resolveEffortToThinkingLevel(effort) {
    switch (effort) {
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
function readSlotUsage(dataDirectory, activeVariants) {
    let used = 0;
    try {
        const filename = path.join(dataDirectory, 'custom_model_identities.json');
        if (fs.existsSync(filename)) {
            const parsed = JSON.parse(fs.readFileSync(filename, 'utf8'));
            const set = new Set();
            for (const idx of Object.values(parsed.assignments || {})) {
                if (Number.isInteger(idx))
                    set.add(idx);
            }
            for (const idx of parsed.reserved || []) {
                if (Number.isInteger(idx))
                    set.add(idx);
            }
            used = set.size;
        }
    }
    catch {
        used = activeVariants;
    }
    return {
        used,
        capacity: modelIdentity_1.NATIVE_MODEL_CAPACITY,
        remaining: Math.max(0, modelIdentity_1.NATIVE_MODEL_CAPACITY - used),
        activeVariants,
    };
}
function buildSnapshotPayload(dataDirectory) {
    const snapshot = (0, configLoader_1.loadHermesModels)(dataDirectory);
    let identities = new Map();
    let identitiesResolved = false;
    try {
        identities = new Map((0, modelIdentity_1.allocateModelIdentities)(dataDirectory, snapshot.models).map((id) => [id.name, id]));
        identitiesResolved = true;
    }
    catch {
        /* Non-fatal if identity lock is held; direct aliases still work. */
    }
    const fullModelMap = new Map(snapshot.models.map((item) => [item.name, item]));
    const enrichedModels = snapshot.redactedModels.map((m) => {
        const id = identities.get(m.name);
        const fullModel = fullModelMap.get(m.name);
        const caps = fullModel ? (0, modelUtils_1.nativeCatalogCapabilities)(fullModel) : undefined;
        const experiments = fullModel ? (0, modelUtils_1.nativeModelExperiments)(fullModel) : undefined;
        const thinkingLevel = m.nativeThinkingLevel ?? resolveEffortToThinkingLevel(m.reasoningEffort);
        return {
            ...m,
            enabled: true,
            ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
            ...(id ? { nativeCatalogId: id.catalogId } : {}),
            ...(id?.placeholderId ? { nativeModelId: id.placeholderId } : {}),
            ...(identitiesResolved && id ? { nativePickerAvailable: Boolean(id.placeholderId) } : {}),
            ...(caps ? { nativeContextWindow: caps.maxTokens, nativeMaxOutputTokens: caps.maxOutputTokens } : {}),
            ...(experiments ? { nativeModelExperiments: experiments } : {}),
        };
    });
    return {
        ...snapshot,
        enrichedModels,
        slotUsage: readSlotUsage(dataDirectory, enrichedModels.length),
    };
}
function buildStatusResponse(dataDirectory) {
    const payload = buildSnapshotPayload(dataDirectory);
    return {
        success: true,
        dataDirectory: payload.dataDirectory,
        yamlPath: payload.yamlPath,
        envPath: payload.envPath,
        yamlExists: payload.yamlExists,
        envExists: payload.envExists,
        models: payload.enrichedModels,
        warnings: payload.warnings,
        slotUsage: payload.slotUsage,
    };
}
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function registerCustomModelHandlers() {
    const dataDir = getDataDirectory();
    electron_1.ipcMain.handle('storage:get-custom-models', async () => {
        return buildSnapshotPayload(dataDir).enrichedModels;
    });
    electron_1.ipcMain.handle('hermes:get-status', async () => buildStatusResponse(dataDir));
    electron_1.ipcMain.handle('hermes:reload-models', async (event) => {
        const status = buildStatusResponse(dataDir);
        const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
        return { ...status, liveRefresh };
    });
    electron_1.ipcMain.handle('hermes:sync-live-models', async (event) => {
        const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
        return { success: liveRefresh.refreshed, liveRefresh };
    });
    electron_1.ipcMain.handle('hermes:open-config-file', async (_event, target) => {
        const kind = target === 'env' ? 'env' : 'yaml';
        const snapshot = (0, configLoader_1.loadHermesModels)(dataDir);
        const filePath = kind === 'env' ? snapshot.envPath : snapshot.yamlPath;
        if (!fs.existsSync(filePath)) {
            return { success: false, error: `配置文件不存在: ${filePath}` };
        }
        const desktopShell = electron_1.shell;
        if (typeof desktopShell.openPath === 'function') {
            const err = await desktopShell.openPath(filePath);
            if (err)
                return { success: false, error: err };
        }
        else {
            desktopShell.showItemInFolder(filePath);
        }
        return { success: true, path: filePath };
    });
    electron_1.ipcMain.handle('hermes:get-providers', async () => {
        try {
            const status = buildStatusResponse(dataDir);
            const providers = (0, configWriter_1.listProviderStates)(dataDir);
            return { success: true, providers, status };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:save-provider-credentials', async (event, rawInput) => {
        try {
            const input = asRecord(rawInput);
            const provider = (0, configWriter_1.saveProviderCredentials)(dataDir, input);
            const status = buildStatusResponse(dataDir);
            const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
            return {
                success: true,
                provider,
                providers: (0, configWriter_1.listProviderStates)(dataDir),
                status,
                liveRefresh,
            };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:save-custom-provider', async (event, rawInput) => {
        try {
            const input = asRecord(rawInput);
            const provider = (0, configWriter_1.saveCustomProvider)(dataDir, input);
            const status = buildStatusResponse(dataDir);
            const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
            return {
                success: true,
                provider,
                providers: (0, configWriter_1.listProviderStates)(dataDir),
                status,
                liveRefresh,
            };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:delete-custom-provider', async (event, rawScopeKey) => {
        try {
            const scopeKey = typeof rawScopeKey === 'string' ? rawScopeKey : String(asRecord(rawScopeKey).scopeKey || '');
            (0, configWriter_1.deleteCustomProvider)(dataDir, scopeKey);
            const status = buildStatusResponse(dataDir);
            const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
            return {
                success: true,
                providers: (0, configWriter_1.listProviderStates)(dataDir),
                status,
                liveRefresh,
            };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:discover-models', async (_event, rawInput) => {
        try {
            const input = asRecord(rawInput);
            const scopeKey = typeof input.scopeKey === 'string' ? input.scopeKey.trim() : '';
            const isCustom = input.isCustom === true;
            if (!scopeKey) {
                return { success: false, models: [], error: '缺少提供方标识 scopeKey。' };
            }
            const resolved = (0, configWriter_1.resolveProviderSecretForDiscovery)(dataDir, scopeKey, isCustom);
            const typedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
            const useTypedKey = Boolean(typedKey) && typedKey !== (0, configWriter_1.maskSecret)(resolved.apiKey) && !/^\*{4,}$/.test(typedKey);
            let apiKey = useTypedKey ? typedKey : resolved.apiKey;
            let baseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl.trim() : resolved.baseUrl;
            let mergedHeaders = resolved.headers ? { ...resolved.headers } : undefined;
            if (resolved.providerId === 'xai-oauth' && !useTypedKey) {
                try {
                    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
                    const xaiOAuth = require('./hermes/xaiOAuth');
                    const oauthCred = await xaiOAuth.resolveXaiOAuthAccessToken(dataDir);
                    apiKey = oauthCred.accessToken;
                    if (!baseUrl)
                        baseUrl = oauthCred.baseUrl;
                    mergedHeaders = { ...oauthCred.headers, ...(mergedHeaders || {}) };
                }
                catch (oauthErr) {
                    return {
                        success: false,
                        models: [],
                        error: oauthErr instanceof Error ? oauthErr.message : String(oauthErr),
                    };
                }
            }
            else if (!useTypedKey) {
                try {
                    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
                    const planOAuth = require('./hermes/planOAuth');
                    if (planOAuth.isPlanOAuthProviderId(resolved.providerId)) {
                        const oauthCred = await planOAuth.resolvePlanOAuthAccessToken(dataDir, resolved.providerId);
                        apiKey = oauthCred.accessToken;
                        if (!baseUrl)
                            baseUrl = oauthCred.baseUrl;
                        mergedHeaders = { ...oauthCred.headers, ...(mergedHeaders || {}) };
                    }
                }
                catch (oauthErr) {
                    return {
                        success: false,
                        models: [],
                        error: oauthErr instanceof Error ? oauthErr.message : String(oauthErr),
                    };
                }
            }
            const rawInputMode = typeof input.apiMode === 'string' && input.apiMode.trim() ? input.apiMode.trim() : '';
            const apiMode = (rawInputMode ? (0, providerRegistry_1.canonicalApiMode)(rawInputMode) : undefined) || resolved.apiMode;
            const discovery = await (0, modelDiscovery_1.discoverProviderModels)({
                dataDirectory: dataDir,
                scopeKey,
                providerId: resolved.providerId,
                baseUrl,
                apiKey,
                apiMode,
                headers: mergedHeaders,
                allowUnauthorized: typeof input.allowUnauthorized === 'boolean' ? input.allowUnauthorized : resolved.allowUnauthorized,
                forceRefresh: input.forceRefresh !== false,
            });
            return {
                ...discovery,
                providers: (0, configWriter_1.listProviderStates)(dataDir),
            };
        }
        catch (error) {
            return { success: false, models: [], error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:toggle-model', async (event, rawInput) => {
        try {
            const input = asRecord(rawInput);
            const provider = (0, configWriter_1.toggleProviderModel)(dataDir, input);
            const status = buildStatusResponse(dataDir);
            const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
            return {
                success: true,
                provider,
                providers: (0, configWriter_1.listProviderStates)(dataDir),
                status,
                liveRefresh,
            };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:update-model-thinking', async (event, rawInput) => {
        try {
            const input = asRecord(rawInput);
            const provider = (0, configWriter_1.updateModelConfig)(dataDir, input);
            const status = buildStatusResponse(dataDir);
            const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
            return {
                success: true,
                provider,
                providers: (0, configWriter_1.listProviderStates)(dataDir),
                status,
                liveRefresh,
            };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    // --- xAI Grok 会员 OAuth (SuperGrok / X Premium+) 登录通道 ---
    const loadXaiOAuthMod = () => {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            return require('./hermes/xaiOAuth');
        }
        catch {
            return undefined;
        }
    };
    electron_1.ipcMain.handle('hermes:xai-oauth-status', async () => {
        try {
            const mod = loadXaiOAuthMod();
            if (!mod)
                return { success: false, error: 'xAI 会员登录模块不可用。' };
            return { success: true, oauth: mod.getXaiOAuthPublicStatus(dataDir) };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:xai-oauth-start', async () => {
        try {
            const mod = loadXaiOAuthMod();
            if (!mod)
                return { success: false, error: 'xAI 会员登录模块不可用。' };
            const session = await mod.startXaiOAuthDeviceLogin(dataDir);
            if (session.verificationUriComplete && typeof electron_1.shell?.openExternal === 'function') {
                void Promise.resolve(electron_1.shell.openExternal(session.verificationUriComplete)).catch(() => {
                    /* 浏览器拉起失败时用户仍可从界面复制链接手动打开 */
                });
            }
            return { success: true, session };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:xai-oauth-poll', async (event, rawSessionId) => {
        try {
            const mod = loadXaiOAuthMod();
            if (!mod)
                return { success: false, error: 'xAI 会员登录模块不可用。' };
            const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
            if (!sessionId)
                return { success: false, error: '缺少登录会话 ID。' };
            const session = mod.getXaiOAuthDeviceLoginStatus(sessionId);
            if (!session)
                return { success: false, error: '登录会话不存在或已失效。' };
            if (session.status === 'success') {
                const status = buildStatusResponse(dataDir);
                const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
                return {
                    success: true,
                    session,
                    oauth: mod.getXaiOAuthPublicStatus(dataDir),
                    providers: (0, configWriter_1.listProviderStates)(dataDir),
                    status,
                    liveRefresh,
                };
            }
            return { success: true, session };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:xai-oauth-cancel', async (_event, rawSessionId) => {
        try {
            const mod = loadXaiOAuthMod();
            if (!mod)
                return { success: false, error: 'xAI 会员登录模块不可用。' };
            const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
            if (sessionId)
                mod.cancelXaiOAuthDeviceLogin(sessionId);
            return { success: true };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:xai-oauth-logout', async (event) => {
        try {
            const mod = loadXaiOAuthMod();
            if (!mod)
                return { success: false, error: 'xAI 会员登录模块不可用。' };
            mod.logoutXaiOAuth(dataDir);
            const status = buildStatusResponse(dataDir);
            const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
            return {
                success: true,
                oauth: mod.getXaiOAuthPublicStatus(dataDir),
                providers: (0, configWriter_1.listProviderStates)(dataDir),
                status,
                liveRefresh,
            };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    // --- 各大 AI Plan 官方 OAuth 通用登录通道 (Codex / MiniMax / Nous / OpenRouter PKCE / Qwen) ---
    const loadPlanOAuthMod = () => {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            return require('./hermes/planOAuth');
        }
        catch {
            return undefined;
        }
    };
    electron_1.ipcMain.handle('hermes:plan-oauth-status', async (_event, rawInput) => {
        try {
            const mod = loadPlanOAuthMod();
            if (!mod)
                return { success: false, error: 'Plan OAuth 模块不可用。' };
            const providerId = typeof rawInput === 'string' ? rawInput.trim() : String(asRecord(rawInput).providerId || '').trim();
            if (!providerId)
                return { success: false, error: '缺少提供方标识 providerId。' };
            return { success: true, oauth: mod.getPlanOAuthPublicStatus(dataDir, providerId) };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:plan-oauth-start', async (_event, rawInput) => {
        try {
            const mod = loadPlanOAuthMod();
            if (!mod)
                return { success: false, error: 'Plan OAuth 模块不可用。' };
            const providerId = typeof rawInput === 'string' ? rawInput.trim() : String(asRecord(rawInput).providerId || '').trim();
            if (!providerId)
                return { success: false, error: '缺少提供方标识 providerId。' };
            const session = await mod.startPlanOAuthLogin(dataDir, providerId);
            if (session.verificationUriComplete && typeof electron_1.shell?.openExternal === 'function') {
                void Promise.resolve(electron_1.shell.openExternal(session.verificationUriComplete)).catch(() => {
                    /* 浏览器拉起失败时用户仍可从界面复制链接手动打开 */
                });
            }
            return { success: true, session };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:plan-oauth-poll', async (event, rawInput) => {
        try {
            const mod = loadPlanOAuthMod();
            if (!mod)
                return { success: false, error: 'Plan OAuth 模块不可用。' };
            const sessionId = typeof rawInput === 'string' ? rawInput.trim() : String(asRecord(rawInput).sessionId || '').trim();
            if (!sessionId)
                return { success: false, error: '缺少登录会话 ID。' };
            const session = mod.getPlanOAuthSessionStatus(sessionId);
            if (!session)
                return { success: false, error: '登录会话不存在或已失效。' };
            if (session.status === 'success') {
                const status = buildStatusResponse(dataDir);
                const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
                return {
                    success: true,
                    session,
                    oauth: mod.getPlanOAuthPublicStatus(dataDir, session.providerId),
                    providers: (0, configWriter_1.listProviderStates)(dataDir),
                    status,
                    liveRefresh,
                };
            }
            return { success: true, session };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:plan-oauth-cancel', async (_event, rawInput) => {
        try {
            const mod = loadPlanOAuthMod();
            if (!mod)
                return { success: false, error: 'Plan OAuth 模块不可用。' };
            const sessionId = typeof rawInput === 'string' ? rawInput.trim() : String(asRecord(rawInput).sessionId || '').trim();
            if (sessionId)
                mod.cancelPlanOAuthSession(sessionId);
            return { success: true };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:plan-oauth-logout', async (event, rawInput) => {
        try {
            const mod = loadPlanOAuthMod();
            if (!mod)
                return { success: false, error: 'Plan OAuth 模块不可用。' };
            const providerId = typeof rawInput === 'string' ? rawInput.trim() : String(asRecord(rawInput).providerId || '').trim();
            if (!providerId)
                return { success: false, error: '缺少提供方标识 providerId。' };
            mod.logoutPlanOAuth(dataDir, providerId);
            const status = buildStatusResponse(dataDir);
            const liveRefresh = await refreshLiveAntigravityModels(event?.sender);
            return {
                success: true,
                oauth: mod.getPlanOAuthPublicStatus(dataDir, providerId),
                providers: (0, configWriter_1.listProviderStates)(dataDir),
                status,
                liveRefresh,
            };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    // --- 个人 GitHub 仓库补丁自动检查与一键更新通道 ---
    const loadPatchUpdateMod = () => {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            return require('./patchUpdate');
        }
        catch {
            return undefined;
        }
    };
    electron_1.ipcMain.handle('hermes:check-patch-update', async (_event, rawInput) => {
        try {
            const mod = loadPatchUpdateMod();
            if (!mod)
                return { ok: false, hasUpdate: false, error: '补丁更新模块不可用。' };
            const input = asRecord(rawInput);
            return await mod.checkPatchUpdate(dataDir, { force: input.force === true });
        }
        catch (error) {
            return { ok: false, hasUpdate: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    electron_1.ipcMain.handle('hermes:apply-patch-update', async (_event, rawInput) => {
        try {
            const mod = loadPatchUpdateMod();
            if (!mod)
                return { ok: false, error: '补丁更新模块不可用。' };
            const input = asRecord(rawInput);
            const releaseUrl = typeof input.releaseUrl === 'string' ? input.releaseUrl.trim() : undefined;
            if (input.openReleaseOnly === true && releaseUrl && typeof electron_1.shell?.openExternal === 'function') {
                await electron_1.shell.openExternal(releaseUrl);
                return { ok: true, openedReleaseUrl: true, releaseUrl };
            }
            const res = mod.triggerPatchSelfUpdate(dataDir, {
                force: input.force === true,
                ...(releaseUrl ? { releaseUrl } : {}),
            });
            if (!res.ok && res.releaseUrl && typeof electron_1.shell?.openExternal === 'function') {
                await electron_1.shell.openExternal(res.releaseUrl);
                return { ...res, ok: true, openedReleaseUrl: true };
            }
            return res;
        }
        catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
}
//# sourceMappingURL=customIpc.js.map