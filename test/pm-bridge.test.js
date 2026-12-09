// PM 連携（scripts/pm-bridge.js）のテスト。GitHub には一切触れず、gh の代わりに差し替えた実行関数を使う。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTask, createBridge, createGh, makeMarker, decide, loadConfig } from '../scripts/pm-bridge.js';

const config = loadConfig();
const NOW = Date.parse('2026-12-10T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
const GOOD_BODY = '## 目的\nトレーを作る\n\n## 完了条件\nテストが通る\n';

// 簡易 GitHub。issues: [{number, ...}], comments: {n: [...]}, events: {n: [...]}
function fakeGh({ issues = [], comments = {}, events = {}, deleteStatus = null } = {}) {
  const calls = [];
  const gh = async (method, path, body) => {
    calls.push({ method, path, body });
    const url = new URL(`https://x/${path}`);
    const parts = url.pathname.split('/').filter(Boolean); // repos, owner, name, issues, ...
    const page = Number(url.searchParams.get('page') ?? 1);
    const slice = (rows) => rows.slice((page - 1) * 100, page * 100);
    if (method === 'GET' && parts.length === 4 && parts[3] === 'issues') {
      const state = url.searchParams.get('state');
      const label = url.searchParams.get('labels');
      return slice(issues.filter((i) => (state === 'all' || i.state === state)
        && (!label || (i.labels ?? []).includes(label))
        && (!url.searchParams.get('since') || Date.parse(i.updated_at ?? i.created_at) >= Date.parse(url.searchParams.get('since')))));
    }
    const n = Number(parts[4]);
    if (method === 'GET' && parts[5] === 'comments') return slice(comments[n] ?? []);
    if (method === 'GET' && parts[5] === 'events') return slice(events[n] ?? []);
    if (method === 'DELETE' && parts[5] === 'labels') {
      if (deleteStatus) { const e = new Error('gone'); e.status = deleteStatus; throw e; }
      return [];
    }
    if (method === 'POST' && parts[5] === 'comments') {
      (comments[n] ??= []).push({ user: { login: 'Makoto041' }, body: body.body, created_at: new Date(NOW).toISOString() });
      return {};
    }
    throw new Error(`想定外の呼び出し: ${method} ${path}`);
  };
  return { gh, calls, comments, writes: () => calls.filter((c) => c.method !== 'GET') };
}

const issue = (n, extra = {}) => ({
  number: n, title: `タスク${n}`, html_url: `https://github.com/x/${n}`, state: 'open', body: GOOD_BODY,
  user: { login: 'Makoto041' }, labels: ['claude:ready'], created_at: hoursAgo(100 - n), updated_at: hoursAgo(1), ...extra,
});
const labeledBy = (login = 'Makoto041') => [{ event: 'labeled', label: { name: 'claude:ready' }, actor: { login } }];
const comment = (kind, attempt, hAgo, { login = 'Makoto041', status = 'x' } = {}) => ({
  user: { login }, body: `${makeMarker(kind, attempt, status)}\n本文`, created_at: hoursAgo(hAgo),
});
const bridgeOf = (fake) => createBridge({ gh: fake.gh, now: () => NOW, config });

test('parseTask: 正常', () => {
  const r = parseTask(`${GOOD_BODY}\n## 範囲\nscripts/\n## 範囲外\nUI\n## 制約\n依存なし\n## 参考\n#1\n`, { title: 'T' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.task, { title: 'T', goal: 'トレーを作る', scope: 'scripts/', outOfScope: 'UI', done: 'テストが通る', constraints: '依存なし', refs: '#1', extra: {} });
});

test('parseTask: 必須欠け・空・本文なし', () => {
  assert.equal(parseTask('## 目的\nあ\n').ok, false);
  assert.match(parseTask('## 目的\nあ\n').problems.join(), /完了条件/);
  assert.match(parseTask('## 目的\n\n## 完了条件\nい\n').problems.join(), /目的.*空/);
  assert.equal(parseTask('').ok, false);
  assert.equal(parseTask(undefined).ok, false);
});

test('parseTask: 上限超過', () => {
  const r = parseTask(`${GOOD_BODY}${'あ'.repeat(100)}`, { maxBodyChars: 50 });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /長すぎ/);
});

test('parseTask: HTML コメント除去と未知の見出し', () => {
  const r = parseTask('<!-- ## 目的\n偽 -->\n## 目的\n本物<!-- 隠し -->\n## 完了条件\nOK\n## メモ\nどうでもいい\n## constructor\nx\n');
  assert.equal(r.ok, true);
  assert.equal(r.task.goal, '本物');
  assert.deepEqual(r.task.extra, { メモ: 'どうでもいい', constructor: 'x' });
});

test('next: 適格 1 件で claim（DELETE の後にコメント）', async () => {
  const fake = fakeGh({ issues: [issue(1)], events: { 1: labeledBy() } });
  const r = await bridgeOf(fake).next({ claim: true });
  assert.equal(r.action, 'run');
  assert.equal(r.attempt, 1);
  assert.equal(r.issue.number, 1);
  assert.equal(r.task.goal, 'トレーを作る');
  const w = fake.writes();
  assert.equal(w.length, 2);
  assert.equal(w[0].method, 'DELETE');
  assert.match(w[0].path, /^repos\/Makoto041\/form-3d-studio\/issues\/1\/labels\/claude%3Aready$/);
  assert.equal(w[1].method, 'POST');
  assert.match(w[1].path, /issues\/1\/comments$/);
  assert.ok(w[1].body.body.startsWith('<!-- form-pm-bridge:v1 kind=claim attempt=1 status=started -->\n'));
  assert.match(w[1].body.body, /試行 1 \/ 上限 2/);
});

test('next: --claim なしは一切書き込まない', async () => {
  const fake = fakeGh({ issues: [issue(1), issue(2, { body: '' })], events: { 1: labeledBy(), 2: labeledBy() } });
  const r = await bridgeOf(fake).next();
  assert.equal(r.action, 'run');
  assert.equal(r.claimed, false);
  assert.equal(fake.writes().length, 0);
});

test('next: DELETE が 404 なら lost_race で何も投稿しない', async () => {
  const fake = fakeGh({ issues: [issue(1)], events: { 1: labeledBy() }, deleteStatus: 404 });
  const r = await bridgeOf(fake).next({ claim: true });
  assert.equal(r.action, 'lost_race');
  assert.deepEqual(fake.writes().map((c) => c.method), ['DELETE']);
});

test('next: 作者が許可外なら実行せず rejected を 1 回だけ', async () => {
  const fake = fakeGh({ issues: [issue(1, { user: { login: 'mallory' } })], events: { 1: labeledBy() } });
  const b = bridgeOf(fake);
  const r = await b.next({ claim: true });
  assert.equal(r.action, 'none');
  assert.deepEqual(r.reasons, [{ issue: 1, reason: 'author_not_allowed' }]);
  const w = fake.writes();
  assert.deepEqual(w.map((c) => c.method), ['DELETE', 'POST']);
  assert.match(w[1].body.body, /kind=rejected attempt=0 status=author_not_allowed/);
  // 二重に投稿しない
  await b.next({ claim: true });
  assert.equal(fake.writes().filter((c) => c.method === 'POST').length, 1);
});

test('next: ラベルを付けた人が許可外・見つからない', async () => {
  for (const events of [labeledBy('mallory'), []]) {
    const fake = fakeGh({ issues: [issue(1)], events: { 1: events } });
    const r = await bridgeOf(fake).next();
    assert.equal(r.action, 'none');
    assert.equal(r.reasons[0].reason, 'label_actor_not_allowed');
  }
  // 最後の labeled だけを見る
  const fake = fakeGh({ issues: [issue(1)], events: { 1: [...labeledBy(), ...labeledBy('mallory')] } });
  assert.equal((await bridgeOf(fake).next()).reasons[0].reason, 'label_actor_not_allowed');
});

test('next: 書式不正は理由つきで rejected、次の Issue へ進む', async () => {
  const fake = fakeGh({ issues: [issue(1, { body: '## 目的\nだけ' }), issue(2)], events: { 1: labeledBy(), 2: labeledBy() } });
  const r = await bridgeOf(fake).next({ claim: true });
  assert.equal(r.action, 'run');
  assert.equal(r.issue.number, 2);
  const posts = fake.writes().filter((c) => c.method === 'POST');
  assert.match(posts[0].body.body, /status=invalid_format/);
  assert.match(posts[0].body.body, /完了条件/);
});

test('next: 試行上限', async () => {
  const fake = fakeGh({ issues: [issue(1)], events: { 1: labeledBy() }, comments: { 1: [comment('claim', 1, 30), comment('result', 1, 29), comment('claim', 2, 20), comment('result', 2, 19)] } });
  const r = await bridgeOf(fake).next();
  assert.equal(r.reasons[0].reason, 'attempts_exhausted');
});

test('next: 2 回目の試行は attempt=2', async () => {
  const fake = fakeGh({ issues: [issue(1)], events: { 1: labeledBy() }, comments: { 1: [comment('claim', 1, 30), comment('result', 1, 29)] } });
  assert.equal((await bridgeOf(fake).next()).attempt, 2);
});

test('next: busy（新しい claim に result なし）と stale', async () => {
  const busy = fakeGh({ issues: [issue(1), issue(2, { labels: [] })], events: { 1: labeledBy() }, comments: { 2: [comment('claim', 1, 2)] } });
  const r = await bridgeOf(busy).next({ claim: true });
  assert.equal(r.action, 'none');
  assert.equal(r.global, 'busy');
  assert.equal(busy.writes().length, 0);
  // result で閉じていれば busy ではない
  const done = fakeGh({ issues: [issue(1), issue(2, { labels: [] })], events: { 1: labeledBy() }, comments: { 2: [comment('claim', 1, 2), comment('result', 1, 1)] } });
  assert.equal((await bridgeOf(done).next()).action, 'run');
  // 6 時間超の claim は放棄とみなす
  const stale = fakeGh({ issues: [issue(1), issue(2, { labels: [] })], events: { 1: labeledBy() }, comments: { 2: [comment('claim', 1, 7)] } });
  assert.equal((await bridgeOf(stale).next()).action, 'run');
  // closed な Issue の claim は busy にしない
  const closed = fakeGh({ issues: [issue(1), issue(2, { labels: [], state: 'closed' })], events: { 1: labeledBy() }, comments: { 2: [comment('claim', 1, 2)] } });
  assert.equal((await bridgeOf(closed).next()).action, 'run');
});

test('next: daily_limit', async () => {
  const issues = [issue(1)];
  const comments = {};
  for (let n = 10; n < 15; n += 1) { issues.push(issue(n, { labels: [] })); comments[n] = [comment('claim', 1, 10), comment('result', 1, 9)]; }
  const fake = fakeGh({ issues, events: { 1: labeledBy() }, comments });
  const r = await bridgeOf(fake).next({ claim: true });
  assert.equal(r.action, 'none');
  assert.equal(r.global, 'daily_limit');
  assert.equal(fake.writes().length, 0);
  // 24 時間より古い claim は数えない
  const old = {};
  for (let n = 10; n < 15; n += 1) old[n] = [comment('claim', 1, 30), comment('result', 1, 29)];
  const fake2 = fakeGh({ issues, events: { 1: labeledBy() }, comments: old });
  assert.equal((await bridgeOf(fake2).next()).action, 'run');
});

test('next: 許可外の人が書いた偽の印は数えない', async () => {
  const forged = [comment('claim', 1, 1, { login: 'mallory' }), comment('claim', 2, 1, { login: 'mallory' })];
  const fake = fakeGh({ issues: [issue(1)], events: { 1: labeledBy() }, comments: { 1: forged } });
  const r = await bridgeOf(fake).next();
  assert.equal(r.action, 'run');
  assert.equal(r.attempt, 1);
});

test('next: PR は除外', async () => {
  const fake = fakeGh({ issues: [issue(1, { pull_request: {} })], events: { 1: labeledBy() } });
  const r = await bridgeOf(fake).next({ claim: true });
  assert.equal(r.action, 'none');
  assert.equal(fake.writes().length, 0);
});

test('next: 古い Issue から見る', async () => {
  const fake = fakeGh({ issues: [issue(5, { created_at: hoursAgo(10) }), issue(3, { created_at: hoursAgo(50) })], events: { 3: labeledBy(), 5: labeledBy() } });
  assert.equal((await bridgeOf(fake).next()).issue.number, 3);
});

test('decide: 純粋関数として理由を返す', () => {
  const d = decide(issue(1, { user: { login: 'x' } }), [], labeledBy(), [], NOW, config);
  assert.equal(d.reason, 'author_not_allowed');
  const ok = decide(issue(1), [], labeledBy(), [], NOW, config);
  assert.equal(ok.reason, null);
  assert.equal(ok.global, null);
});

function reportFile(text) {
  const file = join(mkdtempSync(join(tmpdir(), 'pm-bridge-')), 'report.md');
  writeFileSync(file, text);
  return file;
}
const REPORT = '## 結果\nOK\n## 検証\nnpm test\n## 未検証・残課題\nなし\n## 承認待ち\nなし\n';

test('report: 見出し欠けは投稿しない', async () => {
  const fake = fakeGh({ comments: { 1: [comment('claim', 1, 1)] } });
  const r = await bridgeOf(fake).report({ issue: 1, status: 'done', file: reportFile('## 結果\nOK\n') });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /検証/);
  assert.equal(fake.writes().length, 0);
});

test('report: 投稿・フッター・二重報告の防止・Issue は閉じない', async () => {
  const fake = fakeGh({ comments: { 1: [comment('claim', 1, 5), comment('result', 1, 4), comment('claim', 2, 1)] } });
  const b = bridgeOf(fake);
  const r = await b.report({ issue: 1, status: 'needs-approval', file: reportFile(REPORT) });
  assert.equal(r.action, 'reported');
  assert.equal(r.attempt, 2);
  const w = fake.writes();
  assert.equal(w.length, 1);
  assert.ok(w[0].body.body.startsWith('<!-- form-pm-bridge:v1 kind=result attempt=2 status=needs-approval -->\n'));
  assert.ok(w[0].body.body.endsWith('\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_'));
  const again = await b.report({ issue: 1, status: 'done', file: reportFile(REPORT) });
  assert.equal(again.action, 'already_reported');
  assert.equal(fake.writes().length, 1);
  assert.ok(!fake.calls.some((c) => c.method === 'PATCH'));
});

test('report: フッターが既にあれば足さない・claim なし・不正な status', async () => {
  const fake = fakeGh({ comments: { 1: [comment('claim', 1, 1)], 2: [] } });
  const b = bridgeOf(fake);
  await b.report({ issue: 1, status: 'done', file: reportFile(`${REPORT}\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_\n`) });
  const body = fake.writes()[0].body.body;
  assert.equal(body.split('Generated by').length, 2);
  assert.equal((await b.report({ issue: 2, status: 'done', file: reportFile(REPORT) })).ok, false);
  assert.equal((await b.report({ issue: 1, status: 'oops', file: reportFile(REPORT) })).ok, false);
  assert.equal(fake.writes().length, 1);
});

test('gh: 本文はコマンドライン引数に入らず、標準入力の JSON にだけ入る', async () => {
  const evil = '$(touch /tmp/x) `id` "quote" \'q\'\n改行 ; rm -rf /';
  const seen = [];
  const execFileImpl = (cmd, args, opts, cb) => {
    let stdin = '';
    seen.push({ cmd, args, get stdin() { return stdin; } });
    setImmediate(() => cb(null, '{}', ''));
    return { stdin: { end: (d) => { stdin = d; } } };
  };
  const gh = createGh(execFileImpl);
  await gh('POST', 'repos/a/b/issues/1/comments', { body: evil });
  assert.equal(seen[0].cmd, 'gh');
  assert.ok(seen[0].args.every((a) => !a.includes('touch') && !a.includes('rm -rf')));
  assert.deepEqual(seen[0].args.slice(-2), ['--input', '-']);
  assert.deepEqual(JSON.parse(seen[0].stdin), { body: evil });
});

test('gh: 失敗時は HTTP ステータスを error.status に載せる', async () => {
  const gh = createGh((cmd, args, opts, cb) => {
    setImmediate(() => cb(new Error('exit 1'), '', 'gh: Not Found (HTTP 404)\n'));
    return { stdin: { end() {} } };
  });
  await assert.rejects(() => gh('DELETE', 'repos/a/b/issues/1/labels/x'), (e) => e.status === 404);
});
