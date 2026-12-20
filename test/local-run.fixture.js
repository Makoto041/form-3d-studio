// local-run.test.js 用の擬似ランナー。node test/local-run.fixture.js <mode> <outFile>
// mode: ok / hang / grandchild-hang / grandchild-leave / grandchild-escape（新しいセッションの孫を残して終わる）/ fail
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [mode, out] = process.argv.slice(2);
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
else process.exit(9);
