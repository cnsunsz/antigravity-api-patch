"use strict";
/**
 * 补丁 GitHub 自动检查更新与外部一键更新拉起模块。
 *
 * 仅同步个人仓库（默认 `cnsunsz/antigravity-api-patch`）的最新 GitHub Release，
 * 所有网络请求复用 `resolveOutboundAgent`，完整兼容 v2rayN 系统代理、PAC 与环境变量代理。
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
exports.CURRENT_PATCH_VERSION = exports.DEFAULT_PATCH_REPO = void 0;
exports.parsePatchTag = parsePatchTag;
exports.comparePatchTags = comparePatchTags;
exports.readPatchSourceMetadata = readPatchSourceMetadata;
exports.normalizePatchRepo = normalizePatchRepo;
exports.resolveUpdateScriptPath = resolveUpdateScriptPath;
exports.resetPatchUpdateCache = resetPatchUpdateCache;
exports.checkPatchUpdate = checkPatchUpdate;
exports.triggerPatchSelfUpdate = triggerPatchSelfUpdate;
exports.writePatchSourceMetadata = writePatchSourceMetadata;
exports.getDefaultPatchDataDir = getDefaultPatchDataDir;
const fs = __importStar(require("node:fs"));
const https = __importStar(require("node:https"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const node_child_process_1 = require("node:child_process");
const outboundProxy_1 = require("./proxy/outboundProxy");
exports.DEFAULT_PATCH_REPO = 'cnsunsz/antigravity-api-patch';
exports.CURRENT_PATCH_VERSION = 'v2.43.1.3';
const CHECK_CACHE_TTL_MS = 30 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10000;
const MAX_RELEASE_BODY_BYTES = 512 * 1024;
const PATCH_META_FILENAME = 'patch-update.json';
let cachedCheck = null;
/** 将版本 tag（如 `v2.43.1`、`v2.43.1.1`、`v2.43.0-v2rayn.1`）解析为可比较的结构。 */
function parsePatchTag(tag) {
    const cleaned = tag.trim().replace(/^v/i, '');
    const match = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
    if (!match)
        return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        revision: match[4] ? Number(match[4]) : 0,
        prerelease: match[5] ? match[5].split('.') : [],
    };
}
/**
 * 比较两个补丁版本号：
 * - 返回 > 0 表示 `latestTag` 新于 `currentTag`
 * - 返回 0 表示版本一致
 * - 返回 < 0 表示 `latestTag` 旧于 `currentTag`
 */
function comparePatchTags(currentTag, latestTag) {
    const curNorm = currentTag.trim();
    const latNorm = latestTag.trim();
    if (!curNorm || !latNorm)
        return 0;
    if (curNorm.toLowerCase() === latNorm.toLowerCase())
        return 0;
    const cur = parsePatchTag(curNorm);
    const lat = parsePatchTag(latNorm);
    if (!cur || !lat) {
        return curNorm === latNorm ? 0 : 1;
    }
    if (lat.major !== cur.major)
        return lat.major - cur.major;
    if (lat.minor !== cur.minor)
        return lat.minor - cur.minor;
    if (lat.patch !== cur.patch)
        return lat.patch - cur.patch;
    if (lat.revision !== cur.revision)
        return lat.revision - cur.revision;
    // 相同主版本号时：正式版（无后缀）> 预发布后缀；再按点分段落比较
    const curHasPre = cur.prerelease.length > 0;
    const latHasPre = lat.prerelease.length > 0;
    if (curHasPre && !latHasPre)
        return 1;
    if (!curHasPre && latHasPre)
        return -1;
    const maxLen = Math.max(cur.prerelease.length, lat.prerelease.length);
    for (let i = 0; i < maxLen; i++) {
        const cPart = cur.prerelease[i];
        const lPart = lat.prerelease[i];
        if (cPart === undefined)
            return 1;
        if (lPart === undefined)
            return -1;
        const cNum = /^\d+$/.test(cPart) ? Number(cPart) : null;
        const lNum = /^\d+$/.test(lPart) ? Number(lPart) : null;
        if (cNum !== null && lNum !== null) {
            if (lNum !== cNum)
                return lNum - cNum;
        }
        else if (cPart !== lPart) {
            return lPart.localeCompare(cPart);
        }
    }
    return 0;
}
/** 读取 `~/.gemini/antigravity/patch-update.json` 记录的补丁源仓库与本地目录信息。 */
function readPatchSourceMetadata(dataDir) {
    const metaPath = path.join(dataDir, PATCH_META_FILENAME);
    try {
        const raw = fs.readFileSync(metaPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        const rec = parsed;
        return {
            ...(typeof rec.repo === 'string' && rec.repo.trim() ? { repo: rec.repo.trim() } : {}),
            ...(typeof rec.sourceDir === 'string' && rec.sourceDir.trim() ? { sourceDir: rec.sourceDir.trim() } : {}),
            ...(typeof rec.installedVersion === 'string' && rec.installedVersion.trim()
                ? { installedVersion: rec.installedVersion.trim() }
                : {}),
            ...(typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? { updatedAt: rec.updatedAt.trim() } : {}),
        };
    }
    catch {
        return {};
    }
}
/** 校验 `owner/repo` 仓库名格式合法性，防止路径注入。 */
function normalizePatchRepo(repo) {
    const candidate = (repo || process.env.ANTIGRAVITY_PATCH_REPO || exports.DEFAULT_PATCH_REPO).trim();
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate)) {
        return candidate;
    }
    return exports.DEFAULT_PATCH_REPO;
}
/** 根据元信息定位 Windows 一键自动更新脚本路径。 */
function resolveUpdateScriptPath(sourceDir, platform = process.platform) {
    if (!sourceDir)
        return undefined;
    const resolvedRoot = path.resolve(sourceDir);
    if (platform === 'win32') {
        const batPath = path.join(resolvedRoot, 'Antigravity自动更新补丁.bat');
        if (fs.existsSync(batPath))
            return batPath;
    }
    const scriptPath = path.join(resolvedRoot, 'api_model_integration', 'scripts', 'self-update.mjs');
    if (fs.existsSync(scriptPath))
        return scriptPath;
    return undefined;
}
/** 通过 `resolveOutboundAgent` 请求 GitHub Releases API（兼容 v2rayN 系统代理/PAC）。 */
function fetchGitHubLatestRelease(repo, timeoutMs = CHECK_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const url = new URL(`https://api.github.com/repos/${repo}/releases/latest`);
        const agent = (0, outboundProxy_1.resolveOutboundAgent)(url, { freshSocket: true });
        const req = https.request(url, {
            method: 'GET',
            headers: {
                Accept: 'application/vnd.github+json',
                'User-Agent': `antigravity-api-patch/${exports.CURRENT_PATCH_VERSION}`,
                'X-GitHub-Api-Version': '2022-11-28',
            },
            ...(agent !== undefined ? { agent } : {}),
        }, (res) => {
            const chunks = [];
            let total = 0;
            let overflow = false;
            res.on('data', (chunk) => {
                if (overflow)
                    return;
                total += chunk.length;
                if (total > MAX_RELEASE_BODY_BYTES) {
                    overflow = true;
                    req.destroy();
                    reject(new Error('GitHub Release 响应体过大'));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('error', reject);
            res.on('end', () => {
                if (overflow)
                    return;
                const status = res.statusCode || 0;
                const body = Buffer.concat(chunks).toString('utf8');
                if (status < 200 || status >= 300) {
                    reject(new Error(`GitHub API 返回 HTTP ${status}`));
                    return;
                }
                try {
                    const json = JSON.parse(body);
                    if (!json || typeof json !== 'object' || Array.isArray(json)) {
                        reject(new Error('GitHub API 响应格式无效'));
                        return;
                    }
                    resolve(json);
                }
                catch {
                    reject(new Error('无法解析 GitHub Release JSON'));
                }
            });
        });
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`检查更新超时 (${timeoutMs}ms)`));
        });
        req.on('error', reject);
        req.end();
    });
}
/** 提取 Release 正文前 240 字符作为简要更新摘要。 */
function summarizeReleaseBody(rawBody) {
    if (typeof rawBody !== 'string')
        return undefined;
    const compact = rawBody
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => line.replace(/^#+\s*/, '').trim())
        .filter((line) => line && !line.startsWith('---'))
        .slice(0, 3)
        .join(' · ');
    if (!compact)
        return undefined;
    return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
}
/** 重置内存中的版本检查缓存（供单元测试隔离使用）。 */
function resetPatchUpdateCache() {
    cachedCheck = null;
}
/**
 * 检查个人 GitHub 仓库最新补丁 Release。
 * 默认缓存 30 分钟；传入 `force: true` 时立即向 GitHub 重新拉取。
 */
async function checkPatchUpdate(dataDir, options = {}) {
    const meta = readPatchSourceMetadata(dataDir);
    const repo = normalizePatchRepo(options.repo || meta.repo);
    const currentVersion = options.currentVersion || exports.CURRENT_PATCH_VERSION;
    const cacheKey = `${repo}::${currentVersion}`;
    const now = Date.now();
    if (!options.force && cachedCheck && cachedCheck.key === cacheKey && cachedCheck.expiresAt > now) {
        return { ...cachedCheck.result, cached: true };
    }
    const updateScriptPath = resolveUpdateScriptPath(meta.sourceDir);
    const canOneClickUpdate = Boolean(process.platform === 'win32' && updateScriptPath?.toLowerCase().endsWith('.bat'));
    try {
        const fetcher = options.fetchRelease ?? fetchGitHubLatestRelease;
        const release = await fetcher(repo);
        const latestVersion = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
        if (!latestVersion) {
            throw new Error('最新 Release 缺少 tag_name');
        }
        const releaseUrl = typeof release.html_url === 'string' && release.html_url.startsWith('https://')
            ? release.html_url
            : `https://github.com/${repo}/releases/tag/${encodeURIComponent(latestVersion)}`;
        const releaseName = typeof release.name === 'string' && release.name.trim() ? release.name.trim() : latestVersion;
        const publishedAt = typeof release.published_at === 'string' ? release.published_at : undefined;
        const hasUpdate = comparePatchTags(currentVersion, latestVersion) > 0;
        const result = {
            ok: true,
            repo,
            currentVersion,
            latestVersion,
            hasUpdate,
            releaseName,
            releaseUrl,
            ...(publishedAt ? { publishedAt } : {}),
            ...(summarizeReleaseBody(release.body) ? { notesPreview: summarizeReleaseBody(release.body) } : {}),
            ...(meta.sourceDir ? { sourceDir: meta.sourceDir } : {}),
            ...(updateScriptPath ? { updateScriptPath } : {}),
            canOneClickUpdate,
            checkedAt: now,
        };
        cachedCheck = { key: cacheKey, result, expiresAt: now + CHECK_CACHE_TTL_MS };
        return result;
    }
    catch (error) {
        return {
            ok: false,
            repo,
            currentVersion,
            hasUpdate: false,
            releaseUrl: `https://github.com/${repo}/releases`,
            ...(meta.sourceDir ? { sourceDir: meta.sourceDir } : {}),
            ...(updateScriptPath ? { updateScriptPath } : {}),
            canOneClickUpdate,
            checkedAt: now,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
/**
 * 触发补丁一键更新：
 * - Windows 且已定位本地 `Antigravity自动更新补丁.bat` 时，以独立 detached 终端窗口拉起脚本
 *   （规避运行中 Antigravity 锁定 `app.asar` / `language_server.exe` 导致无法原地覆盖的问题）。
 * - 未找到本地脚本时返回 Release 页面地址，供上层打开浏览器下载。
 */
function triggerPatchSelfUpdate(dataDir, options = {}) {
    const meta = readPatchSourceMetadata(dataDir);
    const repo = normalizePatchRepo(meta.repo);
    const fallbackUrl = options.releaseUrl && options.releaseUrl.startsWith('https://')
        ? options.releaseUrl
        : `https://github.com/${repo}/releases/latest`;
    const scriptPath = resolveUpdateScriptPath(meta.sourceDir);
    if (process.platform === 'win32' && scriptPath && scriptPath.toLowerCase().endsWith('.bat')) {
        const args = ['/c', 'start', '"Antigravity Patch Auto Update"', 'cmd.exe', '/c', scriptPath];
        if (options.force)
            args.push('--force');
        const child = (0, node_child_process_1.spawn)('cmd.exe', args, {
            cwd: path.dirname(scriptPath),
            detached: true,
            stdio: 'ignore',
            windowsHide: false,
        });
        child.unref();
        return {
            ok: true,
            launched: true,
            scriptPath,
            releaseUrl: fallbackUrl,
            message: '已启动独立更新窗口，脚本将自动从你的 GitHub 仓库拉取最新补丁、重打并重启 Antigravity。',
        };
    }
    return {
        ok: false,
        launched: false,
        releaseUrl: fallbackUrl,
        error: `未在本机找到自动更新脚本（可在 ${path.join(dataDir, PATCH_META_FILENAME)} 中记录 sourceDir，或手动运行仓库中的 Antigravity自动更新补丁.bat）。`,
    };
}
/** 供外部脚本记录当前补丁源码目录与版本元信息（不触碰安装目录）。 */
function writePatchSourceMetadata(dataDir, patch) {
    const existing = readPatchSourceMetadata(dataDir);
    const next = {
        repo: normalizePatchRepo(patch.repo || existing.repo),
        ...(patch.sourceDir || existing.sourceDir ? { sourceDir: path.resolve(patch.sourceDir || existing.sourceDir) } : {}),
        installedVersion: patch.installedVersion || existing.installedVersion || exports.CURRENT_PATCH_VERSION,
        updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(dataDir, { recursive: true });
    const target = path.join(dataDir, PATCH_META_FILENAME);
    const temp = path.join(dataDir, `${PATCH_META_FILENAME}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, target);
}
/** 获取默认数据目录 `~/.gemini/antigravity`。 */
function getDefaultPatchDataDir() {
    const home = (process.platform === 'win32' ? process.env.USERPROFILE || process.env.HOME : process.env.HOME) || os.homedir();
    return path.join(home, '.gemini', 'antigravity');
}
//# sourceMappingURL=patchUpdate.js.map