// 線だけの単色アイコン（24px 格子）。色は文字色を引き継ぎ、意味は必ずボタン側の aria-label で伝える。
const NS = 'http://www.w3.org/2000/svg';

const PATHS = {
  collection: ['M6.15 4.75h2.7a1.4 1.4 0 0 1 1.4 1.4v2.7a1.4 1.4 0 0 1 -1.4 1.4h-2.7a1.4 1.4 0 0 1 -1.4 -1.4v-2.7a1.4 1.4 0 0 1 1.4 -1.4z', 'M15.15 4.75h2.7a1.4 1.4 0 0 1 1.4 1.4v2.7a1.4 1.4 0 0 1 -1.4 1.4h-2.7a1.4 1.4 0 0 1 -1.4 -1.4v-2.7a1.4 1.4 0 0 1 1.4 -1.4z', 'M6.15 13.75h2.7a1.4 1.4 0 0 1 1.4 1.4v2.7a1.4 1.4 0 0 1 -1.4 1.4h-2.7a1.4 1.4 0 0 1 -1.4 -1.4v-2.7a1.4 1.4 0 0 1 1.4 -1.4z', 'M15.15 13.75h2.7a1.4 1.4 0 0 1 1.4 1.4v2.7a1.4 1.4 0 0 1 -1.4 1.4h-2.7a1.4 1.4 0 0 1 -1.4 -1.4v-2.7a1.4 1.4 0 0 1 1.4 -1.4z'],
  more: ['M5.5 12h.01', 'M12 12h.01', 'M18.5 12h.01'],
  send: ['M12 19V5.5', 'M6.25 11.25 12 5.5l5.75 5.75'],
  stop: ['M8 8h8v8h-8z'],
  reset: ['M5 4.75v4.5h4.5', 'M5.4 9.25A7.25 7.25 0 1 1 4.75 12'],
  close: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  trash: ['M5 7.25h14', 'M9.75 7.25V5h4.5v2.25', 'M6.75 7.25l.8 11.75h8.9l.8-11.75', 'M10.25 10.75v5', 'M13.75 10.75v5'],
  download: ['M12 4.75v10', 'M7.75 10.75 12 15l4.25-4.25', 'M5.5 19.25h13'],
  check: ['M5.5 12.5l4.25 4.25L18.5 7.75'],
  chevron: ['M9.5 6.5 15 12l-5.5 5.5'],
  // 調整（つまみ 2 本）: 形と寸法の編集
  adjust: ['M4.5 8.25h8.25', 'M17.25 8.25h2.25', 'M12.75 8.25a2.25 2.25 0 1 0 4.5 0a2.25 2.25 0 1 0 -4.5 0', 'M4.5 15.75h2.25', 'M11.25 15.75h8.25', 'M6.75 15.75a2.25 2.25 0 1 0 4.5 0a2.25 2.25 0 1 0 -4.5 0'],
  // 立方体の線（メッシュの作品の枠。形を描いたものではない）
  cube: ['M12 4.25l7 3.9v7.7l-7 3.9l-7 -3.9v-7.7z', 'M5 8.15l7 3.9l7 -3.9', 'M12 12.05v7.7'],
  bookmark: ['M7.25 4.75h9.5v14.5L12 15.6l-4.75 3.65z'],
  // 四隅の角: 全画面で見る
  expand: ['M9.25 4.75h-4.5v4.5', 'M14.75 4.75h4.5v4.5', 'M9.25 19.25h-4.5v-4.5', 'M14.75 19.25h4.5v-4.5'],
  // 画像（額と山並み）: 参考画像の添付
  image: ['M6.25 5.25h11.5a1.5 1.5 0 0 1 1.5 1.5v10.5a1.5 1.5 0 0 1 -1.5 1.5h-11.5a1.5 1.5 0 0 1 -1.5 -1.5v-10.5a1.5 1.5 0 0 1 1.5 -1.5z', 'M4.9 16.1l4.1-4.1 3.5 3.5 2.25-2.25 4.35 4.35', 'M15 9.25h.01'],
};

export function icon(name) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `i i-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of PATHS[name] || []) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** HTML 側の data-icon="名前"（先頭）/ data-icon-after="名前"（末尾）にアイコンを差し込む。 */
export function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) el.prepend(icon(el.dataset.icon));
  for (const el of root.querySelectorAll('[data-icon-after]')) el.append(icon(el.dataset.iconAfter));
}
