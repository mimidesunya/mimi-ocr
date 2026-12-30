# RELEASE_CHECKLIST.md

## Build

- [ ] npm install
- [ ] npm run build
- [ ] npm run gui
- [ ] npm run build:launcher
- [ ] npm run build:release:windows

## 自動テスト

- [ ] npm test

## CLI Smoke Test

サンプルのファイルはリポジトリに入っていません（`tests/fixtures/` と `tests/golden/` にあるのは置き場の説明だけです）。合成したもの、公開されているもの、十分に墨消ししたものを手元に用意し、下の `<...>` をそのパスに置き換えて実行します。用意できなかった項目は、未実行として理由を残します。

- `<PDF>`: 数頁の PDF。OCR にかけると、同じフォルダに `<PDF名>_paged.md` ができます
- `<分割定義JSON>`: 文書分割の定義（`docs/usage.md` の形式）
- `<分割スキャンPDF>`: 1枚の原稿を何枚かに分けて読み取った PDF
- `<音声>`: 数分の音声ファイル（m4a・wav など）

- [ ] npm run ocr -- `<PDF>`
- [ ] npm run ocr -- `<PDF>` --ndlocr
- [ ] npm run ocr -- `<PDF>` --ndlocr_only
- [ ] npm run ocr -- `<PDF>` --ai gemini
- [ ] npm run ocr -- `<PDF>` --ai claude
- [ ] npm run ocr -- `<PDF>` --ai openai
- [ ] npm run merge -- `<PDF名>_paged.md`
- [ ] npm run split -- `<PDF>` --json-file `<分割定義JSON>`
- [ ] npm run deblank -- `<PDF>`
- [ ] npm run stitch -- `<分割スキャンPDF>`
- [ ] npm run pdf-pages -- --pages 1-2 `<PDF>`
- [ ] npm run transcribe -- `<音声>`
- [ ] npm run transcribe -- `<音声>` --provider=parakeet --postprocess-ai=off
- [ ] npm run transcribe -- `<音声>` --provider=parakeet --postprocess-ai=gemini

## GUI Smoke Test

- [ ] GUI から OCR を実行
- [ ] GUI から音声認識を実行
- [ ] GUI から MD 結合を実行
- [ ] GUI から文書分割を実行
- [ ] GUI から白紙除去を実行
- [ ] GUI から PDF ページ抽出を実行
- [ ] GUI から分割スキャン復元を実行
- [ ] GUI の音声認識で Parakeet を選ぶと「Chat APIで全体補正」のチェックが外れ、実行コマンドに `--postprocess-ai=off` が出る
- [ ] 実行中にコンソールウィンドウを閉じると、CLI（node）とその先の ffmpeg・Python が残らない
- [ ] API キー未設定時の表示を確認
- [ ] 外部ツール未準備時の表示を確認

## External Tools

- [ ] Windows で ffmpeg 自動取得
- [ ] macOS で ffmpeg 未導入時の案内
- [ ] `ndlocr-lite` 初回準備（空の外部ツール保存先で既定の 1.4.0 が GitHub から `ndlocr-lite-venv` に入り、モデルを `%LOCALAPPDATA%\ndlocr-lite\models\v1.2` へ取り、`--ndlocr_only` で読める）
- [ ] `tools.ndlocrLite.version` を `2` にすると PyPI の 2.x へ入れ替わり（モデルは `models\v2`）、戻すと 1.4.0 に入れ替わる
- [ ] Python 3.11 以上が無い PC での `ndlocr-lite` 初回準備（uv が `uv`、Python 3.12 が `uv-python` に入る。`MIMI_TOOLS_IGNORE_SYSTEM_PYTHON=1` で PC の Python を探さずに試せる）
- [ ] 前の版で GitHub 版の `ndlocr-lite` を取った外部ツール保存先から pip 版へ移る（依存パッケージを取り直さず、モデルは写す）
- [ ] uv の版を上げたときは、`tool_resolver.ts` の `UV_RELEASE_ASSETS` の sha256 を配布元の `*.sha256` と照合
- [ ] Parakeet の初回準備（`parakeet-venv` とモデルの取得）
- [ ] `--provider=reazon-k2` を指定すると外した旨のエラーで止まること
- [ ] ネットワーク失敗時の表示

## Output Safety

- [ ] API キーがログに出ない
- [ ] API キーが Markdown メタデータに出ない
- [ ] トークンや秘密情報が fixture / golden / benchmark に入っていない
- [ ] 不要な絶対パス全体がメタデータに出ない
- [ ] 途中失敗時に `*_ERROR_paged.md` が残る
- [ ] 再実行で途中から再開できる

## Release Package

- [ ] Windows release folder 作成
- [ ] Node.js / npm なし環境で `mimi-ocr.exe` 起動
- [ ] GUI から OCR 成功
- [ ] GUI から音声認識成功
- [ ] GUI から PDF 処理成功
- [ ] README 更新
- [ ] `docs/troubleshooting.md` 更新
- [ ] リリースノート作成
