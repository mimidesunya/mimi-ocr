/**
 * バッチジョブの再開用ファイル（<入力>.batch_state.txt）と、今回のリクエストの照合。
 *
 * 再開用ファイルには前回のジョブ名が入っている。頁の範囲・まとめる頁数・モデルを変えて再実行すると、
 * 前回のジョブの結果は今回のリクエストと番号（request-N）がずれるので、そのまま当てはめると
 * 別の頁の本文が入る。作ったときのリクエストの指紋を残し、合うときだけ再開する。
 */
const crypto = require('crypto');

// リクエストの並びの指紋。指示の文（頁ごとの参考の読みを含む）と、添付の種類・個数から作る。
// 添付の中身は見ない。頁を切り出した PDF は作るたびに作成日時などが変わるので、
// 中身まで比べると、同じ頁の再実行なのに別物と判定して、動いているジョブを捨ててしまう。
function fingerprintRequests(requests) {
    const hash = crypto.createHash('sha256');
    for (const item of requests || []) {
        const request = item && item.request ? item.request : item;
        hash.update('\u0000request\u0000');
        for (const content of request?.contents || []) {
            for (const part of content?.parts || []) {
                if (typeof part?.text === 'string') {
                    hash.update('t:').update(part.text);
                } else if (part?.inlineData) {
                    hash.update(`d:${part.inlineData.mimeType || ''}`);
                } else if (part?.fileData) {
                    hash.update(`f:${part.fileData.mimeType || ''}`);
                }
                hash.update('\u0000');
            }
        }
    }
    return hash.digest('hex').slice(0, 32);
}

// 保存済みのジョブが今回のリクエストのものか。指紋の無い古い再開用ファイルは、件数とモデルだけで比べる。
function storedBatchMatches(stored, current) {
    if (!stored) return false;
    const storedModel = stored.modelId || stored.model;
    if (storedModel && current.model && storedModel !== current.model) return false;
    if (Number.isFinite(stored.requestCount) && stored.requestCount !== current.requestCount) return false;
    if (stored.requestFingerprint && stored.requestFingerprint !== current.requestFingerprint) return false;
    return true;
}

module.exports = { fingerprintRequests, storedBatchMatches };
