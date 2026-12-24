/**
 * 补丁 GitHub 自动检查更新与外部一键更新拉起模块。
 *
 * 仅同步个人仓库（默认 `cnsunsz/antigravity-api-patch`）的最新 GitHub Release，
 * 所有网络请求复用 `resolveOutboundAgent`，完整兼容 v2rayN 系统代理、PAC 与环境变量代理。
 */
export declare const DEFAULT_PATCH_REPO = "cnsunsz/antigravity-api-patch";
export declare const CURRENT_PATCH_VERSION = "v2.43.1.2";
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
/** 将版本 tag（如 `v2.43.1`、`v2.43.1.1`、`v2.43.0-v2rayn.1`）解析为可比较的结构。 */
export declare function parsePatchTag(tag: string): ParsedSemverTag | null;
/**
 * 比较两个补丁版本号：
 * - 返回 > 0 表示 `latestTag` 新于 `currentTag`
 * - 返回 0 表示版本一致
 * - 返回 < 0 表示 `latestTag` 旧于 `currentTag`
 */
export declare function comparePatchTags(currentTag: string, latestTag: string): number;
/** 读取 `~/.gemini/antigravity/patch-update.json` 记录的补丁源仓库与本地目录信息。 */
export declare function readPatchSourceMetadata(dataDir: string): PatchSourceMetadata;
/** 校验 `owner/repo` 仓库名格式合法性，防止路径注入。 */
export declare function normalizePatchRepo(repo: string | undefined): string;
/** 根据元信息定位 Windows 一键自动更新脚本路径。 */
export declare function resolveUpdateScriptPath(sourceDir: string | undefined, platform?: NodeJS.Platform): string | undefined;
/** 重置内存中的版本检查缓存（供单元测试隔离使用）。 */
export declare function resetPatchUpdateCache(): void;
/**
 * 检查个人 GitHub 仓库最新补丁 Release。
 * 默认缓存 30 分钟；传入 `force: true` 时立即向 GitHub 重新拉取。
 */
export declare function checkPatchUpdate(dataDir: string, options?: {
    force?: boolean;
    repo?: string;
    currentVersion?: string;
    fetchRelease?: (repo: string) => Promise<Record<string, unknown>>;
}): Promise<PatchUpdateCheckResult>;
/**
 * 触发补丁一键更新：
 * - Windows 且已定位本地 `Antigravity自动更新补丁.bat` 时，以独立 detached 终端窗口拉起脚本
 *   （规避运行中 Antigravity 锁定 `app.asar` / `language_server.exe` 导致无法原地覆盖的问题）。
 * - 未找到本地脚本时返回 Release 页面地址，供上层打开浏览器下载。
 */
export declare function triggerPatchSelfUpdate(dataDir: string, options?: {
    force?: boolean;
    releaseUrl?: string;
}): TriggerPatchUpdateResult;
/** 供外部脚本记录当前补丁源码目录与版本元信息（不触碰安装目录）。 */
export declare function writePatchSourceMetadata(dataDir: string, patch: PatchSourceMetadata): void;
/** 获取默认数据目录 `~/.gemini/antigravity`。 */
export declare function getDefaultPatchDataDir(): string;
export {};
//# sourceMappingURL=patchUpdate.d.ts.map