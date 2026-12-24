/**
 * 补丁 GitHub 自动检查更新与外部一键更新拉起模块。
 *
 * 仅同步个人仓库（默认 `cnsunsz/antigravity-api-patch`）的最新 GitHub Release，
 * 所有网络请求复用 `resolveOutboundAgent`，完整兼容 v2rayN 系统代理、PAC 与环境变量代理。
 */

import * as fs from 'node:fs';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveOutboundAgent } from './proxy/outboundProxy';

export const DEFAULT_PATCH_REPO = 'cnsunsz/antigravity-api-patch';
export const CURRENT_PATCH_VERSION = 'v2.43.1.3';

const CHECK_CACHE_TTL_MS = 30 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10_000;
const MAX_RELEASE_BODY_BYTES = 512 * 1024;
const PATCH_META_FILENAME = 'patch-update.json';

export interface PatchSourceMetadata {
  repo?: string;
  sourceDir?: string;
  installedVersion?: string;
  updatedAt?: string;
}

export interface PatchUpdateCheckResult {
  ok: boolean;
  repo: string;
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  releaseName?: string;
  releaseUrl?: string;
  publishedAt?: string;
  notesPreview?: string;
  sourceDir?: string;
  updateScriptPath?: string;
  canOneClickUpdate: boolean;
  checkedAt: number;
  cached?: boolean;
  error?: string;
}

export interface TriggerPatchUpdateResult {
  ok: boolean;
  launched?: boolean;
  openedReleaseUrl?: boolean;
  scriptPath?: string;
  releaseUrl?: string;
  message?: string;
  error?: string;
}

interface ParsedSemverTag {
  major: number;
  minor: number;
  patch: number;
  revision: number;
  prerelease: string[];
}

interface CheckCacheEntry {
  key: string;
  result: PatchUpdateCheckResult;
  expiresAt: number;
}

let cachedCheck: CheckCacheEntry | null = null;

/** 将版本 tag（如 `v2.43.1`、`v2.43.1.1`、`v2.43.0-v2rayn.1`）解析为可比较的结构。 */
export function parsePatchTag(tag: string): ParsedSemverTag | null {
  const cleaned = tag.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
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
export function comparePatchTags(currentTag: string, latestTag: string): number {
  const curNorm = currentTag.trim();
  const latNorm = latestTag.trim();
  if (!curNorm || !latNorm) return 0;
  if (curNorm.toLowerCase() === latNorm.toLowerCase()) return 0;

  const cur = parsePatchTag(curNorm);
  const lat = parsePatchTag(latNorm);
  if (!cur || !lat) {
    return curNorm === latNorm ? 0 : 1;
  }

  if (lat.major !== cur.major) return lat.major - cur.major;
  if (lat.minor !== cur.minor) return lat.minor - cur.minor;
  if (lat.patch !== cur.patch) return lat.patch - cur.patch;
  if (lat.revision !== cur.revision) return lat.revision - cur.revision;

  // 相同主版本号时：正式版（无后缀）> 预发布后缀；再按点分段落比较
  const curHasPre = cur.prerelease.length > 0;
  const latHasPre = lat.prerelease.length > 0;
  if (curHasPre && !latHasPre) return 1;
  if (!curHasPre && latHasPre) return -1;

  const maxLen = Math.max(cur.prerelease.length, lat.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const cPart = cur.prerelease[i];
    const lPart = lat.prerelease[i];
    if (cPart === undefined) return 1;
    if (lPart === undefined) return -1;
    const cNum = /^\d+$/.test(cPart) ? Number(cPart) : null;
    const lNum = /^\d+$/.test(lPart) ? Number(lPart) : null;
    if (cNum !== null && lNum !== null) {
      if (lNum !== cNum) return lNum - cNum;
    } else if (cPart !== lPart) {
      return lPart.localeCompare(cPart);
    }
  }
  return 0;
}

/** 读取 `~/.gemini/antigravity/patch-update.json` 记录的补丁源仓库与本地目录信息。 */
export function readPatchSourceMetadata(dataDir: string): PatchSourceMetadata {
  const metaPath = path.join(dataDir, PATCH_META_FILENAME);
  try {
    const raw = fs.readFileSync(metaPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    return {
      ...(typeof rec.repo === 'string' && rec.repo.trim() ? { repo: rec.repo.trim() } : {}),
      ...(typeof rec.sourceDir === 'string' && rec.sourceDir.trim() ? { sourceDir: rec.sourceDir.trim() } : {}),
      ...(typeof rec.installedVersion === 'string' && rec.installedVersion.trim()
        ? { installedVersion: rec.installedVersion.trim() }
        : {}),
      ...(typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? { updatedAt: rec.updatedAt.trim() } : {}),
    };
  } catch {
    return {};
  }
}

/** 校验 `owner/repo` 仓库名格式合法性，防止路径注入。 */
export function normalizePatchRepo(repo: string | undefined): string {
  const candidate = (repo || process.env.ANTIGRAVITY_PATCH_REPO || DEFAULT_PATCH_REPO).trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate)) {
    return candidate;
  }
  return DEFAULT_PATCH_REPO;
}

/** 根据元信息定位 Windows 一键自动更新脚本路径。 */
export function resolveUpdateScriptPath(
  sourceDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!sourceDir) return undefined;
  const resolvedRoot = path.resolve(sourceDir);
  if (platform === 'win32') {
    const batPath = path.join(resolvedRoot, 'Antigravity自动更新补丁.bat');
    if (fs.existsSync(batPath)) return batPath;
  }
  const scriptPath = path.join(resolvedRoot, 'api_model_integration', 'scripts', 'self-update.mjs');
  if (fs.existsSync(scriptPath)) return scriptPath;
  return undefined;
}

/** 通过 `resolveOutboundAgent` 请求 GitHub Releases API（兼容 v2rayN 系统代理/PAC）。 */
function fetchGitHubLatestRelease(repo: string, timeoutMs = CHECK_TIMEOUT_MS): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const url = new URL(`https://api.github.com/repos/${repo}/releases/latest`);
    const agent = resolveOutboundAgent(url, { freshSocket: true });
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `antigravity-api-patch/${CURRENT_PATCH_VERSION}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        ...(agent !== undefined ? { agent } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on('data', (chunk: Buffer) => {
          if (overflow) return;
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
          if (overflow) return;
          const status = res.statusCode || 0;
          const body = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) {
            reject(new Error(`GitHub API 返回 HTTP ${status}`));
            return;
          }
          try {
            const json = JSON.parse(body) as unknown;
            if (!json || typeof json !== 'object' || Array.isArray(json)) {
              reject(new Error('GitHub API 响应格式无效'));
              return;
            }
            resolve(json as Record<string, unknown>);
          } catch {
            reject(new Error('无法解析 GitHub Release JSON'));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`检查更新超时 (${timeoutMs}ms)`));
    });
    req.on('error', reject);
    req.end();
  });
}

/** 提取 Release 正文前 240 字符作为简要更新摘要。 */
function summarizeReleaseBody(rawBody: unknown): string | undefined {
  if (typeof rawBody !== 'string') return undefined;
  const compact = rawBody
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .filter((line) => line && !line.startsWith('---'))
    .slice(0, 3)
    .join(' · ');
  if (!compact) return undefined;
  return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
}

/** 重置内存中的版本检查缓存（供单元测试隔离使用）。 */
export function resetPatchUpdateCache(): void {
  cachedCheck = null;
}

/**
 * 检查个人 GitHub 仓库最新补丁 Release。
 * 默认缓存 30 分钟；传入 `force: true` 时立即向 GitHub 重新拉取。
 */
export async function checkPatchUpdate(
  dataDir: string,
  options: {
    force?: boolean;
    repo?: string;
    currentVersion?: string;
    fetchRelease?: (repo: string) => Promise<Record<string, unknown>>;
  } = {},
): Promise<PatchUpdateCheckResult> {
  const meta = readPatchSourceMetadata(dataDir);
  const repo = normalizePatchRepo(options.repo || meta.repo);
  const currentVersion = options.currentVersion || CURRENT_PATCH_VERSION;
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
    const releaseUrl =
      typeof release.html_url === 'string' && release.html_url.startsWith('https://')
        ? release.html_url
        : `https://github.com/${repo}/releases/tag/${encodeURIComponent(latestVersion)}`;
    const releaseName = typeof release.name === 'string' && release.name.trim() ? release.name.trim() : latestVersion;
    const publishedAt = typeof release.published_at === 'string' ? release.published_at : undefined;
    const hasUpdate = comparePatchTags(currentVersion, latestVersion) > 0;

    const result: PatchUpdateCheckResult = {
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
  } catch (error) {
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
export function triggerPatchSelfUpdate(
  dataDir: string,
  options: { force?: boolean; releaseUrl?: string } = {},
): TriggerPatchUpdateResult {
  const meta = readPatchSourceMetadata(dataDir);
  const repo = normalizePatchRepo(meta.repo);
  const fallbackUrl =
    options.releaseUrl && options.releaseUrl.startsWith('https://')
      ? options.releaseUrl
      : `https://github.com/${repo}/releases/latest`;

  const scriptPath = resolveUpdateScriptPath(meta.sourceDir);
  if (process.platform === 'win32' && scriptPath && scriptPath.toLowerCase().endsWith('.bat')) {
    const args = ['/c', 'start', '"Antigravity Patch Auto Update"', 'cmd.exe', '/c', scriptPath];
    if (options.force) args.push('--force');
    const child = spawn('cmd.exe', args, {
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
export function writePatchSourceMetadata(dataDir: string, patch: PatchSourceMetadata): void {
  const existing = readPatchSourceMetadata(dataDir);
  const next: PatchSourceMetadata = {
    repo: normalizePatchRepo(patch.repo || existing.repo),
    ...(patch.sourceDir || existing.sourceDir ? { sourceDir: path.resolve(patch.sourceDir || existing.sourceDir!) } : {}),
    installedVersion: patch.installedVersion || existing.installedVersion || CURRENT_PATCH_VERSION,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, PATCH_META_FILENAME);
  const temp = path.join(dataDir, `${PATCH_META_FILENAME}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, target);
}

/** 获取默认数据目录 `~/.gemini/antigravity`。 */
export function getDefaultPatchDataDir(): string {
  const home = (process.platform === 'win32' ? process.env.USERPROFILE || process.env.HOME : process.env.HOME) || os.homedir();
  return path.join(home, '.gemini', 'antigravity');
}
