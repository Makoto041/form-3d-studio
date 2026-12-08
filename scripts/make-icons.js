// PWA アイコン (PNG) を web/icons/icon.svg から生成する開発用スクリプト。
// 生成物はコミット済みなので、アイコンを変えたときだけ実行する: node scripts/make-icons.js
// Playwright (Chromium) が必要。
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/icons');
const svg = await fs.readFile(path.join(dir, 'icon.svg'), 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage();

// maskable は周囲が切り抜かれるので、角丸をやめて余白を広く取る。iOS のホーム画面アイコンも同じ理由で角丸なしにする。
const full = svg.replace('rx="112"', 'rx="0"');
const targets = [
  ['icon-192.png', 192, svg, 1],
  ['icon-512.png', 512, svg, 1],
  ['icon-maskable-512.png', 512, full, 0.78],
  ['apple-touch-icon.png', 180, full, 0.9],
];
for (const [name, size, source, scale] of targets) {
  await page.setViewportSize({ width: size, height: size });
  const inner = Math.round(size * scale);
  await page.setContent(`<body style="margin:0;width:${size}px;height:${size}px;display:grid;place-items:center;background:${scale < 1 ? '#171717' : 'transparent'}">
    <img width="${inner}" height="${inner}" src="data:image/svg+xml;base64,${Buffer.from(source).toString('base64')}"></body>`);
  await page.locator('img').evaluate((img) => img.decode());
  await fs.writeFile(path.join(dir, name), await page.screenshot({ omitBackground: true }));
  console.log('wrote', name);
}
await browser.close();
