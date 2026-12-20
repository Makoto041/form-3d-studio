// local-run.test.js 用の擬似ランナー。node test/local-run.fixture.js <mode> <outFile>
// mode: ok / hang / grandchild-hang / grandchild-leave / grandchild-escape（新しいセッションの孫を残して終わる）/ fail
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, readdirSync, statSync, mkdirSync, symlinkSync, linkSync, renameSync } from 'node:fs';

// 追加の mode（3b。cwd がジョブのディレクトリ）:
//   echo: in/ のファイルを名前順に連結して out/model.glb に書く。in/ の各ファイルのモードを out + '.modes' に書く
//   out-empty / out-big（150 バイト）/ out-link（out/model.glb が外へのリンク）/ out-dir / out-hard（nlink 2）
//   out-hang: 出力を書いてから止まらない。out-leave: 出力を書いて孫を残して終わる
//   swap-read: 外（<extra>）に out/model.glb を作り、自分のジョブのディレクトリを外へのリンクに差し替えて終わる
//   swap-dir: 別の既存ディレクトリ（<extra>）を自分のジョブのディレクトリの場所へ移して終わる
//   mem: <MB> を確保して触れてから止まらない（pid を out + '.pid' に書く）。mem-grandchild: 自分は小さく、孫が <MB> を確保する
const [mode, out, extra] = process.argv.slice(2);
const MB = 1024 * 1024;
const writeOut = (data) => { mkdirSync('out', { recursive: true }); writeFileSync('out/model.glb', data); };
const hang = () => setInterval(() => {}, 1000);
if (out) writeFileSync(out + '.env', String(Object.keys(process.env).length));
if (mode === 'ok') process.exit(0);
else if (mode === 'fail') process.exit(3);
else if (mode === 'hang') { writeFileSync(out + '.pid', String(process.pid)); hang(); }
else if (mode === 'grandchild-hang' || mode === 'grandchild-leave') {
  const gc = spawn(process.execPath, [new URL(import.meta.url).pathname, 'hang', out + '.gc'], { stdio: 'ignore' });
  writeFileSync(out + '.gpid', String(gc.pid));
  writeFileSync(out + '.pid', String(process.pid));
  if (mode === 'grandchild-hang') hang(); else setTimeout(() => process.exit(0), 100);
} else if (mode === 'grandchild-escape') {
  const gc = spawn(process.execPath, [new URL(import.meta.url).pathname, 'hang', out + '.gc'], { stdio: 'ignore', detached: true });
  writeFileSync(out + '.gpid', String(gc.pid));
  setTimeout(() => process.exit(0), 100);
}
else if (mode === 'echo') {
  const names = readdirSync('in').sort();
  writeFileSync(out + '.modes', names.map((n) => `${n}:${(statSync('in/' + n).mode & 0o777).toString(8)}`).join(','));
  writeOut(Buffer.concat(names.map((n) => readFileSync('in/' + n))));
  process.exit(0);
} else if (mode === 'out-empty') { writeOut(Buffer.alloc(0)); process.exit(0); }
else if (mode === 'out-big') { writeOut(Buffer.alloc(150, 7)); process.exit(0); }
else if (mode === 'out-link') { writeFileSync(out + '.secret', 'secret'); symlinkSync(out + '.secret', 'out/model.glb'); process.exit(0); }
else if (mode === 'out-dir') { mkdirSync('out/model.glb'); process.exit(0); }
else if (mode === 'out-hard') { writeOut('abc'); linkSync('out/model.glb', 'other'); process.exit(0); }
else if (mode === 'out-hang') { writeOut('abc'); writeFileSync(out + '.pid', String(process.pid)); hang(); }
else if (mode === 'out-leave') {
  writeOut('abc');
  const gc = spawn(process.execPath, [new URL(import.meta.url).pathname, 'hang', out + '.gc'], { stdio: 'ignore' });
  writeFileSync(out + '.gpid', String(gc.pid));
  setTimeout(() => process.exit(0), 100);
} else if (mode === 'mem') {
  writeFileSync(out + '.pid', String(process.pid));
  const b = Buffer.alloc(Number(extra) * MB, 1); // 触れて常駐させる
  globalThis.keep = b;
  hang();
} else if (mode === 'mem-grandchild') {
  const gc = spawn(process.execPath, [new URL(import.meta.url).pathname, 'mem', out + '.gc', extra], { stdio: 'ignore' });
  writeFileSync(out + '.gpid', String(gc.pid));
  writeFileSync(out + '.pid', String(process.pid));
  hang();
}
else if (mode === 'swap-read') {
  mkdirSync(extra + '/out', { recursive: true });
  writeFileSync(extra + '/out/model.glb', 'OUTSIDE-SECRET');
  const cwd = process.cwd();
  renameSync(cwd, cwd + '-moved');
  symlinkSync(extra, cwd);
  process.exit(0);
} else if (mode === 'swap-dir') {
  const cwd = process.cwd();
  renameSync(cwd, cwd + '-moved');
  renameSync(extra, cwd);
  process.exit(0);
}
else process.exit(9);
