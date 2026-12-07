// 生成したファイルを利用者へ渡す。iPhone では共有シート（「ファイルに保存」）を優先し、
// 使えない環境では通常のダウンロードにする。iPhone 実機での動作は未検証。
export function safeFileName(name, ext) {
  const base = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 60) || 'form-model';
  return `${base}.${ext}`;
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
