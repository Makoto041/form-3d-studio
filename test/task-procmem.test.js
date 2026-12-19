// 子プロセスのメモリ読み取り（server/tasks/procmem.js）。実際の /proc と、一時ディレクトリの偽ファイルで確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProcStatus, readProcMemory, parseOomKills, readCgroupOomKills, parseProcStat, listGroupMembers } from '../server/tasks/procmem.js';

const STATUS = [
  'Name:\tnode', 'Umask:\t0022', 'State:\tR (running)', 'Pid:\t4242', 'VmPeak:\t  1234567 kB', 'VmSize:\t  1200000 kB',
  'VmHWM:\t   65432 kB', 'VmRSS:\t   54321 kB', 'RssAnon:\t   40000 kB', 'Threads:\t11', '',
].join('\n');
const NO_PROC = !existsSync('/proc/self/status');

test('parseProcStatus: 正常（kB をバイトに換算。行の順序・空白・タブに耐える）', () => {
  assert.deepEqual(parseProcStatus(STATUS), { rssBytes: 54321 * 1024, hwmBytes: 65432 * 1024 });
  assert.deepEqual(parseProcStatus('VmRSS:  10 kB  \r\nVmHWM:\t\t20\tkB\r\n'), { rssBytes: 10240, hwmBytes: 20480 });
});

test('parseProcStatus: 欠け・不正は null（0 にしない）', () => {
  const without = (name) => STATUS.split('\n').filter((l) => !l.startsWith(name)).join('\n');
  assert.equal(parseProcStatus(without('VmHWM')), null);
  assert.equal(parseProcStatus(without('VmRSS')), null);
  assert.equal(parseProcStatus(STATUS.replace('54321 kB', 'abc kB')), null);
  assert.equal(parseProcStatus(STATUS.replace('54321 kB', '54321 MB')), null);
  assert.equal(parseProcStatus(STATUS.replace('54321 kB', '54321')), null);
  assert.equal(parseProcStatus(STATUS.replace('54321 kB', '-5 kB')), null);
  assert.equal(parseProcStatus(STATUS.replace('54321 kB', '99999999999999999999 kB')), null);
  assert.equal(parseProcStatus(STATUS.replace('54321 kB', '9007199254740991 kB')), null); // 掛け算で安全な整数を超える
  assert.equal(parseProcStatus(`${STATUS}VmRSS:\t1 kB\n`), null); // 重複
  assert.equal(parseProcStatus(''), null);
  assert.equal(parseProcStatus('Name:\tkthreadd\nState:\tS (sleeping)\n'), null); // カーネルスレッド
});

test('parseProcStatus: 長すぎる入力・文字列でない引数は null', () => {
  assert.equal(parseProcStatus(`${STATUS}${' '.repeat(70000)}`), null);
  assert.equal(parseProcStatus(`VmRSS:${' '.repeat(100000)}x`), null);
  for (const bad of [undefined, null, 5, {}, [], Buffer.from(STATUS)]) assert.equal(parseProcStatus(bad), null, String(bad));
});

test('readProcMemory: 自プロセスの値が読める', { skip: NO_PROC ? '/proc が無い環境のため' : false }, () => {
  const mem = readProcMemory(process.pid);
  assert.ok(mem.rssBytes > 0);
  assert.ok(mem.hwmBytes >= mem.rssBytes);
});

test('readProcMemory: 終了した子の pid は null', async () => {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('close', resolve));
  assert.equal(readProcMemory(child.pid), null);
});

test('readProcMemory: 不正な引数は null', () => {
  for (const bad of [0, -1, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, '../x', undefined, null]) assert.equal(readProcMemory(bad), null, String(bad));
});

test('parseOomKills: v2 / v1 の形・行なし・数値でない', () => {
  assert.equal(parseOomKills('low 0\nhigh 0\nmax 12\noom 3\noom_kill 2\noom_group_kill 0\n'), 2);
  assert.equal(parseOomKills('oom_kill_disable 0\nunder_oom 0\noom_kill 7\n'), 7);
  assert.equal(parseOomKills('oom_kill_disable 0\nunder_oom 0\n'), null);
  assert.equal(parseOomKills(''), null);
  assert.equal(parseOomKills('oom_kill abc\n'), null);
  assert.equal(parseOomKills('oom_kill -1\n'), null);
  assert.equal(parseOomKills('oom_kill 99999999999999999999\n'), null);
  assert.equal(parseOomKills(`oom_kill 1\n${' '.repeat(70000)}`), null);
  for (const bad of [undefined, null, 5, {}]) assert.equal(parseOomKills(bad), null);
});

test('readCgroupOomKills: 偽ファイルで v2 優先・v1・ファイルなし', () => {
  const dir = mkdtempSync(join(tmpdir(), 'procmem-'));
  try {
    mkdirSync(join(dir, 'v1'));
    const v2Path = join(dir, 'memory.events');
    const v1Path = join(dir, 'v1', 'memory.oom_control');
    const missing = { v2Path: join(dir, 'none-a'), v1Path: join(dir, 'none-b') };
    assert.equal(readCgroupOomKills(missing), null);
    writeFileSync(v1Path, 'oom_kill_disable 0\nunder_oom 0\noom_kill 4\n');
    assert.equal(readCgroupOomKills({ ...missing, v1Path }), 4);
    writeFileSync(v2Path, 'low 0\noom_kill 9\n');
    assert.equal(readCgroupOomKills({ v2Path, v1Path }), 9);
    writeFileSync(v2Path, 'low 0\n'); // v2 に行が無ければ null（v1 へは落とさない: v2 の環境で古い値を拾わない）
    assert.equal(readCgroupOomKills({ v2Path, v1Path }), null);
    writeFileSync(v2Path, 'oom_kill x\n');
    assert.equal(readCgroupOomKills({ v2Path, v1Path }), null);
    assert.equal(readCgroupOomKills({ v2Path: dir, v1Path: dir }), null); // 読めない（ディレクトリ）
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseProcStat: 通常・空白や括弧を含む comm（最後の ")" から後ろを読む）', () => {
  assert.deepEqual(parseProcStat('4242 (node) S 1 4242 4242 0 -1 4194560 1000\n'), { pid: 4242, pgrp: 4242, session: 4242, state: 'S' });
  assert.deepEqual(parseProcStat('77 (a b) c) Z 5 66 55 0 -1\n'), { pid: 77, pgrp: 66, session: 55, state: 'Z' });
  assert.deepEqual(parseProcStat('78 ((x) 9 R 5 1 2 3) R 5 11 22 0\n'), { pid: 78, pgrp: 11, session: 22, state: 'R' }, 'comm に ") R 5 1 2" のような偽の続きがあっても最後の ")" を使う');
  assert.deepEqual(parseProcStat('9 ( ) S 1 2 3 4'), { pid: 9, pgrp: 2, session: 3, state: 'S' });
});

test('parseProcStat: 壊れた入力は null（推測しない）', () => {
  for (const bad of ['', 'abc', '12 node S 1 2 3', '12 (node', '12 (node) ', '12 (node) S 1 2', '12 (node) S x 2 3', '12 (node) SS 1 2 3', '12 (node) S 1 -x 3', 'x (node) S 1 2 3', '12 (node)S 1 2 3', `1 (${'a'.repeat(5000)}) S 1 2 3`, undefined, null, 5, {}, Buffer.from('1 (a) S 1 2 3')]) {
    assert.equal(parseProcStat(bad), null, String(bad).slice(0, 30));
  }
});

function fakeProc(entries) {
  const root = mkdtempSync(join(tmpdir(), 'fakeproc-'));
  for (const [pid, text] of Object.entries(entries)) {
    mkdirSync(join(root, pid));
    if (text !== null) writeFileSync(join(root, pid, 'stat'), text);
  }
  return root;
}

test('listGroupMembers: pgrp が一致する pid の一覧（ゾンビも数える・数字でない項目は無視・消えたプロセスは数えない）', () => {
  const procRoot = fakeProc({ 10: '10 (a b) S 1 10 10 0', 11: '11 (c)) Z 10 10 10 0', 12: '12 (d) S 1 99 99 0', 13: null });
  try {
    mkdirSync(join(procRoot, 'self'));
    assert.deepEqual(listGroupMembers(10, { procRoot }).sort(), [10, 11]);
    assert.deepEqual(listGroupMembers(99, { procRoot }), [12]);
    assert.deepEqual(listGroupMembers(55, { procRoot }), [], '一致なしは空（null と区別する）');
  } finally { rmSync(procRoot, { recursive: true, force: true }); }
});

test('listGroupMembers: 読めない（/proc が無い・壊れた stat・pid の不一致・不正な引数）は null', () => {
  assert.equal(listGroupMembers(10, { procRoot: join(tmpdir(), 'no-such-proc-dir') }), null);
  const broken = fakeProc({ 10: '10 (a) S 1 10 10 0', 11: 'garbage' });
  const mismatch = fakeProc({ 10: '99 (a) S 1 10 10 0' });
  try {
    assert.equal(listGroupMembers(10, { procRoot: broken }), null);
    assert.equal(listGroupMembers(10, { procRoot: mismatch }), null);
  } finally { rmSync(broken, { recursive: true, force: true }); rmSync(mismatch, { recursive: true, force: true }); }
  for (const bad of [0, -1, 1.5, '1', NaN, undefined]) assert.equal(listGroupMembers(bad), null, String(bad));
});

test('listGroupMembers: 実際の /proc で自プロセスのグループに自分がいる', { skip: NO_PROC ? '/proc が無い環境のため' : false }, () => {
  const own = parseProcStat(readFileSync('/proc/self/stat', 'utf8'));
  const t0 = process.hrtime.bigint();
  const members = listGroupMembers(own.pgrp);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(Array.isArray(members) && members.includes(process.pid), JSON.stringify(members));
  console.log(`# listGroupMembers 実測 ${ms.toFixed(1)} ms`);
});
