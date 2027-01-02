# MIMI OCR

日本語文書を Markdown に変換する OCR ツールです。Electron GUI と CLI の両方に対応し、AI プロバイダーとして Gemini / Claude / OpenAI を利用できます。

PDF だけでなく、Word (`.docx` / `.doc`)、ODT、PowerPoint (`.pptx`) も処理できます。

## 主な機能

- PDF / Word / ODT / PowerPoint の Markdown 化
- 音声ファイルの発言者分離つき Markdown / 反訳書化
- NVIDIA GPU で動く Parakeet（日本語）＋話者分離のローカル音声認識と AI 後処理
- Gemini / Claude / OpenAI の切り替え
- PDF での `ndlocr-lite` 併用（既定は、頁の画像を AI に読ませ、ndlocr-lite の読みを参考に添える方式）
- API キーなしで使える無料の道（ndlocr-lite だけで読み、検索できる PDF も作る）
- AI と ndlocr-lite の読みの照合（日付・事件番号・号証番号・数字の食い違いを、頁画像の切り抜きつきの `_照合.html` にまとめる）
- 暴走（■ の繰り返しなど）・AI の断り書き・字数の外れを見つけて読み直す検知
- 出力の型の自動判定（裁判書面だけ法匪の書式）
- 実行前の費用の目安と、実行後の実費（トークンと概算ドル）の表示
- OCR 後のページ結合 (`*_paged.md` -> `*_merged.md`)
- OCR 結果を使った PDF ページ抽出・結合・2面割付
- GUI / CLI での分割スキャンPDFページ復元
- OCR 結果末尾への不可視な実行設定メタデータ付与
- 変更前のファイル名、先頭4ページ、末尾4ページを使った AI 自動ファイル名変更
- OCR 結果に基づく文書分割（JSON 定義で複数ファイルに分割）
- OCR 結果に基づくブランクページ除去（白紙ページを除いた PDF + MD ペアを生成）
- 分割スキャンPDFのページ復元（重なり検出で複数スキャンを1ページへ結合）
- Windows / Mac 用ランチャーの生成

## 動作環境

- Windows x64 / macOS 推奨
- 開発環境: Node.js / npm と `npm install` が通るローカル環境
- Windows リリースパッケージ利用時: Node.js / npm は不要
- `ndlocr-lite` は初回利用時に 1.4.0（GitHub のタグ）をアプリ標準の保存先へ自動で入れる。裁判書類の表と FAX の画質では 2.0 より正確だったため。設定の `tools.ndlocrLite.version` を `2` にすると PyPI の 2.x を使う（Python 3.11 以上が無い PC では uv で Python 3.12 も入れるので、Python を自分で入れなくてよい。初回は部品とモデルを合わせて約260MB取るので数分かかる）
- Parakeet を使う場合は NVIDIA の GPU（VRAM 6GB 以上。RTX 50 系で確認）。初回に PyTorch（CUDA 13）・NeMo・Silero VAD を専用 venv（`.mimi-tools/parakeet-venv`、約4GB）へ、モデル（約3GB）を `.mimi-tools/huggingface` へ自動で入れる。64 ビットの Python 3.11 以上が無ければ uv で入れる
- macOS で無音カットや音声変換を使う場合は ffmpeg（例: `brew install ffmpeg`）
- Windowsランチャーを小さく作る場合は MinGW-w64 の `gcc` / `windres`
- MinGW-w64 がない環境で Windows EXE ビルドを行う場合は .NET 10 SDK

## クイックスタート

### 1. 依存関係を入れる

```powershell
npm install
```

### 2. 設定ファイルを作る

```powershell
Copy-Item config.template.json config.json
```

GUI上部の「設定」から API キーとモデル名の上書きを設定できます。Gemini OCRは優先順に3モデルまで指定でき、技術的失敗時は未解決ページだけを次モデルへ送ります。「APIキー」タブには、Gemini / OpenAI / Claude のキー取得手順もあります。API キーは、クレジット切れに備えて「キーを追加」で予備を登録でき、上のキーから順に使います（順番は ▲▼ で入れ替えます）（[docs/configuration.md](docs/configuration.md) の「予備の API キー」）。アプリ標準値は `app.defaults.json` に入っています。

### 3. GUI を起動する

```powershell
npm run gui
```

ファイルをドラッグアンドドロップして OCR や音声認識を実行できます。

法匪モードは同梱テンプレートを使います。ndlocr-lite と Parakeet は未設定なら初回使用時にアプリ標準の保存先へ自動準備します。ffmpeg は Windows では自動準備し、macOS では Homebrew などで入れたものを使います。

## Windows リリースパッケージ

開発環境で次を実行すると、Node.js / npm が入っていない Windows でも起動できるフォルダを `release/mimi-ocr-win-x64/` に作ります。

```powershell
npm run build:release:windows
```

配布時は `release/mimi-ocr-win-x64/` フォルダごと渡します。利用者は `mimi-ocr.exe` を起動します。

## CLI の使い方

### OCR

```powershell
npm run ocr -- <入力パス...> [オプション]
```

例:

```powershell
npm run ocr -- .\sample.pdf
npm run ocr -- .\sample.pdf --ai openai --mode batch
npm run ocr -- .\sample.pdf --target houhi
npm run ocr -- .\sample.pdf --ndlocr_hint
npm run ocr -- .\sample.pdf --ndlocr_only --searchable_pdf
```

API キーが無ければ、モードを指定しないかぎり ndlocr-lite だけで読みます（無料、PDF のみ）。キーがあれば既定は `--ndlocr_hint`（頁の画像を AI に読ませ、ndlocr-lite の読みを参考に添える）です。2026-11 の比較（`benchmark/results/2026-11-26-ndlocr方式とモデル.md`）で、0.1 の既定（ndlocr の文字だけを AI に整形させる）より欠落も数字の誤りも少なく、FAX の表で特に差が出ました。

### API キーと無料枠

Gemini の無料枠のキーで送った書類は、Google が製品の改善に使い、人が読むこともあると規約にあります。裁判書類や個人情報を含む書類は、Google Cloud で課金を有効にしたキーで送ってください（課金を有効にしたキーなら製品の改善に使われません）。費用は gemini-3.1-flash-lite で1頁あたり約 0.001 米ドルです（実行のたびにログと末尾メタデータの `usage` に出ます）。

### ページ結合

```powershell
npm run merge -- <Markdownファイルまたはディレクトリ>
```

### 音声認識

GUIの実行時モデル選択は、OCRモデル、音声モデル、全体補正モデルのすべてをコンボボックスに統一しています。設定画面のモデル欄も候補を選択しつつ任意のモデルIDを入力できる編集可能コンボボックスです。実行時に「設定モデル」を選ぶと `config.json` の優先モデルを使います。

```powershell
npm run transcribe -- .\meeting.m4a --target=houhi --provider=openai --model=gpt-4o-transcribe-diarize
npm run transcribe -- .\meeting.wav --target=general --provider=gemini --model=gemini-3.5-transcribe
npm run transcribe -- .\meeting.wav --provider=gemini --postprocess-ai=openai --postprocess-model=gpt-5.6-sol
npm run transcribe -- .\call.mp3 --provider=parakeet --postprocess-ai=off
npm run transcribe -- .\call.mp3 --provider=parakeet --postprocess-ai=gemini
npm run transcribe -- .\a.m4a .\b.m4a --mode=batch --batch_size=2 --auto_rename
npm run transcribe -- .\meeting.m4a --context-text "登場人物: 田中、佐藤。専門用語: 反訳書。"
npm run transcribe -- .\meeting.m4a --trim_silence
```

`--provider=parakeet` は、NVIDIA の日本語モデル Parakeet-TDT-CTC（`nvidia/parakeet-tdt_ctc-0.6b-ja`、CC-BY-4.0）を GPU で動かします。音声を ffmpeg の dynaudnorm で音量をそろえてから Silero VAD（MIT）で発話ごとに切り、Nemotron-3-Diarization（`nvidia/Nemotron-3-Diarization`、OpenMDW-1.1、商用可）で話者を分けて、話者が替わる所でも切ってから認識します。表の「話者ID」に `spk:1`・`spk:2` が付き、行ごとに開始・終了時刻が入ります（話者の名前は付けません）。VAD が落とした発話の端は、話者分離が声と見た範囲まで前後 1.5 秒以内で広げます。`--diarize=off` で話者分離を止め、`--vad-threshold=0.3`（小さいほど小さい声を拾う）、`--loudnorm=off`、`--parakeet-device=cpu`、`--model=dena-ai/parakeet-tdt_ctc-0.6b-ja-dialogue` なども指定できます。音声も書き起こしも外へ送りません（`--postprocess-ai=off` のとき）。`--postprocess-ai=auto|gemini|openai` を選ぶと、書き起こしのテキストだけを AI に渡して話者・句読点・反訳書形式へ整えます。`--postprocess-model` で音声認識とは別の Chat モデルを指定できます。

2026-12 に裁判所との電話の録音（7 分、相手側の声が小さい）で K2 と比べた結果: K2（25 秒のチャンク）は小さい声の期日の確認などを落としたが、Parakeet は落とさず、地の文の誤りも少なかった。確かめたい要点の語 24 のうち K2 は 13、Parakeet は 18。話者は 3 人に分かれ、発言の振り分けはおおむね正しかった。GPU（RTX 5060 Ti）で 7 分の録音が約 45 秒（うちモデル読み込み約 25 秒）、VRAM は約 5GB。ただし「別訴→別荘・ベスト」「乙→押忍・オス」「人証→認証」のような法律の語の聞き違いは残る（同じ試験で kotoba-whisper v2.0、Qwen3-ASR-1.7B、Kanaria、Haas-ja-v1.0 も直らなかった。Haas は全体では Parakeet と同じくらいだが Linux でしか動かず、語の後押しは言っていない法律の語を書き足した）。

Parakeet より劣ったローカルの音声認識は 2026-12 に外した: ReazonSpeech K2（`--provider=reazon-k2`。上の電話の試験と、ウェブ会議の声が混じる口頭弁論の録音で、小さい声のやり取りを丸ごと落とした）と VibeVoice-ASR（`--provider=vibevoice-asr`。小さい声の所で言っていない語を作った）。これらを指定すると、別の道具に替えずに止まります。

AI後処理を有効にした長時間音声では、書き起こし完了後に全体の話者対応・固有名詞を解析し、補正文の生成だけを安全なサイズへ分割します。全補正分割で同じ `speaker_id` と具体名の対応を使い、元の話者ID、発言ID、ミリ秒精度の開始・終了時刻を内部で維持して再結合します。出力は開始時刻で安定ソートされ、Chat APIの応答内で発言が欠落した場合や構造化結果を読めない分割は生起こしを保持します。一方、無効なAPIキー、権限、モデル指定、通信障害などChat APIリクエスト自体が失敗した場合は、未補正結果を成功扱いで保存せずエラー終了します。一般モードの表は話者IDとミリ秒時刻を表示し、提出用の法匪モードは話者ID列を省いて開始・終了時刻を秒単位で表示します。

Gemini 3.5 Transcribe の長時間音声は、認識途中の欠落を避けるため10分ごとに分割し、各境界の前後10秒を重ねて送ります。重なりの中で両方のチャンクに語のない間（ポーズ）を単語時刻から探してそこで切り継ぎ、境界をまたぐ発言は単語単位で前後のチャンクに分けます（以前は発言の開始時刻だけで振り分けていたため、境界をまたいだ発言の後半が落ちていました）。Gemini応答のタイムスタンプが大きく巻き戻った場合は不完全な結果を保存せず停止します。

### 文書分割

OCR 済みの `_paged.md` と PDF を、JSON 定義に基づいて文書ごとに分割します。

```powershell
npm run split -- <PDFまたはMDファイル> --json-file <JSONファイル>
```

JSON ファイルの形式:

```json
[
  {"filename": "2024-01-15_契約書.md", "start_page": 1, "end_page": 5},
  {"filename": "2024-02-20_報告書.md", "start_page": 6, "end_page": 10}
]
```

分割定義がドキュメント全体を網羅していない場合は警告が表示されます。

### ブランクページ除去

OCR 結果を解析し、白紙ページを除いた PDF と MD のペアを生成します。

```powershell
npm run deblank -- <PDFファイル> [--threshold <文字数>]
```

デフォルトでは本文が 10 文字以下のページを白紙と判定します。`--threshold` で変更可能です。
OCR で AI が `(--! 文字なし)` と記したページ（白紙・裏写りだけの面・封筒の裏など）も白紙として扱います。

### 分割スキャンPDFのページ復元

A4スキャナで分割スキャンしたB4/A3、A3スキャナで分割スキャンしたA2などのページを、内蔵の位置合わせエンジンで1ページへ復元します。外部ツールのインストールは不要です。位相相関による重なり検出で、どの入力ページが同じ実ページに属するか（および180度回転の有無）を自動判定し、重なり領域のパッチマッチングで平行移動と微小回転を推定します。合成は両画像の差が最小になる縫い目で片方の画像へ切り替える方式のため、二重像（ゴースト）が出ません。必要な場合は `--group-size` で固定枚数を指定できます。

```powershell
npm run stitch -- .\sample.pdf
npm run stitch -- .\sample.pdf --group-size 2 --dpi 300
npm run stitch -- .\sample.pdf --group-size 3
npm run stitch -- .\sample.pdf --group-size 2 --output .\sample_b4.pdf
npm run stitch -- .\sample.pdf --deskew off
npm run stitch -- .\sample.pdf --jpeg-quality 0.9
```

既定では `--group-size auto --dpi auto --deskew auto --pdf-image-format jpeg --jpeg-quality 0.86` として、重なり検出でページ組を自動判定し、出力用DPIは300dpiを使います。合成前後に水平線・垂直線・文字列などの特徴から小角度の傾きを補正します。不要な場合は `--deskew off` で無効化できます。スキャン間の明るさの差も重なり領域から自動補正します。重なりがほとんどない隣接画像は自動判定できないため、分割スキャン時は数センチ重ねて読み取ってください。出力は `*_stitched.pdf` と `*_stitch_report.json` です。

### PDFページ抽出・結合

PDF と同じ場所にある OCR 結果（`*_paged.md` または `*_ERROR_paged.md`）を使って、PDFページまたは印刷ページを指定して抽出します。OCR結果がないPDFは処理できません。抽出後は PDF と同名の Markdown も出力し、Markdown 内の `### -- Begin Page N --` は抽出後の連番に振り直します。

```powershell
npm run pdf-pages -- --pages 1-3,7,8 .\sample.pdf
npm run pdf-pages -- --page-type printed --pages 10-12 .\sample.pdf
npm run pdf-pages -- --pages 1-3 .\a.pdf .\b.pdf
npm run pdf-pages -- ".\a.pdf::1-3" ".\b.pdf::7,8"
npm run pdf-pages -- --pages 1-8 --two-up --direction rtl .\sample.pdf
```

複数PDFを指定すると、抽出したページを指定順に1つのPDFへ結合し、対応するMarkdownも1つに結合します。`--two-up` を付けると1ページに2面割り付けます。`--direction ltr` は左から右、`--direction rtl` は右から左に配置します。

## よく使うオプション

| オプション | 説明 |
| --- | --- |
| `--target auto\|houhi\|general` | 出力スタイルを切り替える（既定の auto は裁判書面だけ houhi） |
| `--context-file <path>` | houhi 用のサンプル Markdown を指定する |
| `--context-text <text>` | OCR用の補助コンテキストを指定する |
| `--ai gemini\|claude\|openai` | AI プロバイダーを選ぶ |
| `--model <model>` | OCRに使う具体的なChatモデルを選ぶ |
| `--mode batch\|sync` | バッチ処理か同期処理かを選ぶ |
| `--batch_size <n>` | PDF の処理ページ数を指定する |
| `--start_page <n>` | 開始ページを指定する |
| `--end_page <n>` | 終了ページを指定する |
| `--ndlocr_hint` | 頁の画像を AI に読ませ、`ndlocr-lite` の読みを参考に添える（既定） |
| `--ndlocr` | `ndlocr-lite` の文字だけを AI に整形させる（0.1 の既定） |
| `--ndlocr_only` | `ndlocr-lite` のみで処理する（無料、PDF のみ） |
| `--no_ndlocr` | 頁の画像だけを AI に読ませる |
| `--crosscheck` / `--no_crosscheck` | AI と `ndlocr-lite` の読みの照合をする／しない（ndlocr を使うときは既定でする） |
| `--searchable_pdf` / `--no_searchable_pdf` | 元の PDF に文字の層を重ねた `_検索可能.pdf` を作る／作らない（ndlocr のみのときは既定で作る） |
| `--prefer_pdf_text` | 埋め込みテキストを優先する |
| `--auto_rename` | AI による自動ファイル名変更を有効にする |

音声認識でも `--mode=batch` / `--batch_size` / `--auto_rename` を使えます。音声のバッチは複数ファイルの並列処理、自動改名は変更前のファイル名と文字起こし内容を併せて判断し、音声ファイル本体と出力Markdown名を同じ stem で作る機能です。
`--context-text` または `--context-file` で、登場人物や固有名詞などの事前コンテキストも渡せます。
Parakeet を使う場合は `--parakeet-device=cuda|cpu`、`--diarize=on|off`、`--vad-threshold=0.3`、`--loudnorm=on|off`、`--parakeet-python=<準備済みPython>` を指定できます。設定は `config.json` の `tools.parakeet`（`model`・`diarization`・`vadThreshold`・`maxSegmentSec`・`torchIndexUrl` など）に書けます。
既存の音声認識 Markdown があり、使用モデル・Chat API全体補正・出力要件が現在の設定と一致する場合はAPI処理をスキップします。旧版の一般モード出力にGemini Transcribeの話者ID・開始／終了時刻がない場合や、補正モデルを変更した場合は自動的に再認識し、置換前のMarkdownを `*_旧結果.md` として保存します。mimi-ocrの設定メタデータがない手編集Markdownは従来どおり保護してスキップします。
`--trim_silence` を付けると、クライアント側で ffmpeg により無音区間をカットしてからAIへ渡します。出力時刻は元音声上の時刻へ補正され、Markdown末尾の不可視コメントに無音カット設定と削除区間の要約を残します。

## 出力ファイル

| ファイル | 説明 |
| --- | --- |
| `*_paged.md` | OCR 直後のページ境界付き Markdown |
| `*_照合.html` | AI と ndlocr-lite の読みが食い違った所（頁画像の切り抜きつき）。食い違いがあるときだけ作る |
| `*_検索可能.pdf` | 元の PDF に ndlocr-lite の読みを見えない文字の層として重ねた PDF |
| `*_ERROR_paged.md` | 一部失敗を含む途中結果 |
| `*_merged.md` | ページ結合後の Markdown |
| `*_noblank.pdf` / `*_noblank_paged.md` | ブランクページ除去後の PDF / MD |
| `*_stitched.pdf` / `*_stitch_report.json` | 分割スキャン復元後の PDF / 位置合わせレポート |
| `*_pages.pdf` / `*_pages.md` | PDFページ抽出後の PDF / MD |
| `*_combined_pages.pdf` / `*_combined_pages.md` | 複数PDFから抽出・結合した PDF / MD |
| `*_pages_2up.pdf` / `*_pages_2up.md` | 2面割付した PDF / 対応MD |
| `*_combined_pages_2up.pdf` / `*_combined_pages_2up.md` | 複数PDFから抽出・結合して2面割付した PDF / 対応MD |

OCR 直後の Markdown 末尾には、HTMLコメントとして設定メタデータが付与されます。通常の Markdown 表示では見えませんが、ソースを開くとビルド番号、入力ファイル名、AIプロバイダー、モデル、ページ範囲などを確認できます。APIキーは含めません。

```md
<!-- mimi-ocr-settings
{
  "tool": "mimi-ocr",
  "build": "260602-093804",
  "generatedAt": "2026-06-02T00:39:00.000Z",
  "source": "sample.pdf",
  "input": "pdf",
  "settings": {
    "target": "general",
    "ai": {
      "provider": "gemini",
      "model": "gemini-2.5-pro"
    },
    "processMode": "sync",
    "batchSize": 4,
    "pages": {
      "start": 1,
      "end": 12,
      "total": 12
    },
    "ndlocr": "pre"
  }
}
-->
```

## 自動ファイル名変更

デフォルトでは Off です。必要な場合だけ `--auto_rename` を付けると、変更前のファイル名とOCR結果の先頭4ページ・末尾4ページを併せて判定し、元文書を次の形式に自動変更します。変更前のファイル名に日付、文書種類、証拠番号、表題などが含まれる場合は候補情報として使い、OCR本文と矛盾する場合は本文を優先します。判定には全ページ数と、PDFの場合は各ページの用紙サイズ（実寸mm）も渡します。数十ページある文書をちらし扱いにしたり、名刺やパンフレットを複数まとめたPDFを先頭1件の表題で呼んだりしないためです。

```text
一般: YYYY-MM-DD_文書種類_タイトル
法匪: YYYY-MM-DD_表題
法匪の証拠: 甲1 YYYY-MM-DD_表題
```

日付の和暦は、AI に換算の目安（令和N年＝2018+N年など）を渡して西暦にさせます。AI の答えの年が本文（OCR 結果）のどの和暦の年とも合わず、本文に西暦としても書かれていないときは、月日の合う本文の和暦から計算した年に直し、その旨をログに出します（令和8年を 2036 年にした例があったため）。

出力の型が「自動」（既定）なら、裁判書面と判定した PDF と Word（docx）は法匪の形、ほかは一般の形になります。

## リトライ

すべての AI プロバイダーの同期モードにリトライ機能があります（デフォルト最大 3 回、指数バックオフ）。バッチモード（Gemini）も失敗バッチを自動リトライします。

- 既にこの形式のファイル名なら変更しません
- OCR 結果ファイルが既に存在する場合でも動作します
- 文書種類は固定候補から選びます（全ページ数と用紙サイズも判断材料になります）
- 法匪モードでは文書種類をファイル名に入れません
- 日付がまったく不明な場合は実行日を使います
- 同名ファイルが既にある場合は ` (2)`, ` (3)` ... の連番を末尾に付けて回避します
- GUI でも初期設定は Off です
- `--no_auto_rename` も後方互換のため引き続き受け付けます

## ビルド番号

通常の `npm run build` では、実行用の `dist/src/lib/build_info.json` も生成されます。このファイルの短いタイムスタンプ形式の `number` が、OCR結果末尾の `build` に記録されます。

## ランチャーの生成

```powershell
npm run build:launcher
```

実行した OS に応じて生成します。

生成物:

- `bin/mimi-ocr.exe`
- `bin/MIMI OCR.app`

Windows だけを明示的に作る場合は `npm run build:launcher:windows`、Mac だけを作る場合は `npm run build:launcher:mac` を使います。

ランチャーは `npm run gui` を起動する小型の起動用ファイルです。Windows ランチャー EXE にはアイコンを設定済みです。Windows固有のランチャーソースは `platforms/windows/launcher/` にあります。MinGW-w64 がある場合は小さい Win32 ネイティブ版を生成し、ない場合は .NET 版にフォールバックします。Mac 用は `platforms/macos/build_launcher.js` から `.app` バンドルを生成します。

## ドキュメント

詳細は `docs/` を参照してください。

- [docs/index.md](./docs/index.md)
- [docs/setup.md](./docs/setup.md)
- [docs/usage.md](./docs/usage.md)
- [docs/configuration.md](./docs/configuration.md)
- [docs/architecture.md](./docs/architecture.md)
- [docs/troubleshooting.md](./docs/troubleshooting.md)

## 注意

- `config.json` には API キーを含むため、共有やコミット時は注意してください。
- 初回セットアップや環境依存の問題がある場合は `docs/troubleshooting.md` を確認してください。
