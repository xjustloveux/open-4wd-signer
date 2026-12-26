// 追蹤檔不得含維護者 issue 登錄的編號：文件與註解以自足的敘述說明現行行為。只用 node 內建模組。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// `issue` 後接兩位以上的數字，或以 0 開頭、不是全零的六位數。前後的鄰接字元區分小數、色碼與雜湊片段。
const ISSUE_REFERENCE =
  /issues?[ #_:-]{0,2}\d{2,}|(?<![0-9A-Za-z.#])0(?!00000)\d{5}(?![0-9A-Za-z]|\.\d)/giu;

const findIssueReferences = (path, source) =>
  source
    .split(/\r?\n/u)
    .flatMap((line, index) =>
      [...line.matchAll(ISSUE_REFERENCE)].map((match) => `${path}:${index + 1}: ${match[0]}`),
    );

describe('issue 編號', () => {
  it('抓到帶 issue 字樣與只寫六位數的編號，放行其他數值', () => {
    // 組字產生編號，讓本檔自身也通過檢查。
    const id = ['012', '345'].join('');
    assert.deepEqual(findIssueReferences('a.md', `甲\n- **${id}（限制）**（issue ${id}）`), [
      `a.md:2: ${id}`,
      `a.md:2: issue ${id}`,
    ]);
    for (const value of [
      '120000 ms',
      '0.000001',
      '000000',
      `a3${id}f0`,
      `#${id}`,
      '〔GSIGN-R-007〕',
    ])
      assert.deepEqual(findIssueReferences('a.md', value), [], value);
  });

  it('追蹤檔不含 issue 編號', () => {
    const listed = spawnSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
    const files = listed.stdout.split('\0').filter((path) => path && existsSync(join(ROOT, path)));
    assert.ok(files.includes('README.md'));
    assert.deepEqual(
      files.flatMap((path) => findIssueReferences(path, readFileSync(join(ROOT, path), 'utf8'))),
      [],
    );
  });
});
