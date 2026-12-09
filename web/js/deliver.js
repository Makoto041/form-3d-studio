// 生成したファイルを利用者へ渡す。iPhone では共有シート（「ファイルに保存」）を優先し、
// 使えない環境では通常のダウンロードにする。iPhone 実機での動作は未検証。
// suffix（版の印。例: -v10、-draft）は切らない。長い名前では、名前のほうを短くして印を残す。
// 切るのはコードポイント単位（絵文字などのサロゲートペアを割らない）。
const FILE_BASE_MAX = 60;
export function safeFileName(name, ext, suffix = '') {
  const clean = (text) => String(text).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '');
  const tail = clean(suffix);
  const room = Math.max(1, FILE_BASE_MAX - [...tail].length);
  const base = [...clean(name).trim()].slice(0, room).join('').trim() || 'form-model';
  return `${base}${tail}.${ext}`;
}

export async function deliverFile(filename, data, type) {
  const blob = new Blob([data], { type });
  const touch = window.matchMedia?.('(pointer: coarse)').matches;
  if (touch && navigator.canShare) {
    const file = new File([blob], filename, { type });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename });
        return 'shared';
      } catch (error) {
        if (error.name === 'AbortError') return 'cancelled';
        // 共有に失敗した場合はダウンロードへフォールバックする。
      }
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return 'downloaded';
}

// 書き出す形が、どの版か（保存済みか下書きか）。書き出しを始めた時点の作品の値から決める。
// 待ちのあとに作品を読み直さない（待つ間に別の作品を開くと、版の番号が入れ替わるため）。
export function exportVersion({ id, dirty, seq }) {
  const saved = Boolean(id && !dirty && seq);
  return { saved, seq: saved ? seq : null, suffix: saved ? `-v${seq}` : '-draft' };
}
