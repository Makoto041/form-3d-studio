// scripts/ci-browser-deps.sh の回帰試験。sudo・npx・apt-get・dpkg は一時ディレクトリのスタブに差し替え（PATH の先頭）、
// 本物は呼ばない（システムを変えない）。実ランナーでの異常時の挙動は未実証で、ここで確かめるのはスタブ上の終了コードと回数まで。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'ci-browser-deps.sh');

const STUBS = {
  // 引数を記録して、そのまま実行する（env → npx / dpkg のスタブへ届く）
  sudo: '#!/bin/bash\necho "sudo $*" >> "$STUB_LOG"\nexec "$@"\n',
  npx: `#!/bin/bash
echo "npx $*" >> "$STUB_LOG"
case "$*" in
  *install-deps*)
    n=$(grep -c '^npx .*install-deps' "$STUB_LOG")
    mode=$(echo "\${STUB_DEPS_SEQ:-ok}" | cut -d, -f"$n")
    [ -n "$mode" ] || mode=ok ;;
  *) mode=\${STUB_CHROMIUM:-ok} ;;
esac
case "$mode" in ok) exit 0 ;; fail) exit 1 ;; hang) exec sleep 30 ;; esac
`,
  dpkg: `#!/bin/bash
echo "dpkg $*" >> "$STUB_LOG"
case "\${STUB_DPKG:-ok}" in ok) exit 0 ;; fail) exit 1 ;; hang) exec sleep 30 ;; esac
`,
  'apt-get': '#!/bin/bash\necho "apt-get $*" >> "$STUB_LOG"\ncat "$STUB_URIS_FILE"\n',
};

const UBUNTU_URIS = "'http://azure.archive.ubuntu.com/ubuntu/dists/resolute/InRelease' x 0 \n";

function setup({ uris = UBUNTU_URIS, sources = true, mirrors } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-deps-test-'));
  const bin = path.join(dir, 'bin');
  const src = path.join(dir, 'sources.list.d');
  fs.mkdirSync(bin);
  fs.mkdirSync(src);
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  if (sources) fs.writeFileSync(path.join(src, 'ubuntu.sources'), 'Types: deb\nURIs: http://azure.archive.ubuntu.com/ubuntu/\n');
  let mirrorPath = path.join(dir, 'apt-mirrors.txt');
  if (mirrors !== undefined) fs.writeFileSync(mirrorPath, mirrors);
  fs.writeFileSync(path.join(dir, 'uris.txt'), uris.replaceAll('@MIRRORS@', mirrorPath));
  fs.writeFileSync(path.join(dir, 'calls.log'), '');
  return { dir, bin, src };
}

function run(ctx, env = {}) {
  const t0 = Date.now();
  const r = spawnSync('bash', [script], {
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      PATH: `${ctx.bin}:${process.env.PATH}`,
      STUB_LOG: path.join(ctx.dir, 'calls.log'),
      STUB_URIS_FILE: path.join(ctx.dir, 'uris.txt'),
      APT_SOURCES_DIR: ctx.src,
      ATTEMPT_TIMEOUT: '0.5',
      CLEANUP_TIMEOUT: '0.5',
      CHROMIUM_TIMEOUT: '5',
      ...env,
    },
  });
  const calls = fs.readFileSync(path.join(ctx.dir, 'calls.log'), 'utf8').split('\n').filter(Boolean);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
  const count = (re) => calls.filter((c) => re.test(c)).length;
  return { ...r, calls, ms: Date.now() - t0, deps: count(/^npx .*install-deps/), dpkg: count(/^dpkg /) };
}

test('ci-browser-deps: (a) 1 回目で成功 → 終了 0、install-deps 1 回、後始末 0 回', () => {
  const r = run(setup());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.deps, 1);
  assert.equal(r.dpkg, 0);
  assert.ok(r.calls.some((c) => /^npx --no-install playwright install chromium$/.test(c)), 'Chromium の取得は 1 回呼ばれる');
});

test('ci-browser-deps: (b) 1 回目失敗 → 後始末成功 → 2 回目成功 → 終了 0、2 回', () => {
  const r = run(setup(), { STUB_DEPS_SEQ: 'fail,ok' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.deps, 2);
  assert.equal(r.dpkg, 1);
  assert.ok(r.calls.some((c) => /^dpkg --configure -a$/.test(c)));
});

test('ci-browser-deps: (c) 1 回目が時間切れ → 後始末成功 → 2 回目成功 → 終了 0', () => {
  const r = run(setup(), { STUB_DEPS_SEQ: 'hang,ok' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.deps, 2);
  assert.equal(r.dpkg, 1);
  assert.ok(r.ms < 15000, `所要 ${r.ms}ms`);
});

test('ci-browser-deps: (d) 2 回とも失敗 → 終了 非 0、ちょうど 2 回（3 回目はない）', () => {
  for (const seq of ['fail,fail,ok', 'hang,hang,ok', 'fail,hang,ok']) {
    const r = run(setup(), { STUB_DEPS_SEQ: seq });
    assert.notEqual(r.status, 0, seq);
    assert.equal(r.deps, 2, seq);
    assert.equal(r.dpkg, 1, seq);
  }
});

test('ci-browser-deps: (e) 後始末が失敗 → 終了 非 0、2 回目を試さない', () => {
  const r = run(setup(), { STUB_DEPS_SEQ: 'fail,ok', STUB_DPKG: 'fail' });
  assert.notEqual(r.status, 0);
  assert.equal(r.deps, 1);
  assert.equal(r.dpkg, 1);
  assert.match(r.stderr, /後始末/);
});

test('ci-browser-deps: (f) 後始末が時間切れ → 終了 非 0、2 回目を試さない（無制限に待たない）', () => {
  const r = run(setup(), { STUB_DEPS_SEQ: 'fail,ok', STUB_DPKG: 'hang' });
  assert.notEqual(r.status, 0);
  assert.equal(r.deps, 1);
  assert.equal(r.dpkg, 1);
  assert.match(r.stderr, /時間切れ/);
  assert.ok(r.ms < 15000, `所要 ${r.ms}ms（スタブは 30 秒眠る）`);
});

test('ci-browser-deps: Chromium の取得が時間切れ・失敗 → 終了 非 0、依存は入れない', () => {
  for (const mode of ['hang', 'fail']) {
    const r = run(setup(), { STUB_CHROMIUM: mode, CHROMIUM_TIMEOUT: '0.5' });
    assert.notEqual(r.status, 0, mode);
    assert.equal(r.deps, 0, mode);
    assert.ok(r.ms < 15000, `所要 ${r.ms}ms`);
  }
});

test('ci-browser-deps: (g) 意図外の取得先がある → 終了 非 0、Chromium も install-deps も呼ばない', () => {
  const uris = UBUNTU_URIS + "'https://packages.microsoft.com/repos/x/InRelease' y 0 \n";
  for (const u of [uris, "'http://azure.archive.ubuntu.com.evil.example/x' y 0\n", "'http://evilubuntu.com/x' y 0\n", "'http://a@evil.example/ubuntu.com/' y 0\n"]) {
    const r = run(setup({ uris: u + UBUNTU_URIS }));
    assert.notEqual(r.status, 0, u);
    assert.equal(r.calls.filter((c) => c.startsWith('npx')).length, 0, u);
    assert.match(r.stderr, /意図しない取得先/);
  }
});

test('ci-browser-deps: ミラー一覧（mirror+file）は中身を読む。Ubuntu だけなら通り、他が混ざれば失敗', () => {
  const uris = "'mirror+file:@MIRRORS@/dists/resolute/InRelease' x 0\n";
  const ok = run(setup({ uris, mirrors: 'http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\nhttp://archive.ubuntu.com/ubuntu/\n' }));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.deps, 1);
  const bad = run(setup({ uris, mirrors: 'http://azure.archive.ubuntu.com/ubuntu/\nhttp://mirror.example.org/ubuntu/\n' }));
  assert.notEqual(bad.status, 0);
  assert.equal(bad.calls.filter((c) => c.startsWith('npx')).length, 0);
});

test('ci-browser-deps: スキームが読める別の書き方（mirror+http・tor+http・mirror://・ftp://・大文字・実体のないミラー一覧）は拒否し、何も入れない', () => {
  for (const uri of ['mirror+http://evil.example/m.txt/dists/x/InRelease', 'mirror+https://evil.example/m.txt/dists/x/InRelease', 'tor+http://evil.example/ubuntu/dists/x/InRelease', 'mirror://evil.example/m.txt/dists/x/InRelease', 'ftp://odd.example/x', 'HTTP://archive.ubuntu.com/ubuntu/dists/x/InRelease', 'mirror+file:/nonexistent-ci-deps-test/list.txt/dists/x/InRelease']) {
    const r = run(setup({ uris: `${UBUNTU_URIS}'${uri}' y 0\n` }));
    assert.notEqual(r.status, 0, uri);
    assert.match(r.stderr, /意図しない取得先/, uri);
    assert.equal(r.calls.filter((c) => c.startsWith('npx')).length, 0, uri);
  }
});

test('ci-browser-deps: スキームが読めない行だけ「確認できなかった」と出して通す。確認できた Ubuntu が 0 件なら失敗', () => {
  const mixed = run(setup({ uris: `${UBUNTU_URIS}'???' y 0\n` }));
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.match(mixed.stderr, /確認できなかった/);
  const none = run(setup({ uris: "'???' y 0\n" }));
  assert.notEqual(none.status, 0);
  assert.equal(none.calls.filter((c) => c.startsWith('npx')).length, 0);
});

test('ci-browser-deps: 空のミラー一覧は拒否する', () => {
  const r = run(setup({ uris: "'mirror+file:@MIRRORS@/dists/resolute/InRelease' x 0\n", mirrors: '# 何もない\n\n' }));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ミラー一覧が空/);
  assert.equal(r.calls.filter((c) => c.startsWith('npx')).length, 0);
});

test('ci-browser-deps: URI に認証情報があっても、ログに出さない（失敗に倒れる）', () => {
  const r = run(setup({ uris: `${UBUNTU_URIS}'https://someuser:dummyvalue@archive.ubuntu.com/ubuntu/dists/x/InRelease' y 0\n` }));
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /dummyvalue|someuser/);
});

test('ci-browser-deps: (h) Ubuntu の配布元の定義がない → 終了 非 0（何も入れない）', () => {
  const r = run(setup({ sources: false }));
  assert.notEqual(r.status, 0);
  assert.equal(r.calls.length, 0);
});

test('ci-browser-deps: (i) 署名の検証を弱める設定を含まない（静的な確認）', () => {
  const src = fs.readFileSync(script, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  for (const re of [/allow-unauthenticated/i, /trusted=yes/i, /AllowInsecureRepositories/i, /AllowDowngradeToInsecure/i, /AllowUnauthenticated/i, /--force-yes/i, /Verify-Peer\s+"false"/i, /\[trusted/i]) {
    assert.doesNotMatch(src, re);
  }
});

test('ci-browser-deps: root で動かす段の時間上限は sudo の内側に置く（一般ユーザーの timeout は root の処理を止められない）', () => {
  const src = fs.readFileSync(script, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(src, /timeout\b[^\n|;&]*\bsudo\b/); // timeout … sudo … の順は使わない
  const sudoLines = src.split('\n').filter((l) => /\bsudo\b/.test(l));
  assert.equal(sudoLines.length, 2);
  for (const l of sudoLines) assert.match(l, /\bsudo timeout -k \d+ "\$[A-Z_]+_TIMEOUT" /);
});

// --- ログに秘密を出さない（公開リポジトリの CI ログに残るため）。生の値は stdout・stderr のどちらにも出ないこと ---
const noLeak = (r, ...secrets) => {
  const out = `${r.stdout}\n${r.stderr}`;
  for (const s of secrets) assert.ok(!out.includes(s), `ログに ${s} が出ている:\n${out}`);
};
const MIRROR_URI = "'mirror+file:@MIRRORS@/dists/resolute/InRelease' x 0\n";

test('ci-browser-deps: ログに秘密を出さない (a) ミラー一覧の中の認証情報つき非 Ubuntu 行 → 拒否、どこにも出ない', () => {
  for (const line of ['https://user:secret@evil.example/ubuntu', 'https://user:p@ssSECRET@evil.example/ubuntu\tpriority:1']) {
    const r = run(setup({ uris: MIRROR_URI, mirrors: `http://azure.archive.ubuntu.com/ubuntu/\n${line}\n` }));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Ubuntu 以外の取得先/);
    assert.equal(r.calls.filter((c) => c.startsWith('npx')).length, 0);
    noLeak(r, 'secret', 'SECRET', 'user:');
  }
});

test('ci-browser-deps: ログに秘密を出さない (b) 取得先そのものが認証情報つきの非 Ubuntu → 拒否、どこにも出ない', () => {
  for (const u of ['https://user:secret@evil.example/ubuntu/dists/x/InRelease', 'mirror+https://user:secret@evil.example/m.txt/dists/x/InRelease', 'mirror+file://user:secret@nonexistent-ci-deps-test/list.txt/dists/x/InRelease']) {
    const r = run(setup({ uris: `${UBUNTU_URIS}'${u}' y 0\n` }));
    assert.notEqual(r.status, 0, u);
    assert.match(r.stderr, /意図しない取得先/);
    noLeak(r, 'secret');
  }
});

test('ci-browser-deps: ログに秘密を出さない (c) 解釈できない行（取得先の出力・ミラー一覧）の中身は出ない', () => {
  const a = run(setup({ uris: `${UBUNTU_URIS}'???SECRETTOKEN' y 0\nSECRETTOKEN-stray-line\n'//u:SECRETTOKEN@x.example/a' y 0\n` }));
  assert.equal(a.status, 0, a.stderr); // 判定は変えない: 確認できなかった扱いで通る
  assert.match(a.stderr, /確認できなかった/);
  assert.match(a.stdout, /解釈できない行が 3 件/);
  noLeak(a, 'SECRETTOKEN');
  const b = run(setup({ uris: MIRROR_URI, mirrors: 'http://azure.archive.ubuntu.com/ubuntu/\nSECRETTOKEN-bare-line\n' }));
  assert.notEqual(b.status, 0);
  assert.match(b.stderr, /解釈できない行/);
  noLeak(b, 'SECRETTOKEN');
});

test('ci-browser-deps: ログに秘密を出さない (d) クエリ・フラグメントに入った秘密は出ない（Ubuntu の URL でも、拒否される URL でも）', () => {
  const ok = run(setup({ uris: `${UBUNTU_URIS}'http://archive.ubuntu.com/ubuntu/dists/x/InRelease?token=QSECRET#FSECRET' y 0\n` }));
  assert.equal(ok.status, 0, ok.stderr);
  noLeak(ok, 'QSECRET', 'FSECRET');
  for (const u of ['https://evil.example/ubuntu?token=QSECRET', 'ftp://odd.example/x?key=QSECRET', 'mirror+file:/nonexistent-ci-deps-test/l.txt?token=QSECRET/dists/x/InRelease']) {
    const r = run(setup({ uris: `${UBUNTU_URIS}'${u}' y 0\n` }));
    assert.notEqual(r.status, 0, u);
    noLeak(r, 'QSECRET');
  }
  const m = run(setup({ uris: MIRROR_URI, mirrors: 'https://evil.example/ubuntu?token=QSECRET\n' }));
  assert.notEqual(m.status, 0);
  noLeak(m, 'QSECRET');
});

test('ci-browser-deps: ログに秘密を出さない (e) apt の標準エラー・xtrace・ファイル名・ミラー一覧のパスからも出ない', () => {
  // apt-get が失敗し、標準エラーに認証情報つき URL と URL でない行を出す
  const failing = setup();
  fs.writeFileSync(path.join(failing.bin, 'apt-get'), '#!/bin/bash\necho "E: Failed https://u:ESECRET@host.example/x?k=ESECRET2" >&2\necho "E: Malformed entry 1 in list file" >&2\necho "E: x scheme:eu:ESECRET3@h" >&2\nexit 1\n', { mode: 0o755 });
  const f = run(failing);
  assert.notEqual(f.status, 0);
  noLeak(f, 'ESECRET');
  assert.match(f.stderr, /Malformed entry/); // 設定の誤りは読める
  // bash -x でも、実行内容（取得先の変数）を出さない
  const x = setup({ uris: `${UBUNTU_URIS}'https://user:XSECRET@evil.example/ubuntu' y 0\n` });
  const t = spawnSync('bash', ['-x', script], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PATH: `${x.bin}:${process.env.PATH}`, STUB_LOG: path.join(x.dir, 'calls.log'), STUB_URIS_FILE: path.join(x.dir, 'uris.txt'), APT_SOURCES_DIR: x.src, SHELLOPTS: 'xtrace' },
  });
  fs.rmSync(x.dir, { recursive: true, force: true });
  assert.notEqual(t.status, 0);
  noLeak(t, 'XSECRET');
  // 外す配布元のファイル名に特殊文字があっても、安全な文字だけにして出す
  const names = setup();
  fs.writeFileSync(path.join(names.src, 'evil$(x)TOKEN;name.list'), 'deb http://example.org/ x y\n');
  const n = run(names);
  assert.equal(n.status, 0, n.stderr);
  assert.doesNotMatch(n.stdout, /[$();]/);
  // ミラー一覧のパスは出さない
  const m = setup({ uris: MIRROR_URI, mirrors: '# 空\n' });
  const mp = path.join(m.dir, 'apt-mirrors.txt');
  const r = run(m);
  assert.notEqual(r.status, 0);
  assert.ok(!r.stderr.includes(mp) && !r.stderr.includes(path.basename(m.dir)), r.stderr); // 取得先の一覧（伏せ済み）には出てよい。エラー文には出さない
});

// --- 確認側と apt の区切りの違い: ホストの直後で切れても Ubuntu と読まない（ホストの後ろに / を要求） ---
const SEP_CASES = {
  '取得先の行（引用符の直後）': { uris: `${UBUNTU_URIS}'https://archive.ubuntu.com' @evil.example/x' y 0\n` },
  'ミラー一覧（空白の直後）': { uris: MIRROR_URI, mirrors: 'http://azure.archive.ubuntu.com/ubuntu/\nhttps://archive.ubuntu.com @u:SEPSECRET@evil.example/x\n' },
  'ミラー一覧（# の直後）': { uris: MIRROR_URI, mirrors: 'http://azure.archive.ubuntu.com/ubuntu/\nhttps://archive.ubuntu.com#@u:SEPSECRET@evil.example/x\n' },
};
for (const [name, c] of Object.entries(SEP_CASES)) {
  test(`ci-browser-deps: Ubuntu のホストの直後が区切り文字で、その後ろに別のホストが続く形は拒否する: ${name}`, () => {
    const r = run(setup(c));
    assert.equal(r.status, 1);
    assert.equal(r.calls.filter((c2) => c2.startsWith('npx')).length, 0);
    noLeak(r, 'SEPSECRET');
  });
}

test('ci-browser-deps: / で終わらない Ubuntu のホストだけの URL は拒否する（ホストの後ろに / を要求するため）', () => {
  const r = run(setup({ uris: `${UBUNTU_URIS}'http://archive.ubuntu.com' y 0\n` }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /意図しない取得先/);
  assert.equal(r.calls.filter((c) => c.startsWith('npx')).length, 0);
});

test('ci-browser-deps: 伏せる処理の抜け（パスワードの \' ・/、:// のない scheme:user:pass@、スキームのない行）', () => {
  for (const u of ["https://u:PWSECRET'x@evil.example/a", 'https://u:PW/SECRET@evil.example/a', 'scheme:u:PWSECRET@evil.example', '//u:PWSECRET@evil.example/a']) {
    const r = run(setup({ uris: `${UBUNTU_URIS}'${u}' y 0\n`.replace(/^/, '') }));
    noLeak(r, 'PWSECRET', 'SECRET@');
  }
  const m = run(setup({ uris: MIRROR_URI, mirrors: "scheme:u:PWSECRET@evil.example\n" }));
  assert.notEqual(m.status, 0);
  noLeak(m, 'PWSECRET');
});
