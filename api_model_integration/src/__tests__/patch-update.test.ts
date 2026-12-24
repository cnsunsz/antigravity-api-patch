import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkPatchUpdate,
  comparePatchTags,
  normalizePatchRepo,
  readPatchSourceMetadata,
  resetPatchUpdateCache,
  resolveUpdateScriptPath,
  writePatchSourceMetadata,
} from '../patchUpdate';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-patch-update-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetPatchUpdateCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('个人仓库 GitHub 补丁自动检查更新', () => {
  it('正确比较主版本、修订号与预发布后缀 tag', () => {
    expect(comparePatchTags('v2.43.1', 'v2.43.1')).toBe(0);
    expect(comparePatchTags('v2.43.1', 'v2.43.1.1')).toBeGreaterThan(0);
    expect(comparePatchTags('v2.43.1.1', 'v2.43.1')).toBeLessThan(0);
    expect(comparePatchTags('v2.43.1', 'v2.44.0')).toBeGreaterThan(0);
    expect(comparePatchTags('v2.43.0-v2rayn.1', 'v2.43.0')).toBeGreaterThan(0);
    expect(comparePatchTags('v2.43.0-v2rayn.1', 'v2.43.0-v2rayn.2')).toBeGreaterThan(0);
    expect(comparePatchTags('v2.43.0-v2rayn.1', 'v2.43.1')).toBeGreaterThan(0);
  });

  it('校验并规范化仓库名格式，拒绝非法注入字符', () => {
    expect(normalizePatchRepo('cnsunsz/antigravity-api-patch')).toBe('cnsunsz/antigravity-api-patch');
    expect(normalizePatchRepo('invalid repo name')).toBe('cnsunsz/antigravity-api-patch');
    expect(normalizePatchRepo('../evil/path')).toBe('cnsunsz/antigravity-api-patch');
  });

  it('读写补丁源目录元信息并检测个人仓库新 Release（含内存缓存）', async () => {
    const dataDir = makeTempDir();
    const repoDir = makeTempDir();
    const batFile = path.join(repoDir, 'Antigravity自动更新补丁.bat');
    fs.writeFileSync(batFile, '@echo off\r\n', 'utf8');

    writePatchSourceMetadata(dataDir, {
      repo: 'cnsunsz/antigravity-api-patch',
      sourceDir: repoDir,
      installedVersion: 'v2.43.1',
    });
    const meta = readPatchSourceMetadata(dataDir);
    expect(meta.repo).toBe('cnsunsz/antigravity-api-patch');
    expect(meta.sourceDir).toBe(repoDir);
    expect(resolveUpdateScriptPath(repoDir, 'win32')).toBe(batFile);

    let fetchCount = 0;
    const fakeFetch = async () => {
      fetchCount++;
      return {
        tag_name: 'v2.44.0',
        name: 'v2.44.0 新春与 xAI 会员版',
        html_url: 'https://github.com/cnsunsz/antigravity-api-patch/releases/tag/v2.44.0',
        published_at: '2026-12-25T00:00:00Z',
        body: '## 新特性\n- 支持 xAI SuperGrok 会员 OAuth 登录\n- 新增贺岁新春主题',
      };
    };

    const first = await checkPatchUpdate(dataDir, { currentVersion: 'v2.43.1', fetchRelease: fakeFetch });
    expect(first.ok).toBe(true);
    expect(first.hasUpdate).toBe(true);
    expect(first.latestVersion).toBe('v2.44.0');
    expect(first.notesPreview).toContain('xAI SuperGrok');
    expect(fetchCount).toBe(1);

    const second = await checkPatchUpdate(dataDir, { currentVersion: 'v2.43.1', fetchRelease: fakeFetch });
    expect(second.cached).toBe(true);
    expect(fetchCount).toBe(1);

    const forced = await checkPatchUpdate(dataDir, {
      force: true,
      currentVersion: 'v2.44.0',
      fetchRelease: fakeFetch,
    });
    expect(forced.hasUpdate).toBe(false);
    expect(fetchCount).toBe(2);
  });
});
