# Manifold（同梱）

- 出典: npm `manifold-3d` 3.5.5（https://github.com/elalish/manifold, Apache-2.0）
- 同梱ファイル: `manifold.js` / `manifold.wasm` / `LICENSE`（配布物から無変更でコピー）
- SHA-256
  - `manifold.js`   ca3c8a88df63bb3083013d1eb7f700bf23216594f6e98a2566e34f55d7341ce8
  - `manifold.wasm` b172438703ef72dea983481a9a0328d43a9f09e224f6ab093e7bbc99f4372314
- `test/kernel.test.js` が上のハッシュと実ファイルの一致を確認する（意図しない差し替えの検出）。

## なぜ npm 依存にせず同梱するか

`npm start` / `npm test` / `npm run build` を依存インストールなしで動かす方針と、バンドラなしで
`shared/` をそのままブラウザへ配信する構成を保つため。npm パッケージ本体は ManifoldCAD 用に 11 個の依存を
引き込むが、カーネルとして必要なのはこの 2 ファイルだけ。

## 更新手順

1. 一時ディレクトリで `npm install manifold-3d@<版>` し、`manifold.js` `manifold.wasm` `LICENSE` をコピーする。
2. このファイルの版とハッシュ、`test/kernel.test.js` の期待値を更新する。
3. `npm test && npm run build && npm run e2e` を通す（形状の回帰テストが結果の差を検出する）。
