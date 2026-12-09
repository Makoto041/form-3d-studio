// PM 連携（scripts/pm-bridge.js）のテスト。GitHub には一切触れず、gh の代わりに差し替えた実行関数を使う。
// ロックはメモリ上の比較交換ストア（read と cas の間に別のセッションを割り込ませられる）。
// 本物の createGitLockStore だけは、一時ディレクトリの bare リポジトリ（ネットワークなし）で確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseTask, checkTitle, createBridge, createGh, createGitLockStore, defaultGit, claimOf, proofOf, makeMarker, decide, loadConfig, main, parseLockState,
} from '../scripts/pm-bridge.js';
import { createAdmin, main as adminMain } from '../scripts/pm-bridge-admin.js';

const config = loadConfig();
const NOW = Date.parse('2026-12-10T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
const minAgo = (m) => new Date(NOW - m * 60 * 1000).toISOString();
const GOOD_BODY = '## 目的\nトレーを作る\n\n## 完了条件\nテストが通る\n';
const UUID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`; // 秘密のトークン
const CL = (n) => claimOf(UUID(n)); // 公開の着手 ID
const READY = 'claude:ready';

// ---- 簡易 GitHub ---------------------------------------------------------------

function makeWorld({ issues = [], comments = {}, events = {} } = {}) {
  const w = { now: NOW, comments, events, log: [], failures: [], postAs: 'Makoto041', n: 0 };
  w.issues = new Map(issues.map((i) => [i.number, structuredClone(i)]));
  w.clock = () => w.now;
  w.uuid = () => UUID(++w.n);
  // ラベルやコメントの書き込み（ロックの CAS は含まない）。name を渡すとそのブリッジの分だけ。
  w.writes = (name) => w.log.filter((c) => c.method !== 'GET' && c.method !== 'CAS' && (!name || c.name === name));
  w.posts = (n) => (w.comments[n] ??= []);
  const handle = (method, path, body) => {
    const u = new URL(`https://x/${path}`);
    const parts = u.pathname.split('/').filter(Boolean); // repos, owner, name, issues, n, ...
    const page = Number(u.searchParams.get('page') ?? 1);
    const slice = (rows) => rows.slice((page - 1) * 100, page * 100);
    return { u, parts, slice, body, method };
  };
  w.view = (name = 'A', { hide = [], before, after } = {}) => async (method, path, body) => {
    w.log.push({ name, method, path, body });
    await before?.(method, path, body);
    for (const f of w.failures) {
      const status = f(method, path);
      if (status) { const e = new Error(`gh api ${method} 失敗 (HTTP ${status})`); e.status = status; throw e; }
    }
    const { u, parts, slice } = handle(method, path, body);
    let result;
    if (method === 'GET' && parts.length === 4 && parts[3] === 'issues') {
      const state = u.searchParams.get('state');
      const label = u.searchParams.get('labels');
      result = structuredClone(slice([...w.issues.values()].filter((i) => !hide.includes(i.number) && (state === 'all' || i.state === state) && (!label || (i.labels ?? []).includes(label)))));
    } else if (method === 'GET' && parts.length === 5 && parts[3] === 'issues') {
      const i = w.issues.get(Number(parts[4]));
      if (!i) { const e = new Error('Not Found (HTTP 404)'); e.status = 404; throw e; }
      result = structuredClone(i);
    } else {
      const n = Number(parts[4]);
      if (method === 'GET' && parts[5] === 'comments') result = slice(w.comments[n] ?? []);
      else if (method === 'GET' && parts[5] === 'events') result = slice(w.events[n] ?? []);
      else if (method === 'DELETE' && parts[5] === 'labels') {
        const i = w.issues.get(n);
        if (!i || !i.labels.includes(READY)) { const e = new Error('Label does not exist (HTTP 404)'); e.status = 404; throw e; }
        i.labels = i.labels.filter((l) => l !== READY);
        result = [];
      } else if (method === 'POST' && parts[5] === 'comments') {
        (w.comments[n] ??= []).push({ user: { login: w.postAs }, body: body.body, created_at: new Date(w.now).toISOString() });
        result = {};
      } else throw new Error(`想定外の呼び出し: ${method} ${path}`);
    }
    await after?.(method, path, body);
    return result;
  };
  return w;
}

// ---- メモリ上の比較交換ロック --------------------------------------------------

function memLock(w) {
  // 既定ではロックのブランチは作成済み（free）。chain には、そのあとの状態だけが入る。
  const m = { chain: [], seq: 0, base: { sha: 'sha0', state: { v: 1, state: 'free', at: new Date(NOW - 1000 * 3600 * 1000).toISOString(), by: 'manual' } } };
  m.seed = (state, sha, text) => { const s = { sha: sha ?? `sha${++m.seq}`, state: structuredClone(state), text }; m.chain.push(s); return s.sha; };
  m.head = () => m.chain.at(-1) ?? m.base;
  m.states = () => m.chain.map((s) => s.state);
  m.deleteBranch = () => { m.chain.length = 0; m.base = null; };
  m.view = (name = 'A', { afterRead, beforeCas, afterCas, failCas } = {}) => ({
    async read() {
      const h = m.head();
      const r = h ? { sha: h.sha, state: structuredClone(h.state), text: h.text ?? (h.state ? JSON.stringify(h.state) : 'broken') } : { sha: null, state: null, text: null };
      await afterRead?.();
      return r;
    },
    async cas(parent, state) {
      w.log.push({ name, method: 'CAS', path: 'lock', body: state });
      await beforeCas?.(state);
      if (failCas?.(state)) throw new Error('git push に失敗しました');
      if ((m.head()?.sha ?? null) !== parent) return { ok: false, conflict: true };
      const sha = m.seed(state);
      await afterCas?.(state);
      return { ok: true, sha };
    },
    async history(since) { return m.chain.filter((s) => s.state && Date.parse(s.state.at) >= Date.parse(since)).map((s) => structuredClone(s.state)).reverse(); },
  });
  return m;
}

const heldAt = (issueNo, claim, minutes, attempt = 1) => ({ v: 1, state: 'held', issue: issueNo, attempt, claim, at: minAgo(minutes) });
const freeAt = (minutes, extra = {}) => ({ v: 1, state: 'free', at: minAgo(minutes), ...extra });

const issue = (n, extra = {}) => ({
  number: n, title: `[PM] タスク${n}`, html_url: `https://github.com/x/${n}`, state: 'open', body: GOOD_BODY,
  user: { login: 'Makoto041' }, labels: [READY], created_at: hoursAgo(100 - n), ...extra,
});
const labeledBy = (login = 'Makoto041', hAgo = 50, name = READY) => [{ event: 'labeled', label: { name }, actor: { login }, created_at: hoursAgo(hAgo) }];
const comment = (kind, hAgo, fields = {}, { login = 'Makoto041' } = {}) => ({
  user: { login }, body: `${makeMarker(kind, fields)}\n本文`, created_at: hoursAgo(hAgo),
});
const claimC = (attempt, claim, hAgo, opts) => comment('claim', hAgo, { attempt, claim, status: 'working' }, opts);
const FAKE_PROOF = 'f'.repeat(32);
const resultC = (attempt, claim, hAgo, opts, proof = FAKE_PROOF) => comment('result', hAgo, { attempt, claim, status: 'done', proof }, opts);
const approval = (claim, at, { login = 'Makoto041', text } = {}) => ({ user: { login }, body: text ?? `pm-bridge unlock ${claim}`, created_at: new Date(at).toISOString() });

function setup({ issues = [issue(1)], events, comments = {}, mem = true } = {}) {
  const ev = events ?? Object.fromEntries(issues.map((i) => [i.number, labeledBy()]));
  const w = makeWorld({ issues, comments, events: ev });
  const m = memLock(w);
  const bridgeFor = (name = 'A', { gh, lock, ...rest } = {}) => createBridge({ gh: w.view(name, gh), lockStore: m.view(name, lock), now: w.clock, config, uuid: w.uuid, warn: () => {}, ...rest });
  return { w, m, bridgeFor, bridge: bridgeFor('A') };
}

// ---- parseTask / 題名 ------------------------------------------------------------

test('parseTask: 正常（extra は出力に含めない）', () => {
  const r = parseTask(`${GOOD_BODY}\n## 範囲\nscripts/\n## 範囲外\nUI\n## 制約\n依存なし\n## 参考\n#1\n## メモ\n無視される\n`, { title: 'T' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.task, { title: 'T', goal: 'トレーを作る', scope: 'scripts/', outOfScope: 'UI', done: 'テストが通る', constraints: '依存なし', refs: '#1' });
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

test('parseTask: HTML コメント除去・未知の見出し・重複', () => {
  const r = parseTask('<!-- ## 目的\n偽 -->\n## 目的\n本物<!-- 隠し -->\n## 完了条件\nOK\n## メモ\nどうでもいい\n## constructor\nx\n');
  assert.equal(r.ok, true);
  assert.equal(r.task.goal, '本物');
  assert.equal('extra' in r.task, false);
  const dup = parseTask(`${GOOD_BODY}## メモ\na\n## メモ\nb\n`);
  assert.equal(dup.ok, false);
  assert.match(dup.problems.join(), /重複/);
});

test('parseTask: フェンスは開いた記号と同じ記号でだけ閉じる。フェンス内の見出しは見出しではない', () => {
  // フェンス内の「## 完了条件」は見出しではない
  const inFence = parseTask('## 目的\na\n```\n## 完了条件\nb\n```\n');
  assert.equal(inFence.ok, false);
  assert.match(inFence.problems.join(), /完了条件/);
  // ``` で開いて ~~~ では閉じない（その後の見出しもフェンス内）
  const mixed = parseTask('## 目的\na\n```\n~~~\n## 完了条件\nb\n');
  assert.equal(mixed.ok, false);
  // 同じ記号で閉じたあとの見出しは有効
  const closed = parseTask('## 目的\na\n~~~\n```\n~~~\n## 完了条件\nb\n');
  assert.equal(closed.ok, true);
  assert.match(closed.task.goal, /```/);
  assert.equal(closed.task.done, 'b');
});

test('checkTitle: trim 後 [PM] で始まり、そのあとに 1 文字以上', () => {
  assert.equal(checkTitle('[PM] トレー'), null);
  assert.equal(checkTitle('  [PM] x  '), null);
  for (const bad of ['', '[PM]', '[PM] ', '  [PM]  ', 'PM トレー', '[pm] トレー', '[PM]トレー', ' x [PM] y', undefined]) assert.notEqual(checkTitle(bad), null, JSON.stringify(bad));
});

test('decide: 題名・作者・ラベルの人・試行上限を純粋関数として判定する', () => {
  const d = (i, cs = [], ev = labeledBy(), opts) => decide(i, cs, ev, config, opts);
  assert.equal(d(issue(1, { user: { login: 'x' } })).reason, 'author_not_allowed');
  const bad = d(issue(1, { title: 'タスク' }));
  assert.equal(bad.reason, 'invalid_format');
  assert.match(bad.problems.join(), /\[PM\]/);
  const both = d(issue(1, { title: 'x', body: '## 目的\nだけ' }));
  assert.equal(both.problems.length, 2);
  assert.equal(d(issue(1), [], labeledBy('mallory')).reason, 'label_actor_not_allowed');
  assert.equal(d(issue(1), [], labeledBy(), { eventsTruncated: true }).reason, 'label_actor_not_allowed');
  assert.equal(d(issue(1), [claimC(1, CL(1), 5), claimC(2, CL(2), 4)]).reason, 'attempts_exhausted');
  const ok = d(issue(1));
  assert.equal(ok.reason, null);
  assert.equal(ok.attempt, 1);
  assert.equal(ok.task.goal, 'トレーを作る');
});

test('印: 1 行目の行頭だけ・許可された作者だけ・形が正しいものだけ数える', async () => {
  const forged = [
    claimC(1, CL(1), 5, { login: 'mallory' }), // 作者が許可外
    { user: { login: 'Makoto041' }, body: `本文\n${makeMarker('claim', { attempt: 1, claim: CL(2), status: 'working' })}`, created_at: hoursAgo(5) }, // 2 行目
    { user: { login: 'Makoto041' }, body: ` ${makeMarker('claim', { attempt: 1, claim: CL(3), status: 'working' })}`, created_at: hoursAgo(5) }, // 行頭でない
    { user: { login: 'Makoto041' }, body: '<!-- form-pm-bridge:v1 kind=claim attempt=1 claim=not-a-uuid status=working -->', created_at: hoursAgo(5) },
    { user: { login: 'Makoto041' }, body: '<!-- form-pm-bridge:v1 kind=claim attempt=1 status=working -->', created_at: hoursAgo(5) }, // claim なし
    { user: { login: 'Makoto041' }, body: '<!-- form-pm-bridge:v1 kind=__proto__ attempt=1 -->', created_at: hoursAgo(5) },
  ];
  const { bridge } = setup({ comments: { 1: forged } });
  const r = await bridge.next();
  assert.equal(r.action, 'would_run');
  assert.equal(r.attempt, 1);
});

// ---- next: 基本の着手 ------------------------------------------------------------

test('next --claim: ロック取得 → ラベル削除 → claim コメント → 読み直し の順で 1 件だけ着手する', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1), issue(2)] });
  const r = await bridge.next({ claim: true });
  assert.equal(r.action, 'run');
  assert.equal(r.issue.number, 1);
  assert.equal(r.attempt, 1);
  assert.equal(r.claim, CL(1));
  assert.equal(r.task.goal, 'トレーを作る');
  assert.equal('extra' in r.task, false);
  const writes = w.log.filter((c) => c.method !== 'GET');
  assert.deepEqual(writes.map((c) => c.method), ['CAS', 'DELETE', 'POST']);
  assert.equal(writes[0].body.state, 'held');
  assert.deepEqual({ ...writes[0].body, at: undefined }, { v: 1, state: 'held', issue: 1, attempt: 1, claim: CL(1), at: undefined });
  assert.equal(writes[0].body.at, new Date(NOW).toISOString());
  assert.match(writes[1].path, /^repos\/Makoto041\/form-3d-studio\/issues\/1\/labels\/claude%3Aready$/);
  assert.match(writes[2].path, /issues\/1\/comments$/);
  assert.ok(writes[2].body.body.startsWith(`<!-- form-pm-bridge:v1 kind=claim attempt=1 claim=${CL(1)} status=working -->\n`));
  assert.match(writes[2].body.body, /試行 1 \/ 上限 2/);
  assert.equal(m.chain.length, 1);
});

test('next: --claim なしは一切書き込まない（ロックも取らない）', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1), issue(2, { body: '' })] });
  const r = await bridge.next();
  assert.equal(r.action, 'would_run');
  assert.equal(r.claimed, false);
  assert.equal(r.claim, undefined);
  assert.equal(w.log.filter((c) => c.method !== 'GET').length, 0);
  assert.equal(m.chain.length, 0);
});

test('next: 古い Issue から見る・PR は除外・ラベル無しは候補にしない', async () => {
  const a = setup({ issues: [issue(5, { created_at: hoursAgo(10) }), issue(3, { created_at: hoursAgo(50) })] });
  assert.equal((await a.bridge.next()).issue.number, 3);
  const b = setup({ issues: [issue(1, { pull_request: {} }), issue(2, { labels: [] })] });
  const r = await b.bridge.next({ claim: true });
  assert.equal(r.action, 'none');
  assert.equal(b.w.writes().length, 0);
});

test('next: ラベル ready の open Issue が 0 件なら、ロックの確認のあとほかの読み取りをせず none', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1, { labels: [] })] });
  const r = await bridge.next({ claim: true });
  assert.deepEqual(r, { action: 'none', reasons: [], global: null });
  assert.deepEqual(w.log.map((c) => `${c.method} ${c.path.split('?')[0]}`), ['GET repos/Makoto041/form-3d-studio/issues']);
  assert.equal(m.chain.length, 0);
});

test('next: 試行上限（差し戻し）・2 回目は attempt=2・許可外の偽の claim は数えない', async () => {
  const done = setup({ comments: { 1: [claimC(1, CL(8), 30), resultC(1, CL(8), 29), claimC(2, CL(9), 20), resultC(2, CL(9), 19)] } });
  const r = await done.bridge.next({ claim: true });
  assert.equal(r.reasons[0].reason, 'attempts_exhausted');
  assert.deepEqual(done.w.writes().map((c) => c.method), ['DELETE', 'POST']);
  assert.match(done.w.writes()[1].body.body, /kind=rejected attempt=0 status=attempts_exhausted/);
  assert.equal(done.m.chain.length, 0, '差し戻しではロックを取らない');
  const second = setup({ comments: { 1: [claimC(1, CL(8), 30), resultC(1, CL(8), 29)] } });
  assert.equal((await second.bridge.next()).attempt, 2);
  const forged = setup({ comments: { 1: [claimC(1, CL(7), 1, { login: 'mallory' }), claimC(2, CL(6), 1, { login: 'mallory' })] } });
  assert.equal((await forged.bridge.next()).attempt, 1);
});

test('next: 101 件以上のコメントのページ送り（claim の数えと、ロックの result の発見）', async () => {
  const filler = Array.from({ length: 150 }, () => ({ user: { login: 'Makoto041' }, body: 'ただのコメント', created_at: hoursAgo(40) }));
  // 101 件目以降にある claim が数えられる
  const a = setup({ comments: { 1: [...filler, claimC(1, CL(8), 30), resultC(1, CL(8), 29), claimC(2, CL(9), 20)] } });
  assert.equal((await a.bridge.next({ claim: true })).reasons[0].reason, 'attempts_exhausted');
  // 保持者の Issue の 101 件目以降にある claim コメントが見える（見えなければ猶予 10 分を過ぎて承認待ちになる）
  const holder = CL(5);
  const b = setup({ issues: [issue(1), issue(2)], comments: { 1: [...filler, claimC(1, holder, 0.5)] } });
  b.m.seed(heldAt(1, holder, 30));
  assert.equal((await b.bridge.next({ claim: true })).global, 'busy');
});

test('next: コメントが上限のページ数でも終わらなければ、読み切れないので止まる（何も書かない）', async () => {
  const filler = Array.from({ length: 1000 }, () => ({ user: { login: 'Makoto041' }, body: 'x', created_at: hoursAgo(40) }));
  const { w, bridge } = setup({ comments: { 1: filler } });
  await assert.rejects(() => bridge.next({ claim: true }), /コメントが多すぎ/);
  assert.equal(w.writes().length, 0);
});

// ---- 適格性と差し戻し ------------------------------------------------------------

test('差し戻し: 作者が許可外なら実行せず rejected を付け直しごとに 1 回だけ', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1, { user: { login: 'mallory' } })] });
  const r = await bridge.next({ claim: true });
  assert.equal(r.action, 'none');
  assert.deepEqual(r.reasons, [{ issue: 1, reason: 'author_not_allowed' }]);
  assert.deepEqual(w.writes().map((c) => c.method), ['DELETE', 'POST']);
  assert.match(w.writes()[1].body.body, /^<!-- form-pm-bridge:v1 kind=rejected attempt=0 status=author_not_allowed -->\n/);
  // ラベルが（イベント無しで）残っていても、同じ付け直しには 2 回目のコメントをしない（ラベルは外す）
  w.issues.get(1).labels = [READY];
  await bridge.next({ claim: true });
  assert.deepEqual(w.writes().map((c) => c.method), ['DELETE', 'POST', 'DELETE']);
  // 付け直し（新しい labeled イベント）ごとに、また 1 回だけ
  w.now += 60 * 1000;
  w.issues.get(1).labels = [READY];
  w.events[1].push({ event: 'labeled', label: { name: READY }, actor: { login: 'Makoto041' }, created_at: new Date(w.now).toISOString() });
  w.now += 60 * 1000;
  await bridge.next({ claim: true });
  assert.deepEqual(w.writes().map((c) => c.method), ['DELETE', 'POST', 'DELETE', 'DELETE', 'POST']);
  assert.equal(m.chain.length, 0);
});

test('差し戻し: 1 日の上限に達したらラベルだけ外してコメントしない・DELETE が 404 ならコメントしない', async () => {
  const rejected = Array.from({ length: config.limits.maxRejectsPerDay }, (_, k) => comment('rejected', 2 + k, { attempt: 0, status: 'invalid_format' }));
  const full = setup({ issues: [issue(1, { title: 'x' })], events: { 1: labeledBy('Makoto041', 1) }, comments: { 1: rejected } });
  await full.bridge.next({ claim: true });
  assert.deepEqual(full.w.writes().map((c) => c.method), ['DELETE']);
  const under = setup({ issues: [issue(1, { title: 'x' })], events: { 1: labeledBy('Makoto041', 1) }, comments: { 1: rejected.slice(1) } });
  await under.bridge.next({ claim: true });
  assert.deepEqual(under.w.writes().map((c) => c.method), ['DELETE', 'POST']);
  const gone = setup({ issues: [issue(1, { title: 'x' })] });
  gone.w.failures.push((m) => (m === 'DELETE' ? 404 : null));
  await gone.bridge.next({ claim: true });
  assert.deepEqual(gone.w.writes().map((c) => c.method), ['DELETE']);
  const boom = setup({ issues: [issue(1, { title: 'x' })] });
  boom.w.failures.push((m) => (m === 'DELETE' ? 500 : null));
  await assert.rejects(() => boom.bridge.next({ claim: true }));
  assert.equal(boom.w.writes().filter((c) => c.method === 'POST').length, 0);
});

test('差し戻し: 題名の書式不正は理由つき。次の Issue へ進む。--claim なしは書かない', async () => {
  const { w, bridge } = setup({ issues: [issue(1, { title: 'タスク' }), issue(2, { body: '## 目的\nだけ' }), issue(3)] });
  const dry = await bridge.next();
  assert.equal(dry.issue.number, 3);
  assert.deepEqual(dry.reasons.map((x) => x.reason), ['invalid_format', 'invalid_format']);
  assert.equal(w.writes().length, 0);
  const r = await bridge.next({ claim: true });
  assert.equal(r.action, 'run');
  assert.equal(r.issue.number, 3);
  const posts = w.writes().filter((c) => c.method === 'POST');
  assert.match(posts[0].body.body, /status=invalid_format/);
  assert.match(posts[0].body.body, /\[PM\]/);
  assert.match(posts[1].body.body, /完了条件/);
});

test('適格性: ラベルを付けた人・最後の labeled だけ・別ラベルの labeled・イベントのページ上限', async () => {
  for (const events of [labeledBy('mallory'), [], [...labeledBy(), ...labeledBy('mallory')]]) {
    const { bridge } = setup({ events: { 1: events } });
    assert.equal((await bridge.next()).reasons[0].reason, 'label_actor_not_allowed');
  }
  // 別ラベルの labeled が後にあっても、claude:ready の最後の labeled を見る
  const other = setup({ events: { 1: [...labeledBy('Makoto041', 50), ...labeledBy('mallory', 40, 'other')] } });
  assert.equal((await other.bridge.next()).action, 'would_run');
  // イベントが上限のページ数に達したら、最後の labeled を確かめられないので不適格（安全側）
  const filler = Array.from({ length: 1100 }, () => ({ event: 'mentioned', actor: { login: 'x' }, created_at: hoursAgo(40) }));
  const big = setup({ events: { 1: [...labeledBy(), ...filler, ...labeledBy('mallory', 1)] } });
  assert.equal((await big.bridge.next()).reasons[0].reason, 'label_actor_not_allowed');
});

// ---- 着手の判定のあとに Issue が変わった場合（K1） --------------------------------------------

const changes = {
  'close された（ラベルは残る）': (w) => { w.issues.get(1).state = 'closed'; },
  '本文が書き換えられた': (w) => { w.issues.get(1).body = '## 目的\n別の目的\n\n## 完了条件\n別の条件\n'; },
  '題名が書き換えられた': (w) => { w.issues.get(1).title = '[PM] 別の題名'; },
  'ラベルが外された': (w) => { w.issues.get(1).labels = []; },
  'ラベルが外され、許可外の人が付け直した': (w) => { w.events[1].push({ event: 'labeled', label: { name: READY }, actor: { login: 'mallory' }, created_at: new Date(w.now + 1000).toISOString() }); },
  '許可された人が付け直して labeledAt が変わった': (w) => { w.events[1].push({ event: 'labeled', label: { name: READY }, actor: { login: 'Makoto041' }, created_at: new Date(w.now + 1000).toISOString() }); },
  '作者が変わった': (w) => { w.issues.get(1).user = { login: 'Makoto041-2' }; },
  '試行の数が変わった（別の claim の印が付いた）': (w) => { w.posts(1).push(claimC(1, CL(99), 0)); },
  'PR になった': (w) => { w.issues.get(1).pull_request = {}; },
  'events が上限を超えて最後の labeled を確かめられなくなった': (w) => { w.events[1].push(...Array.from({ length: 1100 }, () => ({ event: 'mentioned', actor: { login: 'x' }, created_at: hoursAgo(1) }))); },
  '作者の表記が変わった（許可の範囲内）': (w) => { w.issues.get(1).user = { login: 'makoto041' }; },
  'ラベルを付けた人の表記が変わった（許可の範囲内・時刻は同じ）': (w) => { w.events[1][0].actor = { login: 'makoto041' }; },
};

for (const [label, change] of Object.entries(changes)) {
  for (const when of ['beforeCas', 'afterCas']) {
    test(`着手（K1）: ${label}（${when === 'beforeCas' ? '一覧取得のあと・CAS の前' : 'CAS の直後'}）→ run にならず、ラベルもコメントも触らず、ロックは free に戻る`, async () => {
      const { w, m, bridgeFor } = setup({ issues: [issue(1)] });
      let done = false;
      const A = bridgeFor('A', { lock: { [when]: () => { if (!done) { done = true; change(w); } } } });
      const labelsBefore = [...w.issues.get(1).labels];
      const r = await A.next({ claim: true });
      assert.equal(done, true);
      assert.equal(r.action, 'none', label);
      assert.deepEqual(r.reasons, [{ issue: 1, reason: 'changed_after_lock' }]);
      assert.equal(r.global, null);
      assert.equal(r.token, undefined);
      assert.equal(w.writes('A').length, 0, 'ラベル削除も claim コメントも書かない');
      const expectedLabels = label === 'ラベルが外された' ? [] : labelsBefore;
      assert.deepEqual(w.issues.get(1).labels, expectedLabels);
      assert.equal(m.chain.length, 2);
      assert.equal(m.head().state.state, 'free');
      assert.equal(m.head().state.by, 'owner');
      assert.equal(m.head().state.releasedClaim, m.chain[0].state.claim);
      assert.equal(m.head().state.issue, 1);
    });
  }
}

test('着手（K1）: 何も変わっていなければ従来どおり run（取り直した task を返す）', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1)] });
  const r = await bridge.next({ claim: true });
  assert.equal(r.action, 'run');
  assert.deepEqual(r.reasons, []);
  assert.equal(r.task.goal, 'トレーを作る');
  assert.equal(r.task.title, '[PM] タスク1');
  assert.deepEqual(w.writes('A').map((c) => c.method), ['DELETE', 'POST']);
  assert.equal(m.head().state.state, 'held');
  // 取り直しは、ロック取得のあと・ラベル削除の前に、Issue・events・comments を読む
  const order = w.log.map((c) => `${c.method} ${c.path.replace('repos/Makoto041/form-3d-studio/', '').split('?')[0]}`);
  const cas = order.indexOf('CAS lock');
  const del = order.findIndex((x) => x.startsWith('DELETE'));
  const between = order.slice(cas + 1, del);
  assert.deepEqual(between, ['GET issues/1', 'GET issues/1/events', 'GET issues/1/comments']);
  // 取り直した内容から task を作る（古い方を返さない）: 一覧のあとに無関係な項目（ラベルの別名など）が変わっても同じ判定なら通る
  const s2 = setup({ issues: [issue(1)] });
  s2.w.issues.get(1).updated_at = 'x';
  assert.equal((await s2.bridge.next({ claim: true })).action, 'run');
});

test('着手（K1）: 取り直しが例外なら、ロックを返して例外をそのまま投げる（着手しない・何も書かない）', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1)] });
  w.failures.push((method, path) => (method === 'GET' && /issues\/1$/.test(path) ? 500 : null));
  await assert.rejects(() => bridge.next({ claim: true }), /500/);
  assert.equal(w.writes('A').length, 0);
  assert.equal(m.chain.length, 2);
  assert.equal(m.head().state.state, 'free');
  // events の取り直しが例外でも同じ
  const e = setup({ issues: [issue(1)] });
  let afterCas = false;
  const A = e.bridgeFor('A', { lock: { afterCas: () => { afterCas = true; } } });
  e.w.failures.push((method, path) => (afterCas && method === 'GET' && path.includes('/events') ? 502 : null));
  await assert.rejects(() => A.next({ claim: true }), /502/);
  assert.equal(e.w.writes('A').length, 0);
  assert.equal(e.m.head().state.state, 'free');
  // 解放も失敗したら警告だけ（元の例外が投げられる。ロックは held のまま＝承認待ちの経路）
  const f = setup({ issues: [issue(1)] });
  const warnings = [];
  let casCount = 0;
  const B = f.bridgeFor('B', { lock: { failCas: () => { casCount += 1; return casCount === 2; } }, warn: (x) => warnings.push(x) });
  f.w.failures.push((method, path) => (method === 'GET' && /issues\/1$/.test(path) ? 500 : null));
  await assert.rejects(() => B.next({ claim: true }), /500/);
  assert.equal(warnings.length, 1);
  assert.equal(f.m.head().state.state, 'held');
});

test('着手（K1）: 変更を見つけたときの解放が競合・例外なら警告だけ（ロックは held のまま）。1 日の数え方は held が 1 件残る', async () => {
  const { w, m, bridgeFor } = setup({ issues: [issue(1)] });
  const warnings = [];
  let n = 0;
  const A = bridgeFor('A', { lock: { afterCas: () => { w.issues.get(1).state = 'closed'; }, failCas: () => { n += 1; return n === 2; } }, warn: (x) => warnings.push(x) });
  const r = await A.next({ claim: true });
  assert.equal(r.reasons[0].reason, 'changed_after_lock');
  assert.equal(warnings.length, 1);
  assert.equal(m.head().state.state, 'held');
  // 解放できた場合も、ロックの履歴には held が 1 件残る（1 日の上限を消費する側＝安全側）
  const b = setup({ issues: [issue(1)] });
  const B = b.bridgeFor('B', { lock: { afterCas: () => { b.w.issues.get(1).state = 'closed'; } } });
  await B.next({ claim: true });
  const since = new Date(NOW - 24 * 3600 * 1000).toISOString();
  assert.equal((await b.m.view('X').history(since)).filter((x) => x.state === 'held').length, 1);
});

test('差し戻し（K1）: 判定のあとに Issue が直されていたら、ラベルを外さずコメントも書かない（次の起動に任せる）', async () => {
  const mk = () => {
    const s = setup({ issues: [issue(1, { title: 'x' })] });
    return s;
  };
  // 直された（題名が正しくなった）
  const a = mk();
  let done = false;
  const A = a.bridgeFor('A', { gh: { after: async (method, path) => { if (!done && method === 'GET' && path.includes('/issues/1/comments')) { done = true; a.w.issues.get(1).title = '[PM] 直した題名'; } } } });
  const r = await A.next({ claim: true });
  assert.equal(done, true);
  assert.deepEqual(r.reasons, [{ issue: 1, reason: 'changed_before_reject' }]);
  assert.equal(a.w.writes().length, 0);
  assert.deepEqual(a.w.issues.get(1).labels, [READY]);
  assert.equal(a.m.chain.length, 0);
  // close された
  const b = mk();
  let doneB = false;
  const B = b.bridgeFor('A', { gh: { after: async (method, path) => { if (!doneB && method === 'GET' && path.includes('/issues/1/comments')) { doneB = true; b.w.issues.get(1).state = 'closed'; } } } });
  assert.equal((await B.next({ claim: true })).reasons[0].reason, 'changed_before_reject');
  assert.equal(b.w.writes().length, 0);
  // 理由が変わった（作者の問題 → ラベルを付けた人の問題）・問題点の中身が変わった・付け直された → 古い判定では差し戻さない
  const reasonChanged = setup({ issues: [issue(1, { user: { login: 'mallory' } })] });
  let d1 = false;
  const R = reasonChanged.bridgeFor('A', { gh: { after: async (method, path) => { if (!d1 && method === 'GET' && path.includes('/issues/1/comments')) { d1 = true; reasonChanged.w.issues.get(1).user = { login: 'Makoto041' }; reasonChanged.w.events[1][0].actor = { login: 'mallory' }; } } } });
  assert.deepEqual((await R.next({ claim: true })).reasons, [{ issue: 1, reason: 'changed_before_reject' }]);
  assert.equal(reasonChanged.w.writes().length, 0);
  const problemsChanged = mk();
  let d2 = false;
  const P = problemsChanged.bridgeFor('A', { gh: { after: async (method, path) => { if (!d2 && method === 'GET' && path.includes('/issues/1/comments')) { d2 = true; problemsChanged.w.issues.get(1).body = '## 目的\nだけ'; } } } });
  assert.deepEqual((await P.next({ claim: true })).reasons, [{ issue: 1, reason: 'changed_before_reject' }]);
  assert.equal(problemsChanged.w.writes().length, 0);
  const relabeled = mk();
  let d3 = false;
  const L = relabeled.bridgeFor('A', { gh: { after: async (method, path) => { if (!d3 && method === 'GET' && path.includes('/issues/1/comments')) { d3 = true; relabeled.w.events[1].push({ event: 'labeled', label: { name: READY }, actor: { login: 'Makoto041' }, created_at: new Date(relabeled.w.now + 1000).toISOString() }); } } } });
  assert.deepEqual((await L.next({ claim: true })).reasons, [{ issue: 1, reason: 'changed_before_reject' }]);
  assert.equal(relabeled.w.writes().length, 0);
  // 変わっていなければ従来どおり差し戻す
  const c = mk();
  const rc = await c.bridge.next({ claim: true });
  assert.equal(rc.reasons[0].reason, 'invalid_format');
  assert.deepEqual(c.w.writes().map((x) => x.method), ['DELETE', 'POST']);
  // --claim なしは取り直しも書き込みもしない
  const d = mk();
  assert.equal((await d.bridge.next()).reasons[0].reason, 'invalid_format');
  assert.equal(d.w.log.filter((x) => /issues\/1$/.test(x.path)).length, 0);
});

// ---- 全体の歯止め ------------------------------------------------------------------

test('session_limit: --session-count が上限に達していたら、差し戻しも含めて何も書かない（上限 1 と 2 の両方）', async () => {
  for (const limit of [1, 2]) {
    const cfg = { ...config, limits: { ...config.limits, maxTasksPerSession: limit } };
    const { w, m, bridgeFor } = setup({ issues: [issue(1, { title: 'x' }), issue(2)] });
    const bridge = bridgeFor('A', { config: cfg });
    const r = await bridge.next({ claim: true, sessionCount: limit });
    assert.equal(r.action, 'none', `上限 ${limit}`);
    assert.equal(r.global, 'session_limit', `上限 ${limit}`);
    assert.equal(w.writes().length, 0);
    assert.equal(m.chain.length, 0);
    const ok = await bridge.next({ claim: true, sessionCount: limit - 1 });
    assert.equal(ok.action, 'run', `上限 ${limit}`);
    assert.equal(ok.issue.number, 2);
  }
});

test('設定（K2）: PILOT 中は 1 回の起動で 1 件だけ（maxTasksPerSession=1）。--session-count 1 で session_limit', async () => {
  assert.equal(config.limits.maxTasksPerSession, 1);
  const { w, m } = setup({ issues: [issue(1)] });
  const deps = { gh: w.view('A'), lockStore: m.view('A'), now: w.clock, uuid: w.uuid, warn: () => {} };
  const lines = [];
  assert.equal(await main(['next', '--claim', '--session-count', '1'], (x) => lines.push(x), deps), 0);
  assert.equal(JSON.parse(lines.join('\n')).global, 'session_limit');
  assert.equal(w.writes().length, 0);
  assert.equal(m.chain.length, 0);
  lines.length = 0;
  assert.equal(await main(['next', '--claim', '--session-count', '0'], (x) => lines.push(x), deps), 0);
  assert.equal(JSON.parse(lines.join('\n')).action, 'run');
});

test('daily_limit: 24 時間の held の数。差し戻しも含めて何も書かない・古いものは数えない', async () => {
  const seeds = (hAgo) => Array.from({ length: config.limits.maxClaimsPerDay }, (_, k) => [heldAt(10 + k, CL(50 + k), hAgo * 60), freeAt(hAgo * 60 - 1, { releasedClaim: CL(50 + k), by: 'owner' })]).flat();
  const a = setup({ issues: [issue(1, { title: 'x' }), issue(2)] });
  seeds(10).forEach((s) => a.m.seed(s));
  const r = await a.bridge.next({ claim: true });
  assert.equal(r.global, 'daily_limit');
  assert.equal(a.w.writes().length, 0);
  assert.equal(a.m.chain.length, seeds(10).length);
  const b = setup({ issues: [issue(1)] });
  seeds(30).forEach((s) => b.m.seed(s));
  assert.equal((await b.bridge.next()).action, 'would_run');
});

test('設定（Issue #22）: 1 日の着手は 15 件。同時 1 件（ロック）・1 起動 1 件・試行 2 回は変えない', () => {
  assert.equal(config.limits.maxClaimsPerDay, 15);
  assert.equal(config.limits.maxTasksPerSession, 1);
  assert.equal(config.limits.maxAttemptsPerIssue, 2);
  assert.equal(config.limits.maxRejectsPerDay, 10);
});

// 直近 24 時間に n 件の着手（held → free の組）があった履歴。minutes は各着手が何分前か。
const claimsAgo = (minutes) => minutes.map((min, k) => [heldAt(10 + k, CL(50 + k), min), freeAt(min - 1, { releasedClaim: CL(50 + k), by: 'owner' })]).flat();
const spread = (n) => Array.from({ length: n }, (_, k) => 60 + k * 30); // 1 時間前から 30 分おき（15 件で 8 時間前まで）

test('daily_limit の境界（Issue #22）: 14 件なら着手できる。15 件・16 件は止まり、何も書かない', async () => {
  const under = setup({ issues: [issue(1)] });
  claimsAgo(spread(14)).forEach((s) => under.m.seed(s));
  const ok = await under.bridge.next({ claim: true });
  assert.equal(ok.action, 'run');
  assert.equal(under.m.head().state.state, 'held', '15 件目としてロックを取る');
  for (const n of [15, 16]) {
    const at = setup({ issues: [issue(1, { title: 'x' }), issue(2)] }); // 差し戻し対象があっても書かない
    claimsAgo(spread(n)).forEach((s) => at.m.seed(s));
    const r = await at.bridge.next({ claim: true });
    assert.equal(r.global, 'daily_limit', `${n} 件`);
    assert.notEqual(r.action, 'run');
    assert.equal(at.w.writes().length, 0, `${n} 件: GitHub へ書かない`);
    assert.equal(at.m.chain.length, n * 2, `${n} 件: ロックへ書かない`);
    assert.equal((await at.bridge.next()).global, 'daily_limit', `${n} 件: 予行でも同じ`);
  }
});

test('daily_limit の境界（Issue #22）: 15 件目を取った直後の次の起動は止まる（数え直しは履歴から）', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1), issue(2)] });
  claimsAgo(spread(14)).forEach((s) => m.seed(s));
  const first = await bridge.next({ claim: true });
  assert.equal(first.action, 'run');
  m.seed(freeAt(0, { releasedClaim: m.head().state.claim, by: 'owner' })); // 15 件目が終わってロックが空いた
  const before = { writes: w.writes().length, chain: m.chain.length };
  const second = await bridge.next({ claim: true });
  assert.equal(second.global, 'daily_limit');
  assert.deepEqual({ writes: w.writes().length, chain: m.chain.length }, before);
});

test('daily_limit の境界（Issue #22）: 数えるのは直近 24 時間だけ。ちょうど 24 時間前は数え、それより古いものは数えない', async () => {
  const inside = setup({ issues: [issue(1)] });
  claimsAgo([...spread(14), 24 * 60]).forEach((s) => inside.m.seed(s)); // 15 件目がちょうど 24 時間前
  assert.equal((await inside.bridge.next({ claim: true })).global, 'daily_limit');
  assert.equal(inside.w.writes().length, 0);
  const outside = setup({ issues: [issue(1)] });
  claimsAgo([...spread(14), 24 * 60 + 1, 30 * 60, 47 * 60]).forEach((s) => outside.m.seed(s)); // 窓の外に 3 件
  assert.equal((await outside.bridge.next({ claim: true })).action, 'run');
});

test('daily_limit より前に止まるもの（Issue #22）: 上限に余裕があっても、作業中・古いロック・読めないロックでは着手しない', async () => {
  const seedsUnder = claimsAgo(spread(3));
  const busy = setup({ issues: [issue(1)] });
  seedsUnder.forEach((s) => busy.m.seed(s));
  busy.m.seed(heldAt(9, CL(9), 5));
  const rb = await busy.bridge.next({ claim: true });
  assert.equal(rb.global, 'busy');
  assert.equal(busy.w.writes().length, 0);
  const stale = setup({ issues: [issue(1)] });
  seedsUnder.forEach((s) => stale.m.seed(s));
  stale.m.seed(heldAt(9, CL(9), config.limits.staleClaimHours * 60 + 1));
  const chain = stale.m.chain.length;
  assert.equal((await stale.bridge.next()).global, 'lock_needs_approval');
  assert.equal(stale.m.chain.length, chain, '古いロックを時間だけで外さない');
  const broken = setup({ issues: [issue(1)] });
  seedsUnder.forEach((s) => broken.m.seed(s));
  broken.m.seed(null);
  assert.equal((await broken.bridge.next({ claim: true })).global, 'lock_unreadable');
  assert.equal(broken.w.writes().length, 0);
});

test('daily_limit（Issue #22）: 上限に達していても、同時に起動した 2 つのどちらも着手しない', async () => {
  const { w, m } = setup({ issues: [issue(1)] });
  claimsAgo(spread(15)).forEach((s) => m.seed(s));
  const mk = (name) => createBridge({ config, gh: w.view(name), lockStore: m.view(name), now: w.clock, uuid: w.uuid, warn: () => {} });
  const rs = await Promise.all([mk('A').next({ claim: true }), mk('B').next({ claim: true })]);
  assert.deepEqual(rs.map((r) => r.global), ['daily_limit', 'daily_limit']);
  assert.equal(w.writes().length, 0);
  assert.equal(m.chain.length, 30);
});

// ---- ロックの解釈 ------------------------------------------------------------------

test('ロック: 読めない状態・未知の v は不明として何も書かず、取得しない', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1)] });
  m.seed(null);
  const r = await bridge.next({ claim: true });
  assert.equal(r.global, 'lock_unreadable');
  assert.equal(r.action, 'none');
  assert.equal(w.writes().length, 0);
  assert.equal(m.chain.length, 1);
  for (const text of ['x', '{"v":2,"state":"free","at":"2026-12-10T12:00:00Z"}', '{"v":1,"state":"held","issue":1}', '{"v":1,"state":"free","at":"2026-12-10T12:00:00Z","extra":1}', '[]']) assert.equal(parseLockState(text), null, text);
  assert.deepEqual(parseLockState('{"v":1,"state":"free","at":"2026-12-10T12:00:00Z"}'), { v: 1, state: 'free', at: '2026-12-10T12:00:00Z' });
});

test('ロック: result コメントがあっても空きにならない（R1: 許可された作者の偽の result でも B は busy のまま）', async () => {
  const holder = CL(5);
  for (const login of ['Makoto041', 'mallory']) {
    const a = setup({ issues: [issue(1), issue(2)], comments: { 1: [claimC(1, holder, 2), resultC(1, holder, 1, { login })] } });
    a.m.seed(heldAt(1, holder, 60));
    const r = await a.bridge.next({ claim: true });
    assert.equal(r.global, 'busy', login);
    assert.equal(r.action, 'none');
    assert.equal(a.m.chain.length, 1);
    assert.equal(a.w.writes().length, 0);
    // 期限後は、result があっても承認待ち（自動では空きにならない）
    a.w.now += 7 * 3600 * 1000;
    assert.equal((await a.bridge.next({ claim: true })).global, 'lock_needs_approval', login);
    assert.equal(a.m.chain.length, 1);
  }
  // 実際の流れ: A が着手 → PM が result の印を転記 → B は busy のまま
  const s = setup({ issues: [issue(1), issue(2)] });
  const A = await s.bridge.next({ claim: true });
  s.w.now += 60 * 1000;
  s.w.posts(1).push(resultC(1, A.claim, 0));
  const B = await s.bridgeFor('B').next({ claim: true });
  assert.equal(B.global, 'busy');
  assert.equal(s.w.writes('B').length, 0);
});

test('ロック: 期限内は busy、期限後は承認待ち（claim あり 6 時間・claim なし 10 分）', async () => {
  const holder = CL(5);
  const cases = [
    { label: 'claim あり・5 時間', comments: [claimC(1, holder, 5)], minutes: 300, expected: 'busy' },
    { label: 'claim あり・7 時間', comments: [claimC(1, holder, 7)], minutes: 420, expected: 'lock_needs_approval' },
    { label: 'claim なし・5 分', comments: [], minutes: 5, expected: 'busy' },
    { label: 'claim なし・11 分', comments: [], minutes: 11, expected: 'lock_needs_approval' },
    { label: '別の claim ID の claim だけ・11 分', comments: [claimC(1, CL(6), 0.1)], minutes: 11, expected: 'lock_needs_approval' },
  ];
  for (const c of cases) {
    const { w, m, bridge } = setup({ issues: [issue(1), issue(2)], comments: { 1: c.comments } });
    m.seed(heldAt(1, holder, c.minutes));
    const dry = await bridge.next();
    assert.equal(dry.global, c.expected, c.label);
    assert.equal(dry.action, 'none');
    assert.equal(w.writes().length, 0, `${c.label}: --claim なしは何も書かない`);
    const r = await bridge.next({ claim: true });
    assert.equal(r.global, c.expected, c.label);
    assert.equal(m.chain.length, 1, `${c.label}: 自動では解除しない`);
    assert.equal(w.writes().filter((x) => x.method !== 'POST').length, 0);
  }
});

test('ロック: 承認待ちでは lock-stale の通知を 1 回だけ（何度起動しても増えない）。本文に着手 ID・Issue・試行・時刻・手順', async () => {
  const holder = CL(5);
  const { w, m, bridge } = setup({ issues: [issue(1), issue(2)], comments: { 1: [claimC(1, holder, 7)] } });
  m.seed(heldAt(1, holder, 420));
  for (let k = 0; k < 4; k += 1) assert.equal((await bridge.next({ claim: true })).global, 'lock_needs_approval');
  const stale = w.posts(1).filter((c) => c.body.startsWith(makeMarker('lock-stale', { claim: holder })));
  assert.equal(stale.length, 1);
  assert.equal(w.writes().length, 1);
  const text = stale[0].body;
  assert.ok(text.includes(holder));
  assert.ok(text.includes('#1'));
  assert.match(text, /試行: 1/);
  assert.ok(text.includes(minAgo(420)));
  assert.match(text, /claude\.ai/);
  assert.match(text, /pm-bridge-admin\.js/);
  assert.match(text, /ロックの解除/);
  assert.match(text, /自動起動のセッションは解除しません/);
  assert.ok(!text.includes(`pm-bridge unlock ${holder}`), '解除の合言葉を案内しない');
  assert.equal(m.chain.length, 1);
});

test('pm-bridge.js に解除の経路は無い: 「pm-bridge unlock <id>」のコメントがあっても承認待ちのまま・通知は 1 回のまま', async () => {
  const holder = CL(5);
  const lockAt = NOW - 420 * 60 * 1000;
  const phrases = [
    approval(holder, NOW - 1000),
    approval(holder, NOW - 1000, { text: `  pm-bridge unlock ${holder}\n` }),
    approval(holder, lockAt + 1000, { login: 'mallory' }),
    approval(holder, NOW - 1000, { text: `PM-BRIDGE UNLOCK ${holder}` }),
  ];
  const { w, m, bridge } = setup({ issues: [issue(1), issue(2)], comments: { 1: [claimC(1, holder, 7), ...phrases] } });
  m.seed(heldAt(1, holder, 420));
  for (let k = 0; k < 3; k += 1) {
    const r = await bridge.next({ claim: true });
    assert.equal(r.global, 'lock_needs_approval');
    assert.equal(r.action, 'none');
  }
  assert.equal((await bridge.next()).global, 'lock_needs_approval');
  assert.equal(m.chain.length, 1, 'ロックは動かない');
  assert.equal(w.writes().length, 1, '書いたのは lock-stale の通知だけ');
  assert.equal(w.posts(1).filter((c) => c.body.startsWith('<!-- form-pm-bridge:v1 kind=lock-stale')).length, 1);
  assert.equal(typeof bridge.unlock, 'undefined');
  assert.equal(await main(['unlock', '--claim', holder, '--confirm-stopped'], () => {}, { gh: w.view('A'), lockStore: m.view('A'), now: w.clock, warn: () => {} }), 1);
  assert.equal(m.chain.length, 1);
  // PM_BRIDGE_AUTOMATION は見ない（あってもなくても同じ）
  const saved = process.env.PM_BRIDGE_AUTOMATION;
  try {
    process.env.PM_BRIDGE_AUTOMATION = '1';
    assert.equal((await bridge.next({ claim: true })).global, 'lock_needs_approval');
    delete process.env.PM_BRIDGE_AUTOMATION;
    assert.equal((await bridge.next({ claim: true })).global, 'lock_needs_approval');
  } finally { if (saved === undefined) delete process.env.PM_BRIDGE_AUTOMATION; else process.env.PM_BRIDGE_AUTOMATION = saved; }
});

// ---- 管理コマンド（pm-bridge-admin.js） ------------------------------------------------

function adminSetup(opts) {
  const s = setup(opts);
  const holder = CL(5);
  s.m.seed(heldAt(1, holder, 420));
  s.holder = holder;
  s.adminFor = (name = 'ADMIN', { gh, lock, ...rest } = {}) => createAdmin({ gh: s.w.view(name, gh), lockStore: s.m.view(name, lock), now: s.w.clock, config, warn: () => {}, env: {}, ...rest });
  s.admin = s.adminFor();
  s.args = { claim: holder, issue: 1, attempt: 1, confirmStopped: true };
  return s;
}

test('admin unlock: claim・issue・attempt がすべて一致したときだけ解除し、監査コメントを 1 件書く', async () => {
  const { w, m, admin, args, holder } = adminSetup({ issues: [issue(1), issue(2)], comments: { 1: [claimC(1, CL(5), 7)] } });
  const r = await admin.unlock(args);
  assert.equal(r.ok, true);
  assert.equal(r.action, 'unlocked');
  assert.deepEqual({ issue: r.issue, attempt: r.attempt, claim: r.claim }, { issue: 1, attempt: 1, claim: holder });
  assert.equal(r.sha, m.head().sha);
  assert.deepEqual(m.head().state, { v: 1, state: 'free', at: new Date(NOW).toISOString(), releasedClaim: holder, issue: 1, attempt: 1, by: 'manual' });
  assert.deepEqual(w.writes().map((c) => c.method), ['POST']);
  const body = w.writes()[0].body.body;
  assert.ok(body.startsWith(`<!-- form-pm-bridge:v1 kind=unlock attempt=1 claim=${holder} status=manual -->\n`));
  assert.ok(body.includes(new Date(NOW).toISOString()));
  assert.ok(body.includes(holder));
  assert.match(body, /本人が対話セッションから解除/);
});

test('admin unlock: claim・issue・attempt のどれか 1 つ違いで拒否（何も書かない）', async () => {
  const { w, m, admin, args } = adminSetup({ issues: [issue(1), issue(2)] });
  for (const wrong of [{ claim: CL(6) }, { issue: 2 }, { attempt: 2 }]) {
    const r = await admin.unlock({ ...args, ...wrong });
    assert.equal(r.ok, false, JSON.stringify(wrong));
    assert.equal(r.action, 'refused');
    assert.equal(r.reason, 'mismatch');
    assert.equal(r.current.state, 'held');
    assert.equal(r.current.issue, 1);
    assert.equal(r.current.claim, CL(5));
  }
  assert.equal(w.log.filter((c) => c.method !== 'GET' && c.name === 'ADMIN').length, 0);
  assert.equal(m.chain.length, 1);
});

test('admin unlock: 引数の欠落・--confirm-stopped なし・PM_BRIDGE_AUTOMATION は拒否（何も読まず何も書かない）', async () => {
  const { w, m, admin, adminFor, args } = adminSetup({ issues: [issue(1)] });
  const before = w.log.length;
  for (const bad of [{ confirmStopped: false }, { claim: undefined }, { claim: 'x' }, { issue: undefined }, { issue: NaN }, { attempt: undefined }, { attempt: 0 }]) {
    const r = await admin.unlock({ ...args, ...bad });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.action, 'refused');
  }
  const auto = adminFor('ADMIN', { env: { PM_BRIDGE_AUTOMATION: '1' } });
  assert.deepEqual(await auto.unlock(args), { ok: false, action: 'refused', reason: 'automation_session' });
  assert.equal(w.log.length, before);
  assert.equal(m.chain.length, 1);
  // 空文字なら自動起動の印ではない
  assert.equal((await adminFor('ADMIN', { env: { PM_BRIDGE_AUTOMATION: '' } }).unlock(args)).action, 'unlocked');
});

test('admin unlock: not_needed は先頭が free のときだけ。result があっても held なら解除する（コメントを読まない）', async () => {
  const a = adminSetup({ issues: [issue(1)] });
  a.m.seed(freeAt(1, { releasedClaim: a.holder, by: 'owner' }));
  assert.deepEqual(await a.admin.unlock(a.args), { ok: true, action: 'not_needed' });
  assert.equal(a.w.log.filter((c) => c.method !== 'GET').length, 0);
  // held で result コメントがあっても、3 つの値が一致すれば解除へ進む。Issue のコメントは一切読まない
  const done = adminSetup({ issues: [issue(1)], comments: { 1: [claimC(1, CL(5), 7), resultC(1, CL(5), 6)] } });
  const r = await done.admin.unlock(done.args);
  assert.equal(r.action, 'unlocked');
  assert.deepEqual(done.w.log.filter((c) => c.method === 'GET'), [], 'GET は 1 回も無い');
  assert.deepEqual(done.w.writes().map((c) => c.method), ['POST']);
  // コメントが読めない（Issue が消えた）状態でも解除できる（R4）
  const gone = adminSetup({ issues: [issue(1)] });
  gone.w.failures.push((method) => (method === 'GET' ? 404 : null));
  assert.equal((await gone.admin.unlock(gone.args)).action, 'unlocked');
});

test('admin unlock: ブランチが無い・先頭が読めない場合は拒否（何も書かない）', async () => {
  const missing = adminSetup({ issues: [issue(1)] });
  missing.m.deleteBranch();
  assert.deepEqual(await missing.admin.unlock(missing.args), { ok: false, action: 'refused', reason: 'lock_missing' });
  const bad = adminSetup({ issues: [issue(1)] });
  bad.m.seed(null);
  assert.deepEqual(await bad.admin.unlock(bad.args), { ok: false, action: 'refused', reason: 'lock_unreadable' });
  for (const s of [missing, bad]) {
    assert.equal(s.w.log.filter((c) => c.name === 'ADMIN' && (c.method === 'CAS' || c.method !== 'GET')).length, 0);
  }
});

const INIT = { confirm: true, confirmStopped: true };

test('admin init: ブランチが無いときだけ初回の free を作る。既にあれば not_needed・自動起動の環境では拒否', async () => {
  const { w, m, adminFor } = adminSetup({ issues: [issue(1)] });
  assert.equal((await adminFor('ADMIN').init(INIT)).action, 'not_needed');
  assert.equal(m.chain.length, 1);
  m.deleteBranch();
  assert.equal((await adminFor('ADMIN').init({ ...INIT, confirm: false })).action, 'refused');
  assert.equal((await adminFor('ADMIN', { env: { PM_BRIDGE_AUTOMATION: '1' } }).init(INIT)).reason, 'automation_session');
  assert.ok(!m.head());
  const r = await adminFor('ADMIN').init(INIT);
  assert.equal(r.action, 'initialized');
  assert.deepEqual(m.head().state, { v: 1, state: 'free', at: new Date(NOW).toISOString(), by: 'manual' });
  assert.equal(w.writes().length, 0, '孤立した着手が無ければ、GitHub への書き込みも無い');
  // 競合は lost_race
  m.deleteBranch();
  const racing = adminFor('ADMIN', { lock: { beforeCas: () => { m.seed(freeAt(0)); } } });
  assert.deepEqual(await racing.init(INIT), { ok: false, action: 'lost_race' });
});

// ブランチが消えたあとの再作成（G1）。s1 の再現: A が動いている最中にブランチが消え、確認なしで作り直すと B も着手して二重実行になる。
async function deletedWithRunningClaim(extra = {}) {
  const s = setup({ issues: [issue(1), issue(2), issue(3)], ...extra });
  s.admin = createAdmin({ gh: s.w.view('ADMIN'), lockStore: s.m.view('ADMIN'), now: s.w.clock, config, env: {}, warn: () => {} });
  s.A = await s.bridge.next({ claim: true });
  assert.equal(s.A.action, 'run');
  s.m.deleteBranch();
  s.w.now += 60 * 1000;
  return s;
}

test('admin init（G1）: ブランチ削除のあとの再作成は --confirm-stopped が必須。無ければ拒否（何も読まず・書かず・作らず）', async () => {
  const s = await deletedWithRunningClaim();
  const before = s.w.log.length;
  for (const bad of [{ confirm: true }, { confirmStopped: true }, {}]) {
    const r = await s.admin.init(bad);
    assert.equal(r.reason, 'invalid_arguments', JSON.stringify(bad));
  }
  assert.equal(s.w.log.length, before);
  assert.ok(!s.m.head());
  assert.equal(await adminMain(['init', '--confirm'], () => {}, { gh: s.w.view('ADMIN'), lockStore: s.m.view('ADMIN'), now: s.w.clock, config, env: {}, warn: () => {} }), 1);
  assert.ok(!s.m.head());
});

test('admin init（G1）: 孤立した着手があれば orphan_claims で拒否し、ブランチを作らない。B は着手できない（二重実行にならない）', async () => {
  const s = await deletedWithRunningClaim();
  const r = await s.admin.init(INIT);
  assert.equal(r.ok, false);
  assert.equal(r.action, 'refused');
  assert.equal(r.reason, 'orphan_claims');
  assert.deepEqual(r.orphans, [{ issue: 1, attempt: 1, claim: s.A.claim, at: new Date(NOW).toISOString() }]);
  assert.ok(!s.m.head(), 'ブランチは作られない');
  assert.equal(s.w.writes('ADMIN').length, 0, '監査コメントも書かない');
  assert.equal((await s.bridgeFor('B').next({ claim: true })).global, 'lock_missing');
  assert.equal(s.w.writes('B').length, 0);
  // CLI は終了コード 1
  const lines = [];
  const code = await adminMain(['init', '--confirm', '--confirm-stopped'], (x) => lines.push(x), { gh: s.w.view('ADMIN'), lockStore: s.m.view('ADMIN'), now: s.w.clock, config, env: {}, warn: () => {} });
  assert.equal(code, 1);
  assert.equal(JSON.parse(lines.join('\n')).reason, 'orphan_claims');
});

test('admin init（G1）: --abandon で全件を明示したときだけ進む。各 Issue に監査コメントを書いてからブランチを作る。一部だけは拒否', async () => {
  const s = await deletedWithRunningClaim();
  // 2 件目の孤立した着手（別の Issue）
  const claim2 = CL(70);
  s.w.posts(2).push(claimC(1, claim2, 0.5));
  s.w.issues.get(2).updated_at = new Date(NOW).toISOString();
  const orphans = (await s.admin.init(INIT)).orphans;
  assert.deepEqual(orphans.map((o) => o.claim).sort(), [s.A.claim, claim2].sort());
  // 一部だけ・無関係な ID だけは拒否
  for (const abandon of [[s.A.claim], [claim2], [CL(99)], []]) {
    const r = await s.admin.init({ ...INIT, abandon });
    assert.equal(r.reason, 'orphan_claims', JSON.stringify(abandon));
  }
  assert.ok(!s.m.head());
  assert.equal(s.w.writes('ADMIN').length, 0);
  // 形式の違う ID は引数エラー
  assert.equal((await s.admin.init({ ...INIT, abandon: [s.A.claim.toUpperCase()] })).reason, 'invalid_arguments');
  // 全件を明示
  const r = await s.admin.init({ ...INIT, abandon: [s.A.claim, claim2] });
  assert.equal(r.action, 'initialized');
  assert.deepEqual(r.abandoned.sort(), [s.A.claim, claim2].sort());
  const writes = s.w.writes('ADMIN');
  assert.deepEqual(writes.map((c) => c.method), ['POST', 'POST']);
  assert.ok(s.w.log.findIndex((c) => c.name === 'ADMIN' && c.method === 'POST') < s.w.log.findIndex((c) => c.name === 'ADMIN' && c.method === 'CAS'), '監査コメントが先');
  for (const [issueNo, claim] of [[1, s.A.claim], [2, claim2]]) {
    const c = s.w.posts(issueNo).find((x) => x.body.includes('kind=unlock'));
    assert.ok(c.body.startsWith(`<!-- form-pm-bridge:v1 kind=unlock attempt=1 claim=${claim} status=manual -->\n`));
    assert.match(c.body, /ブランチが消えたあとの再作成/);
    assert.ok(c.body.includes(claim));
  }
  // 状態に放棄した着手の記録は入れない（形式は従来どおり）
  assert.deepEqual(s.m.head().state, { v: 1, state: 'free', at: new Date(s.w.now).toISOString(), by: 'manual' });
  // 作り直したあとの着手は新しい claim で動く。unlock の印があるので、もう孤立ではない
  assert.equal((await s.bridgeFor('B').next({ claim: true })).action, 'run');
});

test('admin init（G1）: 監査コメントを書けなければブランチは作らない（例外・何も作らない）', async () => {
  const s = await deletedWithRunningClaim();
  s.w.failures.push((method) => (method === 'POST' ? 502 : null));
  await assert.rejects(() => s.admin.init({ ...INIT, abandon: [s.A.claim] }), /502/);
  assert.ok(!s.m.head());
  assert.equal(s.w.log.filter((c) => c.method === 'CAS' && c.name === 'ADMIN').length, 0);
});

test('admin init（G1）: 孤立した着手が無ければ作る（result・unlock のある claim・許可外の作者の claim・Issue 一覧の範囲外は数えない）', async () => {
  const s = setup({ issues: [issue(1), issue(2), issue(3), issue(4, { state: 'closed' })] });
  s.w.posts(1).push(claimC(1, CL(1), 5), resultC(1, CL(1), 4));
  s.w.posts(2).push(claimC(1, CL(2), 5), comment('unlock', 4, { attempt: 1, claim: CL(2), status: 'manual' }));
  s.w.posts(3).push(claimC(1, CL(3), 5, { login: 'mallory' }));
  s.w.posts(4).push(claimC(1, CL(4), 5), resultC(1, CL(4), 4));
  s.m.deleteBranch();
  const admin = createAdmin({ gh: s.w.view('ADMIN'), lockStore: s.m.view('ADMIN'), now: s.w.clock, config, env: {}, warn: () => {} });
  const r = await admin.init(INIT);
  assert.equal(r.action, 'initialized');
  assert.deepEqual(r.abandoned, []);
  assert.equal(s.w.writes().length, 0);
  // 一覧は state=all・更新の新しい順・最大 50 件。題名やラベルでは絞らない
  const list = s.w.log.find((c) => c.method === 'GET' && c.path.startsWith('repos/Makoto041/form-3d-studio/issues?'));
  assert.match(list.path, /state=all/);
  assert.match(list.path, /sort=updated/);
  assert.match(list.path, /direction=desc/);
  assert.match(list.path, /per_page=100/);
  assert.ok(!list.path.includes('labels='));
});

test('admin init: Issue の一覧に混じる PR は数えない（PR が枠を埋めても、その後ろの Issue の孤立した着手を拾う）', async () => {
  const prs = Array.from({ length: 50 }, (_, k) => issue(200 + k, { title: 'PR', labels: [], pull_request: {} }));
  const s = setup({ issues: [...prs, issue(1)] });
  s.w.posts(1).push(claimC(1, CL(5), 1));
  s.m.deleteBranch();
  const admin = createAdmin({ gh: s.w.view('ADMIN'), lockStore: s.m.view('ADMIN'), now: s.w.clock, config, env: {}, warn: () => {} });
  const r = await admin.init(INIT);
  assert.equal(r.reason, 'orphan_claims');
  assert.deepEqual(r.orphans.map((o) => o.issue), [1]);
  assert.ok(!s.m.head(), 'ブランチは作られない');
  assert.equal(s.w.log.filter((c) => c.method === 'GET' && /issues\/2\d\d\/comments/.test(c.path)).length, 0, 'PR のコメントは読まない');
});

test('admin init（G1）: 50 件までしか見ない・題名やラベルのない Issue の孤立も拾う・読めなければ issues_unreadable で作らない', async () => {
  const many = Array.from({ length: 60 }, (_, k) => issue(100 + k, { title: 'ただの Issue', labels: [] }));
  const s = setup({ issues: many });
  s.w.posts(100).push(claimC(1, CL(5), 1));
  s.m.deleteBranch();
  const admin = createAdmin({ gh: s.w.view('ADMIN'), lockStore: s.m.view('ADMIN'), now: s.w.clock, config, env: {}, warn: () => {} });
  const r = await admin.init(INIT);
  assert.equal(r.reason, 'orphan_claims', '題名・ラベルが無くても拾う');
  assert.equal(s.w.log.filter((c) => c.method === 'GET' && /issues\/\d+\/comments/.test(c.path)).length, 50, 'コメントを読むのは 50 件まで');
  // コメントが読めない（例外）→ 作らない
  const t = setup({ issues: [issue(1)] });
  t.m.deleteBranch();
  t.w.failures.push((method, path) => (method === 'GET' && path.includes('/comments') ? 500 : null));
  const adminT = createAdmin({ gh: t.w.view('ADMIN'), lockStore: t.m.view('ADMIN'), now: t.w.clock, config, env: {}, warn: () => {} });
  const rt = await adminT.init(INIT);
  assert.equal(rt.reason, 'issues_unreadable');
  assert.ok(!t.m.head());
  // 一覧が読めない
  const u = setup({ issues: [issue(1)] });
  u.m.deleteBranch();
  u.w.failures.push((method, path) => (method === 'GET' && path.includes('issues?state=all') ? 502 : null));
  const adminU = createAdmin({ gh: u.w.view('ADMIN'), lockStore: u.m.view('ADMIN'), now: u.w.clock, config, env: {}, warn: () => {} });
  assert.equal((await adminU.init(INIT)).reason, 'issues_unreadable');
  assert.ok(!u.m.head());
});

test('admin reset-unreadable: 先頭が読めない状態で sha が完全一致するときだけ、その子として free を push する', async () => {
  const { w, m, adminFor } = adminSetup({ issues: [issue(1)] });
  const admin = adminFor('ADMIN');
  const args = { confirmStopped: true };
  // 読める先頭は拒否（unlock を使う）
  m.seed(freeAt(0), 'd'.repeat(40));
  const readable = await admin.resetUnreadable({ sha: 'd'.repeat(40), ...args });
  assert.deepEqual({ action: readable.action, reason: readable.reason }, { action: 'refused', reason: 'readable' });
  const headSha = 'a'.repeat(40);
  m.seed(null, headSha, '{"v":1,"state":"held","issue":1,"extra":true}');
  assert.equal((await admin.resetUnreadable({ sha: headSha, confirmStopped: false })).reason, 'invalid_arguments');
  assert.equal((await admin.resetUnreadable({ sha: 'abc', ...args })).reason, 'invalid_arguments');
  assert.equal((await admin.resetUnreadable({ sha: 'b'.repeat(40), ...args })).reason, 'mismatch');
  assert.equal((await adminFor('ADMIN', { env: { PM_BRIDGE_AUTOMATION: '1' } }).resetUnreadable({ sha: headSha, ...args })).reason, 'automation_session');
  assert.equal(m.head().sha, headSha);
  // 競合は lost_race
  const racing = adminFor('ADMIN', { lock: { beforeCas: () => { m.seed(freeAt(0)); } } });
  assert.equal((await racing.resetUnreadable({ sha: headSha, ...args })).action, 'lost_race');
  m.chain.pop();
  // 成功
  const r = await admin.resetUnreadable({ sha: headSha, ...args });
  assert.equal(r.action, 'reset');
  assert.deepEqual(m.head().state, { v: 1, state: 'free', at: new Date(NOW).toISOString(), by: 'manual' });
  assert.equal(r.sha, m.head().sha);
  assert.equal((await admin.resetUnreadable({ sha: r.sha, ...args })).action, 'refused', '読める先頭には使えない');
  assert.equal(w.writes().length, 0);
  // ブランチが無い
  m.deleteBranch();
  assert.equal((await admin.resetUnreadable({ sha: headSha, ...args })).reason, 'lock_missing');
});

test('admin unlock: 解除と同時に別の push が入ったら lost_race（やり直さない・何も書かない）', async () => {
  const { w, m, adminFor, args } = adminSetup({ issues: [issue(1)] });
  const racing = adminFor('ADMIN', { lock: { beforeCas: () => { m.seed(heldAt(2, CL(9), 0)); } } });
  const r = await racing.unlock(args);
  assert.deepEqual(r, { ok: false, action: 'lost_race' });
  assert.equal(w.writes().length, 0);
  assert.equal(m.chain.length, 2);
  assert.equal(w.log.filter((c) => c.method === 'CAS').length, 1);
});

test('admin unlock: 監査コメントの投稿に失敗しても解除は成立する（警告・終了コード 0）', async () => {
  const { w, m, args } = adminSetup({ issues: [issue(1)] });
  w.failures.push((method) => (method === 'POST' ? 502 : null));
  const warnings = [];
  const lines = [];
  const code = await adminMain(['unlock', '--claim', args.claim, '--issue', '1', '--attempt', '1', '--confirm-stopped'], (x) => lines.push(x), {
    gh: w.view('ADMIN'), lockStore: m.view('ADMIN'), now: w.clock, config, env: {}, warn: (x) => warnings.push(x),
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(lines.join('\n')).action, 'unlocked');
  assert.equal(warnings.length, 1);
  assert.equal(m.head().state.state, 'free');
  assert.equal(m.head().state.by, 'manual');
});

test('admin CLI: 終了コード（拒否は 1・解除は 0）と引数の解釈', async () => {
  const { w, m, holder } = adminSetup({ issues: [issue(1)] });
  const deps = { gh: w.view('ADMIN'), lockStore: m.view('ADMIN'), now: w.clock, config, env: {}, warn: () => {} };
  const run = (argv, d = deps) => { const lines = []; return adminMain(argv, (x) => lines.push(x), d).then((code) => ({ code, out: lines.length ? JSON.parse(lines.join('\n')) : null })); };
  assert.equal((await run(['bogus'])).code, 1);
  assert.equal((await run(['unlock', '--claim', holder, '--issue', '1', '--attempt', '1'])).code, 1);
  assert.equal((await run(['unlock', '--claim', holder, '--issue', 'x', '--attempt', '1', '--confirm-stopped'])).code, 1);
  assert.equal((await run(['unlock', '--claim', holder, '--issue', '1', '--attempt', '2', '--confirm-stopped'])).out.reason, 'mismatch');
  assert.equal((await run(['unlock', '--claim', holder, '--issue', '1', '--attempt', '1', '--confirm-stopped'], { ...deps, env: { PM_BRIDGE_AUTOMATION: 'yes' } })).code, 1);
  assert.equal(m.chain.length, 1);
  // 数値は 10 進の正の整数だけ
  for (const bad of ['1e0', '0x1', '+1', ' 1', '1.0', '01', '0', '-1', '1 ']) {
    assert.equal((await run(['unlock', '--claim', holder, '--issue', bad, '--attempt', '1', '--confirm-stopped'])).out.reason, 'invalid_arguments', JSON.stringify(bad));
    assert.equal((await run(['unlock', '--claim', holder, '--issue', '1', '--attempt', bad, '--confirm-stopped'])).out.reason, 'invalid_arguments', JSON.stringify(bad));
  }
  assert.equal((await run(['unlock', '--claim', holder.toUpperCase(), '--issue', '1', '--attempt', '1', '--confirm-stopped'])).out.reason, 'invalid_arguments', '着手 ID は小文字 16 進だけ');
  assert.equal((await run(['unlock', '--claim', CL(5).slice(0, 31), '--issue', '1', '--attempt', '1', '--confirm-stopped'])).out.reason, 'invalid_arguments');
  assert.equal(m.chain.length, 1);
  assert.equal((await run(['init', '--confirm', '--confirm-stopped'])).out.action, 'not_needed');
  assert.equal((await run(['init', '--confirm'])).code, 1);
  assert.equal((await run(['init'])).code, 1);
  assert.equal((await run(['reset-unreadable', '--sha', 'a'.repeat(40)])).code, 1);
  assert.equal((await run(['reset-unreadable', '--sha', 'a'.repeat(40), '--confirm-stopped'])).out.reason, 'readable');
  assert.equal((await run(['status'])).code, 0);
  const ok = await run(['unlock', '--claim', holder, '--issue', '1', '--attempt', '1', '--confirm-stopped']);
  assert.equal(ok.code, 0);
  assert.equal(ok.out.action, 'unlocked');
  assert.equal((await run(['unlock', '--claim', holder, '--issue', '1', '--attempt', '1', '--confirm-stopped'])).out.action, 'not_needed');
});

test('admin status: ロックの先頭と履歴（held / free・by・時刻）を返す。読み取りだけ', async () => {
  const { w, m, admin, holder } = adminSetup({ issues: [issue(1)] });
  m.chain.length = 0;
  m.seed(heldAt(3, CL(3), 3000));
  m.seed(freeAt(2990, { releasedClaim: CL(3), issue: 3, attempt: 1, by: 'owner' }));
  m.seed(heldAt(1, holder, 420));
  const before = w.log.length;
  const r = await admin.status();
  assert.equal(r.ok, true);
  assert.deepEqual(r.lock, { state: 'held', issue: 1, attempt: 1, claim: holder, at: minAgo(420), sha: m.head().sha, ageMinutes: 420 });
  assert.deepEqual(r.history.map((h) => h.state), ['held', 'free', 'held']);
  assert.deepEqual(r.history[1], { state: 'free', at: minAgo(2990), by: 'owner', releasedClaim: CL(3), issue: 3, attempt: 1 });
  assert.equal(w.log.length, before, '書き込みも GitHub の読み取りもしない');
  // 解除のあとは by=manual の記録が履歴に残る
  await admin.unlock({ claim: holder, issue: 1, attempt: 1, confirmStopped: true });
  const after = await admin.status();
  assert.equal(after.lock.state, 'free');
  assert.equal(after.lock.by, 'manual');
  assert.equal(after.lock.releasedClaim, holder);
  assert.equal(after.history[0].by, 'manual');
  // 読めない: 先頭の sha と生のメッセージ（200 文字まで）を返す
  m.seed(null, 'c'.repeat(40), `broken${'x'.repeat(300)}`);
  const un = (await admin.status()).lock;
  assert.equal(un.state, 'unreadable');
  assert.equal(un.sha, 'c'.repeat(40));
  assert.equal(un.message.length, 200);
  assert.ok(un.message.startsWith('brokenxxx'));
  // ブランチが無い
  m.deleteBranch();
  assert.deepEqual((await admin.status()).lock, { state: 'missing' });
});

test('解除のあと（admin）に空いたロックを取り直せる。旧セッションは書けない', async () => {
  const { m, bridgeFor, admin, args } = adminSetup({ issues: [issue(1), issue(2)] });
  assert.equal((await admin.unlock(args)).action, 'unlocked');
  const r = await bridgeFor('B').next({ claim: true });
  assert.equal(r.action, 'run');
  assert.equal(m.chain.length, 3);
  assert.equal(m.head().state.state, 'held');
});

test('ロック（F3）: ブランチが無ければ取得しない（--claim の有無によらず lock_missing・何も書かない・cas(null) を呼ばない）', async () => {
  const { w, m, bridge, bridgeFor } = setup({ issues: [issue(1, { title: 'x' }), issue(2)] });
  m.deleteBranch();
  const casCalls = [];
  const spy = bridgeFor('A', { lock: { beforeCas: (st) => casCalls.push(st) } });
  for (const claim of [true, false]) {
    const r = await spy.next({ claim });
    assert.deepEqual(r, { action: 'none', reasons: [], global: 'lock_missing' });
  }
  assert.equal(w.log.filter((c) => c.method !== 'GET').length, 0, '差し戻しも含めて何も書かない');
  assert.equal(casCalls.length, 0);
  assert.equal(w.log.length, 0, 'GitHub は読みもしない');
  assert.ok(!m.head());
});

test('ロック: 保持中にブランチが消えても空き扱いにならない（R3）', async () => {
  const { w, m, bridgeFor } = setup({ issues: [issue(1), issue(2)] });
  const a = await bridgeFor('A').next({ claim: true });
  assert.equal(a.action, 'run');
  m.deleteBranch();
  const b = await bridgeFor('B').next({ claim: true });
  assert.equal(b.global, 'lock_missing');
  assert.equal(w.writes('B').length, 0);
});

test('ロック（F5）: 投稿者が allowedActors 外でも lock-stale の通知は 1 件だけ（作者を問わず重複を判定する）', async () => {
  const { w, m, bridgeFor } = setup({ issues: [issue(1), issue(2)] });
  w.postAs = 'claude[bot]';
  const a = await bridgeFor('A').next({ claim: true });
  assert.deepEqual({ action: a.action, reason: a.reason }, { action: 'claim_failed', reason: 'marker_not_counted' });
  w.now += 11 * 60 * 1000;
  const B = bridgeFor('B');
  for (let k = 0; k < 5; k += 1) assert.equal((await B.next({ claim: true })).global, 'lock_needs_approval');
  const notices = w.posts(1).filter((c) => c.body.includes('kind=lock-stale'));
  assert.equal(notices.length, 1);
  assert.equal(m.chain.length, 1);
  // ほかの印（claim など）の作者の検査は変えない
  assert.equal(w.posts(1).filter((c) => c.body.includes('kind=claim') && c.user.login === 'claude[bot]').length, 1);
});

test('印・ロック: claim は 32 文字の小文字 16 進だけ（UUID 形式・大文字・短いものは印として読まず、ロックも不明）', async () => {
  const hex = CL(1);
  const mk = (claim) => ({ user: { login: 'Makoto041' }, body: `${makeMarker('claim', { attempt: 1, claim, status: 'working' })}\n本文`, created_at: hoursAgo(1) });
  const bad = [UUID(1), hex.toUpperCase(), hex.slice(0, 31), `${hex}0`];
  const { bridge } = setup({ comments: { 1: [...bad.map(mk)] } });
  assert.equal((await bridge.next()).attempt, 1, '1 件も数えない');
  const ok = setup({ comments: { 1: [mk(hex)] } });
  assert.equal((await ok.bridge.next()).attempt, 2);
  for (const claim of bad) {
    assert.equal(parseLockState(JSON.stringify({ v: 1, state: 'held', issue: 1, attempt: 1, claim, at: '2026-12-10T12:00:00Z' })), null, claim);
    assert.equal(parseLockState(JSON.stringify({ v: 1, state: 'free', at: '2026-12-10T12:00:00Z', releasedClaim: claim })), null, claim);
  }
});

test('ロック: held の状態に未知のキーがあれば不明（unreadable）。strict な検証', async () => {
  const held = { v: 1, state: 'held', issue: 1, attempt: 1, claim: CL(1), at: '2026-12-10T12:00:00.000Z' };
  assert.deepEqual(parseLockState(JSON.stringify(held)), held);
  for (const extra of [{ extra: 1 }, { token: UUID(1) }, { by: 'owner' }, { releasedClaim: CL(1) }]) {
    assert.equal(parseLockState(JSON.stringify({ ...held, ...extra })), null, JSON.stringify(extra));
  }
  for (const bad of [{ issue: 0 }, { issue: '1' }, { issue: 1.5 }, { attempt: 0 }, { at: 'x' }, { v: 2 }, { state: 'locked' }]) {
    assert.equal(parseLockState(JSON.stringify({ ...held, ...bad })), null, JSON.stringify(bad));
  }
  const store = createGitLockStore({ cwd: '/nonexistent', branch: BRANCH, git: async () => { throw new Error('呼ばれない'); } });
  await assert.rejects(() => store.cas(null, { ...held, extra: 1 }), /不正/);
  // free の issue・attempt も同じく厳格
  assert.equal(parseLockState('{"v":1,"state":"free","at":"2026-12-10T12:00:00Z","issue":0}'), null);
  assert.equal(parseLockState('{"v":1,"state":"free","at":"2026-12-10T12:00:00Z","by":"someone"}'), null);
});

// ---- 競合・割り込み ---------------------------------------------------------------

function barrier(n) {
  let count = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  return async () => { count += 1; if (count >= n) release(); await gate; };
}

test('同時起動（異なる Issue）: 両方が read を終えてから cas に進むと、run は 1 つ・もう一方は lost_race で書き込み 0', async () => {
  const { w, m, bridgeFor } = setup({ issues: [issue(1), issue(2)] });
  const wait = barrier(2);
  const A = bridgeFor('A', { lock: { afterRead: wait } });
  const B = bridgeFor('B', { lock: { afterRead: wait }, gh: { hide: [1] } }); // B からは Issue 1 が見えない（Issue 2 を選ぶ）
  const [ra, rb] = await Promise.all([A.next({ claim: true }), B.next({ claim: true })]);
  const actions = [ra.action, rb.action].sort();
  assert.deepEqual(actions, ['lost_race', 'run']);
  const winner = ra.action === 'run' ? 'A' : 'B';
  const loser = winner === 'A' ? 'B' : 'A';
  assert.equal(w.writes(loser).length, 0);
  assert.deepEqual(w.writes(winner).map((c) => c.method), ['DELETE', 'POST']);
  assert.equal(m.chain.length, 1);
  assert.equal([...w.issues.values()].filter((i) => !i.labels.includes(READY)).length, 1, 'ラベルが外れたのは 1 件だけ');
});

test('同時起動（同じ Issue でも同じ）: 結果は 1 件の run だけ', async () => {
  const { w, bridgeFor } = setup({ issues: [issue(1)] });
  const wait = barrier(2);
  const [ra, rb] = await Promise.all([bridgeFor('A', { lock: { afterRead: wait } }).next({ claim: true }), bridgeFor('B', { lock: { afterRead: wait } }).next({ claim: true })]);
  assert.deepEqual([ra.action, rb.action].sort(), ['lost_race', 'run']);
  assert.equal(w.writes().filter((c) => c.method === 'POST').length, 1);
});

test('割り込み: A のロック取得直後・ラベル削除直後・コメント直後に B が走っても、B は busy で書き込み 0', async () => {
  const points = {
    'ロック取得直後': (run) => ({ lock: { afterCas: run } }),
    'ラベル削除直後': (run) => ({ gh: { after: async (method) => { if (method === 'DELETE') await run(); } } }),
    'コメント直後': (run) => ({ gh: { after: async (method) => { if (method === 'POST') await run(); } } }),
  };
  for (const [label, hook] of Object.entries(points)) {
    const { w, m, bridgeFor } = setup({ issues: [issue(1), issue(2)] });
    const B = bridgeFor('B');
    let rb;
    let ran = false;
    const run = async () => { if (ran) return; ran = true; rb = await B.next({ claim: true }); };
    const A = bridgeFor('A', hook(run));
    const ra = await A.next({ claim: true });
    assert.equal(ra.action, 'run', label);
    assert.equal(rb.action, 'none', label);
    assert.equal(rb.global, 'busy', label);
    assert.equal(w.writes('B').length, 0, label);
    assert.equal(m.chain.length, 1, label);
  }
});

// ---- 異常終了 --------------------------------------------------------------------

test('異常終了: 取得後・ラベル削除後・claim 後に終了 → 期限内は busy、期限後は承認待ち（通知は 1 回）、管理コマンドで解除して次へ', async () => {
  const killed = new Error('killed');
  let posted = false;
  const crashes = [
    { label: 'ロック取得後', hook: { gh: { before: async (method) => { if (method === 'DELETE') throw killed; } } }, busyMs: 11 * 60 * 1000, staleMs: 11 * 60 * 1000 },
    { label: 'ラベル削除後', hook: { gh: { after: async (method) => { if (method === 'DELETE') throw killed; } } }, busyMs: 11 * 60 * 1000, staleMs: 11 * 60 * 1000 },
    { label: 'claim 後', hook: { gh: { after: async (method) => { if (method === 'POST') posted = true; }, before: async (method) => { if (posted && method === 'GET') throw killed; } } }, busyMs: 5 * 3600 * 1000, staleMs: 7 * 3600 * 1000 },
  ];
  for (const c of crashes) {
    const { w, m, bridgeFor } = setup({ issues: [issue(1), issue(2)] });
    await assert.rejects(() => bridgeFor('A', c.hook).next({ claim: true }), /killed/, c.label);
    const heldState = m.head().state;
    assert.equal(heldState.state, 'held', c.label);
    const B = bridgeFor('B');
    // 期限内
    w.now = NOW + c.busyMs - 60 * 1000;
    const before = w.log.length;
    const busy = await B.next({ claim: true });
    assert.equal(busy.global, 'busy', c.label);
    assert.equal(w.log.slice(before).filter((x) => x.method !== 'GET').length, 0, c.label);
    // 期限後
    w.now = NOW + c.staleMs + 60 * 1000;
    for (let k = 0; k < 3; k += 1) {
      const r = await B.next({ claim: true });
      assert.equal(r.global, 'lock_needs_approval', c.label);
      assert.equal(r.action, 'none');
      assert.equal(r.lock.claim, heldState.claim);
    }
    const notices = w.posts(1).filter((x) => x.body.startsWith(makeMarker('lock-stale', { claim: heldState.claim })));
    assert.equal(notices.length, 1, `${c.label}: 通知は 1 回だけ`);
    assert.equal(w.writes('B').length, 1, `${c.label}: B の書き込みは通知だけ`);
    assert.equal(m.chain.length, 1);
    // コメントでは解除されない。本人の管理コマンド（引数がすべて一致）でだけ解除して次へ進む
    w.posts(1).push(approval(heldState.claim, w.now));
    assert.equal((await B.next({ claim: true })).global, 'lock_needs_approval', c.label);
    assert.equal(m.chain.length, 1, c.label);
    const admin = createAdmin({ gh: w.view('ADMIN'), lockStore: m.view('ADMIN'), now: w.clock, config, env: {}, warn: () => {} });
    const un = await admin.unlock({ claim: heldState.claim, issue: heldState.issue, attempt: heldState.attempt, confirmStopped: true });
    assert.equal(un.action, 'unlocked', c.label);
    w.now += 1000;
    w.issues.get(1).labels = [READY];
    const r = await B.next({ claim: true });
    assert.equal(r.action, 'run', c.label);
    assert.equal(m.chain.length, 3, c.label);
    assert.equal(m.chain[1].state.by, 'manual');
    assert.equal(m.chain[1].state.releasedClaim, heldState.claim);
  }
});

// ---- 通信失敗 --------------------------------------------------------------------

test('通信失敗: cas が例外なら何も書かない（終了コード 2 相当）', async () => {
  const { w, m, bridgeFor } = setup({ issues: [issue(1)] });
  const bridge = bridgeFor('A', { lock: { failCas: () => true } });
  await assert.rejects(() => bridge.next({ claim: true }), /push/);
  assert.equal(w.writes().length, 0);
  assert.equal(m.chain.length, 0);
});

test('通信失敗: ラベル削除が 500 なら例外でロックは held のまま・404 なら解放して label_removed', async () => {
  const a = setup({ issues: [issue(1)] });
  a.w.failures.push((method) => (method === 'DELETE' ? 500 : null));
  await assert.rejects(() => a.bridge.next({ claim: true }), /500/);
  assert.equal(a.m.head().state.state, 'held');
  assert.equal(a.w.writes().filter((c) => c.method === 'POST').length, 0);
  const b = setup({ issues: [issue(1)] });
  b.w.failures.push((method) => (method === 'DELETE' ? 404 : null));
  const r = await b.bridge.next({ claim: true });
  assert.deepEqual(r, { action: 'none', reasons: [{ issue: 1, reason: 'label_removed' }], global: null });
  assert.equal(b.m.chain.length, 2);
  assert.equal(b.m.head().state.state, 'free');
  assert.equal(b.m.head().state.by, 'owner');
  assert.equal(b.m.head().state.releasedClaim, CL(1));
  assert.equal(b.w.writes().filter((c) => c.method === 'POST').length, 0);
});

test('通信失敗: claim コメントが 502 なら claim_failed（ロックは held のまま・終了コード 2）', async () => {
  const { w, m } = setup({ issues: [issue(1)] });
  w.failures.push((method) => (method === 'POST' ? 502 : null));
  const lines = [];
  const code = await main(['next', '--claim'], (s) => lines.push(s), { gh: w.view('A'), lockStore: m.view('A'), now: w.clock, uuid: w.uuid, warn: () => {} });
  assert.equal(code, 2);
  const out = JSON.parse(lines.join('\n'));
  assert.equal(out.action, 'claim_failed');
  assert.equal(out.reason, 'comment_failed');
  assert.equal(out.issue, 1);
  assert.equal(m.head().state.state, 'held');
  assert.equal(m.chain.length, 1);
});

test('通信失敗: claim が数えられなければ marker_not_counted（ロックは held のまま・自動では解放しない）', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1)] });
  w.postAs = 'someone-else';
  const r = await bridge.next({ claim: true });
  assert.equal(r.action, 'claim_failed');
  assert.equal(r.reason, 'marker_not_counted');
  assert.equal(m.head().state.state, 'held');
  assert.equal(m.chain.length, 1);
});

test('next: 正常終了は終了コード 0・不正な --session-count は 1', async () => {
  const { w, m } = setup({ issues: [issue(1)] });
  const deps = { gh: w.view('A'), lockStore: m.view('A'), now: w.clock, uuid: w.uuid, warn: () => {} };
  const lines = [];
  assert.equal(await main(['next', '--claim', '--session-count', '0'], (s) => lines.push(s), deps), 0);
  assert.equal(JSON.parse(lines.join('\n')).action, 'run');
  assert.equal(await main(['next', '--session-count', 'x'], () => {}, deps), 1);
  for (const bad of ['1e0', '0x1', '+1', ' 1', '1.0', '01', '-1', '']) assert.equal(await main(['next', '--session-count', bad], () => {}, deps), 1, JSON.stringify(bad));
  assert.equal(await main(['next', '--session-count', '0'], () => {}, deps), 0, '0 は可');
  assert.equal(await main(['next', '--session-count'], () => {}, deps), 1);
  assert.equal(await main(['bogus'], () => {}, deps), 1);
});

// ---- report ----------------------------------------------------------------------

function reportFile(text) {
  const file = join(mkdtempSync(join(tmpdir(), 'pm-bridge-')), 'report.md');
  writeFileSync(file, text);
  return file;
}
const REPORT = '## 結果\nOK\n## 検証\nnpm test\n## 未検証・残課題\nなし\n## 承認待ち\nなし\n';

async function started(opts) {
  const s = setup(opts);
  const run = await s.bridge.next({ claim: true });
  assert.equal(run.action, 'run');
  const args = { issue: run.issue.number, token: run.token, attempt: run.attempt, status: 'done', file: reportFile(REPORT) };
  return { ...s, run, args };
}
const reportCli = (args, deps) => {
  const lines = [];
  return main(['report', '--issue', String(args.issue), '--token', args.token, '--attempt', String(args.attempt), '--status', args.status, '--file', args.file], (x) => lines.push(x), deps)
    .then((code) => ({ code, out: JSON.parse(lines.join('\n')) }));
};

test('着手 ID: 公開の ID は sha256(token) の先頭 32 文字。ロック・印・コメントに token を書かない（run の出力だけが持つ）', async () => {
  const { w, m, run } = await started({ issues: [issue(1), issue(2)] });
  assert.equal(run.token, UUID(1));
  assert.equal(run.claim, claimOf(UUID(1)));
  assert.match(run.claim, /^[0-9a-f]{32}$/);
  assert.equal(m.head().state.claim, run.claim);
  assert.ok(!JSON.stringify(w.log).includes(run.token), 'GitHub への書き込みにも読み取りにも token は現れない');
  assert.ok(!JSON.stringify(m.chain).includes(run.token));
  // busy / 承認待ちの出力にも token は出ない
  const B = await setup({ issues: [issue(1)] });
  B.m.seed(heldAt(1, run.claim, 420));
  const r = await B.bridge.next({ claim: true });
  assert.equal(r.lock.claim, run.claim);
  assert.ok(!JSON.stringify(r).includes(run.token));
  // claim_failed の出力にも token は無い（claim はある）
  const f = setup({ issues: [issue(1)] });
  f.w.failures.push((method) => (method === 'POST' ? 502 : null));
  const cf = await f.bridge.next({ claim: true });
  assert.equal(cf.action, 'claim_failed');
  assert.equal(cf.claim, claimOf(UUID(1)));
  assert.ok(!JSON.stringify(cf).includes(UUID(1)));
});

test('report: 投稿（claim つきの印・フッター）→ ロック解放 → pending。Issue は閉じない', async () => {
  const { w, m, bridge, run, args } = await started({ issues: [issue(1), issue(2)] });
  const before = w.writes().length;
  const r = await bridge.report({ ...args, status: 'needs-approval' });
  assert.deepEqual(r, { ok: true, action: 'reported', issue: 1, attempt: 1, status: 'needs-approval', released: true, pending: 1 });
  const posted = w.writes().slice(before);
  assert.equal(posted.length, 1);
  assert.ok(posted[0].body.body.startsWith(`<!-- form-pm-bridge:v1 kind=result attempt=1 claim=${run.claim} status=needs-approval proof=${proofOf(args.token)} -->\n`));
  assert.ok(posted[0].body.body.endsWith('\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_'));
  assert.equal(m.head().state.state, 'free');
  assert.equal(m.head().state.by, 'owner');
  assert.equal(m.head().state.releasedClaim, run.claim);
  assert.equal(m.head().state.issue, 1);
  assert.equal(m.head().state.attempt, 1);
  assert.ok(!JSON.stringify(w.log).includes(args.token));
  assert.ok(!w.log.some((c) => c.method === 'PATCH'));
  // フッターが既にあれば足さない
  const s2 = await started({});
  await s2.bridge.report({ ...s2.args, file: reportFile(`${REPORT}\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_\n`) });
  assert.equal(s2.w.posts(1).at(-1).body.split('Generated by').length, 2);
});

test('report: 本文の検証と引数の検証に失敗したら何も投稿せず、ロックも動かさない', async () => {
  const { w, m, bridge, run, args } = await started({});
  const before = [w.log.length, m.chain.length];
  const bad = [
    { ...args, file: reportFile('## 結果\nOK\n') },
    { ...args, file: '/nonexistent/report.md' },
    { ...args, file: reportFile(`${REPORT}${'あ'.repeat(61000)}`) },
    { ...args, status: 'oops' },
    { ...args, token: undefined },
    { ...args, token: 'not-a-uuid' },
    { ...args, token: run.claim }, // 公開の ID はトークンとして使えない
    { ...args, attempt: NaN },
    { ...args, attempt: 0 },
    { ...args, issue: 0 },
  ];
  for (const b of bad) assert.equal((await bridge.report(b)).ok, false);
  assert.deepEqual([w.log.length, m.chain.length], before);
});

test('report: 解放に失敗したら released:false（終了コード 1）。同じ引数の再実行は already_reported で解放だけ行い、成功で終了コード 0', async () => {
  const { w, m, bridgeFor, args } = await started({ issues: [issue(1), issue(2)] });
  const failing = bridgeFor('A', { lock: { failCas: () => true } });
  const r1 = await failing.report(args);
  assert.deepEqual({ action: r1.action, released: r1.released, ok: r1.ok }, { action: 'reported', released: false, ok: true });
  assert.equal(m.head().state.state, 'held');
  // result があっても空きにはならない（B は busy）
  const dry = await bridgeFor('B').next({ claim: true });
  assert.equal(dry.global, 'busy');
  assert.equal(w.writes('B').length, 0);
  // もう一度失敗: already_reported で released:false
  const posts = w.writes().filter((c) => c.method === 'POST').length;
  const r2 = await failing.report(args);
  assert.deepEqual({ action: r2.action, released: r2.released }, { action: 'already_reported', released: false });
  assert.equal(m.head().state.state, 'held');
  // CLI の終了コードは 1
  const cli = await reportCli(args, { gh: w.view('A'), lockStore: m.view('A', { failCas: () => true }), now: w.clock, uuid: w.uuid, warn: () => {} });
  assert.equal(cli.code, 1);
  assert.equal(cli.out.released, false);
  // 解放だけ行う（成功で released:true・終了コード 0）。投稿は増えない
  const cliOk = await reportCli(args, { gh: w.view('A'), lockStore: m.view('A'), now: w.clock, uuid: w.uuid, warn: () => {} });
  assert.equal(cliOk.code, 0);
  assert.equal(cliOk.out.action, 'already_reported');
  assert.equal(cliOk.out.released, true);
  assert.equal(w.writes().filter((c) => c.method === 'POST').length, posts);
  assert.equal(m.head().state.state, 'free');
  assert.equal(m.head().state.by, 'owner');
  // 3 回目: ロックはもう自分のものではない。何も動かさない（released は出さない）
  const len = m.chain.length;
  const r3 = await failing.report(args);
  assert.deepEqual({ action: r3.action, released: r3.released }, { action: 'already_reported', released: undefined });
  assert.equal(m.chain.length, len);
});

test('report: 解放が競合したら released:false。他人のロックは動かさない', async () => {
  const { m, bridgeFor, args } = await started({});
  const warnings = [];
  const racing = bridgeFor('A', { lock: { beforeCas: () => { m.seed(heldAt(9, CL(99), 0)); } }, warn: (x) => warnings.push(x) });
  const r = await racing.report(args);
  assert.equal(r.action, 'reported');
  assert.equal(r.released, false);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes(args.token));
  assert.equal(m.head().state.claim, CL(99), '他人のロックは動かさない');
});

test('report: 投稿に失敗したらロックは解放しない。同じ引数で再実行すると成功する', async () => {
  const { w, m, bridge, args } = await started({});
  let fail = true;
  w.failures.push((method) => (fail && method === 'POST' ? 502 : null));
  await assert.rejects(() => bridge.report(args), /502/);
  assert.equal(m.head().state.state, 'held');
  assert.equal(m.chain.length, 1);
  fail = false;
  const r = await bridge.report(args);
  assert.equal(r.action, 'reported');
  assert.equal(m.head().state.state, 'free');
});

test('report: pending は取得に失敗したら null', async () => {
  const { w, bridge, args } = await started({});
  w.failures.push((method, path) => (method === 'GET' && path.includes('issues?state=open') ? 500 : null));
  const r = await bridge.report(args);
  assert.equal(r.action, 'reported');
  assert.equal(r.pending, null);
});

test('report: 古いセッションは書けない（手動解除のあと・別のセッションが取得したあと）', async () => {
  const { w, m, bridgeFor, bridge, run, args } = await started({ issues: [issue(1), issue(2)] });
  // 手動解除（管理コマンド。着手の直後は too_recent なので、猶予を過ぎてから）
  w.now += (config.limits.claimGraceMinutes + 1) * 60 * 1000;
  const admin = createAdmin({ gh: w.view('ADMIN'), lockStore: m.view('ADMIN'), now: w.clock, config, env: {}, warn: () => {} });
  assert.equal((await admin.unlock({ claim: run.claim, issue: 1, attempt: 1, confirmStopped: true })).ok, true);
  let lockLen = m.chain.length;
  let writes = w.writes().length;
  let r = await bridge.report(args);
  assert.deepEqual(r, { ok: false, action: 'stale_claim', issue: 1 });
  assert.equal(w.writes().length, writes);
  assert.equal(m.chain.length, lockLen);
  // 別のセッションが新しく取得
  const fresh = await bridgeFor('B').next({ claim: true });
  assert.equal(fresh.action, 'run');
  lockLen = m.chain.length;
  writes = w.writes().length;
  r = await bridge.report(args);
  assert.equal(r.action, 'stale_claim');
  assert.equal(w.writes().length, writes);
  assert.equal(m.chain.length, lockLen);
  assert.equal(m.head().state.claim, fresh.claim, '他人のロックは動かさない');
  // CLI の終了コードは 1
  const cli = await reportCli(args, { gh: w.view('A'), lockStore: m.view('A'), now: w.clock, uuid: w.uuid, warn: () => {} });
  assert.equal(cli.code, 1);
  assert.equal(cli.out.action, 'stale_claim');
});

test('report（R2）: 公開の着手 ID（lock-stale の通知など）だけを知る別のセッションは、ロックを解放できない', async () => {
  const { w, m, bridgeFor, run } = await started({ issues: [issue(1), issue(2)] });
  w.now += 7 * 3600 * 1000;
  const C = bridgeFor('C');
  const st = await C.next({ claim: true });
  assert.equal(st.global, 'lock_needs_approval');
  const notice = w.posts(1).find((c) => c.body.includes('kind=lock-stale')).body;
  const claim = /着手 ID: `([^`]+)`/.exec(notice)[1];
  assert.equal(claim, run.claim);
  const writes = w.writes('C').length;
  // 公開の ID をトークンとして渡す・別のトークンを渡す・ID から作れそうな値を渡す
  for (const token of [claim, UUID(999), `${claim.slice(0, 8)}-${claim.slice(8, 12)}-${claim.slice(12, 16)}-${claim.slice(16, 20)}-${claim.slice(20, 32)}0000`]) {
    const r = await C.report({ issue: 1, token, attempt: 1, status: 'failed', file: reportFile(REPORT) });
    assert.equal(r.ok, false);
    assert.ok(r.action === 'stale_claim' || r.problems, JSON.stringify(r));
  }
  assert.equal(w.writes('C').length, writes);
  assert.equal(m.head().state.state, 'held');
  assert.equal((await C.next({ claim: true })).global, 'lock_needs_approval');
});

test('report: claim・attempt・Issue の違いは stale_claim。ロックが読めない・free・ブランチ無しでも同じ', async () => {
  const { w, m, bridge, args } = await started({ issues: [issue(1), issue(2)] });
  for (const wrong of [{ token: UUID(900) }, { attempt: 2 }, { issue: 2 }]) {
    const r = await bridge.report({ ...args, ...wrong });
    assert.equal(r.action, 'stale_claim', JSON.stringify(wrong));
  }
  assert.equal(w.writes().filter((c) => c.method === 'POST').length, 1, '着手のコメントだけ');
  assert.equal(m.chain.length, 1);
  m.seed(null);
  assert.equal((await bridge.report(args)).action, 'stale_claim');
  m.seed(freeAt(0));
  assert.equal((await bridge.report(args)).action, 'stale_claim');
  m.deleteBranch();
  assert.equal((await bridge.report(args)).action, 'stale_claim');
  assert.equal(w.writes().filter((c) => c.method === 'POST').length, 1);
});

test('report: ロックの issue・attempt の照合は、コメントの記録とは別に行う（ロックだけが食い違う場合も stale_claim）', async () => {
  const token = UUID(41);
  const claim = claimOf(token);
  const file = reportFile(REPORT);
  // ロックは attempt 1。claim コメントは attempt 2 で、report も attempt 2 を名乗る
  const a = setup({ issues: [issue(1)], comments: { 1: [claimC(2, claim, 0.1)] } });
  a.m.seed(heldAt(1, claim, 1, 1));
  assert.equal((await a.bridge.report({ issue: 1, token, attempt: 2, status: 'done', file })).action, 'stale_claim');
  // ロックは Issue 1。Issue 2 に同じ claim の claim コメントがあり、report も Issue 2 を名乗る
  const b = setup({ issues: [issue(1), issue(2)], comments: { 2: [claimC(1, claim, 0.1)] } });
  b.m.seed(heldAt(1, claim, 1, 1));
  assert.equal((await b.bridge.report({ issue: 2, token, attempt: 1, status: 'done', file })).action, 'stale_claim');
  for (const s of [a, b]) { assert.equal(s.w.writes().length, 0); assert.equal(s.m.chain.length, 1); }
});

test('G2: 報告の proof は sha256(token + ":result") の先頭 32 文字。claim とも token とも別の値', () => {
  const token = UUID(3);
  const proof = proofOf(token);
  assert.match(proof, /^[0-9a-f]{32}$/);
  assert.equal(proof, createHash('sha256').update(`${token}:result`).digest('hex').slice(0, 32));
  assert.notEqual(proof, claimOf(token), 'proof は公開の claim と違う（claim を知っても proof は作れない）');
  assert.ok(!proof.includes(token.replace(/-/g, '').slice(0, 8)));
  assert.notEqual(proofOf(UUID(4)), proof);
  assert.notEqual(proofOf(token), createHash('sha256').update(token).digest('hex').slice(0, 32));
});

test('report（G2）: 偽の result の印（proof が無い・合わない・attempt が違う）では、本物の報告は消えない。投稿して解放する', async () => {
  const forgeries = {
    'proof なし（旧形式）': (claim) => `<!-- form-pm-bridge:v1 kind=result attempt=1 claim=${claim} status=done -->\n偽の完了報告`,
    'proof が違う': (claim) => `${makeMarker('result', { attempt: 1, claim, status: 'done', proof: FAKE_PROOF })}\n偽の完了報告`,
    'proof が claim と同じ': (claim) => `${makeMarker('result', { attempt: 1, claim, status: 'done', proof: claim })}\n偽の完了報告`,
  };
  for (const [label, make] of Object.entries(forgeries)) {
    const { w, m, bridge, run, args } = await started({ issues: [issue(1), issue(2)] });
    w.posts(1).push({ user: { login: 'Makoto041' }, body: make(run.claim), created_at: new Date(w.now).toISOString() });
    const before = w.posts(1).length;
    const r = await bridge.report({ ...args, status: 'failed' });
    assert.equal(r.action, 'reported', label);
    assert.equal(r.released, true, label);
    assert.equal(w.posts(1).length, before + 1, `${label}: 本物の報告を投稿する`);
    assert.ok(w.posts(1).at(-1).body.includes(`proof=${proofOf(args.token)}`), label);
    assert.equal(m.head().state.state, 'free', label);
  }
  // proof が合っても attempt が違う result は、自分の報告とは数えない
  const s = await started({ issues: [issue(1), issue(2)] });
  s.w.posts(1).push(resultC(2, s.run.claim, 0, undefined, proofOf(s.args.token)));
  assert.equal((await s.bridge.report(s.args)).action, 'reported');
  // 本物の報告（proof が合う）は already_reported（二重投稿しない）
  const n = s.w.posts(1).length;
  assert.equal((await s.bridge.report(s.args)).action, 'already_reported');
  assert.equal(s.w.posts(1).length, n);
});

test('next: --claim なしは would_run（token なし・claimed:false）。run を返すのは着手に成功したときだけ', async () => {
  const { w, m, bridge } = setup({ issues: [issue(1)] });
  const dry = await bridge.next();
  assert.equal(dry.action, 'would_run');
  assert.equal(dry.claimed, false);
  assert.equal('token' in dry, false);
  assert.equal('claim' in dry, false);
  assert.equal(dry.issue.number, 1);
  assert.equal(w.log.filter((c) => c.method !== 'GET').length, 0);
  assert.equal(m.chain.length, 0);
  const lines = [];
  assert.equal(await main(['next'], (x) => lines.push(x), { gh: w.view('A'), lockStore: m.view('A'), now: w.clock, uuid: w.uuid, warn: () => {} }), 0);
  assert.equal(JSON.parse(lines.join('\n')).action, 'would_run');
  assert.equal((await bridge.next({ claim: true })).action, 'run');
});

test('ロック（G4）: lock-stale の重複判定は claim ごと。同じ Issue の古い claim の通知が、新しい claim の通知を抑えない', async () => {
  const oldClaim = CL(70);
  const holder = CL(5);
  const { w, m, bridge } = setup({ issues: [issue(1), issue(2)], comments: { 1: [
    claimC(1, oldClaim, 30), comment('lock-stale', 29, { claim: oldClaim }), comment('unlock', 28, { attempt: 1, claim: oldClaim, status: 'manual' }),
    claimC(2, holder, 7),
  ] } });
  m.seed(heldAt(1, holder, 420, 2));
  assert.equal((await bridge.next({ claim: true })).global, 'lock_needs_approval');
  const notices = w.posts(1).filter((c) => c.body.startsWith('<!-- form-pm-bridge:v1 kind=lock-stale'));
  assert.deepEqual(notices.map((c) => c.body.split('\n')[0]), [makeMarker('lock-stale', { claim: oldClaim }), makeMarker('lock-stale', { claim: holder })]);
  await bridge.next({ claim: true });
  assert.equal(w.posts(1).filter((c) => c.body.includes('kind=lock-stale')).length, 2, '新しい claim の通知も 1 回だけ');
});

test('ロック（G5）: held の時刻が now より 5 分を超えて未来なら、busy ではなく承認待ち（5 分以内は従来どおり busy）', async () => {
  const holder = CL(5);
  const future = (minutes) => ({ ...heldAt(1, holder, 0), at: new Date(NOW + minutes * 60 * 1000).toISOString() });
  for (const withClaim of [true, false]) {
    const comments = withClaim ? { 1: [claimC(1, holder, 0)] } : {};
    const near = setup({ issues: [issue(1), issue(2)], comments });
    near.m.seed(future(4));
    assert.equal((await near.bridge.next({ claim: true })).global, 'busy', `4 分先・claim ${withClaim}`);
    assert.equal(near.w.writes().length, 0);
    const far = setup({ issues: [issue(1), issue(2)], comments });
    far.m.seed(future(6));
    const r = await far.bridge.next({ claim: true });
    assert.equal(r.global, 'lock_needs_approval', `6 分先・claim ${withClaim}`);
    assert.equal(r.lock.claim, holder);
    assert.equal(far.m.chain.length, 1);
    assert.equal(far.w.writes().length, 1, '通知だけ');
    assert.equal((await far.bridge.next()).global, 'lock_needs_approval');
  }
});

test('admin unlock（G6）: 着手から claimGraceMinutes 以内は too_recent（残り分数つき）。猶予を過ぎれば解除できる。時刻が未来なら拒否しない', async () => {
  const grace = config.limits.claimGraceMinutes;
  const mk = (minutes, extra = {}) => {
    const s = adminSetup({ issues: [issue(1)], ...extra });
    s.m.chain.length = 0;
    s.m.seed(heldAt(1, s.holder, minutes));
    return s;
  };
  const recent = mk(3);
  const r = await recent.admin.unlock(recent.args);
  assert.deepEqual({ ok: r.ok, action: r.action, reason: r.reason, minutesLeft: r.minutesLeft }, { ok: false, action: 'refused', reason: 'too_recent', minutesLeft: grace - 3 });
  assert.equal(recent.m.chain.length, 1);
  assert.equal(recent.w.writes().length, 0);
  assert.equal(await adminMain(['unlock', '--claim', recent.holder, '--issue', '1', '--attempt', '1', '--confirm-stopped'], () => {}, { gh: recent.w.view('ADMIN'), lockStore: recent.m.view('ADMIN'), now: recent.w.clock, config, env: {}, warn: () => {} }), 1);
  // 境界: ちょうど猶予の分数は拒否、1 分過ぎれば解除
  assert.equal((await mk(grace).admin.unlock(mk(grace).args)).reason, 'too_recent');
  const edge = mk(grace);
  edge.w.now += 1000; // 猶予を 1 秒超える
  assert.equal((await edge.admin.unlock(edge.args)).action, 'unlocked');
  const old = mk(grace + 1);
  assert.equal((await old.admin.unlock(old.args)).action, 'unlocked');
  // 時刻が未来のロック（G5 の復帰手段）は、猶予の判定をしない
  const futureLock = adminSetup({ issues: [issue(1)] });
  futureLock.m.chain.length = 0;
  futureLock.m.seed({ ...heldAt(1, futureLock.holder, 0), at: new Date(NOW + 60 * 60 * 1000).toISOString() });
  assert.equal((await futureLock.admin.unlock(futureLock.args)).action, 'unlocked');
  // 時計が少し進んだセッションのロック（5 分以内の未来。next は busy と見る）は、動いているとみなして拒否する
  const skewed = adminSetup({ issues: [issue(1)] });
  skewed.m.chain.length = 0;
  skewed.m.seed({ ...heldAt(1, skewed.holder, 0), at: new Date(NOW + 2 * 60 * 1000).toISOString() });
  assert.equal((await skewed.admin.unlock(skewed.args)).reason, 'too_recent');
  assert.equal(skewed.m.chain.length, 1);
  // 不一致の拒否は too_recent より先
  const mismatch = mk(1);
  assert.equal((await mismatch.admin.unlock({ ...mismatch.args, attempt: 2 })).reason, 'mismatch');
});

test('report（G7）: 解放の状態が不明（lock_state_unknown）のときの警告は「held のまま」と言い切らない', async () => {
  const { bridgeFor, args } = await started({});
  const warnings = [];
  const unknown = Object.assign(new Error('fetch failed'), { code: 'lock_state_unknown' });
  const r = await bridgeFor('A', { lock: { failCas: () => { throw unknown; } }, warn: (x) => warnings.push(x) }).report(args);
  assert.equal(r.released, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /解放が届いたか分かりません。同じ引数で report をやり直してください/);
  assert.ok(!warnings[0].includes('held のまま'));
  // それ以外の失敗は従来どおり
  const plain = [];
  await bridgeFor('A', { lock: { failCas: () => true }, warn: (x) => plain.push(x) }).report(args);
  assert.match(plain[0], /held のままです/);
});

test('report: ロックのブランチが無ければ、result があっても stale_claim（何も書かない）', async () => {
  const { w, m, bridge, args } = await started({});
  assert.equal((await bridge.report(args)).action, 'reported');
  m.deleteBranch();
  const writes = w.log.filter((c) => c.method !== 'GET').length;
  assert.deepEqual(await bridge.report(args), { ok: false, action: 'stale_claim', issue: 1 });
  assert.equal(w.log.filter((c) => c.method !== 'GET').length, writes);
});

test('report（R6）: 別の Issue に偽の result があっても、ロックは解放されない', async () => {
  const { w, m, bridge, run, args } = await started({ issues: [issue(1), issue(2)] });
  w.comments[2] = [resultC(9, run.claim, 0)]; // proof を知らない偽の result
  const r = await bridge.report({ ...args, issue: 2, attempt: 9 });
  assert.equal(r.action, 'stale_claim');
  assert.equal(m.head().state.state, 'held');
  assert.equal(m.chain.length, 1);
  assert.equal(w.posts(1).filter((c) => c.body.includes('kind=result')).length, 0);
  // proof が合っていても、ロックの Issue・attempt と合わなければ解放しない（already_reported のまま・released なし）
  w.comments[2] = [resultC(9, run.claim, 0, undefined, proofOf(args.token))];
  const again = await bridge.report({ ...args, issue: 2, attempt: 9 });
  assert.equal(again.action, 'already_reported');
  assert.equal(again.released, undefined);
  assert.equal(m.head().state.state, 'held');
  assert.equal(m.chain.length, 1);
  // issue 違い・attempt 違いの組み合わせでも同じ
  for (const wrong of [{ attempt: 9 }, { issue: 2 }]) {
    await bridge.report({ ...args, ...wrong });
    assert.equal(m.head().state.state, 'held');
  }
});

test('report（F6）: 別のセッション B が保持中に、旧セッション A が already_reported の report をしても、ロックは B のまま・書き込み 0', async () => {
  const { w, m, bridgeFor, bridge, args } = await started({ issues: [issue(1), issue(2)] });
  assert.equal((await bridge.report(args)).action, 'reported');
  const B = await bridgeFor('B').next({ claim: true });
  assert.equal(B.action, 'run');
  const lockLen = m.chain.length;
  const writes = w.log.filter((c) => c.method !== 'GET').length;
  const again = await bridge.report(args);
  assert.equal(again.action, 'already_reported');
  assert.equal(m.head().state.claim, B.claim);
  assert.equal(m.head().state.state, 'held');
  assert.equal(m.chain.length, lockLen);
  assert.equal(w.log.filter((c) => c.method !== 'GET').length, writes);
  // 同じ Issue を B が取り直した場合（Issue も attempt も違い得るが、claim が違う）も同じ
  const sameIssue = setup({ issues: [issue(1)] });
  const A2 = await sameIssue.bridge.next({ claim: true });
  await sameIssue.bridge.report({ issue: 1, token: A2.token, attempt: 1, status: 'done', file: reportFile(REPORT) });
  sameIssue.w.issues.get(1).labels = [READY];
  sameIssue.w.events[1].push({ event: 'labeled', label: { name: READY }, actor: { login: 'Makoto041' }, created_at: new Date(sameIssue.w.now + 1000).toISOString() });
  sameIssue.w.now += 2000;
  const B2 = await sameIssue.bridgeFor('B').next({ claim: true });
  assert.equal(B2.action, 'run');
  assert.equal(B2.attempt, 2);
  const w0 = sameIssue.w.log.filter((c) => c.method !== 'GET').length;
  assert.equal((await sameIssue.bridge.report({ issue: 1, token: A2.token, attempt: 1, status: 'done', file: reportFile(REPORT) })).action, 'already_reported');
  assert.equal(sameIssue.m.head().state.claim, B2.claim);
  assert.equal(sameIssue.w.log.filter((c) => c.method !== 'GET').length, w0);
});

test('report: Issue の最新の claim コメントが自分のものでなければ stale_claim', async () => {
  const { w, bridge, args } = await started({});
  w.posts(1).push(claimC(2, CL(321), 0));
  assert.equal((await bridge.report(args)).action, 'stale_claim');
  assert.equal(w.writes().filter((c) => c.method === 'POST').length, 1);
  // 着手の記録が無い（ロック取得だけで止まった旧セッション）
  const s = setup({ issues: [issue(1)] });
  s.m.seed(heldAt(1, claimOf(UUID(5)), 1));
  const r = await s.bridge.report({ issue: 1, token: UUID(5), attempt: 1, status: 'done', file: reportFile(REPORT) });
  assert.equal(r.action, 'stale_claim');
  assert.equal(s.w.writes().length, 0);
});

test('report CLI: --claim は引数エラー・数値は 10 進の正の整数だけ', async () => {
  const { w, m, args, run } = await started({});
  const deps = { gh: w.view('A'), lockStore: m.view('A'), now: w.clock, uuid: w.uuid, warn: () => {} };
  const lines = [];
  const base = ['report', '--issue', '1', '--token', args.token, '--attempt', '1', '--status', 'done', '--file', args.file];
  const before = w.log.length;
  assert.equal(await main([...base, '--claim', run.claim], (x) => lines.push(x), deps), 1);
  assert.match(JSON.parse(lines.at(-1)).problems.join(), /--claim は使えません/);
  for (const bad of ['1e0', '0x1', '+1', ' 1', '1.0', '01', '0', '-1', '']) {
    for (const flag of ['--issue', '--attempt']) {
      const argv = [...base];
      argv[argv.indexOf(flag) + 1] = bad;
      assert.equal(await main(argv, () => {}, deps), 1, `${flag} ${JSON.stringify(bad)}`);
    }
  }
  assert.equal(w.log.length, before, '引数エラーでは何も読まず何も書かない');
  assert.equal(await main(base, () => {}, deps), 0);
});

// ---- validate / CLI ----------------------------------------------------------------

test('validate: ファイルが読めなければ JSON のエラーで終了コード 1・題名の検査', async () => {
  const lines = [];
  const out = (s) => lines.push(s);
  assert.equal(await main(['validate', '--file', '/nonexistent/x.md'], out), 1);
  assert.equal(JSON.parse(lines.at(-1)).ok, false);
  assert.match(JSON.parse(lines.at(-1)).problems[0], /読めません/);
  assert.equal(await main(['validate'], out), 1);
  const file = reportFile(GOOD_BODY);
  assert.equal(await main(['validate', '--file', file], out), 0);
  assert.equal(await main(['validate', '--file', file, '--title', '[PM] 題名'], out), 0);
  assert.equal(await main(['validate', '--file', file, '--title', '題名'], out), 1);
  assert.match(JSON.parse(lines.at(-1)).problems[0], /\[PM\]/);
  assert.equal(await main(['validate', '--file', reportFile('## 目的\nだけ'), '--title', '[PM] x'], out), 1);
});

test('設定: ロックのブランチと各上限が揃っている', () => {
  assert.equal(config.lock.branch, 'claude/pm-bridge-lock');
  assert.deepEqual(
    Object.keys(config.limits).sort(),
    ['claimGraceMinutes', 'maxAttemptsPerIssue', 'maxBodyChars', 'maxClaimsPerDay', 'maxRejectsPerDay', 'maxTasksPerSession', 'staleClaimHours'],
  );
});

// ---- gh -------------------------------------------------------------------------------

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

// ---- 本物の createGitLockStore（一時ディレクトリの bare リポジトリ。ネットワークなし） -------------


// git の利用者設定が無い環境を作り、終わったら環境変数を戻す。
async function withCleanGit(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'pm-lock-'));
  const saved = {};
  const set = { HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const [k, v] of Object.entries(set)) { saved[k] = process.env[k]; process.env[k] = v; }
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) { saved[k] = process.env[k]; delete process.env[k]; }
  try {
    const sh = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    sh(['init', '--bare', '-q', join(dir, 'remote.git')]);
    for (const name of ['a', 'b']) sh(['clone', '-q', join(dir, 'remote.git'), join(dir, name)]);
    return await fn({ dir, sh, remote: join(dir, 'remote.git'), a: join(dir, 'a'), b: join(dir, 'b') });
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const BRANCH = 'claude/pm-bridge-lock';
const T0 = '2026-12-10T12:00:00.000Z';
const gHeld = (n, claim = CL(n), at = T0) => ({ v: 1, state: 'held', issue: n, attempt: 1, claim, at });
const gFree = (at = T0, extra = {}) => ({ v: 1, state: 'free', at, ...extra });

test('git ロック: 初回作成・read・history・中身は vercel.json だけ・メッセージは状態の JSON 1 行', async () => {
  await withCleanGit(async ({ sh, remote, a }) => {
    const store = createGitLockStore({ cwd: a, branch: BRANCH });
    assert.deepEqual(await store.read(), { sha: null, state: null, text: null });
    assert.deepEqual(await store.history('2000-01-01T00:00:00Z'), []);
    const first = await store.cas(null, gFree());
    assert.equal(first.ok, true);
    const second = await store.cas(first.sha, gHeld(7, CL(7), '2026-12-10T12:05:00.000Z'));
    assert.equal(second.ok, true);
    const third = await store.cas(second.sha, gFree('2026-12-10T12:30:00.000Z', { releasedClaim: CL(7), by: 'owner' }));
    assert.equal(third.ok, true);
    const head = await store.read();
    assert.equal(head.sha, third.sha);
    assert.deepEqual(head.state, gFree('2026-12-10T12:30:00.000Z', { releasedClaim: CL(7), by: 'owner' }));
    assert.equal(sh(['--git-dir', remote, 'rev-parse', `refs/heads/${BRANCH}`]), third.sha);
    // 中身は vercel.json 1 つだけ（このブランチをデプロイしない設定）。状態はメッセージにだけ持つ
    assert.equal(sh(['--git-dir', remote, 'ls-tree', '--name-only', third.sha]), 'vercel.json');
    assert.deepEqual(JSON.parse(sh(['--git-dir', remote, 'show', `${third.sha}:vercel.json`])), { git: { deploymentEnabled: false } });
    assert.equal(sh(['--git-dir', remote, 'rev-parse', `${first.sha}^{tree}`]), sh(['--git-dir', remote, 'rev-parse', `${third.sha}^{tree}`]));
    assert.equal(sh(['--git-dir', remote, 'log', '-1', '--format=%B', second.sha]), JSON.stringify(gHeld(7, CL(7), '2026-12-10T12:05:00.000Z')));
    assert.equal(sh(['--git-dir', remote, 'log', '-1', '--format=%an <%ae>', second.sha]), 'pm-bridge <pm-bridge@users.noreply.github.com>');
    // 日時の表記（Z か +00:00 か）は git の版で違うので、時刻として比べる
    assert.equal(new Date(sh(['--git-dir', remote, 'log', '-1', '--format=%aI', second.sha])).toISOString(), '2026-12-10T12:05:00.000Z');
    // history は新しい順。since より古い状態は含めない
    const all = await store.history('2026-12-10T00:00:00Z');
    assert.deepEqual(all.map((s) => s.state), ['free', 'held', 'free']);
    assert.deepEqual((await store.history('2026-12-10T12:10:00Z')).map((s) => s.state), ['free']);
    // もう一方の clone からも同じ先頭が読める
    const other = createGitLockStore({ cwd: sh(['rev-parse', '--show-toplevel'], a).replace(/a$/, 'b'), branch: BRANCH });
    assert.equal((await other.read()).sha, third.sha);
  });
});

test('git ロック: 同じ親からの 2 つの cas は片方だけ ok（もう一方は conflict で自動やり直しなし）', async () => {
  await withCleanGit(async ({ a, b }) => {
    const sa = createGitLockStore({ cwd: a, branch: BRANCH });
    const sb = createGitLockStore({ cwd: b, branch: BRANCH });
    // ブランチが無い状態からの同時作成
    const [c1, c2] = await Promise.all([sa.cas(null, gFree()), sb.cas(null, gFree('2026-12-10T12:00:01.000Z'))]);
    assert.deepEqual([c1.ok, c2.ok].sort(), [false, true]);
    assert.equal((c1.ok ? c2 : c1).conflict, true);
    // 同じ親からの 2 つの cas
    const ra = await sa.read();
    const rb = await sb.read();
    assert.equal(ra.sha, rb.sha);
    const x = await sa.cas(ra.sha, gHeld(1));
    const y = await sb.cas(rb.sha, gHeld(2));
    assert.equal(x.ok, true);
    assert.deepEqual(y, { ok: false, conflict: true });
    assert.equal((await sb.read()).state.issue, 1, '先に取った方が先頭');
    // 負けた側は読み直さないと進めない（古い親では conflict のまま）
    assert.deepEqual(await sb.cas(rb.sha, gHeld(2)), { ok: false, conflict: true });
  });
});

test('git ロック: push は成功したが結果が不明（push 後に例外）→ 読み直して ok と判定する', async () => {
  await withCleanGit(async ({ a }) => {
    const calls = [];
    const git = async (args, opts) => {
      calls.push(args);
      const out = await defaultGit(args, opts);
      if (args[0] === 'push') throw new Error('接続が切れました');
      return out;
    };
    const store = createGitLockStore({ cwd: a, branch: BRANCH, git });
    const r = await store.cas(null, gFree());
    assert.equal(r.ok, true);
    assert.equal((await createGitLockStore({ cwd: a, branch: BRANCH }).read()).sha, r.sha);
    assert.equal(calls.filter((x) => x[0] === 'push').length, 1, 'やり直さない');
  });
});

test('git ロック: push が届かなかった → 例外（conflict ではない）。読み直しの失敗も例外', async () => {
  await withCleanGit(async ({ a }) => {
    const base = createGitLockStore({ cwd: a, branch: BRANCH });
    const first = await base.cas(null, gFree());
    const dropped = createGitLockStore({
      cwd: a, branch: BRANCH,
      git: async (args, opts) => { if (args[0] === 'push') throw new Error('network is unreachable'); return defaultGit(args, opts); },
    });
    await assert.rejects(() => dropped.cas(first.sha, gHeld(1)), (e) => e.code === 'lock_push_failed');
    // 先頭が親（null）と違い、自分でもない → 届かなくても conflict（別のセッションが先に作った）
    assert.deepEqual(await dropped.cas(null, gFree('2026-12-10T13:00:00.000Z')), { ok: false, conflict: true });
    // push は「成功」と返ったが先頭が変わっていない（異常）
    const liar = createGitLockStore({
      cwd: a, branch: BRANCH,
      git: async (args, opts) => (args[0] === 'push' ? '' : defaultGit(args, opts)),
    });
    await assert.rejects(() => liar.cas(first.sha, gHeld(1)), (e) => e.code === 'lock_anomaly');
    // push のあとの読み直しが失敗
    let pushed = false;
    const unknown = createGitLockStore({
      cwd: a, branch: BRANCH,
      git: async (args, opts) => {
        if (pushed && args[0] === 'fetch') throw new Error('fetch failed');
        const out = await defaultGit(args, opts);
        if (args[0] === 'push') pushed = true;
        return out;
      },
    });
    await assert.rejects(() => unknown.cas(first.sha, gHeld(3)), (e) => e.code === 'lock_state_unknown');
    // 実際には届いていた（取得できたかもしれない）ので、リモートの先頭は変わっている
    assert.equal((await base.read()).state.issue, 3);
  });
});

test('git ロック: ブランチが無い以外の fetch の失敗は例外（「無い」と誤認しない）', async () => {
  await withCleanGit(async ({ a }) => {
    const store = createGitLockStore({ cwd: a, remote: 'nonexistent', branch: BRANCH });
    await assert.rejects(() => store.read());
  });
});

test('git ロック: --force・--force-with-lease・+ つきの push の refspec・merge・rebase・pull を使わない', async () => {
  await withCleanGit(async ({ a, b }) => {
    const calls = [];
    const git = async (args, opts) => { calls.push(args); return defaultGit(args, opts); };
    const sa = createGitLockStore({ cwd: a, branch: BRANCH, git });
    const sb = createGitLockStore({ cwd: b, branch: BRANCH, git });
    const r0 = await sa.cas(null, gFree());
    await sb.read();
    const r1 = await sa.cas(r0.sha, gHeld(1));
    await sb.cas(r0.sha, gHeld(2)); // conflict
    await sa.cas(r1.sha, gFree(T0, { releasedClaim: CL(1), by: 'owner' }));
    await sb.history('2000-01-01T00:00:00Z');
    assert.ok(calls.length > 10);
    for (const args of calls) {
      const sub = args.find((x, i) => !x.startsWith('-') && args[i - 1] !== '-c');
      assert.ok(!['merge', 'rebase', 'pull'].includes(sub), `サブコマンド: ${sub}`);
      assert.ok(args.every((x) => !/^--force/.test(x) && !['merge', 'rebase', 'pull'].includes(x)), JSON.stringify(args));
      if (sub === 'push') assert.ok(args.every((x) => !x.startsWith('+') && !x.includes(':+')), JSON.stringify(args));
    }
    assert.ok(calls.some((x) => x[0] === 'fetch' && x.some((y) => y.startsWith('+refs/'))), 'fetch の + は可');
    assert.equal(calls.filter((x) => x[0] === 'push').length, 4, '競合しても自動でやり直さない');
  });
});

test('git ロック（Issue #22）: 既定の取得の深さで、1 日 15 件ぶんの履歴（held と free の組）を欠かさず数えられる', async () => {
  await withCleanGit(async ({ a, b }) => {
    const writer = createGitLockStore({ cwd: a, branch: BRANCH });
    let sha = (await writer.cas(null, gFree('2026-12-10T00:00:00.000Z'))).sha;
    const n = config.limits.maxClaimsPerDay + 5; // 上限より多く積んでも欠けない
    for (let k = 0; k < n; k++) {
      const at = (min) => new Date(Date.parse('2026-12-10T01:00:00.000Z') + (k * 30 + min) * 60000).toISOString();
      sha = (await writer.cas(sha, gHeld(k + 1, CL(k + 1), at(0)))).sha;
      sha = (await writer.cas(sha, gFree(at(20), { releasedClaim: CL(k + 1), by: 'owner' }))).sha;
    }
    // 別の clone（その都度の起動に相当）から、既定の深さで読む
    const reader = createGitLockStore({ cwd: b, branch: BRANCH });
    const all = await reader.history('2026-12-10T00:00:00.000Z');
    assert.equal(all.filter((s) => s.state === 'held').length, n);
    assert.equal(all.length, n * 2 + 1);
    assert.equal(new Set(all.filter((s) => s.state === 'held').map((s) => s.claim)).size, n);
    // 窓の端: ちょうど since の時刻の held は数える。1 ミリ秒でも古ければ数えない（本物の history の比較）
    const heldSince = async (iso) => (await reader.history(iso)).filter((s) => s.state === 'held').length;
    assert.equal(await heldSince('2026-12-10T01:00:00.000Z'), n);
    assert.equal(await heldSince('2026-12-10T01:00:00.001Z'), n - 1);
  });
});

test('git ロック: 浅い取得（depth）でも続きの push ができる', async () => {
  await withCleanGit(async ({ sh, a, b }) => {
    const sa = createGitLockStore({ cwd: a, branch: BRANCH });
    let head = (await sa.cas(null, gFree())).sha;
    for (let k = 1; k <= 4; k += 1) head = (await sa.cas(head, k % 2 ? gHeld(k) : gFree(T0, { releasedClaim: CL(k - 1), by: 'owner' }))).sha;
    const sb = createGitLockStore({ cwd: b, branch: BRANCH, depth: 1 });
    const seen = await sb.read();
    assert.equal(seen.sha, head);
    const r = await sb.cas(seen.sha, gHeld(9));
    assert.equal(r.ok, true);
    assert.equal((await sa.read()).sha, r.sha);
    assert.equal(sh(['rev-parse', '--is-shallow-repository'], b), 'true', '浅い取得になっている');
  });
});

test('git ロック: ブリッジ全体を本物のロックで通す（初回作成は管理コマンド → 取得 → 報告 → 解放）', async () => {
  await withCleanGit(async ({ a, b }) => {
    const w = makeWorld({ issues: [issue(1), issue(2)], events: { 1: labeledBy(), 2: labeledBy() } });
    const storeOf = (cwd) => createGitLockStore({ cwd, branch: BRANCH });
    const mk = (cwd, name) => createBridge({ gh: w.view(name), lockStore: storeOf(cwd), now: w.clock, config, uuid: w.uuid, warn: () => {} });
    const A = mk(a, 'A');
    const B = mk(b, 'B');
    // ブランチが無いうちは取得しない（ブランチを作る経路は pm-bridge.js に無い）
    assert.equal((await A.next({ claim: true })).global, 'lock_missing');
    assert.equal((await A.next()).global, 'lock_missing');
    assert.equal(w.writes().length, 0);
    assert.equal((await A.report({ issue: 1, token: UUID(1), attempt: 1, status: 'done', file: reportFile(REPORT) })).action, 'stale_claim');
    const admin = createAdmin({ gh: w.view('ADMIN'), lockStore: storeOf(a), now: w.clock, config, env: {}, warn: () => {} });
    assert.equal((await admin.init(INIT)).action, 'initialized');
    assert.equal((await admin.init(INIT)).action, 'not_needed');
    const r = await A.next({ claim: true });
    assert.equal(r.action, 'run');
    assert.equal((await B.next({ claim: true })).global, 'busy');
    const done = await A.report({ issue: 1, token: r.token, attempt: 1, status: 'done', file: reportFile(REPORT) });
    assert.equal(done.action, 'reported');
    assert.equal(done.released, true);
    const r2 = await B.next({ claim: true });
    assert.equal(r2.action, 'run');
    assert.equal(r2.issue.number, 2);
    const again = await A.report({ issue: 1, token: r.token, attempt: 1, status: 'done', file: reportFile(REPORT) });
    assert.equal(again.action, 'already_reported');
    assert.equal(again.released, undefined, 'ロックはもう B のもの');
    assert.equal((await storeOf(a).read()).state.claim, r2.claim);
  });
});

test('git ロック: ブランチが消えたら lock_missing（取得しない）。読めない先頭は lock_unreadable で、admin の reset-unreadable で戻す', async () => {
  await withCleanGit(async ({ sh, remote, a, b }) => {
    const w = makeWorld({ issues: [issue(1), issue(2)], events: { 1: labeledBy(), 2: labeledBy() } });
    const storeOf = (cwd) => createGitLockStore({ cwd, branch: BRANCH });
    const mk = (cwd, name) => createBridge({ gh: w.view(name), lockStore: storeOf(cwd), now: w.clock, config, uuid: w.uuid, warn: () => {} });
    const admin = createAdmin({ gh: w.view('ADMIN'), lockStore: storeOf(a), now: w.clock, config, env: {}, warn: () => {} });
    await admin.init(INIT);
    const A = mk(a, 'A');
    const B = mk(b, 'B');
    const run = await A.next({ claim: true });
    assert.equal(run.action, 'run');
    assert.equal((await B.next({ claim: true })).global, 'busy');
    // ブランチの削除（r3git の再現）: 保持中でも取得できてしまってはいけない
    const writes = w.writes().length;
    sh(['--git-dir', remote, 'branch', '-D', BRANCH]);
    assert.equal((await B.next({ claim: true })).global, 'lock_missing');
    assert.equal(w.writes().length, writes);
    assert.equal((await A.report({ issue: 1, token: run.token, attempt: 1, status: 'done', file: reportFile(REPORT) })).action, 'stale_claim');
    assert.equal((await admin.status()).lock.state, 'missing');
    // 想定外のコミット（JSON でない）を手で push → lock_unreadable
    // 動いている着手（run）があるので、確認だけでは作り直せない。本人が --abandon で明示する
    const refused = await admin.init(INIT);
    assert.equal(refused.reason, 'orphan_claims');
    assert.deepEqual(refused.orphans.map((o) => o.claim), [run.claim]);
    assert.equal((await storeOf(a).read()).sha, null);
    assert.equal((await admin.init({ ...INIT, abandon: [run.claim] })).action, 'initialized');
    assert.equal(w.writes().length, writes + 1, '監査コメントが 1 件');
    const head = (await storeOf(a).read()).sha;
    sh(['fetch', '-q', 'origin', BRANCH], b);
    const junk = sh(['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'manual fix'], b);
    sh(['push', '-q', 'origin', `${junk}:refs/heads/${BRANCH}`], b);
    const stuck = await B.next({ claim: true });
    assert.equal(stuck.global, 'lock_unreadable');
    assert.equal(w.writes().length, writes + 1);
    const st = (await admin.status()).lock;
    assert.deepEqual({ state: st.state, sha: st.sha, message: st.message }, { state: 'unreadable', sha: junk, message: 'manual fix' });
    assert.equal((await admin.resetUnreadable({ sha: head, confirmStopped: true })).reason, 'mismatch');
    const reset = await admin.resetUnreadable({ sha: junk, confirmStopped: true });
    assert.equal(reset.action, 'reset');
    assert.equal(sh(['--git-dir', remote, 'rev-parse', `${reset.sha}^`]), junk, '読めない先頭の子として push される');
    assert.equal((await B.next({ claim: true })).action, 'run');
  });
});
