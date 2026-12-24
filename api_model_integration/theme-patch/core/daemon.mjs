#!/usr/bin/env node
/**
 * antigravity-theme-patch · CDP Theme & Live Metrics Daemon (core/daemon.mjs)
 *
 * 架构特性：
 * 1. 动态 Node 分级：
 *    - Node >= 22.0：完整启用昼夜双模式独立主题（夏日暖橙 / 清透冰蓝 / ios27 等多预设，字体沿用官方原生）、输入框三态焦边、深度汉化、死锁自愈。
 *    - Node >= 22.13：动态 `await import('node:sqlite')` 解锁底部实时会话指标胶囊（O(1) 增量尾行解析）；低版本优雅降级绝不崩溃。
 * 2. 模块化与热重载：
 *    - 周期性检测 `user/config.json`、`user/custom.css`、`user/i18n.override.json`、`user/custom.js` 的 mtime，
 *      修改 `user/` 层后 2.5 秒内自动重新构建签名并热更新至所有打开的 Antigravity 窗口。
 * 3. 双通道同进程共生：
 *    - 默认 `channel: "auto"` 同时探测 Stable 与 Insiders 调试端口（亦可通过 `--channel stable|insiders` 锁定单通道）。
 * 4. 安全模式隔离：
 *    - 支持 `--safe-mode` 启动参数，一键绕过 `user/` 改装层，仅加载 `core/` 内核用于故障定界。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CORE_DIR = path.join(ROOT_DIR, 'core');
const USER_DIR = path.join(ROOT_DIR, 'user');

// ============================================================================
// 0. 动态探测 node:sqlite（Node >= 22.13 自动解锁，低版本优雅降级）
// ============================================================================
let DatabaseSync = null;
try {
  const sqliteMod = await import('node:sqlite').catch(() => null);
  if (sqliteMod && typeof sqliteMod.DatabaseSync === 'function') {
    DatabaseSync = sqliteMod.DatabaseSync;
  }
} catch {
  DatabaseSync = null;
}

// ============================================================================
// 1. CLI 参数解析（同时兼容 --flag value 与 --flag=value）与跨平台路径探测
// ============================================================================
const args = process.argv.slice(2);
const hasFlag = (f) => args.some((a) => a === f || a.startsWith(f + '='));
function getArg(flag, fallback = null) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(flag + '=')) return args[i].slice(flag.length + 1);
  }
  return fallback;
}

const SAFE_MODE = hasFlag('--safe-mode');
const RUN_ONCE = hasFlag('--once');
const CLI_CHANNEL = getArg('--channel', null);

function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readTextSafe(filePath, fallback = '') {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return fallback;
  }
}

function resolveChannelPaths(singleChannel = 'stable', userCfg = {}) {
  const home = os.homedir();
  const isInsiders = singleChannel === 'insiders';
  const appDirName = isInsiders ? 'Antigravity - Insiders' : 'Antigravity';
  const geminiSubDir = isInsiders ? '.gemini/antigravity-insiders' : '.gemini/antigravity';

  let defaultPortFile;
  if (process.platform === 'darwin') {
    defaultPortFile = path.join(home, 'Library', 'Application Support', appDirName, 'DevToolsActivePort');
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    defaultPortFile = path.join(appData, appDirName, 'DevToolsActivePort');
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    defaultPortFile = path.join(xdgConfig, appDirName, 'DevToolsActivePort');
  }

  const defaultConvDir = path.join(home, geminiSubDir, 'conversations');
  const dotDir = path.join(home, isInsiders ? '.antigravity-insiders' : '.antigravity');
  const argvPath = path.join(dotDir, 'argv.json');
  let fallbackPort = isInsiders ? 9223 : 9222;
  try {
    if (fs.existsSync(argvPath)) {
      const stripped = fs
        .readFileSync(argvPath, 'utf8')
        .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      const m = stripped.match(/"remote-debugging-port"\s*:\s*(\d+)/);
      if (m && parseInt(m[1], 10) > 0) fallbackPort = parseInt(m[1], 10);
    }
  } catch {}

  const portFile = getArg('--port-file', userCfg.portFile || defaultPortFile);
  const channelInstalled =
    fs.existsSync(portFile) || fs.existsSync(path.dirname(defaultPortFile)) || fs.existsSync(dotDir);

  return {
    channel: singleChannel,
    portFile,
    fallbackPort: Number(userCfg.fallbackPort) > 0 ? Number(userCfg.fallbackPort) : fallbackPort,
    channelInstalled,
    conversationsDir: getArg('--conversations-dir', userCfg.conversationsDir || defaultConvDir)
  };
}

function resolveActiveChannelEndpoints(channelMode = 'auto', userCfg = {}) {
  const explicitPortFile = getArg('--port-file', userCfg.portFile || '');
  if (explicitPortFile) {
    const ch = channelMode === 'insiders' ? 'insiders' : 'stable';
    return [resolveChannelPaths(ch, userCfg)];
  }
  if (channelMode === 'stable') {
    return [resolveChannelPaths('stable', userCfg)];
  }
  if (channelMode === 'insiders') {
    return [resolveChannelPaths('insiders', userCfg)];
  }
  // 'auto' 或 'both'：同时轮询 Stable 与 Insiders 两个通道，互不抢占
  return [resolveChannelPaths('stable', userCfg), resolveChannelPaths('insiders', userCfg)];
}

// ============================================================================
// 2. 动态构建注入载荷（支持 core/ + user/ 实时合并与热更新签名）
// ============================================================================
const BASE_VERSION = '20261116-theme';
let cachedBundleSig = '';
let cachedInjectScript = '';
let cachedPatchVersion = '';
let activeConfig = {
  enabled: true,
  channel: 'auto',
  preset: 'native',
  darkPreset: 'native',
  glassOpacity: 0.56,
  iosTintColor: 'auto',
  iosTintStrength: 20,
  contextLimit: 512000,
  modules: {
    i18n: true,
    metrics: true,
    composerFocusBorder: true,
    deadlockHealer: true,
    zoomShortcuts: true,
    customCss: true,
    customJs: true
  },
  themeVars: {},
  allowedOrigins: ['http://127.0.0.1', 'https://127.0.0.1', 'http://localhost', 'https://localhost', 'vscode-file://'],
  endpoints: []
};

function syncWriteUserConfig(mutator) {
  try {
    const cfgPath = path.join(USER_DIR, 'config.json');
    if (!fs.existsSync(cfgPath)) return;
    const curCfg = readJsonSafe(cfgPath, {});
    if (mutator(curCfg) !== false) {
      fs.writeFileSync(cfgPath, JSON.stringify(curCfg, null, 2) + '\n', 'utf8');
    }
  } catch {}
}

function getFileMtimeSig(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : '0:0';
  } catch {
    return '0:0';
  }
}

function normalizeOverrideDict(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const source = rawObj.exact && typeof rawObj.exact === 'object' ? rawObj.exact : rawObj;
  const clean = {};
  for (const [k, v] of Object.entries(source)) {
    if (k.startsWith('_')) continue;
    if (typeof v === 'string') {
      clean[k] = v;
    }
  }
  return clean;
}

function rebuildBundleIfNeeded() {
  const coreFiles = [
    path.join(CORE_DIR, 'theme.css'),
    path.join(CORE_DIR, 'i18n.json'),
    path.join(CORE_DIR, 'runtime.js')
  ];
  const userFiles = SAFE_MODE
    ? []
    : [
        path.join(USER_DIR, 'config.json'),
        path.join(USER_DIR, 'custom.css'),
        path.join(USER_DIR, 'i18n.override.json'),
        path.join(USER_DIR, 'custom.js')
      ];

  const sig = [...coreFiles, ...userFiles].map(getFileMtimeSig).join('|') + `|safe:${SAFE_MODE}|cli:${CLI_CHANNEL || ''}`;
  if (sig === cachedBundleSig && cachedInjectScript) {
    return false;
  }

  const userCfg = SAFE_MODE ? {} : readJsonSafe(path.join(USER_DIR, 'config.json'), {});
  const enabled = SAFE_MODE ? true : userCfg.enabled !== false;
  const channel = CLI_CHANNEL || userCfg.channel || 'auto';
  const LEGACY_LIGHT_MAP = {
    'glass-light': 'warm-paper',
    'glass-silver': 'warm-paper',
    'high-contrast': 'warm-paper',
    '夏日暖橙': 'warm-paper',
    '暖橙': 'warm-paper',
    '清透冰蓝': 'ice-blue',
    '冰蓝': 'ice-blue',
    'spring-festival': 'spring-festival',
    '贺岁新春': 'spring-festival',
    '新春': 'spring-festival',
    '新春红': 'spring-festival',
    '中国红': 'spring-festival',
    spring: 'spring-festival',
    cny: 'spring-festival',
    'new-year': 'spring-festival',
    'ios-18': 'ios-27-mono',
    ios18: 'ios-27-mono',
    'ios-18-light': 'ios-27-mono',
    'ios-27': 'ios-27-mono',
    ios27: 'ios-27-mono',
    'ios-27-light': 'ios-27-mono',
    'ios27蓝': 'ios-27-mono',
    'ios-27-warm': 'ios-27-mono',
    'ios27-warm': 'ios-27-mono',
    'ios27橙': 'ios-27-mono',
    'ios27-mono': 'ios-27-mono',
    'ios27白': 'ios-27-mono',
    'ios27黑白': 'ios-27-mono'
  };
  const LEGACY_DARK_MAP = {
    'glass-dark-gray': 'dark-gray',
    '极夜炭灰': 'dark-gray',
    '炭灰': 'dark-gray',
    'glass-dark-blue': 'dark-blue',
    '暗夜深蓝': 'dark-blue',
    '深蓝': 'dark-blue',
    'dark-spring': 'dark-spring',
    'spring-festival': 'dark-spring',
    '贺岁新春': 'dark-spring',
    '宫灯墨金': 'dark-spring',
    '新春': 'dark-spring',
    '新春暗夜': 'dark-spring',
    spring: 'dark-spring',
    cny: 'dark-spring',
    'new-year': 'dark-spring',
    'ios-18': 'ios-27-mono',
    ios18: 'ios-27-mono',
    'ios-18-dark': 'ios-27-mono',
    'ios27灰': 'ios-27-mono',
    'ios-27': 'ios-27-mono',
    ios27: 'ios-27-mono',
    'ios-27-dark': 'ios-27-mono',
    'ios27蓝': 'ios-27-mono',
    'ios27-mono': 'ios-27-mono',
    'ios27黑': 'ios-27-mono',
    'ios27黑白': 'ios-27-mono'
  };
  const VALID_LIGHT_PRESETS = ['native', 'ios-27-mono', 'warm-paper', 'ice-blue', 'spring-festival'];
  const VALID_DARK_PRESETS = ['native', 'ios-27-mono', 'dark-gray', 'dark-blue', 'dark-spring'];
  const rawPreset = String(userCfg.preset || 'native').trim();
  const preset = VALID_LIGHT_PRESETS.includes(rawPreset)
    ? rawPreset
    : LEGACY_LIGHT_MAP[rawPreset] || LEGACY_LIGHT_MAP[rawPreset.toLowerCase()] || 'native';
  const rawDarkPreset = String(userCfg.darkPreset || 'native').trim();
  const darkPreset = VALID_DARK_PRESETS.includes(rawDarkPreset)
    ? rawDarkPreset
    : LEGACY_DARK_MAP[rawDarkPreset] || LEGACY_DARK_MAP[rawDarkPreset.toLowerCase()] || 'native';
  const rawGlassOpacity = Number(userCfg.glassOpacity);
  const glassOpacity = Number.isFinite(rawGlassOpacity)
    ? Math.min(0.92, Math.max(0.20, Math.round(rawGlassOpacity * 100) / 100))
    : 0.56;
  const hasExplicitTint = userCfg.iosTintColor !== undefined || userCfg.iosTintStrength !== undefined;
  let defaultTintColor = 'auto';
  let defaultTintStrength = 20;
  if (!hasExplicitTint) {
    if (rawPreset === 'ios-27-warm' || rawPreset === 'ios27橙') {
      defaultTintColor = '#D97757';
      defaultTintStrength = 65;
    } else if (rawPreset === 'ios-27' || rawDarkPreset === 'ios-27' || rawPreset === 'ios27蓝' || rawDarkPreset === 'ios27蓝') {
      defaultTintColor = '#007AFF';
      defaultTintStrength = 65;
    }
  }
  const rawTintColor = String(userCfg.iosTintColor || '').trim();
  const rawTintLower = rawTintColor.toLowerCase();
  const iosTintColor =
    rawTintLower === 'auto' || rawTintLower === 'mono'
      ? 'auto'
      : /^#[0-9a-f]{6}$/i.test(rawTintColor)
      ? rawTintColor.toUpperCase()
      : defaultTintColor;
  const rawTintStrength = Number(userCfg.iosTintStrength);
  const iosTintStrength = Number.isFinite(rawTintStrength)
    ? Math.min(100, Math.max(0, Math.round(rawTintStrength)))
    : defaultTintStrength;
  const contextLimit = Number(userCfg.contextLimit) > 0 ? Number(userCfg.contextLimit) : 512000;

  const rawModules = Object.assign({}, userCfg.features || {}, userCfg.modules || {});
  if (typeof rawModules.metricsCapsule === 'boolean' && typeof rawModules.metrics !== 'boolean') {
    rawModules.metrics = rawModules.metricsCapsule;
  }
  const modules = Object.assign(
    {
      i18n: true,
      metrics: true,
      composerFocusBorder: true,
      deadlockHealer: true,
      zoomShortcuts: true,
      customCss: true,
      customJs: true
    },
    rawModules
  );
  if (!DatabaseSync) {
    modules.metrics = false;
  }
  modules.metricsCapsule = modules.metrics;

  const themeVars = !SAFE_MODE && userCfg.themeVars && typeof userCfg.themeVars === 'object' ? userCfg.themeVars : {};
  const endpoints = resolveActiveChannelEndpoints(channel, userCfg);

  const normalizedSelectors = Object.assign({}, userCfg.selectors || {});
  if (
    normalizedSelectors.branchPillInBox &&
    !String(normalizedSelectors.branchPillInBox).includes('project-branch-picker')
  ) {
    delete normalizedSelectors.branchPillInBox;
  }
  if (normalizedSelectors.homeGreeting && !String(normalizedSelectors.homeGreeting).includes('home-splash-content')) {
    delete normalizedSelectors.homeGreeting;
  }
  if (
    typeof normalizedSelectors.excludeI18n === 'string' &&
    normalizedSelectors.excludeI18n.trim() &&
    !normalizedSelectors.excludeI18n.includes('.monaco-editor')
  ) {
    normalizedSelectors.excludeI18n +=
      ', .monaco-editor, .monaco-diff-editor, .xterm, [data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble, [class*="onyx-key"]';
  }

  const pricing = !SAFE_MODE && userCfg.pricing && typeof userCfg.pricing === 'object' ? userCfg.pricing : {};

  activeConfig = {
    enabled,
    channel,
    preset,
    darkPreset,
    glassOpacity,
    iosTintColor,
    iosTintStrength,
    contextLimit,
    modules,
    themeVars,
    pricing,
    selectors: normalizedSelectors,
    allowedOrigins: Array.isArray(userCfg.allowedOrigins)
      ? userCfg.allowedOrigins
      : ['http://127.0.0.1', 'https://127.0.0.1', 'http://localhost', 'https://localhost', 'vscode-file://'],
    endpoints
  };

  const baseCss = readTextSafe(path.join(CORE_DIR, 'theme.css'), '');
  const customCss = !SAFE_MODE && modules.customCss ? readTextSafe(path.join(USER_DIR, 'custom.css'), '') : '';

  const baseDict = readJsonSafe(path.join(CORE_DIR, 'i18n.json'), {});
  const rawOverrideDict = !SAFE_MODE ? readJsonSafe(path.join(USER_DIR, 'i18n.override.json'), {}) : {};
  const overrideDict = normalizeOverrideDict(rawOverrideDict);
  const mergedDict = Object.assign({}, baseDict, overrideDict);

  const customJs = !SAFE_MODE && modules.customJs ? readTextSafe(path.join(USER_DIR, 'custom.js'), '') : '';
  const runtimeTemplate = readTextSafe(path.join(CORE_DIR, 'runtime.js'), '');

  const hash = crypto
    .createHash('sha256')
    .update(String(enabled))
    .update(runtimeTemplate)
    .update(baseCss)
    .update(customCss)
    .update(JSON.stringify(mergedDict))
    .update(customJs)
    .update(
      JSON.stringify({
        preset,
        darkPreset,
        glassOpacity,
        iosTintColor,
        iosTintStrength,
        modules,
        themeVars,
        selectors: activeConfig.selectors
      })
    )
    .digest('hex')
    .slice(0, 8);

  const channelTag = channel === 'insiders' ? 'insiders' : 'stable';
  cachedPatchVersion = `${BASE_VERSION}-${channelTag}-${hash}`;

  const bootPayload = {
    version: cachedPatchVersion,
    platform: process.platform,
    enabled,
    preset,
    darkPreset,
    glassOpacity,
    iosTintColor,
    iosTintStrength,
    cssText: baseCss,
    customCss,
    themeVars,
    i18nDict: mergedDict,
    modules,
    selectors: activeConfig.selectors,
    config: {
      enabled,
      channel,
      preset,
      darkPreset,
      glassOpacity,
      iosTintColor,
      iosTintStrength,
      contextLimit,
      modules,
      themeVars
    },
    customJs
  };

  cachedInjectScript = runtimeTemplate.replace('})(__AG_BOOT_PAYLOAD__);', () => `})(${JSON.stringify(bootPayload)});`);
  cachedBundleSig = sig;
  return true;
}

rebuildBundleIfNeeded();

// ============================================================================
// 3. 单实例 PID 锁（防止重复启动守护进程，Windows 校验 node.exe 防止 PID 复用误杀）
// ============================================================================
function isConfirmedDaemonPid(pid) {
  if (!pid || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'win32') {
    try {
      const res = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 1500
      });
      const out = String(res.stdout || '').toLowerCase();
      if (!out.includes('node.exe')) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const pidKey = CLI_CHANNEL || 'default';
const PID_FILE = path.join(os.tmpdir(), `ag-theme-daemon-${pidKey}.pid`);
if (!RUN_ONCE) {
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (isConfirmedDaemonPid(oldPid)) {
        try {
          process.kill(oldPid, 'SIGTERM');
        } catch {}
      }
    }
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
    const cleanPid = () => {
      try {
        if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) {
          fs.unlinkSync(PID_FILE);
        }
      } catch {}
    };
    process.on('exit', cleanPid);
    process.on('SIGINT', () => {
      cleanPid();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      cleanPid();
      process.exit(0);
    });
  } catch {}
}

// ============================================================================
// 4. SQLite + Protobuf 实时会话指标解析器（读取 ~/.gemini/antigravity/conversations/<id>.db）
// ============================================================================
const metricsCache = new Map(); // dbPath -> { sig, payload }
const incrementalMetricsMap = new Map(); // dbPath -> { rowCount, maxIdx, userStepsCount, lastUserStepIdx, items, validItems, totalIn, totalCache, totalOut, totalThink, totalResp }
const MAX_METRICS_CACHE_SIZE = 30;

function setMetricsCache(dbPath, entry) {
  if (metricsCache.has(dbPath)) metricsCache.delete(dbPath);
  metricsCache.set(dbPath, entry);
  if (metricsCache.size > MAX_METRICS_CACHE_SIZE) {
    const oldestKey = metricsCache.keys().next().value;
    if (oldestKey) {
      metricsCache.delete(oldestKey);
      incrementalMetricsMap.delete(oldestKey);
    }
  }
}

function setIncrementalMetrics(dbPath, state) {
  if (incrementalMetricsMap.has(dbPath)) incrementalMetricsMap.delete(dbPath);
  incrementalMetricsMap.set(dbPath, state);
  if (incrementalMetricsMap.size > MAX_METRICS_CACHE_SIZE) {
    const oldestKey = incrementalMetricsMap.keys().next().value;
    if (oldestKey) incrementalMetricsMap.delete(oldestKey);
  }
}

function parseProto(buf) {
  let i = 0;
  const out = new Map();
  while (i < buf.length) {
    let tag = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn <= 0 || fn > 10000) break;
    if (wt === 0) {
      let val = 0;
      let s = 0;
      while (i < buf.length) {
        const b = buf[i++];
        val += (b & 0x7f) * Math.pow(2, s);
        if (!(b & 0x80)) break;
        s += 7;
      }
      out.set(fn, val);
    } else if (wt === 2) {
      let len = 0;
      let s = 0;
      while (i < buf.length) {
        const b = buf[i++];
        len |= (b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7;
      }
      if (len < 0 || i + len > buf.length) break;
      out.set(fn, buf.subarray(i, i + len));
      i += len;
    } else if (wt === 1) {
      if (i + 8 > buf.length) break;
      out.set(fn, buf.subarray(i, i + 8));
      i += 8;
    } else if (wt === 5) {
      if (i + 4 > buf.length) break;
      out.set(fn, buf.subarray(i, i + 4));
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

function fmtTok(n) {
  if (!n || n <= 0) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (n >= 10000) return Math.round(n / 1000) + 'k';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

function fmtNum(n) {
  return (n || 0).toLocaleString('en-US');
}

function getLocalDayKey(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function decodeProtoTimestampMs(buf) {
  if (!buf || typeof buf === 'number' || typeof buf.length !== 'number') return 0;
  const m = parseProto(buf);
  const sec = m.get(1) || 0;
  const nanos = m.get(2) || 0;
  if (sec > 1577836800 && sec < 4102444800) {
    return sec * 1000 + Math.floor(nanos / 1e6);
  }
  return 0;
}

function collectStepUuidTimestamps(db, targetMap = new Map(), fromStepIdx = 0) {
  let maxStepIdx = fromStepIdx - 1;
  const rows =
    fromStepIdx > 0
      ? db.prepare('SELECT idx, metadata FROM steps WHERE idx >= ? ORDER BY idx ASC').all(fromStepIdx)
      : db.prepare('SELECT idx, metadata FROM steps ORDER BY idx ASC').all();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.idx > maxStepIdx) maxStepIdx = r.idx;
    if (!r.metadata) continue;
    const sm = parseProto(r.metadata);
    const ts = sm.has(1) ? decodeProtoTimestampMs(sm.get(1)) : 0;
    if (ts > 0 && sm.has(12)) {
      const uuid = Buffer.from(sm.get(12)).toString('utf8').trim();
      if (uuid) {
        const prev = targetMap.get(uuid) || 0;
        if (ts > prev) targetMap.set(uuid, ts);
      }
    }
  }
  return { map: targetMap, maxStepIdx };
}

function addDailyAmount(daily, dayKey, cost, saved) {
  if (!dayKey) return;
  const c = cost || 0;
  const s = saved || 0;
  if (c <= 0 && s <= 0) return;
  let bucket = daily[dayKey];
  if (!bucket) {
    bucket = { cost: 0, saved: 0 };
    daily[dayKey] = bucket;
  }
  bucket.cost += c;
  bucket.saved += s;
}

function subDailyAmount(daily, dayKey, cost, saved) {
  if (!dayKey || !daily[dayKey]) return;
  const bucket = daily[dayKey];
  bucket.cost = Math.max(0, bucket.cost - (cost || 0));
  bucket.saved = Math.max(0, bucket.saved - (saved || 0));
  if (bucket.cost <= 1e-12 && bucket.saved <= 1e-12) {
    delete daily[dayKey];
  }
}

function pruneDailyMap(daily, keepDays = 35) {
  const out = {};
  if (!daily || typeof daily !== 'object') return out;
  const cutoffKey = getLocalDayKey(Date.now() - keepDays * 86400000);
  for (const [k, v] of Object.entries(daily)) {
    if (k < cutoffKey || !v || typeof v !== 'object') continue;
    const c = Number(v.cost) || 0;
    const s = Number(v.saved) || 0;
    if (c > 1e-12 || s > 1e-12) {
      out[k] = { cost: c, saved: s };
    }
  }
  return out;
}

function dailyMapEquals(a, b) {
  const ka = a ? Object.keys(a) : [];
  const kb = b ? Object.keys(b) : [];
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    const va = a[k];
    const vb = b[k];
    if (!vb || Math.abs((va.cost || 0) - (vb.cost || 0)) > 1e-12 || Math.abs((va.saved || 0) - (vb.saved || 0)) > 1e-12) {
      return false;
    }
  }
  return true;
}

function getDbSignature(cascadeId, conversationsDir) {
  try {
    const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.mtimeMs}:${wst.size}` : '0:0';
    let errFlag = '0';
    try {
      const dumpPath = path.join(os.homedir(), '.gemini', 'antigravity', 'last_custom_400_payload.json');
      const est = fs.statSync(dumpPath, { throwIfNoEntry: false });
      if (est && Date.now() - est.mtimeMs < 90000) errFlag = String(Math.floor(est.mtimeMs));
    } catch {}
    return `${st.mtimeMs}:${st.size}|${walSig}|e:${errFlag}`;
  } catch {
    return null;
  }
}

const GLOBAL_BILL_CACHE_VERSION = 2;
const globalDbSummaryCache = new Map();
let lastGlobalScanAt = 0;
let globalCacheLoaded = false;
let globalBillVersion = 0;
const GLOBAL_BILL_CACHE_FILE = path.join(USER_DIR, '.metrics-global-cache.json');

function ensureGlobalBillCacheLoaded() {
  if (globalCacheLoaded) return;
  globalCacheLoaded = true;
  try {
    const raw = readJsonSafe(GLOBAL_BILL_CACHE_FILE, null);
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object' && typeof v.sig === 'string') {
          globalDbSummaryCache.set(k, v);
        }
      }
    }
  } catch {}
}

function persistGlobalBillCache() {
  try {
    const obj = Object.fromEntries(globalDbSummaryCache.entries());
    fs.writeFileSync(GLOBAL_BILL_CACHE_FILE, JSON.stringify(obj), 'utf8');
  } catch {}
}

function computeGlobalBillingSummary(conversationsDir, currentCascadeId, currentTotalCost, currentTotalSaved, currentDaily = null) {
  ensureGlobalBillCacheLoaded();
  const now = Date.now();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();
  const todayKey = getLocalDayKey(now);
  let cacheDirty = false;

  if (currentCascadeId && /^[0-9a-f-]{36}$/i.test(currentCascadeId)) {
    const curFile = `${currentCascadeId}.db`;
    const curFullPath = path.join(conversationsDir, curFile);
    const curSt = fs.statSync(curFullPath, { throwIfNoEntry: false });
    const curWst = fs.statSync(`${curFullPath}-wal`, { throwIfNoEntry: false });
    const curLatestMtime = Math.max(curSt ? curSt.mtimeMs : 0, curWst ? curWst.mtimeMs : 0) || now;
    const curSig = curSt
      ? `${curSt.mtimeMs}:${curSt.size}|${curWst ? `${curWst.mtimeMs}:${curWst.size}` : '0:0'}`
      : '';
    if (curSig) {
      const prev = globalDbSummaryCache.get(curFile);
      const nextCost = currentTotalCost || 0;
      const nextSaved = currentTotalSaved || 0;
      const nextDaily = pruneDailyMap(currentDaily);
      if (
        !prev ||
        prev.v !== GLOBAL_BILL_CACHE_VERSION ||
        prev.sig !== curSig ||
        Math.abs((prev.cost || 0) - nextCost) > 1e-12 ||
        Math.abs((prev.saved || 0) - nextSaved) > 1e-12 ||
        !dailyMapEquals(prev.daily, nextDaily)
      ) {
        globalDbSummaryCache.set(curFile, {
          v: GLOBAL_BILL_CACHE_VERSION,
          sig: curSig,
          mtimeMs: curLatestMtime,
          cost: nextCost,
          saved: nextSaved,
          daily: nextDaily
        });
        cacheDirty = true;
      }
    }
  }

  if (now - lastGlobalScanAt > 5000 || globalDbSummaryCache.size <= 1) {
    lastGlobalScanAt = now;
    try {
      const files = fs.readdirSync(conversationsDir);
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (!f.endsWith('.db')) continue;
        const cid = f.slice(0, -3);
        if (!/^[0-9a-f-]{36}$/i.test(cid)) continue;
        if (cid === currentCascadeId) continue;

        const fullPath = path.join(conversationsDir, f);
        const st = fs.statSync(fullPath, { throwIfNoEntry: false });
        if (!st) continue;
        const wst = fs.statSync(`${fullPath}-wal`, { throwIfNoEntry: false });
        const latestMtime = wst && wst.mtimeMs > st.mtimeMs ? wst.mtimeMs : st.mtimeMs;
        const sig = `${st.mtimeMs}:${st.size}|${wst ? `${wst.mtimeMs}:${wst.size}` : '0:0'}`;

        const cached = globalDbSummaryCache.get(f);
        // 昨日及更早未改动的库不可能包含今日新产生的费用，保留其历史缓存即可，无需重新全表扫描
        if (cached && cached.sig === sig && (cached.v === GLOBAL_BILL_CACHE_VERSION || latestMtime < todayStartMs)) {
          continue;
        }

        const inc = incrementalMetricsMap.get(fullPath);
        if (inc && typeof inc.totalCost === 'number' && inc.daily) {
          globalDbSummaryCache.set(f, {
            v: GLOBAL_BILL_CACHE_VERSION,
            sig,
            mtimeMs: latestMtime,
            cost: inc.totalCost || 0,
            saved: inc.totalSaved || 0,
            daily: pruneDailyMap(inc.daily)
          });
          cacheDirty = true;
          continue;
        }

        let db;
        try {
          db = new DatabaseSync(fullPath, { readOnly: true, timeout: 80 });
          const { map: stepUuidTs } = collectStepUuidTimestamps(db);
          const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
          let c = 0;
          let s = 0;
          const daily = {};
          for (let j = 0; j < rows.length; j++) {
            const p = parseGenMetadataRow(rows[j], stepUuidTs);
            c += p.cost || 0;
            s += p.saved || 0;
            addDailyAmount(daily, p.dayKey, p.cost, p.saved);
          }
          globalDbSummaryCache.set(f, {
            v: GLOBAL_BILL_CACHE_VERSION,
            sig,
            mtimeMs: latestMtime,
            cost: c,
            saved: s,
            daily: pruneDailyMap(daily)
          });
          cacheDirty = true;
        } catch {
          // 跳过正在被锁或损坏的库
        } finally {
          try {
            db?.close();
          } catch {}
        }
      }
    } catch {}
  }

  if (cacheDirty) {
    globalBillVersion += 1;
    persistGlobalBillCache();
  }

  let todayCost = 0;
  let todaySaved = 0;
  let todayChats = 0;
  let allCost = 0;
  let allSaved = 0;
  let allChats = 0;

  for (const item of globalDbSummaryCache.values()) {
    if ((item.cost || 0) > 0 || (item.saved || 0) > 0) {
      allCost += item.cost || 0;
      allSaved += item.saved || 0;
      allChats += 1;
    }
    const todayBucket = item.daily && item.daily[todayKey];
    if (todayBucket && ((todayBucket.cost || 0) > 0 || (todayBucket.saved || 0) > 0)) {
      todayCost += todayBucket.cost || 0;
      todaySaved += todayBucket.saved || 0;
      todayChats += 1;
    }
  }

  return { todayKey, todayCost, todaySaved, todayChats, allCost, allSaved, allChats };
}

function getUpstreamHealthStatus(lastTtft, isZh = true) {
  try {
    const dumpPath = path.join(os.homedir(), '.gemini', 'antigravity', 'last_custom_400_payload.json');
    const st = fs.statSync(dumpPath, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs < 90000) {
      return {
        dotClass: 'ag-status-err',
        title: isZh
          ? '警告：检测到 90 秒内发生过自定义模型 400 请求错误（详见 last_custom_400_payload.json）'
          : 'Warning: Custom model HTTP 400 error detected within last 90s (see last_custom_400_payload.json)'
      };
    }
  } catch {}
  if (lastTtft >= 6) {
    return {
      dotClass: 'ag-status-warn',
      title: isZh ? `首字响应偏慢 (${lastTtft.toFixed(2)}s)` : `Slow TTFT (${lastTtft.toFixed(2)}s)`
    };
  }
  return {
    dotClass: 'ag-status-ok',
    title: isZh ? '上游通道响应正常' : 'Upstream healthy'
  };
}

const DEFAULT_MODEL_PRICING = {
  'gemini-4-neon': { in: 2.0, cache: 0.1, out: 10.0, window: 1048576 },
  'neon': { in: 2.0, cache: 0.1, out: 10.0, window: 1048576 },
  'gemini-4-argon': { in: 2.0, cache: 0.1, out: 10.0, window: 1048576 },
  'argon': { in: 2.0, cache: 0.1, out: 10.0, window: 1048576 },
  'gemini-4-carbon': { in: 1.25, cache: 0.1, out: 5.0, window: 1048576 },
  'carbon': { in: 1.25, cache: 0.1, out: 5.0, window: 1048576 },
  'gemini-4-hydrogen': { in: 1.25, cache: 0.1, out: 5.0, window: 1048576 },
  'hydrogen': { in: 1.25, cache: 0.1, out: 5.0, window: 1048576 },
  'gemini-3.8-flash': { in: 0.5, cache: 0.05, out: 3.0, window: 1048576 },
  'mimo-v2.6-pro': { in: 0.5, cache: 0.05, out: 2.0, window: 1048576 },
  'mimo-v2.6-flash': { in: 0.15, cache: 0.02, out: 0.6, window: 1048576 },
  'mimo': { in: 0.5, cache: 0.05, out: 2.0, window: 1048576 },
  'deepseek': { in: 0.27, cache: 0.07, out: 1.1, window: 131072 },
  'claude-opus-5': { in: 5.0, cache: 0.5, out: 25.0, window: 1000000 },
  'claude-sonnet-5': { in: 3.0, cache: 0.3, out: 15.0, window: 1000000 },
  'claude-opus': { in: 5.0, cache: 0.5, out: 25.0, window: 1000000 },
  'claude': { in: 3.0, cache: 0.3, out: 15.0, window: 200000 },
  'default': { in: 1.0, cache: 0.1, out: 5.0, window: 0 }
};

let customModelsCache = { sig: '', map: new Map() };

function stripYamlComment(line) {
  let inS = false;
  let inD = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inD) {
      if (inS && line[i + 1] === "'") { i++; continue; }
      inS = !inS;
    } else if (ch === '"' && !inS) {
      let esc = 0;
      for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) esc++;
      if (esc % 2 === 0) inD = !inD;
    } else if (ch === '#' && !inS && !inD && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).replace(/\\([nrt"\\])/g, (_, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c));
  }
  return s;
}

function splitYamlKv(text) {
  let inS = false;
  let inD = false;
  let dB = 0;
  let dK = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inD) inS = !inS;
    else if (ch === '"' && !inS) {
      let esc = 0;
      for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) esc++;
      if (esc % 2 === 0) inD = !inD;
    } else if (!inS && !inD) {
      if (ch === '{') dB++;
      else if (ch === '}') dB--;
      else if (ch === '[') dK++;
      else if (ch === ']') dK--;
      else if (ch === ':' && dB === 0 && dK === 0 && (text[i + 1] === undefined || text[i + 1] === ' ')) {
        return [unquoteYamlScalar(text.slice(0, i)), text.slice(i + 1).trim()];
      }
    }
  }
  return null;
}

function parseSimpleYamlModels(rawYaml) {
  const entries = [];
  const tokens = [];
  for (const rawLine of String(rawYaml || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')) {
    if (!rawLine.trim()) continue;
    const indent = rawLine.length - rawLine.replace(/^ +/, '').length;
    const cleaned = stripYamlComment(rawLine.slice(indent)).trim();
    if (!cleaned || cleaned === '---' || cleaned === '...') continue;
    tokens.push({ indent, text: cleaned });
  }
  let section = '';
  let provIndent = -1;
  let provWin = 0;
  let inModels = false;
  let modelsIndent = -1;
  let modelIndent = -1;
  let curModel = null;
  const flushModel = () => {
    if (curModel && curModel.key) entries.push(curModel);
    curModel = null;
  };
  const startProvider = (indent) => {
    flushModel();
    provIndent = indent;
    provWin = 0;
    inModels = false;
    modelsIndent = -1;
    modelIndent = -1;
  };
  for (const tok of tokens) {
    if (tok.indent === 0) {
      flushModel();
      const kv = splitYamlKv(tok.text);
      if (kv) {
        section = kv[0];
        provIndent = -1;
        provWin = 0;
        inModels = section === 'model';
        modelsIndent = section === 'model' ? 0 : -1;
        modelIndent = section === 'model' ? 0 : -1;
        if (section === 'model') curModel = { key: '', displayName: '', externalModelName: '', contextWindow: 0 };
      }
      continue;
    }
    if (section === 'model') {
      const kv = splitYamlKv(tok.text);
      if (kv && curModel) {
        const [k, v] = kv;
        const val = unquoteYamlScalar(v);
        if (k === 'default' || k === 'name' || k === 'model') curModel.key = curModel.key || val;
        if (k === 'model') curModel.externalModelName = val;
        if (k === 'display_name' || k === 'displayName') curModel.displayName = val;
        if ((k === 'context_length' || k === 'contextLength') && /^\d+$/.test(val)) curModel.contextWindow = Number(val);
      }
      continue;
    }
    if (section !== 'providers' && section !== 'custom_providers') continue;
    if (provIndent < 0 || tok.indent < provIndent || (tok.indent === provIndent && (section === 'providers' || tok.text.startsWith('-')))) {
      startProvider(tok.indent);
      if (section === 'providers') continue;
    }
    const isSeqItem = tok.text === '-' || tok.text.startsWith('- ');
    const body = isSeqItem ? tok.text.slice(1).trim() : tok.text;
    const kv = body ? splitYamlKv(body) : null;
    if (!kv) {
      if (inModels && isSeqItem && body) {
        flushModel();
        curModel = { key: unquoteYamlScalar(body), displayName: '', externalModelName: '', contextWindow: provWin };
      }
      continue;
    }
    const [k, v] = kv;
    const val = unquoteYamlScalar(v);
    if (inModels && tok.indent <= modelsIndent && k !== 'models') {
      flushModel();
      inModels = false;
      modelIndent = -1;
    }
    if (!inModels) {
      if ((k === 'context_length' || k === 'contextLength') && /^\d+$/.test(val)) provWin = Number(val);
      if (k === 'models') {
        if (v !== '{}' && v !== '[]') {
          inModels = true;
          modelsIndent = tok.indent;
          modelIndent = -1;
        }
      }
      continue;
    }
    if (isSeqItem || modelIndent < 0 || tok.indent === modelIndent) {
      if (k === 'id' || k === 'name' || k === 'model' || (!isSeqItem && (modelIndent < 0 || tok.indent === modelIndent))) {
        flushModel();
        modelIndent = tok.indent;
        const key = (k === 'id' || k === 'name' || k === 'model') && val ? val : k;
        curModel = { key, displayName: '', externalModelName: k === 'model' && val ? val : '', contextWindow: provWin };
      }
    } else if (curModel && tok.indent > modelIndent) {
      if (k === 'display_name' || k === 'displayName') curModel.displayName = val;
      else if (k === 'model' || k === 'external_model_name' || k === 'externalModelName') curModel.externalModelName = val;
      else if ((k === 'context_length' || k === 'contextLength') && /^\d+$/.test(val)) curModel.contextWindow = Number(val);
    }
  }
  flushModel();
  return entries;
}

function registerCustomModelEntry(map, item) {
  const key = String(item.key || item.name || '').trim();
  const ext = String(item.externalModelName || key).trim();
  const disp = String(item.displayName || '').trim();
  const win = Number(item.contextWindow) > 0 ? Number(item.contextWindow) : 0;
  const entry = { contextWindow: win, externalModelName: ext || key, name: key || ext };
  const addKey = (k) => {
    const clean = String(k || '').trim().toLowerCase();
    if (!clean) return;
    const prev = map.get(clean);
    if (!prev || (!prev.contextWindow && entry.contextWindow)) map.set(clean, entry);
  };
  for (const raw of [key, ext, disp]) {
    if (!raw) continue;
    addKey(raw);
    const stripped = raw.replace(/^models\//i, '').trim();
    addKey(stripped);
    if (stripped.includes('/')) addKey(stripped.split('/').pop());
  }
}

function getCustomModelsMap() {
  try {
    const dataDir = path.join(os.homedir(), '.gemini', 'antigravity');
    const yamlPath = fs.existsSync(path.join(dataDir, 'hermes_models.yaml'))
      ? path.join(dataDir, 'hermes_models.yaml')
      : path.join(dataDir, 'models.yaml');
    const cmPath = path.join(dataDir, 'custom_models.json');
    const sig = `${getFileMtimeSig(yamlPath)}|${getFileMtimeSig(cmPath)}`;
    if (sig === customModelsCache.sig) return customModelsCache.map;
    const map = new Map();
    if (fs.existsSync(yamlPath)) {
      try {
        const yamlRaw = fs.readFileSync(yamlPath, 'utf8');
        for (const item of parseSimpleYamlModels(yamlRaw)) registerCustomModelEntry(map, item);
      } catch {}
    }
    const raw = readJsonSafe(cmPath, {});
    if (Array.isArray(raw.models)) {
      for (const m of raw.models) {
        if (!m || typeof m !== 'object') continue;
        registerCustomModelEntry(map, {
          key: m.name,
          displayName: m.displayName,
          externalModelName: m.externalModelName,
          contextWindow: m.contextWindow
        });
      }
    }
    customModelsCache = { sig, map };
    return map;
  } catch {
    return customModelsCache.map;
  }
}

function resolveModelSpec(modelName) {
  const lower = String(modelName || '').trim().toLowerCase();
  const cmMap = getCustomModelsMap();
  const noEffort = lower.replace(/\s*\(\s*(?:low|medium|high|xhigh|extra(?:\s+high)?|max)(?:\s+thinking)?\s*\)\s*$/i, '').trim();
  const noTag = noEffort.replace(/\s*(?:\[[^\]]+\]|\([^()]+\))\s*$/i, '').trim();
  const cmEntry = cmMap.get(lower) || cmMap.get(noEffort) || cmMap.get(noTag) || null;
  const userPricing = (activeConfig.pricing && typeof activeConfig.pricing === 'object') ? activeConfig.pricing : {};
  const searchKey = cmEntry && cmEntry.externalModelName ? `${lower} ${noTag} ${cmEntry.externalModelName.toLowerCase()}` : `${lower} ${noTag}`;

  let matchedPrice = null;
  for (const [k, v] of Object.entries(userPricing)) {
    if (k !== 'default' && v && typeof v === 'object' && searchKey.includes(k.toLowerCase())) {
      matchedPrice = v;
      break;
    }
  }
  if (!matchedPrice) {
    for (const [k, v] of Object.entries(DEFAULT_MODEL_PRICING)) {
      if (k !== 'default' && searchKey.includes(k)) {
        matchedPrice = v;
        break;
      }
    }
  }
  const fallback = userPricing.default || DEFAULT_MODEL_PRICING.default;
  const base = matchedPrice || fallback;
  const win = (cmEntry && cmEntry.contextWindow > 0)
    ? cmEntry.contextWindow
    : (Number(base.window) > 0 ? Number(base.window) : 0);

  return {
    in: Number.isFinite(Number(base.in)) ? Number(base.in) : 1.0,
    cache: Number.isFinite(Number(base.cache)) ? Number(base.cache) : 0.1,
    out: Number.isFinite(Number(base.out)) ? Number(base.out) : 5.0,
    window: win
  };
}

function fmtCost(usd) {
  if (!usd || usd <= 0) return '$0.00';
  if (usd < 0.01) return '$' + usd.toFixed(4);
  if (usd < 1) return '$' + usd.toFixed(3);
  return '$' + usd.toFixed(2);
}

function fmtKInt(kVal) {
  return Math.round(kVal).toLocaleString('en-US') + 'k';
}

function fmtKDec(kVal) {
  const rounded = Math.round(kVal * 10) / 10;
  return (Number.isInteger(rounded) ? rounded.toLocaleString('en-US') : rounded.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })) + 'k';
}

function fmtKCompact(kVal) {
  if (kVal >= 10) return Math.round(kVal) + 'k';
  const rounded = Math.round(kVal * 10) / 10;
  return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)) + 'k';
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let lastKnownModelName = '默认模型';

function formatDisplayModelName(rawName, isZh = true) {
  const fallback = isZh ? '默认模型' : 'Default Model';
  let s = String(rawName || '').trim();
  if (!s) return fallback;
  s = s.replace(/\(\s*([^()]+?)\s*-\s*(?:xhigh|extra|high|medium|low|minimal|thinking)\s*\)/gi, '($1)');
  s = s.replace(/\s*\(\s*(?:xhigh|extra|high|medium|low|minimal|thinking)\s*\)\s*$/i, '');
  s = s.replace(/\s+(?:XHigh|Extra|High|Medium|Low|Thinking)\s*$/i, '');
  return s.trim() || fallback;
}

function buildTooltipHeaderHtml(healthDotClass, rawModelLabel, priceTitle, modelLabel, isZh = true) {
  const modeAria = isZh ? '切换浅色/深色模式' : 'Toggle light/dark mode';
  const lightTitle = isZh ? '浅色模式' : 'Light mode';
  const darkTitle = isZh ? '深色模式' : 'Dark mode';
  const nativeLbl = isZh ? '原生' : 'Native';
  const warmLbl = isZh ? '暖橙' : 'Warm';
  const iceLbl = isZh ? '冰蓝' : 'Ice';
  const grayLbl = isZh ? '炭灰' : 'Gray';
  const blueLbl = isZh ? '深蓝' : 'Blue';
  const langTitle = isZh ? '切换为原版英文界面 (English)' : '切换为简体中文界面 (Chinese)';
  const langText = isZh ? '中' : 'EN';
  const modeToggleHtml = `<span class="ag-tt-mode-switch" role="group" aria-label="${modeAria}"><button type="button" class="ag-tt-mode-btn" data-ag-set-theme-mode="light" title="${lightTitle}" aria-label="${lightTitle}"><svg viewBox="0 -960 960 960" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M565-395q35-35 35-85t-35-85t-85-35t-85,35t-35,85t35,85t85,35t85-35ZM352.54-352.54Q300-405.08 300-480t52.54-127.46T480-660t127.46,52.54T660-480T607.46-352.54T480-300T352.54-352.54ZM200-450H50v-60H200v60Zm710,0H760v-60H910v60ZM450-760V-910h60v150H450Zm0,710V-200h60V-50H450ZM262.92-656.92l-93.69-90.46l42.38-44.38l90.23,92.69l-38.92,42.15ZM748.38-168.23l-90.85-93.31l39.54-41.54l93.69,90.46l-42.38,44.38ZM656.92-697.08l90.46-93.69l44.38,42.38l-92.69,90.23l-42.15-38.92ZM168.23-211.62l93.31-90.85l40.77,39.54l-90.08,94.08l-44-42.77ZM480-480Z"/></svg></button><button type="button" class="ag-tt-mode-btn" data-ag-set-theme-mode="dark" title="${darkTitle}" aria-label="${darkTitle}"><svg viewBox="0 -960 960 960" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M481.15-140q-141.67,0-240.83-99.17T141.16-480q0-135.77 92.11-232.88T458.84-818.08q8.61,0 16.92,0.62t16.31,1.85Q461.46-787 443.31-746.46T425.15-660q0,98.33 68.83,167.17T661.15-424q46.54,0 86.77-18.15t68.46-48.77q1.23,8 1.85,16.31t0.62,16.92q-7.69,133.46-104.81,225.57T481.15-140Zm0-60q88,0 158-48.5t102-126.5q-20,5-40,8t-40,3q-123,0-209.5-86.5T365.15-660q0-20 3-40t8-40q-78,32-126.5,102t-48.5,158q0,116 82,198t198,82Zm-10-270Z"/></svg></button></span>`;
  const langToggleHtml = `<button type="button" class="ag-tt-lang-btn" data-ag-toggle-i18n="1" title="${langTitle}" aria-label="${langTitle}">${langText}</button>`;
  return `<div class="ag-tt-hdr"><span class="ag-tt-badge" title="${escapeHtml(rawModelLabel + ' · ' + priceTitle)}"><span class="ag-status-dot ${healthDotClass}"></span>${escapeHtml(modelLabel)}</span><span class="ag-tt-hdr-right"><span class="ag-tt-preset-group ag-preset-light-only"><button type="button" class="ag-tt-preset-btn" data-ag-set-preset="native">${nativeLbl}</button><button type="button" class="ag-tt-preset-btn" data-ag-set-preset="ios-27-mono">ios27</button><button type="button" class="ag-tt-preset-btn" data-ag-set-preset="warm-paper">${warmLbl}</button><button type="button" class="ag-tt-preset-btn" data-ag-set-preset="ice-blue">${iceLbl}</button></span><span class="ag-tt-preset-group ag-preset-dark-only"><button type="button" class="ag-tt-preset-btn" data-ag-set-dark-preset="native">${nativeLbl}</button><button type="button" class="ag-tt-preset-btn" data-ag-set-dark-preset="ios-27-mono">ios27</button><button type="button" class="ag-tt-preset-btn" data-ag-set-dark-preset="dark-gray">${grayLbl}</button><button type="button" class="ag-tt-preset-btn" data-ag-set-dark-preset="dark-blue">${blueLbl}</button></span>${modeToggleHtml}${langToggleHtml}</span></div>`;
}

function buildZeroMetricsPayload(cascadeId, conversationsDir, modelHint = '', sig = 'zero') {
  const isZh = activeConfig.modules?.i18n !== false;
  const contextLimitTokens = activeConfig.contextLimit || 512000;
  const kBase = contextLimitTokens % 1000 === 0 ? 1000 : (contextLimitTokens % 1024 === 0 && contextLimitTokens >= 65536 ? 1024 : 1000);
  const totalK = contextLimitTokens / kBase;
  const defaultModelName = isZh ? '默认模型' : 'Default Model';
  const rawModelLabel = String(modelHint || lastKnownModelName || defaultModelName).trim() || defaultModelName;
  const modelLabel = formatDisplayModelName(rawModelLabel, isZh);
  const priceSpec = resolveModelSpec(rawModelLabel);
  const priceTitle = isZh
    ? `估算单价($/1M): 输入 $${priceSpec.in} · 缓存 $${priceSpec.cache} · 输出 $${priceSpec.out}`
    : `Est. Price ($/1M): In $${priceSpec.in} · Cache $${priceSpec.cache} · Out $${priceSpec.out}`;
  const health = getUpstreamHealthStatus(0, isZh);
  const globalBill = computeGlobalBillingSummary(conversationsDir, '', 0, 0);

  const inlineHtml = [
    `<span class="ag-status-dot ${health.dotClass}" title="${escapeHtml(health.title)}"></span>`,
    `<span>0 tok/s</span>`,
    `<span class="ag-sep">·</span>`,
    `<span>${isZh ? '首字' : 'TTFT'} 0.0s</span>`,
    `<span class="ag-sep">·</span>`,
    `<span>${isZh ? '上下文' : 'Ctx'} 0k/${fmtKInt(totalK)} <span class="ag-ctx-ok">(0%)</span></span>`,
    `<span class="ag-sep">·</span>`,
    `<span class="ag-pill-cost">$0.00</span>`
  ].join('');

  const tooltipHtml = [
    buildTooltipHeaderHtml(health.dotClass, rawModelLabel, priceTitle, modelLabel, isZh),
    isZh
      ? `<div class="ag-tt-row" title="当前空白对话尚未发起请求"><span class="ag-tt-lbl">响应速率</span><span class="ag-tt-val">实时 0.0 tok/s · 平均 0.0 tok/s · 首字延迟 0.00s</span></div>`
      : `<div class="ag-tt-row" title="No requests sent in this conversation yet"><span class="ag-tt-lbl">Speed</span><span class="ag-tt-val">Live 0.0 tok/s · Avg 0.0 tok/s · TTFT 0.00s</span></div>`,
    isZh
      ? `<div class="ag-tt-row ag-tt-sec-row"><span class="ag-tt-lbl">压缩水位</span><span class="ag-tt-val">0k / ${fmtKInt(totalK)} (<span class="ag-ctx-ok">0%</span>) · 剩余容量 ${fmtKDec(totalK)}</span></div>`
      : `<div class="ag-tt-row ag-tt-sec-row"><span class="ag-tt-lbl">Context</span><span class="ag-tt-val">0k / ${fmtKInt(totalK)} (<span class="ag-ctx-ok">0%</span>) · Remaining ${fmtKDec(totalK)}</span></div>`,
    `<div class="ag-tt-bar"></div>`,
    isZh
      ? `<div class="ag-tt-row ag-tt-subrow"><span class="ag-tt-lbl">缓存构成</span><span class="ag-tt-val"><span class="ag-dot ag-dot-cache"></span>缓存命中 0k (0.0%) · <span class="ag-dot ag-ctx-ok"></span>新增输入 0k · 累计命中率 0.0%</span></div>`
      : `<div class="ag-tt-row ag-tt-subrow"><span class="ag-tt-lbl">Cache</span><span class="ag-tt-val"><span class="ag-dot ag-dot-cache"></span>Cached 0k (0.0%) · <span class="ag-dot ag-ctx-ok"></span>New input 0k · Session hit 0.0%</span></div>`,
    buildBillingTooltipRowHtml(0, 0, globalBill, isZh)
  ].join('');

  return {
    cascadeId,
    hasData: true,
    isZeroState: true,
    sig: `${sig}|zh:${isZh ? 1 : 0}|m:${rawModelLabel}|g:${globalBill.todayKey}:${globalBill.todayCost.toFixed(4)}:${globalBill.todaySaved.toFixed(4)}`,
    inlineHtml,
    tooltipHtml
  };
}

function buildBillingTooltipRowHtml(totalCost, totalSaved, globalBill, isZh = true) {
  if (isZh) {
    return `<div class="ag-tt-row ag-tt-sec-row"><span class="ag-tt-lbl">累计费用</span><span class="ag-tt-val">本对话 <strong class="ag-tt-bill-total">${fmtCost(totalCost)}</strong>（<span class="ag-tt-saved">已省 ${fmtCost(totalSaved)}</span>） · 今日 <strong class="ag-tt-bill-total">${fmtCost(globalBill.todayCost)}</strong>（<span class="ag-tt-saved">已省 ${fmtCost(globalBill.todaySaved)}</span>）</span></div>`;
  }
  return `<div class="ag-tt-row ag-tt-sec-row"><span class="ag-tt-lbl">Cost</span><span class="ag-tt-val">Chat <strong class="ag-tt-bill-total">${fmtCost(totalCost)}</strong> (<span class="ag-tt-saved">Saved ${fmtCost(totalSaved)}</span>) · Today <strong class="ag-tt-bill-total">${fmtCost(globalBill.todayCost)}</strong> (<span class="ag-tt-saved">Saved ${fmtCost(globalBill.todaySaved)}</span>)</span></div>`;
}

function parseGenMetadataRow(r, stepUuidTs = null) {
  const top = parseProto(r.data);
  const chat = top.has(1) ? parseProto(top.get(1)) : new Map();
  const usage = chat.has(4) ? parseProto(chat.get(4)) : new Map();
  const ttftMap = chat.has(11) ? parseProto(chat.get(11)) : new Map();
  const streamMap = chat.has(12) ? parseProto(chat.get(12)) : new Map();

  const modelName = chat.has(21) ? Buffer.from(chat.get(21)).toString('utf8').trim() : '';
  const inTok = usage.get(2) || 0;
  const outTok = usage.get(3) || 0;
  const cacheRead = usage.get(5) || 0;
  const thinkTok = usage.get(9) || 0;
  const respTok = usage.get(10) || 0;
  const ttft = (ttftMap.get(1) || 0) + (ttftMap.get(2) || 0) / 1e9;
  const stream = (streamMap.get(1) || 0) + (streamMap.get(2) || 0) / 1e9;

  const topUuid = top.has(4) ? Buffer.from(top.get(4)).toString('utf8').trim() : '';
  let tsMs = (topUuid && stepUuidTs && stepUuidTs.get(topUuid)) || 0;
  if (!tsMs && chat.has(9)) {
    const f9 = parseProto(chat.get(9));
    if (f9.has(4)) tsMs = decodeProtoTimestampMs(f9.get(4));
  }
  const dayKey = tsMs > 0 ? getLocalDayKey(tsMs) : '';

  const spec = resolveModelSpec(modelName);
  const cost = (inTok * spec.in + cacheRead * spec.cache + outTok * spec.out) / 1e6;
  const saved = (cacheRead * Math.max(0, spec.in - spec.cache)) / 1e6;

  return {
    idx: r.idx,
    topUuid,
    dayKey,
    modelName,
    modelWindow: spec.window,
    priceSpec: { in: spec.in, cache: spec.cache, out: spec.out },
    inTok,
    outTok,
    cacheRead,
    ctx: inTok + cacheRead,
    thinkTok,
    respTok,
    ttft,
    stream,
    totDur: ttft + stream,
    cost,
    saved
  };
}

function parseConversationMetrics(cascadeId, conversationsDir, modelHint = '') {
  if (!DatabaseSync) return null;
  if (!cascadeId) return null;
  const isZh = activeConfig.modules?.i18n !== false;
  if (cascadeId === '__home__' || !/^[0-9a-f-]{36}$/i.test(cascadeId)) {
    return buildZeroMetricsPayload(cascadeId, conversationsDir, modelHint, 'home');
  }
  const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
  const sig = getDbSignature(cascadeId, conversationsDir);
  if (!sig) return buildZeroMetricsPayload(cascadeId, conversationsDir, modelHint, 'nosig');

  const cached = metricsCache.get(dbPath);
  if (cached && cached.sig === sig && cached.isZh === isZh && !cached.payload?.isZeroState) {
    const globalBill = computeGlobalBillingSummary(
      conversationsDir,
      cascadeId,
      cached.totalCost,
      cached.totalSaved,
      cached.daily
    );
    const billSig = `${globalBill.todayKey}:${globalBill.todayCost.toFixed(4)}:${globalBill.todaySaved.toFixed(4)}`;
    if (cached.billSig === billSig) {
      return cached.payload;
    }
    const refreshedPayload = {
      ...cached.payload,
      tooltipHtml:
        cached.tooltipPrefixHtml +
        buildBillingTooltipRowHtml(cached.totalCost, cached.totalSaved, globalBill, isZh)
    };
    setMetricsCache(dbPath, { ...cached, billSig, payload: refreshedPayload });
    return refreshedPayload;
  }

  const contextLimitTokens = activeConfig.contextLimit || 512000;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const metaStat = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS maxIdx FROM gen_metadata').get();
    const rowCount = metaStat?.cnt ?? 0;
    const maxIdx = metaStat?.maxIdx ?? -1;
    if (rowCount === 0 || maxIdx < 0) {
      db.close();
      db = null;
      incrementalMetricsMap.delete(dbPath);
      return buildZeroMetricsPayload(cascadeId, conversationsDir, modelHint, sig);
    }

    // 利用 idx_steps_step_type 覆盖索引直接在 SQLite C 引擎内完成聚合计数，0 数组分配
    // 注意：gen_metadata.idx 与 steps.idx 属于两套独立递增坐标系，绝不可混用！
    const userStat = db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS lastIdx FROM steps WHERE step_type = 14')
      .get();
    const lastUserStepIdx = userStat?.lastIdx ?? -1;
    const userStepsCount = userStat?.cnt ?? 0;
    const turnStat = db
      .prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 15 AND idx > ?')
      .get(lastUserStepIdx);
    const rawTurnSteps = turnStat?.cnt ?? 0;

    let inc = incrementalMetricsMap.get(dbPath);
    if (
      inc &&
      (rowCount < inc.rowCount ||
        maxIdx < inc.maxIdx ||
        userStepsCount < inc.userStepsCount ||
        lastUserStepIdx < inc.lastUserStepIdx ||
        (lastUserStepIdx !== inc.lastUserStepIdx && userStepsCount <= inc.userStepsCount) ||
        !inc.stepUuidTs ||
        !inc.daily)
    ) {
      inc = null;
    }

    if (inc) {
      const stepRes = collectStepUuidTimestamps(db, inc.stepUuidTs, Math.max(0, (inc.maxStepIdx ?? 0) - 10));
      inc.maxStepIdx = Math.max(inc.maxStepIdx ?? -1, stepRes.maxStepIdx);

      // 若此前流式生成记录尚未来得及关联 steps.metadata.12，在此回填其所属日期
      for (let i = inc.items.length - 1; i >= 0 && i >= inc.items.length - 16; i--) {
        const it = inc.items[i];
        if (!it.dayKey && it.topUuid) {
          const tsMs = inc.stepUuidTs.get(it.topUuid) || 0;
          if (tsMs > 0) {
            it.dayKey = getLocalDayKey(tsMs);
            addDailyAmount(inc.daily, it.dayKey, it.cost, it.saved);
          }
        }
      }

      const startIdx = inc.maxIdx;
      const deltaRows = db.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx ASC').all(startIdx);
      while (inc.items.length > 0 && inc.items[inc.items.length - 1].idx >= startIdx) {
        const popped = inc.items.pop();
        inc.totalIn -= popped.inTok;
        inc.totalCache -= popped.cacheRead;
        inc.totalOut -= popped.outTok;
        inc.totalThink -= popped.thinkTok;
        inc.totalResp -= popped.respTok;
        inc.totalCost -= popped.cost || 0;
        inc.totalSaved -= popped.saved || 0;
        subDailyAmount(inc.daily, popped.dayKey, popped.cost, popped.saved);
      }
      while (inc.validItems.length > 0 && inc.validItems[inc.validItems.length - 1].idx >= startIdx) {
        inc.validItems.pop();
      }
      if (inc.items.length + deltaRows.length === rowCount) {
        for (let i = 0; i < deltaRows.length; i++) {
          const p = parseGenMetadataRow(deltaRows[i], inc.stepUuidTs);
          inc.items.push(p);
          inc.totalIn += p.inTok;
          inc.totalCache += p.cacheRead;
          inc.totalOut += p.outTok;
          inc.totalThink += p.thinkTok;
          inc.totalResp += p.respTok;
          inc.totalCost += p.cost || 0;
          inc.totalSaved += p.saved || 0;
          addDailyAmount(inc.daily, p.dayKey, p.cost, p.saved);
          if (p.ctx > 0 || p.outTok > 0) {
            inc.validItems.push(p);
          }
        }
        inc.rowCount = rowCount;
        inc.maxIdx = maxIdx;
        inc.userStepsCount = userStepsCount;
        inc.lastUserStepIdx = lastUserStepIdx;
      } else {
        inc = null;
      }
    }

    if (!inc) {
      const { map: stepUuidTs, maxStepIdx } = collectStepUuidTimestamps(db);
      const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      const items = [];
      const validItems = [];
      const daily = {};
      let totalIn = 0;
      let totalCache = 0;
      let totalOut = 0;
      let totalThink = 0;
      let totalResp = 0;
      let totalCost = 0;
      let totalSaved = 0;
      for (let i = 0; i < rows.length; i++) {
        const p = parseGenMetadataRow(rows[i], stepUuidTs);
        items.push(p);
        totalIn += p.inTok;
        totalCache += p.cacheRead;
        totalOut += p.outTok;
        totalThink += p.thinkTok;
        totalResp += p.respTok;
        totalCost += p.cost || 0;
        totalSaved += p.saved || 0;
        addDailyAmount(daily, p.dayKey, p.cost, p.saved);
        if (p.ctx > 0 || p.outTok > 0) {
          validItems.push(p);
        }
      }
      inc = {
        rowCount: rows.length,
        maxIdx: rows.length > 0 ? rows[rows.length - 1].idx : -1,
        maxStepIdx,
        userStepsCount,
        lastUserStepIdx,
        stepUuidTs,
        items,
        validItems,
        daily,
        totalIn,
        totalCache,
        totalOut,
        totalThink,
        totalResp,
        totalCost,
        totalSaved
      };
    }

    db.close();
    db = null;
    setIncrementalMetrics(dbPath, inc);

    const { validItems: valid, totalIn, totalCache, totalOut, totalThink, totalResp, totalCost, totalSaved, daily } = inc;
    if (valid.length === 0) {
      return buildZeroMetricsPayload(cascadeId, conversationsDir, modelHint, sig);
    }

    const last = valid[valid.length - 1];
    // 统计本轮（最后一条用户提问之后）的所有有效模型规划步，若当前无新增步则回退最后一步
    const rawTurnSlice = rawTurnSteps > 0 ? valid.slice(-rawTurnSteps) : [last];
    const turnSlice = rawTurnSlice.length > 0 ? rawTurnSlice : [last];
    let turnOut = 0;
    let turnEffDur = 0;
    for (let i = 0; i < turnSlice.length; i++) {
      const s = turnSlice[i];
      const sStream = s.stream || 0;
      const sStreamTps = sStream >= 0.25 ? s.outTok / sStream : 0;
      const sEffDur = sStreamTps > 0 && sStreamTps <= 600 ? sStream : (s.totDur || 0);
      if (sEffDur > 0) {
        turnOut += s.outTok;
        turnEffDur += sEffDur;
      }
    }
    const turnAvgTps = turnEffDur > 0 ? turnOut / turnEffDur : 0;

    // 固定以 Antigravity 客户端自身的 512k 自动压缩上限作为容量分母基准
    const effectiveLimit = contextLimitTokens;
    // 按窗口自身基数（1024 或 1000）统一折算，确保「已用 + 剩余 === 上限」且「缓存 + 新增 === 已用」
    const kBase = effectiveLimit % 1000 === 0 ? 1000 : (effectiveLimit % 1024 === 0 && effectiveLimit >= 65536 ? 1024 : 1000);
    const totalK = effectiveLimit / kBase;
    const totalK10 = Math.round(totalK * 10);
    const usedK10 = Math.round((last.ctx / kBase) * 10);
    const remainK10 = Math.max(0, totalK10 - usedK10);
    const usedK = usedK10 / 10;
    const remainK = remainK10 / 10;
    const cacheK10 = Math.min(usedK10, Math.round((last.cacheRead / kBase) * 10));
    const cacheK = cacheK10 / 10;
    const newK = Math.max(0, (usedK10 - cacheK10) / 10);

    const streamTps = last.stream >= 0.25 ? last.outTok / last.stream : 0;
    const e2eTps = last.totDur > 0 ? last.outTok / last.totDur : 0;
    const displayTps = streamTps > 0 && streamTps <= 600 ? streamTps : e2eTps;
    const ctxPct = Math.round((last.ctx / effectiveLimit) * 100);
    const ctxClass = ctxPct >= 88 ? 'ag-ctx-crit' : ctxPct >= 75 ? 'ag-ctx-warn' : 'ag-ctx-ok';
    const lastCacheRate = last.ctx > 0 ? ((last.cacheRead / last.ctx) * 100).toFixed(1) : '0.0';
    const sessionCacheRate = totalIn + totalCache > 0 ? ((totalCache / (totalIn + totalCache)) * 100).toFixed(1) : '0.0';
    const lastRawModelLabel = last.modelName || (isZh ? '默认模型' : 'Default Model');
    if (last.modelName) lastKnownModelName = last.modelName;
    const lastModelLabel = formatDisplayModelName(last.modelName, isZh);

    const rawBarPct = last.ctx > 0 ? Math.min(100, Math.max(2, (last.ctx / effectiveLimit) * 100)) : 0;
    let cacheSegPct = 0;
    let newSegPct = 0;
    if (rawBarPct > 0 && last.ctx > 0) {
      if (last.cacheRead > 0 && last.inTok > 0) {
        cacheSegPct = Math.max(1, (last.cacheRead / last.ctx) * rawBarPct);
        newSegPct = Math.max(1, rawBarPct - cacheSegPct);
        if (cacheSegPct + newSegPct > 100) {
          cacheSegPct = Math.min(99, cacheSegPct);
          newSegPct = Math.max(0, 100 - cacheSegPct);
        }
      } else if (last.cacheRead > 0) {
        cacheSegPct = rawBarPct;
      } else {
        newSegPct = rawBarPct;
      }
    }

    const priceSpec = last.priceSpec || resolveModelSpec(lastRawModelLabel);
    const priceTitle = isZh
      ? `估算单价($/1M): 输入 $${priceSpec.in} · 缓存 $${priceSpec.cache} · 输出 $${priceSpec.out}`
      : `Est. Price ($/1M): In $${priceSpec.in} · Cache $${priceSpec.cache} · Out $${priceSpec.out}`;
    const speedTitle = isZh
      ? `${streamTps > 0 && streamTps <= 600 ? `流式 ${streamTps.toFixed(1)} tok/s · ` : ''}端到端 ${e2eTps.toFixed(1)} tok/s · 流式耗时 ${last.stream.toFixed(2)}s · 单步输出 ${fmtNum(last.outTok)} tok`
      : `${streamTps > 0 && streamTps <= 600 ? `Stream ${streamTps.toFixed(1)} tok/s · ` : ''}E2E ${e2eTps.toFixed(1)} tok/s · Stream dur ${last.stream.toFixed(2)}s · Last out ${fmtNum(last.outTok)} tok`;

    const health = getUpstreamHealthStatus(last.ttft, isZh);
    const remainLabel = isZh
      ? ctxPct >= 88
        ? `<span class="ag-ctx-crit">即将触发压缩 · 剩余容量 ${fmtKDec(remainK)}</span>`
        : `剩余容量 ${fmtKDec(remainK)}`
      : ctxPct >= 88
      ? `<span class="ag-ctx-crit">Compaction soon · Remaining ${fmtKDec(remainK)}</span>`
      : `Remaining ${fmtKDec(remainK)}`;

    const globalBill = computeGlobalBillingSummary(conversationsDir, cascadeId, totalCost, totalSaved, daily);
    const billSig = `${globalBill.todayKey}:${globalBill.todayCost.toFixed(4)}:${globalBill.todaySaved.toFixed(4)}`;

    const inlineHtml = [
      `<span class="ag-status-dot ${health.dotClass}" title="${escapeHtml(health.title)}"></span>`,
      `<span>${Math.round(displayTps)} tok/s</span>`,
      `<span class="ag-sep">·</span>`,
      `<span>${isZh ? '首字' : 'TTFT'} ${last.ttft.toFixed(1)}s</span>`,
      `<span class="ag-sep">·</span>`,
      `<span>${isZh ? '上下文' : 'Ctx'} ${fmtKCompact(usedK)}/${fmtKInt(totalK)} <span class="${ctxClass}">(${ctxPct}%)</span></span>`,
      `<span class="ag-sep">·</span>`,
      `<span class="ag-pill-cost">${fmtCost(totalCost)}</span>`
    ].join('');

    const barSegments = [];
    if (cacheSegPct > 0) {
      barSegments.push(`<div class="ag-tt-bar-fill ag-bar-cache" style="width:${cacheSegPct.toFixed(2)}%"></div>`);
    }
    if (newSegPct > 0) {
      barSegments.push(`<div class="ag-tt-bar-fill ${ctxClass}" style="width:${newSegPct.toFixed(2)}%"></div>`);
    }

    const tooltipPrefixHtml = [
      buildTooltipHeaderHtml(health.dotClass, lastRawModelLabel, priceTitle, lastModelLabel, isZh),
      isZh
        ? `<div class="ag-tt-row" title="${escapeHtml(speedTitle)}"><span class="ag-tt-lbl">响应速率</span><span class="ag-tt-val">实时 ${displayTps.toFixed(1)} tok/s · 平均 ${turnAvgTps.toFixed(1)} tok/s · 首字延迟 ${last.ttft.toFixed(2)}s</span></div>`
        : `<div class="ag-tt-row" title="${escapeHtml(speedTitle)}"><span class="ag-tt-lbl">Speed</span><span class="ag-tt-val">Live ${displayTps.toFixed(1)} tok/s · Avg ${turnAvgTps.toFixed(1)} tok/s · TTFT ${last.ttft.toFixed(2)}s</span></div>`,
      isZh
        ? `<div class="ag-tt-row ag-tt-sec-row"><span class="ag-tt-lbl">压缩水位</span><span class="ag-tt-val">${fmtKDec(usedK)} / ${fmtKInt(totalK)} (<span class="${ctxClass}">${ctxPct}%</span>) · ${remainLabel}</span></div>`
        : `<div class="ag-tt-row ag-tt-sec-row"><span class="ag-tt-lbl">Context</span><span class="ag-tt-val">${fmtKDec(usedK)} / ${fmtKInt(totalK)} (<span class="${ctxClass}">${ctxPct}%</span>) · ${remainLabel}</span></div>`,
      `<div class="ag-tt-bar">${barSegments.join('')}</div>`,
      isZh
        ? `<div class="ag-tt-row ag-tt-subrow"><span class="ag-tt-lbl">缓存构成</span><span class="ag-tt-val"><span class="ag-dot ag-dot-cache"></span>缓存命中 ${fmtKDec(cacheK)} (${lastCacheRate}%) · <span class="ag-dot ${ctxClass}"></span>新增输入 ${fmtKDec(newK)} · 累计命中率 ${sessionCacheRate}%</span></div>`
        : `<div class="ag-tt-row ag-tt-subrow"><span class="ag-tt-lbl">Cache</span><span class="ag-tt-val"><span class="ag-dot ag-dot-cache"></span>Cached ${fmtKDec(cacheK)} (${lastCacheRate}%) · <span class="ag-dot ${ctxClass}"></span>New input ${fmtKDec(newK)} · Session hit ${sessionCacheRate}%</span></div>`
    ].join('');
    const tooltipHtml = tooltipPrefixHtml + buildBillingTooltipRowHtml(totalCost, totalSaved, globalBill, isZh);

    const payload = {
      cascadeId,
      hasData: true,
      sig,
      inlineHtml,
      tooltipHtml
    };
    setMetricsCache(dbPath, {
      sig,
      isZh,
      billSig,
      totalCost,
      totalSaved,
      daily: pruneDailyMap(daily),
      tooltipPrefixHtml,
      payload
    });
    return payload;
  } catch {
    // 若遇 SQLITE_BUSY 等瞬态锁竞争，标记 transientError 使得上层不锁死 lastPushedHash，下一轮自动重试
    return {
      cascadeId,
      transientError: true,
      cachedPayload: cached?.payload || null
    };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// ============================================================================
// 5. CDP 目标发现、WebSocket 会话挂载与热更新推送
// ============================================================================
const attachedTargets = new Map();

function readPort(portFile) {
  try {
    const raw = fs.readFileSync(portFile, 'utf8').trim();
    const lines = raw.split(/\r?\n/);
    const port = parseInt(lines[0], 10);
    return Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function fetchTargets(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/json/list', timeout: 450 },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve([]);
          }
        });
      }
    );
    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
  });
}

function isAllowedOrigin(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  return activeConfig.allowedOrigins.some((prefix) => urlStr.startsWith(prefix));
}

function attachTarget(target, endpoint) {
  const wsUrl = target.webSocketDebuggerUrl;
  if (!wsUrl) return Promise.resolve(false);

  return new Promise((resolveAttach) => {
    let settled = false;
    let ws = null;
    const finishAttach = (ok) => {
      if (!settled) {
        settled = true;
        resolveAttach(ok);
      }
    };
    const attachTimeout = setTimeout(() => {
      if (!settled) {
        attachedTargets.delete(target.id);
        try {
          if (ws) ws.close();
        } catch {}
      }
      finishAttach(false);
    }, 2500);

    try {
      ws = new WebSocket(wsUrl);
      let msgId = 1;
      let activeCascadeId = '';
      let lastPushedHash = '';
      let evalScriptId = null;
      const pendingCallbacks = new Map();

      const send = (method, params = {}) =>
        new Promise((resolve) => {
          if (ws.readyState !== WebSocket.OPEN) return resolve(null);
          const id = msgId++;
          const timer = setTimeout(() => {
            pendingCallbacks.delete(id);
            resolve(null);
          }, 2500);
          pendingCallbacks.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          ws.send(JSON.stringify({ id, method, params }));
        });

      const updateNewDocScript = async () => {
        if (evalScriptId) {
          await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: evalScriptId });
          evalScriptId = null;
        }
        if (activeConfig.enabled) {
          const addRes = await send('Page.addScriptToEvaluateOnNewDocument', { source: cachedInjectScript });
          if (addRes?.result?.identifier) {
            evalScriptId = addRes.result.identifier;
          }
        }
      };

      const inject = async () => {
        const res = await send('Runtime.evaluate', {
          expression: cachedInjectScript,
          returnByValue: true
        });
        if (res?.error) {
          console.error(`[Daemon] Injection error on ${target.id}:`, res.error.message || res.error);
          return false;
        } else if (res?.result?.exceptionDetails) {
          console.error(
            `[Daemon] Injection failed on ${target.id}: Script Exception:`,
            res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text
          );
          return false;
        } else {
          console.log(`[Daemon] Injected (${cachedPatchVersion}) into target ${target.id} [${endpoint.channel}]`);
          return true;
        }
      };

      let activeModelHint = '';

      const syncMetricsForSession = async (force = false) => {
        if (!DatabaseSync || !activeConfig.modules.metrics || !activeConfig.enabled) return;

        // 仅在尚未获知 activeCascadeId 或强制重同步时向前端发起 Runtime.evaluate，日常靠 __agRequestMetrics 绑定事件实时驱动
        if (!activeCascadeId || force) {
          const evalRes = await send('Runtime.evaluate', {
            expression: `(function(){
              let cid = window.__ag_watched_cascade_id || '';
              if (!cid) {
                const m = window.location.pathname.match(/\\/c\\/([0-9a-f-]{36})/i);
                if (m) cid = m[1];
                else {
                  const el = document.querySelector('[data-testid=conversation-row-sidebar][data-selected=true]');
                  cid = el ? (el.getAttribute('data-cascade-id') || '') : '';
                }
              }
              if (!cid && document.getElementById('antigravity.agentSidePanelInputBox')) cid = '__home__';
              const box = document.getElementById('antigravity.agentSidePanelInputBox');
              const btn = box ? (box.querySelector('[data-testid="model-selector-trigger"]') || box.querySelector('button[aria-haspopup]')) : null;
              const model = btn ? (btn.textContent || '').trim() : '';
              return cid + '|' + model;
            })()`,
            returnByValue: true
          });
          const detectedRaw = String(evalRes?.result?.result?.value || '');
          const sepIdx = detectedRaw.indexOf('|');
          const detectedCid = sepIdx >= 0 ? detectedRaw.slice(0, sepIdx).trim() : detectedRaw.trim();
          const detectedModel = sepIdx >= 0 ? detectedRaw.slice(sepIdx + 1).trim() : '';
          if (detectedCid && (/^[0-9a-f-]{36}$/i.test(detectedCid) || detectedCid === '__home__')) {
            activeCascadeId = detectedCid;
          }
          if (detectedModel) {
            activeModelHint = detectedModel;
          }
        }
        if (!activeCascadeId) return;

        // 先在 Node 本地通过 statSync 检查 .db/.db-wal 签名，未变化则 0 WebSocket 通信直接返回
        const isZhFlag = activeConfig.modules?.i18n !== false ? 1 : 0;
        const sig =
          activeCascadeId === '__home__'
            ? `home|m:${activeModelHint}`
            : getDbSignature(activeCascadeId, endpoint.conversationsDir) || `empty|m:${activeModelHint}`;
        const sessionKey = `${activeCascadeId}@${sig}|d:${getLocalDayKey()}|gv:${globalBillVersion}|zh:${isZhFlag}`;
        if (!force && sessionKey === lastPushedHash) return;

        const payload = parseConversationMetrics(activeCascadeId, endpoint.conversationsDir, activeModelHint);
        if (!payload || payload.transientError) {
          if (force && payload?.cachedPayload) {
            await send('Runtime.evaluate', {
              expression: `window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload.cachedPayload)})`,
              returnByValue: false
            });
          }
          return;
        }

        await send('Runtime.evaluate', {
          expression: `window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload)})`,
          returnByValue: false
        });
        lastPushedHash = `${activeCascadeId}@${sig}|d:${getLocalDayKey()}|gv:${globalBillVersion}|zh:${isZhFlag}`;
      };

      const checkAndInject = async () => {
        try {
          const checkRes = await send('Runtime.evaluate', {
            expression:
              'window.__ag_patch_version === ' +
              JSON.stringify(cachedPatchVersion) +
              ' && (' +
              JSON.stringify(!activeConfig.enabled) +
              ' || (window.__ag_body_ready === true && !!document.getElementById("ag-theme-base")))',
            returnByValue: true
          });
          if (checkRes?.result?.result?.value !== true) {
            await inject();
            await syncMetricsForSession(true);
          }
        } catch {}
      };

      let initialAttachDone = false;
      let navDebounceTimer = null;

      ws.addEventListener('open', async () => {
        try {
          console.log(`[Daemon] Attached target: ${target.id} (${target.title || 'Untitled'}) [${endpoint.channel}]`);
          await send('Page.enable');
          await send('Runtime.enable');
          await send('Runtime.addBinding', { name: '__agRequestMetrics' });
          await updateNewDocScript();
          const ok = await inject();
          await syncMetricsForSession(true);
          initialAttachDone = true;
          clearTimeout(attachTimeout);
          finishAttach(ok);
        } catch (err) {
          clearTimeout(attachTimeout);
          attachedTargets.delete(target.id);
          try {
            ws.close();
          } catch {}
          console.error(`[Daemon] Attach setup error on ${target.id}:`, err?.message || err);
          finishAttach(false);
        }
      });

      ws.addEventListener('message', (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          if (msg.id && pendingCallbacks.has(msg.id)) {
            const cb = pendingCallbacks.get(msg.id);
            pendingCallbacks.delete(msg.id);
            cb(msg);
            return;
          }
          if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestMetrics') {
            const rawPayload = String(msg.params.payload || '').trim();
            if (rawPayload.startsWith('i18n:')) {
              const nextI18n = rawPayload.slice('i18n:'.length).trim() === 'true';
              syncWriteUserConfig((curCfg) => {
                if (!curCfg.modules || typeof curCfg.modules !== 'object') {
                  curCfg.modules = {};
                }
                if (curCfg.modules.i18n === nextI18n) return false;
                curCfg.modules.i18n = nextI18n;
                return true;
              });
              if (activeConfig.modules && typeof activeConfig.modules === 'object') {
                activeConfig.modules.i18n = nextI18n;
              }
              if (!isSyncing) {
                setTimeout(() => {
                  sync().catch(() => {});
                }, 15);
              }
              return;
            }
            if (rawPayload.startsWith('preset:')) {
              const nextPreset = rawPayload.slice('preset:'.length).trim();
              const LIGHT_TO_DARK = {
                native: 'native',
                'warm-paper': 'dark-gray',
                'ice-blue': 'dark-blue',
                'ios-27-mono': 'ios-27-mono'
              };
              if (['native', 'ice-blue', 'warm-paper', 'ios-27-mono'].includes(nextPreset)) {
                const pairedDark = LIGHT_TO_DARK[nextPreset];
                syncWriteUserConfig((curCfg) => {
                  let changed = false;
                  if (curCfg.preset !== nextPreset) {
                    curCfg.preset = nextPreset;
                    changed = true;
                  }
                  if (pairedDark && curCfg.darkPreset !== pairedDark) {
                    curCfg.darkPreset = pairedDark;
                    changed = true;
                  }
                  return changed;
                });
              }
              return;
            }
            if (rawPayload.startsWith('darkPreset:')) {
              const nextDarkPreset = rawPayload.slice('darkPreset:'.length).trim();
              const DARK_TO_LIGHT = {
                native: 'native',
                'dark-gray': 'warm-paper',
                'dark-blue': 'ice-blue',
                'ios-27-mono': 'ios-27-mono'
              };
              if (['native', 'dark-gray', 'dark-blue', 'ios-27-mono'].includes(nextDarkPreset)) {
                const pairedLight = DARK_TO_LIGHT[nextDarkPreset];
                syncWriteUserConfig((curCfg) => {
                  let changed = false;
                  if (curCfg.darkPreset !== nextDarkPreset) {
                    curCfg.darkPreset = nextDarkPreset;
                    changed = true;
                  }
                  if (pairedLight && curCfg.preset !== pairedLight) {
                    curCfg.preset = pairedLight;
                    changed = true;
                  }
                  return changed;
                });
              }
              return;
            }
            if (rawPayload.startsWith('glassOpacity:')) {
              const rawVal = Number(rawPayload.slice('glassOpacity:'.length).trim());
              if (Number.isFinite(rawVal)) {
                const nextOpacity = Math.min(0.92, Math.max(0.20, Math.round(rawVal * 100) / 100));
                syncWriteUserConfig((curCfg) => {
                  if (curCfg.glassOpacity === nextOpacity) return false;
                  curCfg.glassOpacity = nextOpacity;
                  return true;
                });
              }
              return;
            }
            if (rawPayload.startsWith('iosTint:')) {
              const body = rawPayload.slice('iosTint:'.length);
              const sepIdx = body.indexOf('|');
              const rawCol = (sepIdx >= 0 ? body.slice(0, sepIdx) : body).trim();
              const rawStr = sepIdx >= 0 ? Number(body.slice(sepIdx + 1).trim()) : NaN;
              const rawColLower = rawCol.toLowerCase();
              const nextColor =
                rawColLower === 'auto' || rawColLower === 'mono'
                  ? 'auto'
                  : /^#[0-9a-f]{6}$/i.test(rawCol)
                  ? rawCol.toUpperCase()
                  : null;
              const nextStrength = Number.isFinite(rawStr) ? Math.min(100, Math.max(0, Math.round(rawStr))) : null;
              if (nextColor !== null || nextStrength !== null) {
                syncWriteUserConfig((curCfg) => {
                  let changed = false;
                  if (nextColor !== null && curCfg.iosTintColor !== nextColor) {
                    curCfg.iosTintColor = nextColor;
                    changed = true;
                  }
                  if (nextStrength !== null && curCfg.iosTintStrength !== nextStrength) {
                    curCfg.iosTintStrength = nextStrength;
                    changed = true;
                  }
                  return changed;
                });
              }
              return;
            }
            if (rawPayload.startsWith('session:')) {
              const body = rawPayload.slice('session:'.length);
              const sepIdx = body.indexOf('|');
              const cid = (sepIdx >= 0 ? body.slice(0, sepIdx) : body).trim();
              const model = sepIdx >= 0 ? body.slice(sepIdx + 1).trim() : '';
              if (cid && (/^[0-9a-f-]{36}$/i.test(cid) || cid === '__home__')) {
                activeCascadeId = cid;
                if (model) activeModelHint = model;
                lastPushedHash = '';
                syncMetricsForSession(false);
              }
              return;
            }
            if (/^[0-9a-f-]{36}$/i.test(rawPayload) || rawPayload === '__home__') {
              activeCascadeId = rawPayload;
              lastPushedHash = '';
              syncMetricsForSession(false);
            }
            return;
          }
          if (!initialAttachDone) return;
          if (
            msg.method === 'Page.frameNavigated' ||
            msg.method === 'Page.loadEventFired' ||
            msg.method === 'Page.domContentEventFired'
          ) {
            if (!msg.params?.frame || !msg.params.frame.parentId) {
              if (navDebounceTimer) clearTimeout(navDebounceTimer);
              navDebounceTimer = setTimeout(() => {
                navDebounceTimer = null;
                checkAndInject();
              }, 120);
            }
          }
        } catch {}
      });

      const closeHandler = () => {
        clearTimeout(attachTimeout);
        if (navDebounceTimer) {
          clearTimeout(navDebounceTimer);
          navDebounceTimer = null;
        }
        for (const [, cb] of pendingCallbacks) cb(null);
        pendingCallbacks.clear();
        attachedTargets.delete(target.id);
        finishAttach(false);
      };
      ws.addEventListener('close', closeHandler);
      ws.addEventListener('error', closeHandler);

      attachedTargets.set(target.id, {
        ws,
        send,
        updateNewDocScript,
        inject,
        checkAndInject,
        syncMetricsForSession,
        endpoint,
        missedTicks: 0,
        setActiveCascade: (cid) => {
          activeCascadeId = cid;
          lastPushedHash = '';
        }
      });
    } catch {
      clearTimeout(attachTimeout);
      finishAttach(false);
    }
  });
}

let isSyncing = false;
let syncTickCount = 0;
let lastZhPatchSig = '';
let isZhPatchRunning = false;
let cachedWorkingPython = undefined;
let zhPatchFailedSig = '';
let zhPatchFailCount = 0;

function resolveWorkingPython3() {
  if (cachedWorkingPython !== undefined) return cachedWorkingPython;
  const candidates = [
    '/opt/homebrew/bin/python3',
    '/Library/Frameworks/Python.framework/Versions/Current/bin/python3',
    '/usr/local/bin/python3',
    'python3'
  ];
  for (const bin of candidates) {
    if (bin.startsWith('/') && !fs.existsSync(bin)) continue;
    try {
      const res = spawnSync(bin, ['-c', 'import sys; sys.exit(0)'], {
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      if (res.status === 0) {
        cachedWorkingPython = bin;
        return bin;
      }
    } catch {}
  }
  cachedWorkingPython = null;
  return null;
}

function ensureZhTitlePatchIfPresent() {
  if (SAFE_MODE || process.platform !== 'darwin' || isZhPatchRunning) return;
  const scriptPath = path.join(os.homedir(), '.gemini/antigravity/scripts/antigravity-zh-title-patch.py');
  if (!fs.existsSync(scriptPath)) return;
  const disabledMarkerPath = path.join(os.homedir(), '.gemini/antigravity/scripts/backups/zh-title/DISABLED');
  const lsBins = [
    '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
    '/Applications/Antigravity - Insiders.app/Contents/Resources/bin/language_server'
  ];
  const computeZhSig = () => {
    const scriptSig = getFileMtimeSig(scriptPath);
    const disabledSig = getFileMtimeSig(disabledMarkerPath);
    const binSig = lsBins
      .map((p) => {
        const st = fs.statSync(p, { throwIfNoEntry: false });
        return st ? `${p}:${st.mtimeMs}:${st.size}` : '';
      })
      .join('|');
    return binSig ? `script:${scriptSig}|disabled:${disabledSig}|${binSig}` : '';
  };
  const sig = computeZhSig();
  if (!sig || sig === lastZhPatchSig) return;
  if (sig === zhPatchFailedSig && zhPatchFailCount >= 3) return;

  const pyBin = resolveWorkingPython3();
  if (!pyBin) {
    zhPatchFailedSig = sig;
    zhPatchFailCount = 3;
    console.error('[Daemon] No working python3 interpreter found (Xcode license or PATH issue); skipping zh-title auto-patch.');
    return;
  }

  isZhPatchRunning = true;
  const child = execFile(pyBin, [scriptPath, 'patch', '--auto'], { timeout: 25000 }, (err, stdout, stderr) => {
    isZhPatchRunning = false;
    if (err) {
      if (zhPatchFailedSig !== sig) {
        zhPatchFailedSig = sig;
        zhPatchFailCount = 1;
      } else {
        zhPatchFailCount += 1;
      }
      console.error(
        `[Daemon] zh-title auto-patch failed (${zhPatchFailCount}/3): ${err.message} ${String(stderr || '').trim()}`
      );
      return;
    }
    zhPatchFailedSig = '';
    zhPatchFailCount = 0;
    lastZhPatchSig = computeZhSig();
    if (stdout && stdout.includes('中文标题补丁注入成功')) {
      console.log('[Daemon] Auto-applied zh-title patch:', stdout.trim().split('\n')[0]);
    } else if (stdout && stdout.includes('DISABLED')) {
      console.log('[Daemon] zh-title auto-patch skipped (DISABLED marker present).');
    }
  });
  try {
    child.stdin?.end();
  } catch {}
}

const fallbackBackoffUntil = new Map();

async function sync() {
  if (isSyncing) return;
  isSyncing = true;
  syncTickCount = (syncTickCount + 1) % 6000;
  try {
    if (syncTickCount % 12 === 1) ensureZhTitlePatchIfPresent();
    const bundleChanged = rebuildBundleIfNeeded();
    const shouldHeartbeatCheck = bundleChanged || syncTickCount % 6 === 1;

    const activeTargetIds = new Set();
    const attachPromises = [];

    const probedPorts = new Set();
    const nowMs = Date.now();
    for (const endpoint of activeConfig.endpoints) {
      let port = readPort(endpoint.portFile);
      let targets = [];
      if (port && !probedPorts.has(port)) {
        probedPorts.add(port);
        targets = await fetchTargets(port);
      }
      if (
        targets.length === 0 &&
        endpoint.channelInstalled !== false &&
        endpoint.fallbackPort &&
        !probedPorts.has(endpoint.fallbackPort) &&
        (RUN_ONCE || nowMs >= (fallbackBackoffUntil.get(endpoint.fallbackPort) || 0))
      ) {
        probedPorts.add(endpoint.fallbackPort);
        targets = await fetchTargets(endpoint.fallbackPort);
        if (targets.length === 0) {
          fallbackBackoffUntil.set(endpoint.fallbackPort, nowMs + 10000);
        } else {
          fallbackBackoffUntil.delete(endpoint.fallbackPort);
        }
      }
      if (targets.length === 0) continue;

      const pages = targets.filter(
        (t) =>
          t.type === 'page' &&
          t.webSocketDebuggerUrl &&
          !String(t.url || '').startsWith('devtools://') &&
          isAllowedOrigin(t.url) &&
          !String(t.title || '').includes('Launchpad')
      );

      for (const page of pages) {
        activeTargetIds.add(page.id);
        if (!attachedTargets.has(page.id)) {
          attachPromises.push(attachTarget(page, endpoint));
        } else {
          const entry = attachedTargets.get(page.id);
          if (bundleChanged && entry.updateNewDocScript) {
            await entry.updateNewDocScript();
          }
          if (shouldHeartbeatCheck && entry.checkAndInject) await entry.checkAndInject();
          if (entry.syncMetricsForSession) await entry.syncMetricsForSession(bundleChanged);
        }
      }
    }

    if (attachPromises.length > 0) {
      await Promise.allSettled(attachPromises);
    }

    // 清理已关闭的目标连接（单次 /json/list 450ms 超时容忍 1 轮抖动，连续 2 轮缺失或非 OPEN 态再断开）
    for (const [id, entry] of attachedTargets.entries()) {
      if (activeTargetIds.has(id)) {
        entry.missedTicks = 0;
        continue;
      }
      entry.missedTicks = (entry.missedTicks || 0) + 1;
      if (entry.missedTicks >= 2 || entry.ws.readyState !== WebSocket.OPEN) {
        try {
          entry.ws.close();
        } catch {}
        attachedTargets.delete(id);
      }
    }
  } finally {
    isSyncing = false;
  }
}

console.log(
  `[Antigravity Daemon] Started (${cachedPatchVersion}) | channel=${activeConfig.channel} | sqlite=${!!DatabaseSync} | safeMode=${SAFE_MODE}`
);

await sync();
if (RUN_ONCE) {
  for (const [, entry] of attachedTargets.entries()) {
    try {
      entry.ws.close();
    } catch {}
  }
  process.exit(0);
} else {
  setInterval(() => {
    sync().catch((err) => console.error('[Daemon] Sync error:', err?.message || err));
  }, 2500);
}
