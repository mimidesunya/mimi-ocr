# 設定ファイル

## ファイルの役割

設定は2段階で読み込みます。

| ファイル | 役割 | 配布 |
| --- | --- | --- |
| `app.defaults.json` | アプリ標準値。モデル名、CLI既定値、外部ツールの初期値を入れます | コミット・配布する |
| `config.json` | ユーザー固有の設定。APIキーや標準値から変えたい項目だけ入れます | コミットしない |

実行時は `app.defaults.json` を先に読み、同じキーが `config.json` にあれば `config.json` 側で上書きします。

## 設定ファイルの場所

このプロジェクトは `config.json` と `app.defaults.json` を上方向に探索して読み込みます。探索開始位置は次の通りです。

- 現在の作業ディレクトリ
- 実行中スクリプトのディレクトリ
- 実行ファイルのディレクトリ

そのため、通常はプロジェクトルートに `config.json` を置けば問題ありません。

## 推奨手順

```powershell
Copy-Item config.template.json config.json
```

その後、GUI上部の「設定」からAPIキー、モデル名、外部ツールの調整値を設定できます。「APIキー」タブには取得手順も表示されます。GUIのOCR/音声認識の選択は、最後に使った状態を自動保存します。CLI中心で使う場合は、従来どおり `config.json` を直接編集しても構いません。

## `config.json` の最小形

```json
{
  "providers": {
    "gemini": {
      "apiKey": "YOUR_GEMINI_API_KEY"
    },
    "openai": {
      "apiKey": "YOUR_OPENAI_API_KEY"
    },
    "claude": {
      "apiKey": "YOUR_CLAUDE_API_KEY"
    }
  }
}
```

モデル名、OCR/音声認識のCLI既定値、外部ツールの初期値は `app.defaults.json` に入っています。変えたい項目だけ `config.json` に追加してください。

## セクション

### `providers`

AIサービスごとのAPIキーとモデル上書きをまとめます。APIキーはOCR結果メタデータには記録しません。

#### `providers.gemini`

| キー | 必須 | 説明 |
| --- | --- | --- |
| `apiKey` | Gemini利用時に必要 | Gemini API キー。空欄なら `GEMINI_API_KEY`（無ければ `GOOGLE_API_KEY`）を使います |
| `apiKeys` | 任意 | 予備の API キーの配列（下の「予備の API キー」） |
| `chatModels` | 任意 | OCR/文書処理用モデルを優先順に最大3件指定する配列。未指定なら`app.defaults.json`または`GEMINI_CHAT_MODELS`を使います |
| `chatModel` | 任意 | 旧版互換の単一モデル指定。`chatModels`がなければ第1順位として保持し、第2・第3順位を標準候補で補います |
| `transcriptionModel` | 任意 | Gemini 音声認識用モデル。未指定なら `app.defaults.json` を使います |

標準の優先順は`gemini-3.1-flash-lite`、`gemini-3-flash-preview`、`gemini-3.8-flash`です（`app.defaults.json`）。通信エラー、空応答、ページマーカー欠落などで同一モデルの再試行を使い切った場合、成功済みページを保持し、未解決ページだけを次順位モデルへ送ります。`SAFETY`やプロンプトのブロック（`promptBlockReason`）など、モデルが応答を拒否した場合は、同じモデルへは送り直しません。複数ページの要求なら1ページずつに分け、それでも拒否されたページは次順位モデルへ送ります（GUI・CLIでモデルを1つ指定していても、`chatModels`の優先順を続けて試します）。すべてのモデルが拒否したページはAIでの後処理をあきらめ、ndlocr-liteの結果（`--prefer_pdf_text`なら埋め込みテキスト）を補正なしで採用します。ndlocrを前処理に使っていない場合は、そのページだけndlocr-liteを実行します。該当ページには`<!-- mimi-ocr-fallback: ndlocr-lite; reason=ai-refused -->`の印が付き、末尾メタデータの`aiRefusedPages`に一覧が残ります。環境変数`GEMINI_CHAT_MODELS`はカンマ区切りで指定できます。

#### `providers.claude`

| キー | 必須 | 説明 |
| --- | --- | --- |
| `apiKey` | Claude利用時に必要 | Anthropic API キー。空欄なら `ANTHROPIC_API_KEY` を使います |
| `apiKeys` | 任意 | 予備の API キーの配列（下の「予備の API キー」） |
| `chatModel` | 任意 | OCR/文書処理用モデル。未指定なら `app.defaults.json` を使います |

#### `providers.openai`

| キー | 必須 | 説明 |
| --- | --- | --- |
| `apiKey` | OpenAI利用時に必要 | OpenAI API キー。空欄なら `OPENAI_API_KEY` を使います |
| `apiKeys` | 任意 | 予備の API キーの配列（下の「予備の API キー」） |
| `chatModel` | 任意 | OCR/文書処理用モデル。未指定なら `app.defaults.json` を使います |
| `transcriptionModel` | 任意 | OpenAI 音声認識用モデル。未指定なら `app.defaults.json` を使います |

#### 予備の API キー

クレジットが切れたときなどに備えて、サービスごとに API キーを複数入れておけます。書き方は次のどれでも構いません。

- `apiKey` に先頭のキー、`apiKeys` に予備のキーを配列で書く（GUI の設定画面で「キーを追加」から登録すると、この形で保存します。順番は ▲▼ で入れ替えられます）
- `apiKey` にカンマ区切りで並べる（`"キー1, キー2"`）
- 環境変数（`GEMINI_API_KEY` など）にカンマ区切りで並べる。`config.json` にキーが1つでもあれば、環境変数のキーは使いません

```json
{
  "providers": {
    "gemini": {
      "apiKey": "YOUR_GEMINI_API_KEY",
      "apiKeys": ["YOUR_SPARE_GEMINI_API_KEY"]
    }
  }
}
```

処理は先頭のキーから使います。次の失敗が返ったときは、同じリクエストを次のキーで送り直し、その実行の間は替えた先のキーを使い続けます（前のキーには戻りません）。OCR、ファイル名の自動変更、音声認識、Chat API による後処理のどれも同じ動きです。

- キーが無効・期限切れ・権限なし（401・403 など）
- クレジットや1日の割当てを使い切った（402、`insufficient_quota`、`credit balance is too low`、理由の書いていない 429 など）

1分あたりの上限（RPM・TPM）やサーバー側の混雑は、キーを替えずにこれまでどおり待って再試行します。予備も含めてすべてのキーが使えなかったときは、最後のエラーで止まります。ログにはキーの番号（「2 番目」など）だけを出し、キーの値は出しません。

バッチモードのジョブは、作ったキーで最後まで監視します。再開のときは、持っているキーを順に試してジョブを探します。

### `ocr`

CLI OCR の既定値です。通常は `app.defaults.json` 側に置き、ユーザーごとに変えたい場合だけ `config.json` で上書きします。GUIでは画面上の最後の選択が優先されます。

| キー | 必須 | 説明 |
| --- | --- | --- |
| `provider` | 任意 | `gemini`、`claude`、`openai` |
| `target` | 任意 | `auto`（既定。文書ごとに裁判書面なら `houhi`、それ以外は `general`）、`general`、`houhi` |
| `mode` | 任意 | `sync` または `batch` |
| `batchSize` | 任意 | PDF の処理ページ数 |
| `ndlocr` | 任意 | PDF OCR で `ndlocr-lite` をどう使うか。`hint`（既定。頁の画像を AI に読ませ、ndlocr の読みを参考に添える）/ `pre`（ndlocr の文字だけを AI に整形させる）/ `only`（ndlocr のみ、無料）/ `off`（画像だけ） |
| `crossCheck` | 任意 | AI と ndlocr の読みを照合して `_照合.html` を作るか。未指定なら ndlocr を使うときに行う。`true` なら画像だけで読むときも ndlocr を回して行う |
| `searchablePdf` | 任意 | 元の PDF に文字の層を重ねた `_検索可能.pdf` を作るか。未指定なら ndlocr のみのときに作る |
| `preferPdfText` | 任意 | 埋め込みテキストがあるPDFでOCRより抽出テキストを優先するか |
| `autoRename` | 任意 | OCR後に変更前のファイル名と内容からファイル名を自動生成するか |
| `skipFormattedRename` | 任意 | 既に自動改名形式のファイルは再判定せずスキップするか。既定は `false` |

### `pricing`

費用の目安と実費の計算に使う単価（100万トークンあたりの米ドル）です。標準値は `app.defaults.json` にあり、基準日（`asOf`）を付けています。単価は変わるので、各社の料金ページで確かめ、違っていれば `config.json` の `pricing.models` で上書きしてください。単価の無いモデルはトークン数だけを出します。

```json
{
  "pricing": {
    "asOf": "2026-12-01",
    "models": {
      "gemini-3.8-flash": { "inputPerMTok": 0.75, "outputPerMTok": 3.75 }
    }
  }
}
```

### `transcription`

音声認識 CLI の既定値です。通常は `app.defaults.json` 側に置き、ユーザーごとに変えたい場合だけ `config.json` で上書きします。Gemini / OpenAI のモデル名とAPIキーは `providers.openai` / `providers.gemini` から読みます。Parakeet は `tools.parakeet` のPython環境を使います。

GUIの「Gemini」「OpenAI」はプロバイダーだけを選択し、実行モデルにはそれぞれ`providers.gemini.transcriptionModel`、`providers.openai.transcriptionModel`を使います。設定画面で音声モデルを保存すると、次の実行から反映されます。

| キー | 必須 | 説明 |
| --- | --- | --- |
| `provider` | 任意 | `gemini`、`openai`、`parakeet`。既定は `gemini`（`reazon-k2`・`vibevoice-asr` は 2026-12 に外した） |
| `language` | 任意 | 音声認識の言語。既定は `ja` |
| `target` | 任意 | `general` または `houhi` |
| `mode` | 任意 | `sync` または `batch` |
| `batchSize` | 任意 | `batch` 時に同時処理する音声ファイル数 |
| `autoRename` | 任意 | 変更前のファイル名と文字起こし内容から音声ファイル本体と出力Markdown名を自動生成するか |
| `skipFormattedRename` | 任意 | 既に自動改名形式の音声ファイルは再判定せずスキップするか。既定は `false` |
| `postprocessAi` | 任意 | Gemini 3.5 Transcribe / Parakeet の生起こしをAIで整え、内容から具体的な話者名・役職を推定するか。`auto` / `gemini` / `openai` / `off` |
| `silenceTrim.enabled` | 任意 | AIへ渡す前に無音区間をカットするか |
| `silenceTrim.thresholdDb` | 任意 | 無音判定のしきい値 dB |
| `silenceTrim.minSilenceSec` | 任意 | 無音とみなす最短秒数 |
| `silenceTrim.paddingSec` | 任意 | 無音カット時に前後へ残す余白秒数 |
| `silenceTrim.outputFormat` | 任意 | 無音カット後の一時音声形式。既定は `m4a` |
| `silenceTrim.outputBitrate` | 任意 | `m4a` 出力時のAACビットレート。既定は `96k` |

### ffmpeg

ffmpeg / ffprobe は通常 `config.json` には書きません。PATH上の `ffmpeg` を探し、Windowsでは見つからなければ外部ツール保存先の `ffmpeg` フォルダに自動取得します。macOS では Homebrew などで入れた `ffmpeg` / `ffprobe` を使います。

### `tools.rootDir`

`ndlocr-lite` や Windows 版 ffmpeg など、自動準備する外部ツールの保存先です。空欄なら開発環境では `.mimi-tools/`、Windows リリース版ではユーザーデータ配下の `tools/` を使います。GUI では初回の `ndlocr-lite` 利用時に既定の保存先へ自動準備します。保存先を固定したい場合だけ、この値を指定します。

### `tools.ndlocrLite`

`--ndlocr` / `--ndlocr_only` で使う外部OCRツールの調整値です。標準値は `app.defaults.json` にあります。ndlocr-lite は外部ツール保存先の `ndlocr-lite-venv`（専用の Python 環境）へ pip で自動で入れます（[セットアップ](setup.md)）。

| キー | 必須 | 説明 |
| --- | --- | --- |
| `version` | 任意 | 入れる ndlocr-lite の版。`1.4.0`（既定。GitHub のタグから）または `2`（PyPI の 2.x）。裁判書類の横組みの表と FAX の画質では 1.4.0 のほうが正確だった（2.0 は表の狭い欄を崩し、FAX で日付を落とした）。頁に写真が入った資料を FAX の画質で読むと、1.4.0 は写真の部分に意味のない字の列を出すことがある。GUI の詳細設定の「ndlocr-liteの版」と同じ |
| `parallelJobs` | 任意 | `auto` または数値 |
| `pageChunkSize` | 任意 | ndlocr 1回の起動で処理するページ数 |
| `imageDpi` | 任意 | PDF画像化の解像度（dpi） |
| `repoPath` | 任意 | 自分で clone した ndlocr-lite の場所。指定すると pip で入れる版の代わりに、その `src/ocr.py` で動かす（`version` は効かない。clone 側でタグを選ぶ） |
| `pythonPath` | 任意 | `repoPath` と組みにすると、その Python で `src/ocr.py` を動かす。`repoPath` なしなら `ndlocr-lite-venv` を作る元の Python（3.11 以上） |

補足:

- `parallelJobs: "auto"` の場合、CPU数を元に `1` 以上 `4` 以下で自動調整されます。
- `pageChunkSize` は既定で `8` です。
- `imageDpi` は既定で `300` です。大容量PDFでメモリ不足が出る場合は `200` 前後まで下げると安定しやすくなります。
- 自動で入れるにはインターネット接続が要ります。PC に Python 3.11 以上が無ければ、uv で Python 3.12 を外部ツール保存先へ入れます。

### `tools.parakeet`

`--provider=parakeet` で使う NVIDIA Parakeet（日本語）・Silero VAD・Nemotron-3-Diarization の設定です。標準値は `app.defaults.json` にあります。未指定の場合は外部ツール保存先に `parakeet-venv`（PyTorch・NeMo で約4GB）を作り、モデル（約3GB）を `huggingface` に取ります。

| キー | 必須 | 説明 |
| --- | --- | --- |
| `model` | 任意 | 認識モデル。既定は `nvidia/parakeet-tdt_ctc-0.6b-ja` |
| `device` | 任意 | `cuda` / `cpu`。既定は `cuda` |
| `diarization` | 任意 | 話者分離をするか。既定は `true` |
| `diarizationModel` | 任意 | 話者分離のモデル。既定は `nvidia/Nemotron-3-Diarization` |
| `vadThreshold` | 任意 | 発話とみなすしきい値。小さいほど小さい声を拾う。既定は `0.3` |
| `maxSegmentSec` | 任意 | 一度に認識する区間の最長秒数（5〜30）。既定は `20` |
| `loudnorm` | 任意 | 認識の前に音量をそろえるか。既定は `true` |
| `pythonPath` | 任意 | 準備済みPythonを使う場合のパス。指定時は自動インストールしません |
| `basePythonPath` | 任意 | 自動 venv 作成に使うベースPython |
| `torchIndexUrl` | 任意 | PyTorch の取得元。空なら CUDA 13 版、`pypi` なら PyPI の版 |
| `autoInstall` | 任意 | 未準備時に venv とパッケージを自動準備するか。既定は `true` |
| `cacheDir` | 任意 | Hugging Face キャッシュの保存先 |

Parakeet はローカルASRなので、`--postprocess-ai=off` なら音声内容をAI APIへ送りません。`auto` / `gemini` / `openai` を選ぶと、ローカルASR結果のテキストだけをAIへ渡して整えます。

### `tools.stitchEngine`

分割スキャンPDFのページ復元と傾き補正の設定です。位置合わせは内蔵エンジンで処理するため、外部ツールの設定は不要です。標準値は `app.defaults.json` にあります。

| キー | 必須 | 説明 |
| --- | --- | --- |
| `imageDpi` | 任意 | `auto` または PDF 画像化の解像度（dpi）。`auto` は現在300dpiです |
| `deskew` | 任意 | `auto` または `off`。`auto` では合成前後に水平/垂直特徴から小角度の傾きを補正します |
| `pdfImageFormat` | 任意 | `jpeg` または `png`。復元PDF内に埋め込む画像形式です。既定は `jpeg` |
| `jpegQuality` | 任意 | `0.1` から `0.98` のJPEG品質。既定は `0.86` |

`deskew: "auto"` は数度以内の傾きを対象にします。ページ組の自動判定では180度回転（縦横が違う場合は90度回転）も検出するため、読み方向が逆向きのスキャンも復元できますが、完成ページ自体の向き補正は行いません。`pdfImageFormat: "jpeg"` はスキャン画像PDFの肥大化を避けるための既定です。無劣化で残したい場合は `png` に変更できます。

### 法匪テンプレート

法匪モードは同梱テンプレート `src/templates/houhi_sample.md` を使うため、外部リポジトリ指定は不要です。

## OCR結果メタデータに記録される設定

OCR 直後の Markdown 末尾には、`<!-- mimi-ocr-settings ... -->` 形式で実行設定が記録されます。合成後の設定からは主に次の値だけを参照します。

- 使用AIプロバイダーのモデル名とGeminiの優先順（例: `providers.gemini.chatModels`, `providers.claude.chatModel`, `providers.openai.chatModel`）
- `tools.ndlocrLite.parallelJobs`
- `tools.ndlocrLite.pageChunkSize`
- `tools.ndlocrLite.imageDpi`

APIキー、トークン、絶対パス全体は記録しません。
