// 正式批次门禁：只有存在有效冻结清单时才允许 --batch formal-*。
// 冻结清单由1号 在 docs/freeze-final-20261221.md 对应目录生成；本文件只读，不修改。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(TESTS_ROOT, '..');
export const DEFAULT_MANIFEST = join(REPO_ROOT, 'artifacts', 'freeze-20261221', 'freeze-manifest.json');

// 读取并校验冻结清单；任何一项不满足都抛错，避免“以为在跑正式、其实没有冻结”。
export function readFreeze(manifestPath = process.env.FREEZE_MANIFEST ?? DEFAULT_MANIFEST) {
  if (!existsSync(manifestPath)) {
    throw new Error(`正式批次必须先有冻结清单：未找到 ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.status !== 'pre-freeze-verification-passed') {
    throw new Error(`冻结清单状态不可用：status=${manifest.status}（要求 pre-freeze-verification-passed）`);
  }
  if (!manifest.release) throw new Error('冻结清单缺 release 字段');
  if (!manifest.businessSourceGitHead) throw new Error('冻结清单缺 businessSourceGitHead 字段');
  return {
    release: manifest.release,
    at: manifest.at ?? null,
    sourceCommit: manifest.businessSourceGitHead,
    formalExperimentComplete: manifest.formalExperimentComplete === true,
    manifestPath,
  };
}

// 只对 formal-XX 生效；预跑返回 null，不要求冻结。
export function assertFormalAllowed(batch, manifestPath) {
  if (!/^formal-\d{2}$/.test(batch)) return null;
  return readFreeze(manifestPath);
}

// 写进每轮 env.json 的冻结指纹，便于事后确认“这轮跑的是哪个冻结版本”。
export function freezeFingerprint(freeze) {
  if (!freeze) return null;
  return { release: freeze.release, at: freeze.at, sourceCommit: freeze.sourceCommit, manifest: freeze.manifestPath };
}
