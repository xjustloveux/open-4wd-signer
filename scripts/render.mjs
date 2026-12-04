/**
 * 把 deploy/k8s 的 REPLACE_ 欄位以環境變數渲染到 checkout 外的目錄（deploy workflow 使用）。
 *
 * 必填輸入（格式不符即失敗）：
 * - `SIGNER_IMAGE`：映像參照，必須是 digest 形式 `<registry>/<path>@sha256:<64 hex>`；不接受標籤（含 latest）。
 * - `SIGNER_NODE_NAME`：放置金鑰檔的節點名稱（kubernetes.io/hostname）。
 * - `SIGNER_PROFILE`：`private-playtest` 或 `public`；development 只限本機開發（開發金鑰是公開的）。
 * - `SIGNER_BOOTSTRAP`：逗號分隔的 bootstrap multiaddr，每個都要含 `/p2p/`。
 *
 * 選填輸入：
 * - `SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED`：只接受 `true` 或 `false`（前後空白不計），沒有設定或空字串
 *   視同 `false`，其他值即失敗。`true` 時輸出 `INITIAL_CHECKPOINT_BUNDLE` 選用區段（來源檢查點證明 bundle 的
 *   唯讀掛載與 `SIGNER_INITIAL_CHECKPOINT_BUNDLE_FILE`，供鏈重生後的新鏈使用）。
 *
 * 選用區段：manifest 內以一對註解行 `# OPTIONAL_BEGIN <名稱>` 與 `# OPTIONAL_END <名稱>` 包住的整段。
 * 標記行本身不輸出；區段啟用時輸出兩行之間的內容，未啟用時整段不輸出。區段不可巢狀，名稱必須列在
 * {@link SECTIONS}，標記不成對或格式不符即失敗。
 *
 * 本腳本與 deploy workflow 都不接觸治理金鑰；金鑰由操作者離線放到節點的 hostPath。
 *
 * 用法：`node scripts/render.mjs --out <目錄>`。
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 部署 manifest 目錄（相對 repo 根）。 */
export const K8S_DIR = 'deploy/k8s';

/** 佔位字串與對應的環境變數。 */
export const PLACEHOLDERS = Object.freeze({
  REPLACE_IMAGE: 'SIGNER_IMAGE',
  REPLACE_NODE_NAME: 'SIGNER_NODE_NAME',
  REPLACE_PROFILE: 'SIGNER_PROFILE',
  REPLACE_BOOTSTRAP: 'SIGNER_BOOTSTRAP',
});

/** 選用區段的名稱與控制它的環境變數（`true` 啟用；`false`、空字串或沒有設定不啟用；其他值不接受）。 */
export const SECTIONS = Object.freeze({
  INITIAL_CHECKPOINT_BUNDLE: 'SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED',
});

const SECTION_MARKER_PATTERN = /^[ \t]*# OPTIONAL_(BEGIN|END) ([A-Z][A-Z0-9_]*)\r?$/u;

const IMAGE_PATTERN =
  /^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/u;
const NODE_NAME_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/u;
const PROFILES = new Set(['private-playtest', 'public']);
const MULTIADDR_PATTERN = /^\/[A-Za-z0-9._~:/-]+\/p2p\/[1-9A-HJ-NP-Za-km-z]{32,64}$/u;

/**
 * 驗證並取出渲染值。
 *
 * @param {Record<string, string | undefined>} env 環境變數。
 * @returns {{ ok: true; values: Record<string, string>; sections: string[] } | { ok: false; errors: string[] }}
 *   結果；`sections` 是啟用的選用區段名稱。
 */
export function renderValues(env) {
  const errors = [];
  const read = (name) => (env[name] ?? '').trim();
  const image = read('SIGNER_IMAGE');
  if (!IMAGE_PATTERN.test(image)) errors.push('SIGNER_IMAGE must be a digest reference');
  const node = read('SIGNER_NODE_NAME');
  if (!NODE_NAME_PATTERN.test(node)) errors.push('SIGNER_NODE_NAME is invalid');
  const profile = read('SIGNER_PROFILE');
  if (!PROFILES.has(profile)) errors.push('SIGNER_PROFILE must be private-playtest or public');
  const bootstrap = read('SIGNER_BOOTSTRAP');
  const addresses = bootstrap === '' ? [] : bootstrap.split(',').map((item) => item.trim());
  if (addresses.length === 0 || addresses.some((address) => !MULTIADDR_PATTERN.test(address)))
    errors.push('SIGNER_BOOTSTRAP must list multiaddrs with /p2p/<PeerId>');
  const sections = [];
  for (const [name, variable] of Object.entries(SECTIONS)) {
    const flag = read(variable);
    if (flag === 'true') sections.push(name);
    else if (flag !== '' && flag !== 'false') errors.push(`${variable} must be true or false`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    values: {
      REPLACE_IMAGE: image,
      REPLACE_NODE_NAME: node,
      REPLACE_PROFILE: profile,
      REPLACE_BOOTSTRAP: addresses.join(','),
    },
    sections,
  };
}

/**
 * 處理一份 manifest 的選用區段：移除標記行，未啟用的區段連同內容一併移除。
 *
 * @param {string} text manifest 文字。
 * @param {readonly string[]} sections 啟用的區段名稱。
 * @returns {string} 處理後文字。
 * @throws {Error} 區段名稱未知、標記不成對、巢狀，或留有格式不符的標記時。
 */
export function renderSections(text, sections) {
  const kept = [];
  let open = null;
  for (const line of text.split('\n')) {
    const marker = SECTION_MARKER_PATTERN.exec(line);
    if (marker === null) {
      if (open === null || sections.includes(open)) kept.push(line);
      continue;
    }
    const [, kind, name] = marker;
    if (!Object.hasOwn(SECTIONS, name)) throw new Error(`unknown optional section ${name}`);
    if (kind === 'BEGIN') {
      if (open !== null) throw new Error(`optional section ${name} begins inside ${open}`);
      open = name;
    } else {
      if (open !== name) throw new Error(`optional section ${name} ends without a matching begin`);
      open = null;
    }
  }
  if (open !== null) throw new Error(`optional section ${open} is not closed`);
  const output = kept.join('\n');
  if (/OPTIONAL_(?:BEGIN|END)/u.test(output)) throw new Error('malformed optional section marker');
  return output;
}

/**
 * 渲染一份 manifest：先處理選用區段，再取代佔位字串；渲染後仍有 REPLACE_ 即失敗。
 *
 * @param {string} text manifest 文字。
 * @param {Record<string, string>} values 渲染值。
 * @param {readonly string[]} [sections] 啟用的選用區段名稱。
 * @returns {string} 渲染後文字。
 * @throws {Error} 選用區段的標記不合格，或有未渲染的佔位字串時。
 */
export function renderText(text, values, sections = []) {
  let output = renderSections(text, sections);
  for (const [placeholder, value] of Object.entries(values))
    output = output.replaceAll(placeholder, value);
  if (/REPLACE_[A-Z_]+/u.test(output)) throw new Error('unrendered placeholder remains');
  return output;
}

/**
 * 渲染 deploy/k8s 的全部 manifest 到輸出目錄（admin-job.yaml 也一併渲染，供操作者手動使用）。
 *
 * @param {{ root?: string; out: string; env: Record<string, string | undefined> }} options 輸入。
 * @returns {string[]} 寫出的檔名。
 * @throws {Error} 輸入不合法或渲染失敗時。
 */
export function renderManifests({ root = ROOT, out, env }) {
  const result = renderValues(env);
  if (!result.ok) throw new Error(result.errors.join('; '));
  const source = join(root, K8S_DIR);
  mkdirSync(out, { recursive: true });
  const files = readdirSync(source)
    .filter((name) => name.endsWith('.yaml'))
    .sort();
  for (const name of files)
    writeFileSync(
      join(out, name),
      renderText(readFileSync(join(source, name), 'utf8'), result.values, result.sections),
    );
  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  if (values.out === undefined) {
    process.stderr.write('usage: node scripts/render.mjs --out <dir>\n');
    process.exitCode = 2;
  } else {
    try {
      const files = renderManifests({ out: resolve(values.out), env: process.env });
      process.stdout.write(`rendered ${files.length} manifests\n`);
    } catch (cause) {
      process.stderr.write(`render failed: ${cause instanceof Error ? cause.message : cause}\n`);
      process.exitCode = 1;
    }
  }
}
