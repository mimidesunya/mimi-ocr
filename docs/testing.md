# テスト方針

MIMI OCR のテストは、単体テストだけではなく、実務文書で壊れないことを確認する fixture / golden / benchmark を中心に組み立てます。

## 自動テスト

```powershell
npm test
```

ビルドのあと、`package.json` の `test` に並べた `tests/*.test.js` を `node --test` で実行します。テストは `dist/` のビルド結果を読むので、ソースを直したら `npm test`（か `npm run build`）からやり直します。

## ディレクトリ

今あるのは、`tests/` 直下の `*.test.js` と、置き場の説明（`tests/fixtures/README.md`、`tests/golden/README.md`）だけです。fixture と golden の実ファイルはまだ入っていません。機密性を確認してから、次の構成で追加します。

```text
tests/
  *.test.js        自動テスト（npm test）
  fixtures/        入力ファイルの置き場（今は README.md だけ）
    pdf/
    docx/
    odt/
    pptx/
    audio/
    scanned/
    broken/
    split/
  golden/          期待出力の置き場（今は README.md だけ）
    ocr/
    merge/
    split/
    deblank/
    pdf-pages/
    stitch/
    transcribe/
    auto-rename/
```

## Fixture ルール

- 原則として合成データ、公開データ、または十分に墨消ししたデータを使う。
- 裁判資料や行政文書の実データを入れる場合は、権利、個人情報、事件番号、住所、氏名、連絡先を確認する。
- API キー、トークン、ローカル絶対パス、作業者名が含まれていないか確認する。
- 大容量 fixture は Git 管理せず、取得方法または生成スクリプトを置く。

## Golden ルール

- golden は「完全一致すべき構造」と「目視確認する品質」を分ける。
- ページ境界、ファイル名、不可視メタデータ、エラー時の `_ERROR_paged.md` は回帰対象にする。
- AI 出力は揺れるため、本文の完全一致だけに依存しない。見出し、ページ境界、表、日付、金額、人名などのチェック観点を併用する。

## 標準スモーク

サンプルのファイルはリポジトリに入っていないので、手元のファイル（合成・公開・墨消し済みのもの）のパスに置き換えて実行します。

```text
npm run build
npm run ocr -- <PDF>
npm run merge -- <PDF名>_paged.md
npm run pdf-pages -- --pages 1-2 <PDF>
npm run deblank -- <PDF>
npm run stitch -- <分割スキャンPDF>
npm run transcribe -- <音声>
```

`<PDF名>_paged.md` は、1行目の OCR が同じフォルダに作るファイルです。サンプルを用意できない環境では、該当コマンドを「未実行」として理由を残します。

## 重点回帰

- `*_paged.md` と PDF のページ対応
- `*_ERROR_paged.md` の生成と再開
- `*_merged.md` の整形
- 文書分割 JSON のページ範囲
- 白紙除去後の PDF / MD ペア
- PDF ページ抽出、複数 PDF 結合、2 面割付
- 分割スキャン復元レポート
- 音声認識の話者ラベル、時刻、無音カット補正
- API キーや秘密情報の非混入
