# MIMI OCR 0.3.0

手元の GPU で書き起こす音声認識に Parakeet を入れ、ReazonSpeech K2 と VibeVoice-ASR を外した版です。`--provider=reazon-k2` と `--provider=vibevoice-asr` は使えなくなったので、版を 0.3 に上げました。

## 配布物

- `mimi-ocr-win-x64-0.3.0-20261222-120314.zip`

## Parakeet（手元の GPU での音声認識）

- `--provider=parakeet` で、NVIDIA の日本語モデル `parakeet-tdt_ctc-0.6b-ja` を GPU で動かして書き起こします。音声は外へ送りません。
- 音量をならしてから、Silero VAD で発話ごとに切り、Nemotron-3-Diarization が話者の替わり目と聞いた所でさらに分けます。行ごとに話者（`spk:N`）と始まり・終わりの時刻が付きます。電話の録音では VAD が語尾の小さい声を落とすので、重なる話者の区切りの端まで（1.5 秒まで、次の発話には入らない範囲で）延ばします。
- 裁判所との電話の録音（7 分、相手側の声が小さい）で比べると、K2 が落とした短い返事を拾い、確かめたい要点の語 24 のうち 18 を正しく書きました（K2 は 13）。kotoba-whisper v2.0、Qwen3-ASR-1.7B、Kanaria、Haas-ja-v1.0 もこれを上回りませんでした。
- 「別訴」「人証」のような法律の語の聞き違いは残ります。NeMo の語の後押しも試しましたが、直らず、言っていない語を書き足したので使っていません。
- NVIDIA の GPU（VRAM 6GB 以上。RTX 50 系で確認）が要ります。初回に PyTorch（CUDA 13）・NeMo・Silero VAD を `.mimi-tools/parakeet-venv`（約4GB）へ、モデル（約3GB）を `.mimi-tools/huggingface` へ自動で入れます。64 ビットの Python 3.11 以上が無ければ uv で入れ、32 ビットの Python は使いません。
- GUI の音声認識の選択に Parakeet を加えました。Chat API による後処理は、Parakeet では既定で Off です。
- 設定は `config.json` の `tools.parakeet`、コマンドラインでは `--parakeet-device`、`--diarize`、`--vad-threshold`、`--loudnorm`、`--parakeet-python` で変えられます。

## 外した音声認識

- ReazonSpeech K2（`--provider=reazon-k2`）と VibeVoice-ASR（`--provider=vibevoice-asr`）を外しました。手元の試験で、K2 は電話の録音と、ウェブ会議の声が混じる口頭弁論の録音で小さい声のやり取りを丸ごと落とし、VibeVoice-ASR は小さい声の所で言っていない語を作ったためです。
- これらを指定すると、別の道具に替えずに、`--provider=parakeet` を使うよう案内して止まります。
- GUI でどちらかを選んで保存していた場合は、Parakeet（後処理 Off）に切り替えます。手元で済ませるつもりの音声を、クラウドの既定の道具へ送らないためです。
- 前の版が作った `.mimi-tools/reazon-k2-venv` と、そのモデルは消しません。要らなければ手で消してください。

## 互換性とアップグレード

- OCR の出力のファイル名、ページ境界、末尾メタデータの形式は 0.2.2 と同じです。ndlocr-lite の既定（1.4.0）も変わりません。
- `config.json` の `tools.reazonK2`・`tools.vibeVoiceAsr` と、音声認識の `reazon…`・`vibeVoice…` の設定は読まなくなりました。残っていても害はありません。GUI で設定を保存すると、`tools` の2つは消えます。
- 旧版の ZIP へ上書きせず、新しいフォルダへ展開して `mimi-ocr.exe` を起動してください。`config.json` の API キーやモデル指定は引き継がれます。

## 既知の制限

- この配布物は Windows x64 用です。
- Parakeet は RTX 5060 Ti（Windows）でだけ確かめています。CPU（`--parakeet-device=cpu`）でも動きますが、遅くなります。

## SHA-256

`mimi-ocr-win-x64-0.3.0-20261222-120314.zip`
`6EDA82EED3DCD5D78D28BD711D96221C5F6EDBFAEE0FD7632B624443B8FE42CB`
