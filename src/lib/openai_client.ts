const fs = require('fs');
const path = require('path');
const os = require('os');
const { extractPdfToImages } = require('./pdf_to_image');
const { getProviderConfig, getApiKeyChain } = require('./gemini_client');
const { withApiKeyFallback, httpError } = require('./api_keys');
const { fingerprintRequests, storedBatchMatches } = require('./batch_state');
const { formatTime } = require('./format_time');

function getOpenAIConfig() {
    return getProviderConfig('openai');
}

/**
 * OpenAI API クライアント
 * PDFはページ画像に変換してから送信（OpenAIはPDFを直接受け付けないため）
 */

// 費用の集計のため、OpenAI の利用量を Gemini 形式（usageMetadata）に揃える。
function toGeminiUsage(usage) {
    if (!usage) return undefined;
    return {
        promptTokenCount: Number(usage.prompt_tokens || usage.input_tokens || 0),
        candidatesTokenCount: Number(usage.completion_tokens || usage.output_tokens || 0)
    };
}

// OpenAI の応答（choices[0]）を Gemini 形式の candidate にする。
// 出力の上限で切れた応答（finish_reason: length）は、Gemini と同じ MAX_TOKENS で伝える。
function toGeminiCandidate(choice) {
    return {
        content: { parts: [{ text: choice?.message?.content || '' }] },
        finishReason: choice?.finish_reason === 'length' ? 'MAX_TOKENS' : 'STOP'
    };
}

class OpenAIClient {
    keys;
    baseUrl;
    model;
    timeoutMs;
    maxRetries;

    constructor() {
        const config = getOpenAIConfig() || {};
        this.keys = getApiKeyChain('openai');
        if (this.keys.size === 0) throw new Error("OpenAI の API キーがありません。config.json の providers.openai.apiKey か OPENAI_API_KEY を設定してください。");
        this.baseUrl = config.baseUrl || "https://api.openai.com/v1/chat/completions";
        this.model = config.chatModel || "gpt-4o";
        this.timeoutMs = config.timeoutMs || 300000;
        this.maxRetries = config.maxRetries || 3;
    }

    /**
     * Gemini形式のパーツ配列をOpenAI形式に変換
     * PDFはページ画像(PNG)に変換して送信
     */
    async _convertPartsToOpenAI(parts) {
        const content = [];
        for (const part of parts) {
            if (part.text) {
                content.push({ type: "text", text: part.text });
            } else if (part.inlineData) {
                const { mimeType, data } = part.inlineData;
                if (mimeType === 'application/pdf') {
                    // PDFをページ画像に変換
                    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai_pdf_'));
                    try {
                        const pdfPath = path.join(tmpDir, 'batch.pdf');
                        fs.writeFileSync(pdfPath, Buffer.from(data, 'base64'));
                        await extractPdfToImages(pdfPath, tmpDir, 150);
                        const imageFiles = fs.readdirSync(tmpDir)
                            .filter(f => f.endsWith('.png'))
                            .sort();
                        for (const imgFile of imageFiles) {
                            const imgData = fs.readFileSync(path.join(tmpDir, imgFile)).toString('base64');
                            content.push({
                                type: "image_url",
                                image_url: { url: `data:image/png;base64,${imgData}`, detail: "high" }
                            });
                        }
                    } finally {
                        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) { }
                    }
                } else if (mimeType.startsWith('image/')) {
                    content.push({
                        type: "image_url",
                        image_url: { url: `data:${mimeType};base64,${data}`, detail: "high" }
                    });
                }
            }
        }
        return content;
    }

    /**
     * Gemini形式パーツを送信し、OpenAI APIレスポンスを返す
     */
    async sendMessage(parts, maxTokens = 16384) {
        const content = await this._convertPartsToOpenAI(parts);
        let lastError = null;

        const body = JSON.stringify({
            model: this.model,
            max_completion_tokens: maxTokens,
            messages: [{ role: "user", content }]
        });

        for (let attempt = 0; attempt < this.maxRetries; attempt++) {
            try {
                return await withApiKeyFallback(this.keys, async (apiKey) => {
                    const controller = new AbortController();
                    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
                    try {
                        const response = await fetch(this.baseUrl, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'Authorization': `Bearer ${apiKey}`
                            },
                            signal: controller.signal,
                            body
                        });
                        if (!response.ok) {
                            const errText = await response.text();
                            throw httpError(`OpenAI API error ${response.status}: ${errText}`, response.status);
                        }
                        return await response.json();
                    } finally {
                        clearTimeout(timeoutId);
                    }
                });
            } catch (err) {
                lastError = err;
                if (attempt < this.maxRetries - 1) {
                    console.warn(`[OpenAI] リクエスト失敗 (試行 ${attempt + 1}/${this.maxRetries}): ${err.message}`);
                    await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
                }
            }
        }
        throw lastError;
    }
}

/**
 * OpenAI OCR プロセッサ
 * ClaudeOcrProcessor と同等のインターフェース + OpenAI Batch API 対応
 */
class OpenAIOcrProcessor {
    client;
    keys;
    apiBaseUrl;
    model;

    constructor() {
        this.client = new OpenAIClient();
        const config = getOpenAIConfig() || {};
        this.keys = this.client.keys;
        // baseUrl から /chat/completions を除いた API ベースURL を導出
        const configBaseUrl = config.baseUrl || "https://api.openai.com/v1/chat/completions";
        this.apiBaseUrl = configBaseUrl.replace(/\/chat\/completions\/?$/, '');
        this.model = config.chatModel || "gpt-4o";
    }

    /**
     * 同期（並列HTTP）モード — 既存の実装
     * @param {Array} requests - Gemini形式のリクエスト [{contents: [{role, parts}]}]
     * @param {object} progressState - 進捗状態 {completed, total, startTime}
     * @param {number} concurrency - 同時実行数
     * @returns {Array} Gemini形式のレスポンス配列
     */
    async runSync(requests, progressState, concurrency = 3) {
        const results = new Array(requests.length).fill(null);
        let completedCount = 0;
        const queue = requests.map((req, idx) => ({ req, idx }));

        const worker = async () => {
            while (queue.length > 0) {
                const item = queue.shift();
                if (!item) break;
                const { req, idx } = item;

                try {
                    const parts = req.contents[0].parts;
                    const response = await this.client.sendMessage(parts);

                    // OpenAI レスポンスを Gemini 形式に変換
                    results[idx] = {
                        response: {
                            candidates: [toGeminiCandidate(response.choices?.[0])],
                            usageMetadata: toGeminiUsage(response.usage)
                        }
                    };
                } catch (err) {
                    console.error(`[OpenAI] リクエスト ${idx + 1}/${requests.length} 失敗: ${err.message}`);
                    results[idx] = { error: { message: err.message } };
                }

                completedCount++;
                if (progressState) {
                    progressState.completed = completedCount;
                    const elapsed = Date.now() - progressState.startTime;
                    const avg = completedCount > 0 ? elapsed / completedCount : 0;
                    const remain = Math.max(0, progressState.total - completedCount);
                    const eta = avg > 0 ? avg * remain : 0;
                    console.log(`[OpenAI] 進捗: ${completedCount}/${progressState.total} | 経過: ${formatTime(elapsed)} | 残り(予想): ${formatTime(eta)}`);
                }
            }
        };

        const workers = [];
        for (let i = 0; i < Math.min(concurrency, Math.max(1, queue.length)); i++) {
            workers.push(worker());
        }
        await Promise.all(workers);
        return results;
    }

    /**
     * OpenAI Batch API を使用した本物のバッチ処理
     * JSONL ファイルをアップロードし、バッチジョブを作成・監視・結果取得する
     * @param {Array} requests - Gemini形式のリクエスト配列
     * @param {object} progressState - 進捗状態
     * @param {string|null} persistencePath - ジョブ再開用の永続化ファイルパス
     * @returns {Array} Gemini形式のレスポンス配列
     */
    async runFileBatch(requests, progressState, persistencePath = null) {
        let batchId;
        // バッチを作ったキー。監視と結果の取得は、途中でキーが替わってもこのキーで行う。
        let batchApiKey = this.keys.current;
        const requestFingerprint = fingerprintRequests(requests);

        // 1) 保存済みジョブから再開を試みる
        if (persistencePath && fs.existsSync(persistencePath)) {
            try {
                const stored = JSON.parse(fs.readFileSync(persistencePath, 'utf8'));
                if (stored && stored.batchId && !storedBatchMatches(stored, { model: this.model, requestCount: requests.length, requestFingerprint })) {
                    // 頁の範囲・まとめる頁数・モデルを変えて再実行すると、前のジョブの結果は今のリクエストと
                    // 番号がずれる。そのまま当てはめると、別の頁の本文が入る。
                    console.log(`[OpenAI バッチ] 保存済みジョブは今回のリクエストと内容が違うので使いません。新規作成します。`);
                } else if (stored && stored.batchId) {
                    const found = await this._findStoredBatch(stored.batchId);
                    const batch = found.batch;
                    const terminalStates = new Set(['failed', 'expired', 'cancelled']);
                    // 完了したのに出力ファイルが無いバッチ（全件が失敗）は、再開しても結果を取れない。
                    const deadCompleted = batch.status === 'completed' && !batch.output_file_id;
                    if (!terminalStates.has(batch.status) && !deadCompleted) {
                        console.log(`[OpenAI バッチ] 保存済みジョブを再開: ${stored.batchId} (Status: ${batch.status})`);
                        batchId = stored.batchId;
                        batchApiKey = found.apiKey;
                    } else {
                        console.log(`[OpenAI バッチ] 保存済みジョブは終端状態: ${batch.status}${deadCompleted ? '（出力なし）' : ''}。新規作成します。`);
                    }
                }
            } catch (e) {
                console.warn(`[OpenAI バッチ] レジューム情報の読み込み失敗: ${e.message}`);
            }
        }

        // 2) 新規バッチ作成
        let tempFilePath = null;
        if (!batchId) {
            console.log(`[OpenAI バッチ] ${requests.length} 件のリクエストでバッチ作成中...`);

            tempFilePath = path.join(os.tmpdir(), `openai_batch_${Date.now()}_${Math.random().toString(36).slice(2)}.jsonl`);

            try {
                await this._writeRequestsAsJsonl(requests, tempFilePath);

                const fileSize = fs.statSync(tempFilePath).size;
                console.log(`[OpenAI バッチ] JSONLファイル作成完了: ${(fileSize / 1024 / 1024).toFixed(2)} MB`);

                // ファイルアップロードとバッチ作成。アップロードしたファイルはキーの持ち主のものなので、
                // キーを替えるときはアップロードからやり直す。
                console.log(`[OpenAI バッチ] ファイルアップロード中...`);
                const created = await withApiKeyFallback(this.keys, async (apiKey) => {
                    const fileObj = await this._uploadFile(tempFilePath, apiKey);
                    console.log(`[OpenAI バッチ] アップロード完了: ${fileObj.id}`);
                    return { apiKey, batch: await this._createBatch(fileObj.id, apiKey) };
                });
                batchId = created.batch.id;
                batchApiKey = created.apiKey;
                console.log(`[OpenAI バッチ] バッチ作成完了: ${batchId}`);

                // 永続化
                if (persistencePath) {
                    fs.writeFileSync(persistencePath, JSON.stringify({
                        batchId,
                        model: this.model,
                        requestCount: requests.length,
                        requestFingerprint,
                        createdAt: new Date().toISOString()
                    }, null, 2));
                }
            } catch (e) {
                console.error(`[OpenAI バッチ] バッチ作成に失敗: ${e.message}`);
                throw e;
            } finally {
                if (tempFilePath && fs.existsSync(tempFilePath)) {
                    try { fs.unlinkSync(tempFilePath); } catch (_) { }
                }
            }
        }

        // 3) バッチ完了を待機して結果取得
        const removePersistence = () => {
            if (persistencePath && fs.existsSync(persistencePath)) {
                try { fs.unlinkSync(persistencePath); } catch (_) { }
            }
        };
        let results;
        try {
            results = await this._waitForCompletion(batchId, progressState, requests.length, batchApiKey);
        } catch (e) {
            // 終わってしまったバッチ（失敗・期限切れ・出力なし）は再開できないので、再開用ファイルを残さない。
            // 残すと、次の実行も同じ死んだバッチを待ちに行く。待機の打ち切りや通信の失敗では残す。
            if (e && e.batchTerminal) removePersistence();
            throw e;
        }

        // 4) 成功時は永続化ファイルを削除
        removePersistence();

        return results;
    }

    // 保存済みのバッチを、作ったキーで取り直す。予備へ替わった後に作ったバッチは
    // 先頭のキーでは見えないので、持っているキーを順に試す。
    async _findStoredBatch(batchId) {
        let lastError = null;
        for (const apiKey of this.keys.keys) {
            try {
                return { apiKey, batch: await this._getBatchStatus(batchId, apiKey) };
            } catch (e) {
                lastError = e;
            }
        }
        throw lastError || new Error('OpenAI の API キーがありません');
    }

    /**
     * Gemini形式リクエストをOpenAI Batch API用のJSONLに変換して書き出す
     * 各行: {"custom_id": "request-N", "method": "POST", "url": "/v1/chat/completions", "body": {...}}
     */
    async _writeRequestsAsJsonl(requests, filePath) {
        const ws = fs.createWriteStream(filePath, { flags: 'w' });

        try {
            for (let i = 0; i < requests.length; i++) {
                const req = requests[i];
                const parts = req.contents[0].parts;
                const content = await this.client._convertPartsToOpenAI(parts);

                const line = JSON.stringify({
                    custom_id: `request-${i + 1}`,
                    method: "POST",
                    url: "/v1/chat/completions",
                    body: {
                        model: this.model,
                        max_completion_tokens: 16384,
                        messages: [{ role: "user", content }]
                    }
                }) + '\n';

                if (!ws.write(line)) {
                    await new Promise(r => ws.once('drain', r));
                }

                if ((i + 1) % 10 === 0 || i === requests.length - 1) {
                    console.log(`[OpenAI バッチ] JSONL変換: ${i + 1}/${requests.length}`);
                }
            }
        } finally {
            await new Promise((resolve, reject) => {
                ws.on('finish', resolve);
                ws.on('error', reject);
                ws.end();
            });
        }
    }

    /**
     * Files API で JSONL ファイルをアップロード
     */
    async _uploadFile(filePath, apiKey) {
        const fileContent = fs.readFileSync(filePath);
        const blob = new Blob([fileContent], { type: 'application/jsonl' });
        const formData = new FormData();
        formData.append('file', blob, 'batch_input.jsonl');
        formData.append('purpose', 'batch');

        const response = await fetch(`${this.apiBaseUrl}/files`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`
            },
            body: formData
        });

        if (!response.ok) {
            const errText = await response.text();
            throw httpError(`ファイルアップロード失敗: ${response.status} ${errText}`, response.status);
        }
        return await response.json();
    }

    /**
     * Batches API でバッチジョブを作成
     */
    async _createBatch(inputFileId, apiKey) {
        const response = await fetch(`${this.apiBaseUrl}/batches`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                input_file_id: inputFileId,
                endpoint: "/v1/chat/completions",
                completion_window: "24h"
            })
        });

        if (!response.ok) {
            const errText = await response.text();
            throw httpError(`バッチ作成失敗: ${response.status} ${errText}`, response.status);
        }
        return await response.json();
    }

    /**
     * バッチステータスを取得
     */
    async _getBatchStatus(batchId, apiKey) {
        const response = await fetch(`${this.apiBaseUrl}/batches/${batchId}`, {
            headers: {
                'Authorization': `Bearer ${apiKey}`
            }
        });

        if (!response.ok) {
            const errText = await response.text();
            throw httpError(`バッチステータス取得失敗: ${response.status} ${errText}`, response.status);
        }
        return await response.json();
    }

    /**
     * 出力ファイルの内容をダウンロード
     */
    async _downloadFileContent(fileId, apiKey) {
        const response = await fetch(`${this.apiBaseUrl}/files/${fileId}/content`, {
            headers: {
                'Authorization': `Bearer ${apiKey}`
            }
        });

        if (!response.ok) {
            const errText = await response.text();
            throw httpError(`ファイルダウンロード失敗: ${response.status} ${errText}`, response.status);
        }
        return await response.text();
    }

    /**
     * バッチ完了を待機し、結果を取得して返す
     */
    async _waitForCompletion(batchId, progressState, requestCount, apiKey) {
        // 終わってしまったバッチの失敗。呼び出し側が再開用ファイルを消す目印にする。
        const terminalError = (message) => Object.assign(new Error(message), { batchTerminal: true });
        const pollMs = 30000; // 30秒
        const maxWaitMs = 24 * 60 * 60 * 1000; // 24時間 (OpenAI バッチの completion_window)
        const maxNoProgressMs = 30 * 60 * 1000; // 30分
        const startedAt = Date.now();
        let lastProgressAt = Date.now();
        let lastCompleted = 0;
        const terminalStates = new Set(['completed', 'failed', 'expired', 'cancelled']);

        console.log(`[OpenAI バッチ] 監視開始: batch=${batchId} | 最大待機: 24:00:00 | 進捗停滞上限: 00:30:00`);

        while (true) {
            const batch = await this._getBatchStatus(batchId, apiKey);
            const completed = (batch.request_counts?.completed || 0) + (batch.request_counts?.failed || 0);
            const total = batch.request_counts?.total || requestCount;

            // 進捗更新
            if (progressState) {
                progressState.completed = completed;
                progressState.total = total;
            }

            // 進捗検出
            if (completed > lastCompleted) {
                lastCompleted = completed;
                lastProgressAt = Date.now();
            }

            const elapsed = Date.now() - startedAt;
            const stalled = Date.now() - lastProgressAt;

            // ログ出力
            const avg = completed > 0 ? elapsed / completed : 0;
            const remain = Math.max(0, total - completed);
            const eta = avg > 0 ? avg * remain : 0;
            let msg = `[OpenAI バッチ] Status: ${batch.status} | 経過: ${formatTime(elapsed)}`;
            if (total > 0) msg += ` | 進捗: ${completed}/${total}`;
            if (eta > 0) msg += ` | 残り(予想): ${formatTime(eta)}`;
            console.log(msg);

            if (terminalStates.has(batch.status)) {
                if (batch.status === 'completed') {
                    if (batch.output_file_id) {
                        console.log(`[OpenAI バッチ] 結果ダウンロード中...`);
                        const content = await this._downloadFileContent(batch.output_file_id, apiKey);
                        console.log(`[OpenAI バッチ] 結果取得完了`);
                        return this._parseResultsJsonl(content, requestCount);
                    }
                    throw terminalError('バッチは完了しましたが、output_file_id がありません（全件が失敗した可能性があります）。');
                }

                // エラーファイルがあれば詳細を取得
                let errorDetail = '';
                if (batch.error_file_id) {
                    try {
                        const errorContent = await this._downloadFileContent(batch.error_file_id, apiKey);
                        errorDetail = ` / エラー詳細: ${errorContent.substring(0, 500)}`;
                    } catch (_) { }
                }
                throw terminalError(`バッチジョブ失敗: ${batch.status}${errorDetail}`);
            }

            // タイムアウトチェック
            if (elapsed > maxWaitMs) {
                throw new Error(`バッチ待機がタイムアウトしました (${formatTime(elapsed)})`);
            }
            if (stalled > maxNoProgressMs) {
                throw new Error(`バッチ進捗が停滞しました (${formatTime(stalled)})`);
            }

            await new Promise(r => setTimeout(r, pollMs));
        }
    }

    /**
     * OpenAI Batch API の結果JSONL をパースし、Gemini互換形式に変換
     * 各行: {"custom_id": "request-N", "response": {"status_code": 200, "body": {...}}, "error": null}
     */
    _parseResultsJsonl(content, requestCount) {
        const results = new Array(requestCount).fill(null);
        const lines = content.split('\n').filter(l => l.trim());

        for (const line of lines) {
            try {
                const obj = JSON.parse(line);
                const customId = obj.custom_id;
                if (!customId) continue;
                const idx = parseInt(customId.replace('request-', ''), 10) - 1;
                if (idx < 0 || idx >= requestCount) continue;

                if (obj.response && obj.response.status_code === 200) {
                    results[idx] = {
                        response: {
                            candidates: [toGeminiCandidate(obj.response.body?.choices?.[0])],
                            usageMetadata: toGeminiUsage(obj.response.body?.usage)
                        }
                    };
                } else {
                    const errMsg = obj.error?.message
                        || `HTTP ${obj.response?.status_code || 'unknown'}: ${JSON.stringify(obj.response?.body?.error || obj.error || 'unknown error')}`;
                    results[idx] = { error: { message: errMsg } };
                }
            } catch (e) {
                console.warn(`[OpenAI バッチ] 結果行のパースに失敗: ${e.message}`);
            }
        }

        // 未取得の結果を埋める
        for (let i = 0; i < results.length; i++) {
            if (!results[i]) {
                results[i] = { error: { message: 'バッチ結果にこのリクエストの結果がありません' } };
            }
        }

        return results;
    }
}

module.exports = { OpenAIClient, OpenAIOcrProcessor, getOpenAIConfig };
