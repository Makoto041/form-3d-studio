// 寸法の「数値の直接入力」。スライダーの値の表示（数字 + 単位）を押すと、その場で入力欄に変わる。
// 常設の入力欄は置かない（画面を管理画面のようにしない）。確定は Enter / 入力欄の外を押す、取り消しは Esc。
// 範囲外・刻み外・数値でない入力は、理由を示して元の値に戻す（黙って丸めない）。
// 入力中は、入力できる範囲と刻みを欄の下に出す（失敗するまで分からない、をなくす）。
// 負の値を取れる項目には「±」を添える（iPhone の数字キーボードにはマイナスの鍵が無い見込みのため。実機では未確認）。

const fromFullWidth = (text) => text.replace(/[０-９．，－]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[ー−]/g, '-');

/** 刻みの小数桁数（0.2 → 1）。丸めの誤差で 2.4000000000000004 のような値を出さないために使う。 */
export const decimals = (step) => (String(step).split('.')[1] ?? '').length;

export function rangeText(field) {
  const unit = field.unit ? ` ${field.unit}` : '';
  return `${field.min}〜${field.max}${unit}、${field.step}${unit} 刻み`;
}

/**
 * 入力された文字列を、項目の範囲と刻みに照らして読む。
 * @returns {{ok: true, value: number} | {ok: false, reason: string}}
 */
export function parseEntry(text, field) {
  const cleaned = fromFullWidth(String(text)).replace(/,/g, '.').replace(/\s|mm|°|本|個/g, '');
  if (cleaned === '' || !/^-?\d+(\.\d+)?$/.test(cleaned)) return { ok: false, reason: `${field.label}は数値で入力します（${rangeText(field)}）。` };
  const value = Number(cleaned);
  const unit = field.unit ? ` ${field.unit}` : '';
  if (value < field.min || value > field.max) return { ok: false, reason: `${field.label}は ${rangeText(field)}です。${value}${unit} は範囲外のため、元の値に戻しました。` };
  const digits = decimals(field.step);
  const snapped = Number((Math.round((value - field.min) / field.step) * field.step + field.min).toFixed(digits));
  if (Math.abs(snapped - value) > 1e-9) return { ok: false, reason: `${field.label}は ${field.step}${unit} 刻みです。${value}${unit} は指定できないため、元の値に戻しました（近い値は ${snapped}${unit}）。` };
  return { ok: true, value: snapped };
}

/**
 * 値の表示（button）を、押すと入力欄に変わるようにする。
 * @param {HTMLButtonElement} button 値を表示しているボタン
 * @param {object} options
 * @param {object} options.field 項目の定義 { key, label, min, max, step, unit }
 * @param {() => number} options.read いまの値
 * @param {(value: number) => string|null} options.commit 値を適用する。適用できなければ理由を返す
 * @param {(message: string|null) => void} options.report 入力の結果（理由つきの拒否、または null = 解消）
 */
export function numberEntry(button, { field, read, commit, report }) {
  button.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.enterKeyHint = 'done';
    input.autocomplete = 'off';
    input.className = 'value-input';
    input.value = String(read());
    input.setAttribute('aria-label', `${field.label}${field.unit ? `（${field.unit}）` : ''}。${rangeText(field)}`);
    const unit = document.createElement('small');
    unit.textContent = field.unit ?? '';
    const box = document.createElement('span');
    box.className = 'value-edit';
    let sign = null;
    if (field.min < 0) {
      sign = document.createElement('button');
      sign.type = 'button';
      sign.className = 'sign';
      sign.textContent = '±';
      const negative = () => /^\s*[-−ー－]/.test(input.value);
      const label = () => sign.setAttribute('aria-label', `符号を切り替える（いまは${negative() ? 'マイナス' : 'プラス'}）`);
      label();
      // 押しても入力欄のフォーカス（とキーボード）を保つ。保てなかった場合は blur 側で入力を続ける。
      sign.addEventListener('mousedown', (event) => event.preventDefault());
      sign.addEventListener('click', () => {
        const text = input.value.trim();
        input.value = negative() ? text.replace(/^[-−ー－]\s*/, '') : `-${text}`;
        label();
        input.focus();
      });
      input.addEventListener('input', label);
      box.append(sign);
    }
    box.append(input, unit);
    const range = document.createElement('p');
    range.className = 'value-range';
    range.id = `r-${field.key}`;
    range.textContent = `範囲 ${rangeText(field)}${sign ? '（± で符号を切替）' : ''}`;
    input.setAttribute('aria-describedby', range.id);
    button.hidden = true;
    button.after(box, range);
    input.focus();
    input.select();
    (box.closest('.control') ?? box).scrollIntoView({ block: 'nearest' });

    let done = false;
    const finish = (apply) => {
      if (done) return;
      done = true;
      let message = null;
      if (apply && input.value.trim() !== String(read())) {
        const parsed = parseEntry(input.value, field);
        message = parsed.ok ? commit(parsed.value) : parsed.reason;
      }
      box.remove();
      range.remove();
      button.hidden = false;
      report(message);
      if (document.activeElement === document.body) button.focus({ preventScroll: true });
    };
    input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); finish(true); button.focus({ preventScroll: true }); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); button.focus({ preventScroll: true }); }
    });
    input.addEventListener('blur', (event) => {
      // 「±」へフォーカスが移っただけなら、入力は続いている
      if (sign && event.relatedTarget === sign) return;
      finish(true);
    });
    // 「±」の上での Esc も、入力の取り消し（シートごと閉じて値を確定させない）
    sign?.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); button.focus({ preventScroll: true }); }
    });
    sign?.addEventListener('blur', (event) => { if (event.relatedTarget !== input) finish(true); });
  });
}
