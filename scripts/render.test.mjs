// 部署 manifest 與 workflow 的不變式（只用 node 內建模組，以文字比對 YAML）。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PLACEHOLDERS,
  SECTIONS,
  renderManifests,
  renderSections,
  renderText,
  renderValues,
} from './render.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (path) => readFileSync(join(ROOT, path), 'utf8').replaceAll('\r\n', '\n');

const DIGEST = `sha256:${'a'.repeat(64)}`;
const VALID_ENV = Object.freeze({
  SIGNER_IMAGE: `ghcr.io/example-owner/open-4wd-governance-signer@${DIGEST}`,
  SIGNER_NODE_NAME: 'signer-node-1',
  SIGNER_PROFILE: 'private-playtest',
  SIGNER_BOOTSTRAP:
    '/dns4/bootstrap.example.org/tcp/443/wss/p2p/12D3KooWAbcdefghijkmnopqrstuvwxyzABCDEFGHJKMNPQRSTUVW',
});

const BUNDLE_ENV = Object.freeze({
  ...VALID_ENV,
  SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED: 'true',
});

/** 以 renderManifests 渲染到暫存目錄，回傳檔名對內容（換行統一為 LF）。 */
function renderAll(env) {
  const out = mkdtempSync(join(tmpdir(), 'o4wd-signer-render-'));
  try {
    const files = renderManifests({ root: ROOT, out, env });
    return new Map(
      files.map((file) => [file, readFileSync(join(out, file), 'utf8').replaceAll('\r\n', '\n')]),
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** full 相對 base 多出的行；base 的每一行必須依序出現在 full 內。 */
function addedLines(base, full) {
  const expected = base.split('\n');
  const added = [];
  let next = 0;
  for (const line of full.split('\n')) {
    if (next < expected.length && line === expected[next]) next += 1;
    else added.push(line);
  }
  assert.equal(next, expected.length, 'base lines must all appear in order');
  return added;
}

const withoutComments = (lines) => lines.filter((line) => !line.trimStart().startsWith('#'));

function repoFiles(dir = ROOT) {
  const files = [];
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...repoFiles(path));
    else files.push(relative(ROOT, path).replaceAll('\\', '/'));
  }
  return files.sort();
}

describe('k8s deployment', () => {
  const deployment = read('deploy/k8s/deployment.yaml');

  it('replicas 固定 1、策略 Recreate', () => {
    assert.deepEqual(deployment.match(/^ {2}replicas: .+$/gmu), ['  replicas: 1']);
    assert.match(deployment, /^ {2}strategy:\n {4}type: Recreate$/mu);
  });

  it('映像只用佔位字串（渲染時要求 digest），不出現 latest 或任何標籤', () => {
    assert.deepEqual(deployment.match(/^ +image: .+$/gmu), ['          image: REPLACE_IMAGE']);
    for (const file of repoFiles().filter((name) => /\.(?:ya?ml|service)$/u.test(name)))
      assert.doesNotMatch(read(file), /:latest\b/u, file);
  });

  it('非 root、唯讀根檔案系統、不可提權、丟棄所有能力、不掛 service account token', () => {
    assert.match(deployment, /runAsNonRoot: true/u);
    assert.match(deployment, /runAsUser: 10001/u);
    assert.match(deployment, /readOnlyRootFilesystem: true/u);
    assert.match(deployment, /allowPrivilegeEscalation: false/u);
    assert.match(deployment, /drop:\n\s+- ALL/u);
    assert.match(deployment, /automountServiceAccountToken: false/u);
    assert.doesNotMatch(deployment, /privileged: true|hostNetwork: true/u);
  });

  it('金鑰來自節點專屬的唯讀 hostPath 檔案，manifest 不含金鑰內容或 Secret', () => {
    assert.match(deployment, /kubernetes\.io\/hostname: REPLACE_NODE_NAME/u);
    assert.match(
      deployment,
      /- name: governance-key\n {14}mountPath: \/key\/governance\.key\n {14}readOnly: true/u,
    );
    assert.match(
      deployment,
      /- name: governance-key\n {10}hostPath:\n {12}path: \/etc\/open4wd-signer\/governance\.key\n {12}type: File/u,
    );
    assert.match(deployment, /- name: SIGNER_KEY_SOURCE\n {14}value: file/u);
    for (const file of repoFiles().filter((name) => name.startsWith('deploy/'))) {
      const text = read(file);
      assert.doesNotMatch(text, /kind: Secret|secretKeyRef|SIGNER_KEY:|name: SIGNER_KEY$/mu, file);
      assert.doesNotMatch(text, /-----BEGIN|\b[0-9a-f]{64}\b/u, file);
      // 12 個以上連續小寫英文字（助記詞形狀）
      assert.doesNotMatch(text, /(?:\b[a-z]{3,8}\b ){11,}\b[a-z]{3,8}\b/u, file);
    }
  });

  it('資料卷為 ReadWriteOnce', () => {
    assert.match(read('deploy/k8s/pvc.yaml'), /accessModes:\n {4}- ReadWriteOnce\n/u);
    assert.match(deployment, /claimName: open4wd-signer-data/u);
  });

  it('只外連：沒有監聽設定、沒有容器埠、沒有 Service；健康端點綁 127.0.0.1:9475 並以 exec 探針存取', () => {
    const instructions = deployment
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    assert.doesNotMatch(instructions, /SIGNER_LISTEN|containerPort|hostPort/u);
    assert.ok(!repoFiles().some((name) => /deploy\/k8s\/service/u.test(name)));
    assert.doesNotMatch(read('deploy/k8s/kustomization.yaml'), /service|ingress/iu);
    assert.match(deployment, /- name: SIGNER_HEALTH_HOST\n {14}value: 127\.0\.0\.1/u);
    assert.match(deployment, /- name: SIGNER_HEALTH_PORT\n {14}value: '9475'/u);
    assert.match(deployment, /livenessProbe:\n {12}exec:/u);
    assert.match(deployment, /http:\/\/127\.0\.0\.1:9475\/healthz/u);
    assert.doesNotMatch(deployment, /httpGet:/u);
  });
});

describe('k8s networkpolicy、kustomization、admin job', () => {
  it('networkpolicy 拒絕所有入站（policyTypes 含 Ingress、沒有 ingress 規則）', () => {
    const policy = read('deploy/k8s/networkpolicy.yaml');
    assert.match(policy, /policyTypes:\n {4}- Ingress\n {4}- Egress/u);
    assert.doesNotMatch(policy, /^ {2}ingress:/mu);
    assert.match(policy, /app\.kubernetes\.io\/part-of: open4wd-governance-signer/u);
    // 常駐 pod 與管理 Job 的 pod 都帶這個標籤，兩者都受拒絕入站涵蓋。
    for (const file of ['deploy/k8s/deployment.yaml', 'deploy/k8s/admin-job.yaml']) {
      const template = read(file).split(/^ {2}template:$/mu)[1] ?? '';
      assert.match(
        template,
        /^ {8}app\.kubernetes\.io\/part-of: open4wd-governance-signer$/mu,
        file,
      );
    }
  });

  it('namespace 不 enforce Pod Security（hostPath 金鑰），只以 restricted warn／audit；README 說明需放寬', () => {
    const namespace = read('deploy/k8s/namespace.yaml');
    assert.doesNotMatch(namespace, /pod-security\.kubernetes\.io\/enforce/u);
    assert.match(namespace, /pod-security\.kubernetes\.io\/warn: restricted/u);
    assert.match(namespace, /pod-security\.kubernetes\.io\/audit: restricted/u);
    const readme = read('README.md');
    assert.match(readme, /### Pod Security：此 namespace 需要放寬/u);
    assert.match(readme, /### 只設 liveness、不設 readiness/u);
    assert.doesNotMatch(read('deploy/k8s/deployment.yaml'), /readinessProbe:/u);
  });

  it('kustomization 不包含 admin-job，命名空間固定', () => {
    const kustomization = read('deploy/k8s/kustomization.yaml');
    const resources = [...kustomization.matchAll(/^ {2}- (.+)$/gmu)].map((match) => match[1]);
    assert.deepEqual(resources.sort(), [
      'deployment.yaml',
      'namespace.yaml',
      'networkpolicy.yaml',
      'pvc.yaml',
    ]);
    assert.match(kustomization, /^namespace: open4wd-signer$/mu);
  });

  it('admin job 與常駐實例使用同一資料卷、同一節點、非 root，且不重試', () => {
    const job = read('deploy/k8s/admin-job.yaml');
    assert.match(job, /kind: Job/u);
    assert.match(job, /backoffLimit: 0/u);
    assert.match(job, /restartPolicy: Never/u);
    assert.match(job, /claimName: open4wd-signer-data/u);
    assert.match(job, /kubernetes\.io\/hostname: REPLACE_NODE_NAME/u);
    assert.match(job, /runAsUser: 10001/u);
    assert.match(job, /readOnlyRootFilesystem: true/u);
    assert.match(job, /scale deployment\/open4wd-governance-signer --replicas=0/u);
  });
});

describe('render', () => {
  it('接受 digest 映像參照，拒絕標籤（含 latest）與缺 digest', () => {
    assert.equal(renderValues(VALID_ENV).ok, true);
    for (const image of [
      'ghcr.io/example-owner/open-4wd-governance-signer:latest',
      'ghcr.io/example-owner/open-4wd-governance-signer:sha-abc',
      'ghcr.io/example-owner/open-4wd-governance-signer',
      `ghcr.io/example-owner/open-4wd-governance-signer:latest@sha256:${'a'.repeat(63)}`,
    ]) {
      const result = renderValues({ ...VALID_ENV, SIGNER_IMAGE: image });
      assert.equal(result.ok, false, image);
    }
  });

  it('拒絕 development profile、缺 /p2p/ 的 bootstrap、不合法節點名稱', () => {
    assert.equal(renderValues({ ...VALID_ENV, SIGNER_PROFILE: 'development' }).ok, false);
    assert.equal(
      renderValues({ ...VALID_ENV, SIGNER_BOOTSTRAP: '/dns4/bootstrap.example.org/tcp/443/wss' })
        .ok,
      false,
    );
    assert.equal(renderValues({ ...VALID_ENV, SIGNER_BOOTSTRAP: '' }).ok, false);
    assert.equal(renderValues({ ...VALID_ENV, SIGNER_NODE_NAME: 'Bad Node' }).ok, false);
    assert.equal(renderValues({ ...VALID_ENV, SIGNER_PROFILE: 'public' }).ok, true);
  });

  it('渲染後沒有殘留佔位字串；未知佔位字串即失敗', () => {
    assert.throws(() => renderText('a: REPLACE_OTHER', {}), /unrendered/u);
    const out = mkdtempSync(join(tmpdir(), 'o4wd-signer-render-'));
    try {
      const files = renderManifests({ root: ROOT, out, env: VALID_ENV });
      assert.ok(files.includes('deployment.yaml') && files.includes('kustomization.yaml'));
      for (const file of files)
        assert.doesNotMatch(readFileSync(join(out, file), 'utf8'), /REPLACE_[A-Z]/u);
      const rendered = readFileSync(join(out, 'deployment.yaml'), 'utf8');
      assert.ok(rendered.includes(`image: ${VALID_ENV.SIGNER_IMAGE}`));
      assert.match(rendered, /kubernetes\.io\/hostname: signer-node-1/u);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
    assert.deepEqual(Object.keys(PLACEHOLDERS).sort(), [
      'REPLACE_BOOTSTRAP',
      'REPLACE_IMAGE',
      'REPLACE_NODE_NAME',
      'REPLACE_PROFILE',
    ]);
  });
});

describe('選用區段：來源檢查點證明 bundle', () => {
  // VALID_ENV 在沒有啟用任何選用區段時的渲染結果（SHA-256，換行為 LF）。
  // 更動 deploy/k8s 內選用區段以外的內容時，這份清單要一併更新。
  const BASE_OUTPUT_SHA256 = Object.freeze({
    'admin-job.yaml': 'a64302391ae9c4972f5dec7ee65a9c571ef1ad536b35e681fc2182bf44ab17ef',
    'deployment.yaml': '8426869cf6f5ceed59564833a97d79b787aa5b0f6e483f11deed68fca93c69e9',
    'kustomization.yaml': 'be21804595fd6fcf58ef4844d8482f80e0b7e398de828935762e0c60bf5eb35c',
    'namespace.yaml': 'dac9a54c7a6e5cb37ec37551842b10996d15f121e65b529cb2b4d328e91dc805',
    'networkpolicy.yaml': '4629132d6e189752ad0727830081ec79574f65261a8e6e5170254c792e832a83',
    'pvc.yaml': 'ff478e9ea56c5042bcb0edc239ebb7dba741ddee95274841e5e35fba09bc6f2c',
  });
  const digests = (rendered) =>
    Object.fromEntries(
      [...rendered].map(([file, text]) => [file, createHash('sha256').update(text).digest('hex')]),
    );
  const BUNDLE_ENV_LINES = [
    '            - name: SIGNER_INITIAL_CHECKPOINT_BUNDLE_FILE',
    '              value: /bundle/initial-checkpoint-bundle.json',
  ];
  const BUNDLE_MOUNT_LINES = [
    '            - name: initial-checkpoint-bundle',
    '              mountPath: /bundle/initial-checkpoint-bundle.json',
    '              readOnly: true',
  ];
  const BUNDLE_VOLUME_LINES = [
    '        - name: initial-checkpoint-bundle',
    '          hostPath:',
    '            path: /etc/open4wd-signer/initial-checkpoint-bundle.json',
    '            type: File',
  ];

  const withFlag = (value) => ({ ...VALID_ENV, SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED: value });

  it('SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED：true 啟用，false、空字串或沒有設定不啟用，前後空白不計', () => {
    assert.deepEqual(SECTIONS, {
      INITIAL_CHECKPOINT_BUNDLE: 'SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED',
    });
    assert.deepEqual(renderValues(VALID_ENV).sections, []);
    for (const value of ['true', ' true ', 'true\n', '\ttrue']) {
      const result = renderValues(withFlag(value));
      assert.equal(result.ok, true, JSON.stringify(value));
      assert.deepEqual(result.sections, ['INITIAL_CHECKPOINT_BUNDLE'], JSON.stringify(value));
    }
    for (const value of [undefined, '', ' ', 'false', ' false ', 'false\n']) {
      const result = renderValues(withFlag(value));
      assert.equal(result.ok, true, JSON.stringify(value));
      assert.deepEqual(result.sections, [], JSON.stringify(value));
    }
  });

  it('SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED：true、false 以外的值渲染失敗，錯誤訊息點名變數', () => {
    for (const value of [
      'TRUE',
      'True',
      'FALSE',
      '1',
      '0',
      'yes',
      'no',
      'on',
      'off',
      '"true"',
      "'true'",
      'true,false',
      'true false',
      'truex',
    ]) {
      const result = renderValues(withFlag(value));
      assert.equal(result.ok, false, JSON.stringify(value));
      assert.deepEqual(
        result.errors,
        ['SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED must be true or false'],
        JSON.stringify(value),
      );
      assert.throws(
        () => renderAll(withFlag(value)),
        /SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED must be true or false/u,
        JSON.stringify(value),
      );
    }
    // 與其他輸入的錯誤一併回報。
    const both = renderValues({ ...withFlag('yes'), SIGNER_PROFILE: 'development' });
    assert.equal(both.ok, false);
    assert.equal(both.errors.length, 2);
  });

  it('未啟用時的輸出逐位元組固定，不含 bundle 的掛載、變數與區段標記', () => {
    for (const env of [VALID_ENV, withFlag('false'), withFlag(''), withFlag(' false ')]) {
      const rendered = renderAll(env);
      assert.deepEqual(digests(rendered), BASE_OUTPUT_SHA256);
      for (const [file, text] of rendered)
        assert.doesNotMatch(text, /bundle|BUNDLE|OPTIONAL_/u, file);
    }
  });

  it('啟用時 deployment 與 admin job 都多出唯讀 hostPath 掛載與 bundle 檔的變數，其餘內容相同', () => {
    const base = renderAll(VALID_ENV);
    const rendered = renderAll(BUNDLE_ENV);
    assert.deepEqual([...rendered.keys()], [...base.keys()]);
    for (const file of ['deployment.yaml', 'admin-job.yaml']) {
      const text = rendered.get(file);
      // 多出的非註解行恰為變數、掛載與卷三段；未啟用時的每一行（含安全設定）都原樣出現。
      assert.deepEqual(
        withoutComments(addedLines(base.get(file), text)),
        [...BUNDLE_ENV_LINES, ...BUNDLE_MOUNT_LINES, ...BUNDLE_VOLUME_LINES],
        file,
      );
      // 變數在容器的 env 清單內。
      const envStart = text.indexOf('\n          env:\n');
      const mountsStart = text.indexOf('\n          volumeMounts:\n');
      const envAt = text.indexOf(`\n${BUNDLE_ENV_LINES.join('\n')}\n`);
      assert.ok(envStart !== -1 && envStart < envAt && envAt < mountsStart, file);
      // 掛載在 volumeMounts 內、緊接金鑰掛載，並標為唯讀。
      assert.ok(
        text.includes(
          [
            '          volumeMounts:',
            '            - name: data',
            '              mountPath: /data',
            '            - name: governance-key',
            '              mountPath: /key/governance.key',
            '              readOnly: true',
            ...BUNDLE_MOUNT_LINES,
            '            - name: tmp',
          ].join('\n'),
        ),
        file,
      );
      // 卷在 pod 的 volumes 內，是節點上的單一檔案。
      assert.match(
        text,
        /\n {6}volumes:\n(?: {8,}.*\n)* {8}- name: initial-checkpoint-bundle\n {10}hostPath:\n {12}path: \/etc\/open4wd-signer\/initial-checkpoint-bundle\.json\n {12}type: File\n/u,
        file,
      );
      assert.match(text, /readOnlyRootFilesystem: true/u, file);
      assert.match(text, /runAsUser: 10001/u, file);
    }
    // namespace 只多出註解；其餘 manifest 與未啟用時相同。
    assert.deepEqual(
      withoutComments(addedLines(base.get('namespace.yaml'), rendered.get('namespace.yaml'))),
      [],
    );
    assert.match(rendered.get('namespace.yaml'), /^# .*bundle/mu);
    for (const file of ['kustomization.yaml', 'networkpolicy.yaml', 'pvc.yaml'])
      assert.equal(rendered.get(file), base.get(file), file);
    for (const [file, text] of rendered)
      assert.doesNotMatch(text, /REPLACE_[A-Z]|OPTIONAL_/u, file);
  });

  it('啟用時其他輸入照樣檢查，不合法即失敗', () => {
    for (const override of [
      { SIGNER_IMAGE: 'ghcr.io/example-owner/open-4wd-governance-signer:latest' },
      { SIGNER_NODE_NAME: 'Bad Node' },
      { SIGNER_PROFILE: 'development' },
      { SIGNER_BOOTSTRAP: '' },
    ]) {
      assert.equal(renderValues({ ...BUNDLE_ENV, ...override }).ok, false);
      assert.throws(() => renderAll({ ...BUNDLE_ENV, ...override }));
    }
  });

  it('renderSections：啟用時保留內容、未啟用時整段移除，標記行都不輸出', () => {
    const text = [
      'a: 1',
      '  # OPTIONAL_BEGIN INITIAL_CHECKPOINT_BUNDLE',
      '  # 區段內的註解',
      '  b: 2',
      '  # OPTIONAL_END INITIAL_CHECKPOINT_BUNDLE',
      'c: 3',
      '',
    ].join('\n');
    assert.equal(renderSections(text, []), 'a: 1\nc: 3\n');
    assert.equal(
      renderSections(text, ['INITIAL_CHECKPOINT_BUNDLE']),
      'a: 1\n  # 區段內的註解\n  b: 2\nc: 3\n',
    );
    assert.equal(renderSections('a: 1\n# 一般註解\n', []), 'a: 1\n# 一般註解\n');
    // 換行為 CRLF 的文字：標記照樣辨認，保留的行維持 CRLF。
    const crlf = text.replaceAll('\n', '\r\n');
    assert.equal(renderSections(crlf, []), 'a: 1\r\nc: 3\r\n');
    assert.equal(
      renderSections(crlf, ['INITIAL_CHECKPOINT_BUNDLE']),
      'a: 1\r\n  # 區段內的註解\r\n  b: 2\r\nc: 3\r\n',
    );
    assert.equal(renderText(text, {}), 'a: 1\nc: 3\n');
    const withPlaceholder = text.replace('b: 2', 'b: REPLACE_X');
    assert.equal(
      renderText(withPlaceholder, { REPLACE_X: '9' }, ['INITIAL_CHECKPOINT_BUNDLE']),
      'a: 1\n  # 區段內的註解\n  b: 9\nc: 3\n',
    );
    // 未啟用的區段連同其中的佔位字串一併移除；啟用而沒有對應的值時照樣失敗。
    assert.equal(renderText(withPlaceholder, {}), 'a: 1\nc: 3\n');
    assert.throws(
      () => renderText(withPlaceholder, {}, ['INITIAL_CHECKPOINT_BUNDLE']),
      /unrendered/u,
    );
  });

  it('renderSections：未知名稱、不成對、巢狀或格式不符的標記即失敗', () => {
    const begin = '# OPTIONAL_BEGIN INITIAL_CHECKPOINT_BUNDLE';
    const end = '# OPTIONAL_END INITIAL_CHECKPOINT_BUNDLE';
    for (const sections of [[], ['INITIAL_CHECKPOINT_BUNDLE']]) {
      assert.throws(
        () => renderSections('# OPTIONAL_BEGIN OTHER\na: 1\n# OPTIONAL_END OTHER\n', sections),
        /unknown optional section/u,
      );
      assert.throws(() => renderSections(`${begin}\na: 1\n`, sections), /not closed/u);
      assert.throws(() => renderSections(`a: 1\n${end}\n`, sections), /without a matching begin/u);
      assert.throws(
        () => renderSections(`${begin}\n${begin}\na: 1\n${end}\n${end}\n`, sections),
        /begins inside/u,
      );
      for (const malformed of [
        '#OPTIONAL_BEGIN INITIAL_CHECKPOINT_BUNDLE',
        '# OPTIONAL_BEGIN  INITIAL_CHECKPOINT_BUNDLE',
        '# OPTIONAL_BEGIN INITIAL_CHECKPOINT_BUNDLE 說明',
        // 標記行尾不接受空白。
        '# OPTIONAL_BEGIN INITIAL_CHECKPOINT_BUNDLE ',
        '# OPTIONAL_BEGIN INITIAL_CHECKPOINT_BUNDLE\t',
        '# OPTIONAL_BEGIN INITIAL_CHECKPOINT_BUNDLE \r',
        '# OPTIONAL_BEGIN initial_checkpoint_bundle',
        '# OPTIONAL_END',
        'a: 1 # OPTIONAL_BEGIN INITIAL_CHECKPOINT_BUNDLE',
      ])
        assert.throws(
          () => renderSections(`${malformed}\na: 1\n`, sections),
          /malformed optional section marker/u,
          malformed,
        );
    }
  });

  it('manifest 的區段標記只用於 bundle：deployment 與 admin job 各三段，namespace 一段', () => {
    const expected = { 'deployment.yaml': 6, 'admin-job.yaml': 6, 'namespace.yaml': 2 };
    for (const file of repoFiles().filter((name) => name.startsWith('deploy/k8s/'))) {
      const markers = read(file).match(/^.*OPTIONAL_.*$/gmu) ?? [];
      for (const marker of markers)
        assert.match(marker, /^ *# OPTIONAL_(?:BEGIN|END) INITIAL_CHECKPOINT_BUNDLE$/u, file);
      assert.equal(markers.length, expected[file.slice('deploy/k8s/'.length)] ?? 0, file);
    }
  });

  it('workflow 只把啟用與否交給渲染步驟，不搬運 bundle 檔', () => {
    const workflow = read('.github/workflows/deploy.yml');
    // 變數出現恰一次，位於渲染步驟的 env（步驟名稱與它的 run 之間）。
    const passed = workflow.match(/^ *SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED:.*$/gmu) ?? [];
    assert.deepEqual(passed, [
      '          SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED: ${{ vars.SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED }}',
    ]);
    const stepStart = workflow.indexOf('      - name: Render manifests outside the checkout\n');
    const stepRun = workflow.indexOf('        run: node scripts/render.mjs --out ', stepStart);
    assert.ok(stepStart !== -1 && stepRun !== -1);
    const renderStep = workflow.slice(stepStart, stepRun);
    assert.equal(renderStep.match(/^ {6}- /gmu).length, 1);
    assert.match(renderStep, /^ {8}env:$/mu);
    assert.ok(renderStep.includes(passed[0]));
    const instructions = workflow
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    assert.doesNotMatch(
      instructions,
      /initial-checkpoint-bundle|BUNDLE_FILE|\bscp\b|\brsync\b|kubectl cp|configmap/iu,
    );
  });

  it('systemd：範本的 bundle 設定是註解行，建議位置在 unit 的唯讀路徑內', () => {
    const env = read('deploy/systemd/signer.env.example');
    assert.match(
      env,
      /^# SIGNER_INITIAL_CHECKPOINT_BUNDLE_FILE=\/etc\/open4wd-signer\/initial-checkpoint-bundle\.json$/mu,
    );
    assert.doesNotMatch(env, /^SIGNER_INITIAL_CHECKPOINT_BUNDLE_FILE=/mu);
    const unit = read('deploy/systemd/open4wd-governance-signer.service');
    assert.match(unit, /^ReadOnlyPaths=(?:\S+ )*\/etc\/open4wd-signer(?: \S+)*$/mu);
    assert.match(unit, /^ProtectHome=yes$/mu);
    assert.match(unit, /^PrivateTmp=yes$/mu);
    assert.match(read('deploy/systemd/README.md'), /^## 鏈重生後的新鏈$/mu);
    assert.match(read('README.md'), /^## 鏈重生後的新鏈$/mu);
  });

  it('README 寫出部署變數、節點上的路徑與容器內的路徑', () => {
    const readme = read('README.md');
    const section = readme.slice(readme.indexOf('\n## 鏈重生後的新鏈\n'));
    for (const text of [
      '`SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED`',
      '`SIGNER_INITIAL_CHECKPOINT_BUNDLE_FILE`',
      '`/etc/open4wd-signer/initial-checkpoint-bundle.json`',
      '`/bundle/initial-checkpoint-bundle.json`',
    ])
      assert.ok(section.includes(text), text);
    assert.match(readme, /^\| 變數 +\| `SIGNER_INITIAL_CHECKPOINT_BUNDLE_ENABLED` +\| /mu);
  });

  it('admin job 的使用步驟是先渲染再調整 args，不指示直接複製範本', () => {
    const header = read('deploy/k8s/admin-job.yaml').split(/^apiVersion:/mu)[0];
    assert.match(header, /npm run render -- --out /u);
    assert.doesNotMatch(header, /複製本檔|填入 REPLACE_/u);
    // clear-halt、resync 不接受 --dry-run，以不帶 --confirm 的一次執行取得確認字串。
    assert.match(header, /clear-halt、resync 先不帶 --confirm 執行一次/u);
    assert.match(header, /npm 以 repo 根目錄解析相對路徑/u);
    const readme = read('README.md');
    const admin = readme.slice(
      readme.indexOf('\n## 管理指令\n'),
      readme.indexOf('\n### release-lock 的殘餘風險'),
    );
    assert.match(admin, /npm run render -- --out /u);
  });
});

describe('deploy workflow', () => {
  const workflow = read('.github/workflows/deploy.yml');

  it('只手動觸發、變數閘、限預設分支、最小權限', () => {
    assert.match(workflow, /^on:\n {2}workflow_dispatch:\n\n/mu);
    assert.doesNotMatch(
      workflow,
      /^ {2}(push|pull_request|pull_request_target|schedule|workflow_run):/mu,
    );
    assert.match(workflow, /^ {4}if: vars\.SIGNER_DEPLOY_ENABLED == 'true'$/mu);
    assert.match(workflow, /test "\$\{REF\}" = "refs\/heads\/\$\{DEFAULT_BRANCH\}"/u);
    assert.match(workflow, /^permissions:\n {2}contents: read$/mu);
    assert.doesNotMatch(workflow, /write$/mu);
  });

  it('永不接觸金鑰：secrets 只有 KUBE_CONFIG，不引用任何金鑰變數', () => {
    assert.deepEqual([...new Set(workflow.match(/secrets\.[A-Z_]+/gu))], ['secrets.KUBE_CONFIG']);
    assert.doesNotMatch(workflow, /SIGNER_KEY|MNEMONIC|governance\.key/iu);
    assert.match(workflow, /node --test 'scripts\/\*\.test\.mjs'/u);
    assert.match(workflow, /node scripts\/render\.mjs --out "\$RUNNER_TEMP\//u);
  });

  it('外部 action 一律鎖 40 位 commit SHA 並附版本註解', () => {
    const uses = [...workflow.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)(?:\s+#\s*(\S+))?\s*$/gmu)];
    assert.ok(uses.length > 0);
    for (const [, reference, comment] of uses) {
      assert.match(reference, /^[^@\s]+@[0-9a-f]{40}$/u);
      assert.match(comment ?? '', /^v\d+(?:\.\d+)*$/u);
    }
  });
});

describe('systemd 與 repo 衛生', () => {
  it('service 以非 root 帳號執行 run、不監聽、加固並避免設定錯誤時無限重啟', () => {
    const unit = read('deploy/systemd/open4wd-governance-signer.service');
    assert.match(unit, /^User=open4wd-signer$/mu);
    assert.match(unit, /^ExecStart=\/usr\/bin\/node \/opt\/open4wd-signer\/main\.mjs run$/mu);
    assert.match(unit, /^NoNewPrivileges=yes$/mu);
    assert.match(unit, /^ProtectSystem=strict$/mu);
    assert.match(unit, /^RestartPreventExitStatus=2 3 5$/mu);
    assert.doesNotMatch(unit, /SIGNER_LISTEN|ListenStream|User=root/u);
    const env = read('deploy/systemd/signer.env.example');
    assert.match(env, /^SIGNER_HEALTH_HOST=127\.0\.0\.1$/mu);
    assert.doesNotMatch(env, /^SIGNER_LISTEN=/mu);
    assert.doesNotMatch(env, /^SIGNER_KEY=|^OPEN4WD_PROFILE=development$/mu);
  });

  it('不含真實 IP、email 或本機路徑', () => {
    for (const file of repoFiles().filter((name) => name !== 'LICENSE')) {
      const text = read(file);
      const ips = (text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu) ?? []).filter(
        (ip) => ip !== '127.0.0.1' && ip !== '0.0.0.0',
      );
      assert.deepEqual(ips, [], file);
      assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u, file);
      assert.doesNotMatch(text, /[A-Z]:\\Users\\|\/home\/[a-z]|\/Users\/[a-z]/u, file);
    }
  });
});
