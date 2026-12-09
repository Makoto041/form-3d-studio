#!/usr/bin/env node
// サブエージェントが「実際に」どのモデル・effort で動いたかを、Claude Code の実行記録から読み取って一覧にする。
// 定義ファイル（.claude/agents/*.md）の model / effort や、環境変数による上書きが効いているかの確認に使う。
//
//   node scripts/agent-audit.js            … この作業ディレクトリの、いちばん新しいセッション
//   node scripts/agent-audit.js --all      … この作業ディレクトリの全セッション
//   node scripts/agent-audit.js --json     … JSON で出力
//
// 読むのは ~/.claude/projects/<作業ディレクトリ>/<セッション>/subagents/ の meta.json と jsonl だけ（何も送信しない）。
// 記録の形式は Claude Code の内部仕様で、版によって変わり得る。読めない項目は「?」と表示する。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const root = join(homedir(), '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
if (!existsSync(root)) {
  console.error(`実行記録が見つかりません: ${root}`);
  process.exit(1);
}
const sessions = readdirSync(root)
  .map((name) => join(root, name, 'subagents'))
  .filter((dir) => existsSync(dir))
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
const targets = args.includes('--all') ? sessions : sessions.slice(0, 1);

const rows = [];
for (const dir of targets) {
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.meta.json'))) {
    const id = file.slice('agent-'.length, -'.meta.json'.length);
    let meta = {};
    try { meta = JSON.parse(readFileSync(join(dir, file), 'utf8')); } catch { /* 壊れた記録は読み飛ばす */ }
    const served = new Map(); // 実際に応答したモデル → 回数
    const efforts = new Map();
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let started = null;
    const log = join(dir, `agent-${id}.jsonl`);
    if (existsSync(log)) {
      for (const line of readFileSync(log, 'utf8').split('\n')) {
        if (!line) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        started ??= entry.timestamp ?? null;
        if (entry.type !== 'assistant' || !entry.message?.model) continue;
        served.set(entry.message.model, (served.get(entry.message.model) ?? 0) + 1);
        if (entry.effort) efforts.set(entry.effort, (efforts.get(entry.effort) ?? 0) + 1);
        const usage = entry.message.usage ?? {};
        tokens.input += usage.input_tokens ?? 0;
        tokens.output += usage.output_tokens ?? 0;
        tokens.cacheRead += usage.cache_read_input_tokens ?? 0;
        tokens.cacheWrite += usage.cache_creation_input_tokens ?? 0;
      }
    }
    rows.push({
      started,
      agent: meta.agentType ?? '?',
      task: meta.description ?? '',
      requestedModel: meta.model ?? '(既定)',
      requestedEffort: meta.effort ?? '(既定)',
      servedModels: [...served.keys()],
      servedEfforts: [...efforts.keys()],
      turns: [...served.values()].reduce((sum, n) => sum + n, 0),
      tokens,
    });
  }
}
rows.sort((a, b) => String(a.started).localeCompare(String(b.started)));

if (args.includes('--json')) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  const cell = (value, width) => String(value).slice(0, width).padEnd(width);
  console.log([cell('開始 (UTC)', 17), cell('エージェント', 26), cell('実際のモデル', 22), cell('effort', 8), cell('応答', 5), cell('出力トークン', 10), '依頼'].join(' '));
  for (const row of rows) {
    console.log([
      cell((row.started ?? '?').slice(5, 16).replace('T', ' '), 17),
      cell(row.agent, 26),
      cell(row.servedModels.join(',') || '?', 22),
      cell(row.servedEfforts.join(',') || '?', 8),
      cell(row.turns, 5),
      cell(row.tokens.output.toLocaleString('en-US'), 10),
      row.task,
    ].join(' '));
  }
  console.log(`\n${rows.length} 件（${targets.length} セッション）。モデルと effort は、各応答に記録された値（依頼した値ではない）。`);
}
