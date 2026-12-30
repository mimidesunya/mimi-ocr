const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');
const { PDFDocument } = require('pdf-lib');
const AdminZip = require('adm-zip');
const WordExtractor = require('word-extractor');
const GeminiBatchProcessor = require('./gemini_batch');
const { ClaudeOcrProcessor } = require('./claude_client');
const { OpenAIOcrProcessor } = require('./openai_client');
const os = require('os');
const { loadPdfjsLib } = require('./pdfjs_loader');
const { extractPdfPagesToImages, detectBlankPdfPages, buildDocumentParameters, cleanupPdfResources } = require('./pdf_to_image');
const { runNdlocr } = require('./ndlocr_runner');
const { getGeminiChatModel, getGeminiChatModels, getConfiguredGeminiChatModels, getProviderModel, getToolConfig, getProviderConfig } = require('./gemini_client');
const { UsageMeter, estimateOcrCost, formatUsd, formatUsageSummary } = require('./usage_meter');
const { findSuspectPages } = require('./ocr_quality');
const { detectOcrTarget } = require('./doc_type');
const { runCrossCheck } = require('./ocr_crosscheck');

function getAiModelLabel(aiProvider) {
    const model = getProviderModel(aiProvider, 'chat');
    return `${aiProvider} / モデル: ${model || '(未設定)'}`;
}

/**
 * 文字の無いページについて AI に書かせる注記。
 *
 * 裏写りだけの面・灰色の封筒の裏・枠線だけの面は、インク量の白紙判定を通らない。
 * マーカーだけの応答は取りこぼしと区別できないため、AI 自身に「文字なし」と明記させる。
 */
const NO_TEXT_NOTE = '(--! 文字なし)';

const REIWA_START = new Date(2019, 4, 1);

/**
 * 今日の日付を AI に知らせる段。
 *
 * 日付を知らないモデル（gemini-3.8-flash など）は「令和8年」を未来の年とみなし、
 * 「明らかな誤りは直す」の指示に従って令和6年に直したり `(-- as is)` を付けたりする。
 * 書面の日付が印もなくずれるのを防ぐため、すべての OCR プロンプトに入れる。
 */
// 文言は 2026-11-14 の比較で --context-text に渡して効き目を確かめた文に合わせている。
function getTodayDateInstruction(now = new Date()) {
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const day = now.getDate();
    const reiwaYear = year - 2018;
    const yearLabel = now.getTime() >= REIWA_START.getTime()
        ? `令和${reiwaYear === 1 ? '元' : reiwaYear}年`
        : `${year}年`;
    const todayLabel = yearLabel === `${year}年`
        ? `${year}年${month}月${day}日`
        : `${yearLabel}（${year}年）${month}月${day}日`;
    return `
# TODAY
今日は${todayLabel}。${yearLabel}${month}月までの日付は実在する過去の日付なので、年を直したり印を付けたりしない。
`;
}

function getOcrPrompt(numPages, contextInstruction = "") {
    return `
# ROLE
High-precision OCR engine converting Japanese PDF pages to clean Markdown.

${contextInstruction}
${getTodayDateInstruction()}
# INPUT
${numPages} pages of a Japanese document.

# OUTPUT RULES
1. **Markdown Only**: No conversational text.
2. **No Skipping**: Even if the first page starts mid-sentence or mid-paragraph (continuation from a previous unprovided page), transcribe it completely from the very first character.
3. **Page Markers**:
   - **Start**: At the start of content, output \`### -- Begin Page N {StartStatus} --\`.
     - N: Batch page index (1-${numPages}).
     - {StartStatus}: "(Continuation)" if the text at the very top of the page is a direct continuation of a paragraph from the previous page (cut off mid-sentence without a line break), else empty.
   - **End**: At the end of content, output \`### -- End {PrintedPageInfo} {EndStatus} --\`.
     - {PrintedPageInfo}: "(Printed Page X)" if a printed page number X is found (CONVERT Kanji/Roman to Arabic). If not found, leave empty.
     - {EndStatus}: "(Continuation)" if the paragraph is cut off mid-sentence and continues to the next page without an explicit line break, else empty.
4. **Transcription Rules**:
   - **No Indentation**: Standard Markdown paragraphs.
   - **Numbers**: Convert ALL full-width numbers to half-width (e.g., "１" -> "1").
   - **Corrections**: Fix obvious OCR errors (0 vs O). Keep original typos with \`(-- as is)\`.
   - **Tables**: ALWAYS transcribe a ruled or statistical table as a Markdown table. NEVER replace a table with a description, a summary, or a note such as \`(--! A table showing ...)\`, and never drop rows or columns because the table is long or dense. Output every row, including header rows, subtotal/total rows (小計/合計) and empty cells (leave such a cell empty). Transcribe the numerals exactly as printed. When a vertically written table puts one record in one column, transpose it so that one Markdown row is one record, and read the records from right to left.
   - **Visuals**: If there are photos or diagrams, provide an explanation for them in Japanese formatted as \`(--! Explanation)\`. This applies to photographs, illustrations and figures only; never use it in place of a table.
   - **Pages Without Text**: If a page has no readable text of its own (a blank page, the back of a sheet where only text bleeding through from the reverse side is faintly visible, an envelope back, a page with only ruled lines or a frame), output \`${NO_TEXT_NOTE}\` as its only content between the markers. Never transcribe text bleeding through from the reverse side.
   - **Exclusions**: Omit printed page numbers from body.
     - **Redactions**: Replace blacked-out or redacted parts with "■".
     - **Margins**:
     - Headings text in margins: Format as \`(--# Text)\`.
     - Annotations/Notes in margins: Format as \`(--* Text)\`.
`;
}

function getWordPrompt(contextInstruction = "") {
    return `
# ROLE
High-precision document transcribing engine converting Japanese Word (.docx) content (XML and associated images) to clean Markdown.

${contextInstruction}
${getTodayDateInstruction()}
# INPUT
The following parts represent a Japanese Word (.docx) document:
1. **XML Content**: The raw \`word/document.xml\` containing text and structural tags.
2. **Images**: Visuals (photos, diagrams) extracted from the document.

# OUTPUT RULES
1. **Markdown Only**: No conversational text.
2. **No Skipping**: Transcribe everything from the very beginning. Use the XML tags to understand the structure (headings, tables, lists) and maintain the correct sequence.
3. **Page Markers**:
   - **Start**: At the start of each logical page, output \`### -- Begin Page N --\`.
     - N: Page index (1-based).
   - **End**: At the end of each logical page, output \`### -- End {PrintedPageInfo} --\`.
     - {PrintedPageInfo}: "(Printed Page X)" if a printed page number is identified.
4. **Transcription Rules**:
   - **No Indentation**: Standard Markdown paragraphs.
   - **Numbers**: Convert ALL full-width numbers to half-width.
   - **Visuals**: Correlate the provided images with their positions in the text/XML. For each, provide a Japanese explanation formatted as \`(--! Explanation)\`.
   - **Exclusions**: Omit system tags/metadata. Keep the content clean.
`;
}

function getDocTextPrompt(contextInstruction = "") {
    return `
# ROLE
High-precision document formatting engine converting extracted Japanese Word (.doc) text to clean Markdown.

${contextInstruction}
${getTodayDateInstruction()}
# INPUT
Plain text extracted from a Japanese Word (.doc) document. The text structure may be somewhat degraded due to the extraction process.

# OUTPUT RULES
1. **Markdown Only**: No conversational text.
2. **No Skipping**: Format everything from the very beginning.
3. **Page Markers**:
   - **Start**: At the start of each logical section/page, output \`### -- Begin Page N --\`.
     - N: Page index (1-based). Estimate page breaks based on content flow.
   - **End**: At the end of each logical section/page, output \`### -- End --\`.
4. **Formatting Rules**:
   - **No Indentation**: Standard Markdown paragraphs.
   - **Numbers**: Convert ALL full-width numbers to half-width.
   - **Structure**: Identify and format headings, lists, and tables appropriately.
   - **Cleanup**: Remove redundant whitespace and line breaks while preserving paragraph structure.
`;
}

function createDocTextRequest(extractedText, contextInstruction = "") {
    const prompt = getDocTextPrompt(contextInstruction);
    
    return {
        contents: [
            {
                role: "user",
                parts: [
                    { text: "--- EXTRACTED DOCUMENT TEXT START ---\n" + extractedText + "\n--- EXTRACTED DOCUMENT TEXT END ---" },
                    { text: prompt }
                ]
            }
        ]
    };
}

function createDocRequest(contentParts, contextInstruction = "", isWord = false) {
    const prompt = isWord ? getWordPrompt(contextInstruction) : getOcrPrompt(contentParts.numPages, contextInstruction);

    const parts = [
        ...contentParts.dataParts,
        ...(contentParts.referenceParts || []),
        { text: prompt }
    ];

    return {
        contents: [
            {
                role: "user",
                parts: parts
            }
        ]
    };
}

/**
 * ndlocr-lite の読みを「参考」として添える部分（hint 方式）。
 *
 * pre 方式は ndlocr の文字だけを AI に送るので、ndlocr が落とした語は戻らず、直しは当て推量になる
 * （2026-11-14 の比較で、画像を直接読ませた方が欠落も数字の誤りも約半分）。hint 方式は頁の画像を正とし、
 * ndlocr の読みは小さい字やかすれた字を決める手がかりにだけ使わせる。
 */
function buildNdlocrReferenceParts(pageNumbers, referenceTextMap) {
    if (!referenceTextMap || !Array.isArray(pageNumbers) || pageNumbers.length === 0) return [];
    const blocks = [];
    for (let j = 0; j < pageNumbers.length; j++) {
        const raw = referenceTextMap.get(pageNumbers[j]);
        const text = normalizeNdlocrText(String(raw || '')).trim();
        blocks.push(`--- Reference for page ${j + 1} ---\n${text || '(no text detected)'}`);
    }
    if (!blocks.some(block => !/\(no text detected\)$/.test(block))) return [];
    return [{
        text: [
            '# REFERENCE TEXT FROM A LOCAL OCR ENGINE',
            'The text below was read from the same pages by a local OCR engine (ndlocr-lite). It can contain misread characters, dropped lines, a wrong reading order and broken tables.',
            '- The page images are authoritative. Transcribe what the images show, including everything the reference text misses.',
            '- Use the reference only to settle characters that are hard to see in the image (small print, faint, blurred or stamped characters).',
            '- Never copy words, numbers or lines from the reference that you cannot see in the image.',
            '',
            ...blocks,
            '--- End of reference ---'
        ].join('\n')
    }];
}

// Keep createOcrRequest for backward compatibility or direct PDF use
function createOcrRequest(pdfBytes, numPages, contextInstruction = "", referenceParts = []) {
    return createDocRequest({
        dataParts: [
            {
                inlineData: {
                    mimeType: "application/pdf",
                    data: pdfBytes.toString('base64')
                }
            }
        ],
        referenceParts,
        numPages: numPages
    }, contextInstruction, false);
}

async function createImageOcrRequestFromPdfPages(pdfPath, pageNumbers, contextInstruction = "", referenceTextMap = null) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mimi_ocr_pdf_images_'));
    try {
        const imagePaths = await extractPdfPagesToImages(pdfPath, tmpDir, getNdlocrImageDpi(), pageNumbers);
        if (imagePaths.length === 0) {
            throw new Error(`PDFページ画像化に失敗しました: ${pageNumbers.join(',')}`);
        }
        return createDocRequest({
            dataParts: imagePaths.map(imagePath => ({
                inlineData: {
                    mimeType: 'image/png',
                    data: fs.readFileSync(imagePath).toString('base64')
                }
            })),
            referenceParts: buildNdlocrReferenceParts(pageNumbers, referenceTextMap),
            numPages: imagePaths.length
        }, contextInstruction, false);
    } finally {
        if (fs.existsSync(tmpDir)) {
            try {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            } catch (_e) {
            }
        }
    }
}

function estimateRequestsPayloadBytes(requests) {
    let total = 2; // JSON array brackets
    for (let i = 0; i < requests.length; i++) {
        const json = JSON.stringify(requests[i]);
        total += Buffer.byteLength(json, 'utf8');
        if (i > 0) total += 1; // comma
    }
    return total;
}

async function runBatches(requests, batchProcessor, progressState, persistenceFile, processMode = 'batch', modelId = null) {
    modelId = modelId || getGeminiChatModel();
    if (processMode === 'sync') {
        console.log(`[同期] ${requests.length} 件のリクエストを同期モードで処理中...`);
        return await batchProcessor.runSync(requests, modelId, progressState);
    }
    
    // リクエストサイズを見積もり、閾値に応じてインラインかファイルバッチを選択
    const INLINE_THRESHOLD = 15 * 1024 * 1024; // 15MB（安全マージン込み）
    
    const payloadEstimate = estimateRequestsPayloadBytes(requests);
    const sizeMB = (payloadEstimate / 1024 / 1024).toFixed(2);
    
    console.log(`[バッチ] ${requests.length} 件のリクエストを送信中... (見積もりサイズ: ${sizeMB} MB)`);
    
    if (payloadEstimate < INLINE_THRESHOLD) {
        console.log(`[バッチ] インラインバッチを使用 (高速モード)`);
        const results = await batchProcessor.runInlineBatch(requests, modelId, progressState, "ocr-batch-job");
        return results;
    } else {
        console.log(`[バッチ] ファイルバッチを使用 (大容量モード)`);
        const results = await batchProcessor.runFileBatch(requests, modelId, progressState, "ocr-batch-job", persistenceFile);
        return results;
    }
}

async function runClaudeBatch(requests, progressState, processMode = 'batch') {
    const processor = new ClaudeOcrProcessor();
    if (processMode === 'sync') {
        console.log(`[Claude] ${requests.length} 件のリクエストを順次処理中...`);
        return await processor.runBatch(requests, progressState, 1);
    } else {
        console.log(`[Claude] ${requests.length} 件のリクエストを並列処理中...`);
        return await processor.runBatch(requests, progressState, 2);
    }
}

async function runOpenAIBatch(requests, progressState, processMode = 'batch', persistencePath = null) {
    const processor = new OpenAIOcrProcessor();
    if (processMode === 'sync') {
        console.log(`[OpenAI] ${requests.length} 件のリクエストを同期モードで処理中...`);
        return await processor.runSync(requests, progressState, 1);
    } else {
        console.log(`[OpenAI バッチ] ${requests.length} 件のリクエストをBatch APIで処理中...`);
        return await processor.runFileBatch(requests, progressState, persistencePath);
    }
}

// 応答の本文。画像などの部品には text が無いので、文字の部品だけをつなぐ（"undefined" が混ざらないように）。
function responseText(response) {
    const parts = response?.candidates?.[0]?.content?.parts;
    return (Array.isArray(parts) ? parts : []).map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
}

// 文書に埋め込まれた画像のうち、AI に送れる形式の MIME。送れない形式は ''。
// 以前は知らない拡張子をすべて image/jpeg として送っていたので、EMF や TIFF を含む文書がリクエストごと拒まれた。
const EMBEDDED_IMAGE_MIME_TYPES = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
};

function embeddedImageMimeType(entryName) {
    return EMBEDDED_IMAGE_MIME_TYPES[path.extname(String(entryName || '')).toLowerCase()] || '';
}

// 単一または少数のリクエスト用ヘルパー（Word文書用）
async function runSingleBatch(requests, batchProcessor, progressState, displayName, persistenceFile, aiProvider = 'gemini', processMode = 'batch', usageMeter = null) {
    const countUsage = (results, modelId) => {
        if (!usageMeter || !Array.isArray(results)) return;
        for (const result of results) usageMeter.addResponse(modelId, result?.response);
    };
    if (aiProvider === 'claude') {
        const results = await runClaudeBatch(requests, progressState, processMode);
        countUsage(results, getProviderModel('claude', 'chat'));
        return results;
    }
    if (aiProvider === 'openai') {
        const results = await runOpenAIBatch(requests, progressState, processMode, persistenceFile);
        countUsage(results, getProviderModel('openai', 'chat'));
        return results;
    }
    
    const modelPriority = getGeminiChatModels();
    let latestResults = [];
    for (let modelIndex = 0; modelIndex < modelPriority.length; modelIndex++) {
        const modelId = modelPriority[modelIndex];
        if (modelIndex > 0) {
            console.warn(`[モデル切替] Gemini未解決要求を ${modelId} で再試行します。`);
        }
        const modelProgress = modelIndex === 0 ? progressState : null;
        const modelPersistenceFile = modelIndex === 0 || !persistenceFile
            ? persistenceFile
            : `${persistenceFile}.model-${modelIndex + 1}`;

        try {
            if (processMode === 'sync') {
                console.log(`[同期] リクエストを同期モードで処理中...`);
                latestResults = await batchProcessor.runSync(requests, modelId, modelProgress);
            } else {
                const INLINE_THRESHOLD = 15 * 1024 * 1024; // 15MB
                const payloadEstimate = estimateRequestsPayloadBytes(requests);
                const sizeMB = (payloadEstimate / 1024 / 1024).toFixed(2);
                console.log(`[バッチ] リクエスト送信中... (見積もりサイズ: ${sizeMB} MB)`);
                if (payloadEstimate < INLINE_THRESHOLD) {
                    console.log(`[バッチ] インラインバッチを使用 (高速モード)`);
                    latestResults = await batchProcessor.runInlineBatch(requests, modelId, modelProgress, displayName);
                } else {
                    console.log(`[バッチ] ファイルバッチを使用 (大容量モード)`);
                    latestResults = await batchProcessor.runFileBatch(requests, modelId, modelProgress, displayName, modelPersistenceFile);
                }
            }
        } catch (error) {
            const message = normalizeErrorDetail(error?.message || error);
            latestResults = requests.map(() => ({ response: null, error: { message } }));
        }
        countUsage(latestResults, modelId);

        const shouldFallback = latestResults.some(result => (
            (Boolean(result?.error) || !hasUsableAiResponseText(result?.response)) &&
            !isExplicitSafetyStop(result?.response)
        ));
        if (!shouldFallback || modelIndex === modelPriority.length - 1) {
            return latestResults;
        }
    }
    return latestResults;
}

function stripOcrSettingsComments(content) {
    return String(content || '').replace(/<!--\s*mimi-ocr-settings[\s\S]*?-->\s*/g, '');
}

async function runGeminiRequestsWithRecoveryTransport(
    requests,
    metadata,
    batchProcessor,
    progressState,
    persistenceFile,
    processMode = 'batch'
) {
    const metadataModel = (metadata || [])
        .map(item => String(item?.modelId || '').trim())
        .find(Boolean);
    const defaultModel = metadataModel || getGeminiChatModel();
    const groups = new Map();
    for (let i = 0; i < requests.length; i++) {
        const forceSync = processMode === 'batch' && metadata[i]?.forceSync;
        const modelId = String(metadata[i]?.modelId || defaultModel).trim() || defaultModel;
        const key = `${forceSync ? 'forced-sync' : processMode}\u0000${modelId}`;
        if (!groups.has(key)) groups.set(key, { forceSync, modelId, positions: [] });
        groups.get(key).positions.push(i);
    }

    const results = new Array(requests.length);
    for (const group of groups.values()) {
        const groupRequests = group.positions.map(index => requests[index]);
        let groupResults;
        if (group.forceSync) {
            console.warn(`[再試行] Batch APIで未解決だった ${group.positions.length} 件を同期inlineへ切替えます。`);
            groupResults = await batchProcessor.runSync(groupRequests, group.modelId, null, 1);
        } else {
            groupResults = await runBatches(
                groupRequests,
                batchProcessor,
                progressState,
                persistenceFile,
                processMode,
                group.modelId
            );
        }
        group.positions.forEach((position, index) => {
            results[position] = groupResults[index];
        });
    }
    return results;
}

function extractPagesFromMarkdown(content) {
    content = stripOcrSettingsComments(content);
    const pageMap = new Map();
    const regex = /### -- Begin Page (\d+)/g;
    let match;
    const positions = [];

    while ((match = regex.exec(content)) !== null) {
        positions.push({ pageNum: parseInt(match[1], 10), index: match.index });
    }

    for (let i = 0; i < positions.length; i++) {
        const start = positions[i].index;
        const end = (i + 1 < positions.length) ? positions[i + 1].index : content.length;
        const pageContent = content.substring(start, end).trim();
        if (!pageContent.includes("[ERROR: OCR Failed")) {
            pageMap.set(positions[i].pageNum, pageContent);
        }
    }
    return pageMap;
}

function summarizeAiResponse(response) {
    if (!response || typeof response !== 'object') return 'response=missing';

    const candidates = Array.isArray(response.candidates) ? response.candidates : [];
    const finishReasons = Array.from(new Set(
        candidates
            .map(candidate => String(candidate?.finishReason || '').trim())
            .filter(Boolean)
    ));
    const textChars = candidates.reduce((total, candidate) => {
        const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
        return total + parts.reduce((partTotal, part) => (
            partTotal + (typeof part?.text === 'string' ? part.text.length : 0)
        ), 0);
    }, 0);
    const promptBlockReason = String(response?.promptFeedback?.blockReason || '').trim();
    const safetyRatings = [];
    for (const rating of response?.promptFeedback?.safetyRatings || []) {
        const category = String(rating?.category || '').trim();
        const probability = String(rating?.probability || '').trim();
        if (category || probability) safetyRatings.push(`${category || 'UNKNOWN'}:${probability || 'UNKNOWN'}`);
    }
    for (const candidate of candidates) {
        for (const rating of candidate?.safetyRatings || []) {
            const category = String(rating?.category || '').trim();
            const probability = String(rating?.probability || '').trim();
            if (category || probability) safetyRatings.push(`${category || 'UNKNOWN'}:${probability || 'UNKNOWN'}`);
        }
    }

    return [
        `candidateCount=${candidates.length}`,
        `textChars=${textChars}`,
        `finishReasons=${finishReasons.length > 0 ? finishReasons.join(',') : 'none'}`,
        `promptBlockReason=${promptBlockReason || 'none'}`,
        `safetyRatings=${safetyRatings.length > 0 ? Array.from(new Set(safetyRatings)).join(',') : 'none'}`
    ].join('; ');
}

function hasUsableAiResponseText(response) {
    const candidates = Array.isArray(response?.candidates) ? response.candidates : [];
    return candidates.some(candidate => (
        (Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [])
            .some(part => typeof part?.text === 'string' && part.text.trim().length > 0)
    ));
}

function isExplicitSafetyStop(response) {
    const blockReason = String(response?.promptFeedback?.blockReason || '').trim().toUpperCase();
    if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') return true;

    const safetyFinishReasons = new Set([
        'SAFETY',
        'BLOCKLIST',
        'PROHIBITED_CONTENT',
        'SPII'
    ]);
    return (Array.isArray(response?.candidates) ? response.candidates : [])
        .some(candidate => safetyFinishReasons.has(String(candidate?.finishReason || '').trim().toUpperCase()));
}

/**
 * Gemini の引用判定（RECITATION）による停止。
 *
 * 公開済みの文章（ウェブ記事の印刷など）と一致するページで、同じ要求でも確率的に起きる。
 * 本文は空か途中までなので採用せず、白紙の根拠としても数えない。
 */
function isRecitationStop(response) {
    return (Array.isArray(response?.candidates) ? response.candidates : [])
        .some(candidate => String(candidate?.finishReason || '').trim().toUpperCase() === 'RECITATION');
}

/**
 * 出力の上限（MAX_TOKENS）で応答が途中で切れたか。
 *
 * 切れた応答は最後の頁の末尾が欠けている。End マーカーが無いだけの「ゆらぎ」と見分けが付かず、
 * そのまま採用すると欠けた頁が完了扱いになるので、切れた頁は読み直す。
 * Claude の stop_reason: max_tokens と OpenAI の finish_reason: length も、各クライアントが MAX_TOKENS に直している。
 */
function isOutputLimitStop(response) {
    return (Array.isArray(response?.candidates) ? response.candidates : [])
        .some(candidate => String(candidate?.finishReason || '').trim().toUpperCase() === 'MAX_TOKENS');
}

// 上限で切れた応答のうち、途中で切れた頁（本文を持つ最後の頁）。End マーカーで終わっていれば、切れた頁は無い。
function findOutputLimitCutPage(rawText, usefulPages) {
    const text = String(rawText || '').trimEnd();
    if (!text || /### -- End\b[^\n]*--$/.test(text)) return null;
    const pages = Array.isArray(usefulPages) ? usefulPages : [];
    return pages.length > 0 ? pages[pages.length - 1] : null;
}

// A refusal (prompt block / SAFETY finish) moves through safetyModelPriority,
// which starts with modelPriority so that model indexes stay comparable.
// Callers that pass no safety list keep the old "stop on refusal" behaviour.
function selectNextGeminiModel(modelPriority, currentModelIndex, response = null, safetyModelPriority = null) {
    const priority = isExplicitSafetyStop(response) ? safetyModelPriority : modelPriority;
    const nextModelIndex = Number(currentModelIndex || 0) + 1;
    const modelId = Array.isArray(priority) ? priority[nextModelIndex] : null;
    return modelId ? { modelIndex: nextModelIndex, modelId } : null;
}

// Models to try after a refusal: the run's own list first, then the configured
// list (a GUI/CLI model choice narrows the run's list to one model).
function buildGeminiSafetyModelPriority(modelPriority) {
    const models = [...(modelPriority || []), ...(getConfiguredGeminiChatModels() || [])]
        .map(model => String(model || '').trim())
        .filter(Boolean);
    return Array.from(new Set(models));
}

function buildAiRefusedFallbackPageContent(pageNum, rawText, source) {
    return [
        `### -- Begin Page ${pageNum} --`,
        '',
        `<!-- mimi-ocr-fallback: ${source}; reason=ai-refused -->`,
        '',
        normalizeNdlocrText(String(rawText || '')).trim(),
        '',
        '### -- End --'
    ].join('\n');
}

function listAiRefusedFallbackPages(pageMap) {
    return Array.from(pageMap.entries())
        .filter(([, content]) => /<!--\s*mimi-ocr-fallback:[^>]*reason=ai-refused/.test(String(content || '')))
        .map(([pageNum]) => Number(pageNum))
        .sort((a, b) => a - b);
}

function toAbsoluteBatchPageMap(rawText, metaPages) {
    const result = {
        ok: false,
        pageMap: new Map(),
        beginCount: 0,
        endCount: 0,
        validRelativeCount: 0,
        missingRelativePages: []
    };

    if (!Array.isArray(metaPages) || metaPages.length === 0) {
        return result;
    }

    const text = typeof rawText === 'string' ? rawText : '';
    result.beginCount = (text.match(/### -- Begin Page \d+/g) || []).length;
    result.endCount = (text.match(/### -- End/g) || []).length;

    const regex = /### -- Begin Page (\d+)/g;
    const positions = [];
    let match;

    while ((match = regex.exec(text)) !== null) {
        const relativePage = parseInt(match[1], 10);
        positions.push({ relativePage, index: match.index });
    }

    if (positions.length === 0) {
        return result;
    }

    const expectedRelativePages = new Set(metaPages.map((_v, idx) => idx + 1));
    const seenRelativePages = new Set();

    for (let i = 0; i < positions.length; i++) {
        const start = positions[i].index;
        const end = (i + 1 < positions.length) ? positions[i + 1].index : text.length;
        const block = text.substring(start, end).trim();
        const relativePage = positions[i].relativePage;

        if (!expectedRelativePages.has(relativePage)) {
            continue;
        }
        if (seenRelativePages.has(relativePage)) {
            continue;
        }

        seenRelativePages.add(relativePage);
        result.validRelativeCount++;
        const absolutePage = metaPages[relativePage - 1];
        const normalizedBlock = block.replace(/### -- Begin Page \d+/, `### -- Begin Page ${absolutePage}`);
        result.pageMap.set(absolutePage, normalizedBlock);
    }

    for (let i = 1; i <= metaPages.length; i++) {
        if (seenRelativePages.has(i)) continue;
        const absolutePage = metaPages[i - 1];
        result.missingRelativePages.push(i);
        result.pageMap.set(absolutePage, `### -- Begin Page ${absolutePage} --\n\n### -- End --`);
    }

    result.ok = result.validRelativeCount > 0;
    return result;
}

function stripOcrPageMarkers(block) {
    return String(block || '')
        .replace(/### -- Begin Page \d+.*?--/g, '')
        .replace(/### -- End.*?--/g, '')
        .replace(/<!-- mimi-ocr-settings[\s\S]*?-->/g, '')
        .replace(/\[ERROR:[\s\S]*$/g, '')
        .trim();
}

function hasUsefulOcrPageText(block) {
    const text = stripOcrPageMarkers(block)
        .replace(/[\s\u3000\r\n\t\-_*#|:：。．、，・]+/g, '');
    return text.length > 0;
}

function isNoTextOcrPage(block) {
    return stripOcrPageMarkers(block).replace(/\s+/g, '') === NO_TEXT_NOTE.replace(/\s+/g, '');
}

function findEmptyOcrPages(pageMap, pages) {
    const emptyPages = [];
    for (const pageNum of pages || []) {
        if (!hasUsefulOcrPageText(pageMap.get(pageNum))) {
            emptyPages.push(pageNum);
        }
    }
    return emptyPages;
}

/**
 * 統計表を書き起こさず「表がある」という説明だけを返した応答を検出する。
 *
 * Gemini は罫線の多い統計表で、表本体の代わりに
 * `(--! A table showing statistical data for various villages/towns.)` のような
 * 注記だけを出すことがある。周囲の本文は残るため空ページ判定では拾えず、
 * 表だけが黙って失われる。
 */
const TABLE_NOTE_PATTERN = /\(--!\s*([^)]*)\)/g;
const TABLE_WORD_PATTERN = /\btables?\b|\btabular\b|統計表|一覧表|数値表|表組|表形式|の表|表が(?:示|載|掲)|表を(?:示|掲載|記載)/i;

function hasMarkdownTableRow(text) {
    return /^[ \t]*\|.*\|[ \t]*$/m.test(String(text || ''));
}

function describesTableWithoutTranscribing(block) {
    const text = stripOcrPageMarkers(block);
    if (!text) return false;
    if (hasMarkdownTableRow(text)) return false;

    TABLE_NOTE_PATTERN.lastIndex = 0;
    let match;
    while ((match = TABLE_NOTE_PATTERN.exec(text)) !== null) {
        if (TABLE_WORD_PATTERN.test(match[1] || '')) return true;
    }
    return false;
}

function findDroppedTablePages(pageMap, pages) {
    const droppedPages = [];
    for (const pageNum of pages || []) {
        if (describesTableWithoutTranscribing(pageMap.get(pageNum))) {
            droppedPages.push(pageNum);
        }
    }
    return droppedPages;
}

/**
 * Gemini が複数ページ中の一部だけを返した場合でも、取得済み本文を失わないように
 * 有効ページを直ちに pageMap へ確定し、空本文ページだけを未解決として返す。
 *
 * 完全な空応答は、単ページリクエストの場合だけ「空本文の確認」として数える。
 * 複数ページの完全な空応答では本文ページまで白紙扱いする危険があるため数えない。
 * options.countEmpty が false のとき（引用判定による停止など）は、空でも数えない。
 */
function applyOcrBatchTextResult(rawText, metaPages, pageMap, emptyResponseCounts, options: any = {}) {
    const countEmpty = options.countEmpty !== false;
    const pages = Array.isArray(metaPages) ? metaPages : [];
    const text = typeof rawText === 'string' ? rawText : '';
    const normalized = toAbsoluteBatchPageMap(text, pages);
    const usefulPages = [];
    let emptyPages = [];

    if (normalized.ok) {
        emptyPages = findEmptyOcrPages(normalized.pageMap, pages)
            .filter(pageNum => !pageMap.has(pageNum));

        for (const pageNum of pages) {
            const content = normalized.pageMap.get(pageNum);
            if (!hasUsefulOcrPageText(content)) continue;
            pageMap.set(pageNum, content);
            usefulPages.push(pageNum);
        }
    } else if (pages.length === 1 && text.trim().length === 0 && !pageMap.has(pages[0])) {
        emptyPages = [pages[0]];
    }

    if (countEmpty) {
        for (const pageNum of emptyPages) {
            emptyResponseCounts.set(pageNum, (emptyResponseCounts.get(pageNum) || 0) + 1);
        }
    }

    return {
        normalized,
        usefulPages,
        emptyPages,
        unresolvedPages: pages.filter(pageNum => !pageMap.has(pageNum))
    };
}

/**
 * 通常の白紙判定を通らなかったスキャナ汚れ付きページ用の二次判定。
 * Gemini が同じページを複数回空本文として返した場合に限って呼び出す。
 */
async function confirmRepeatedEmptyPdfPages(pdfPath, pageNumbers) {
    if (!Array.isArray(pageNumbers) || pageNumbers.length === 0) return [];
    return await detectBlankPdfPages(pdfPath, pageNumbers, 72, {
        minInkRatio: 0.005,
        minInkPixels: 512
    });
}

/**
 * バッチ要求と、そこから分離した単ページ要求にそれぞれ独立した再試行枠を与える。
 * 親要求が上限へ達した後に追加した子要求も、常に maxAttempts 回まで試せる。
 */
function createIndependentRetryBudget(maxAttempts = 3) {
    const normalizedMaxAttempts = Math.max(1, Math.floor(Number(maxAttempts) || 1));
    const attempts = new Map();
    const extraAttempts = new Map();
    const limit = (requestIndex) => normalizedMaxAttempts + (extraAttempts.get(requestIndex) || 0);

    return {
        begin(requestIndex) {
            const next = (attempts.get(requestIndex) || 0) + 1;
            attempts.set(requestIndex, next);
            return next;
        },
        canRetry(requestIndex) {
            return (attempts.get(requestIndex) || 0) < limit(requestIndex);
        },
        count(requestIndex) {
            return attempts.get(requestIndex) || 0;
        },
        // 確率的にしか通らない失敗（引用判定）だけ、その要求の枠を足す。
        extend(requestIndex, extra = 1) {
            extraAttempts.set(requestIndex, (extraAttempts.get(requestIndex) || 0) + Math.max(0, Math.floor(extra)));
        },
        limit,
        maxAttempts: normalizedMaxAttempts
    };
}

function normalizeErrorDetail(detail) {
    const text = String(detail || '').replace(/\r\n/g, '\n').trim();
    if (!text) return '詳細情報なし';
    const MAX_LEN = 3000;
    if (text.length <= MAX_LEN) return text;
    return `${text.slice(0, MAX_LEN)}\n...(detail truncated)`;
}

function buildOcrErrorPageContent(pageNum, detail, ndlocrOnly = false) {
    const normalizedDetail = normalizeErrorDetail(detail);
    const detailLines = normalizedDetail.split('\n').map(line => `- ${line}`).join('\n');

    if (ndlocrOnly) {
        return `----- Page ${pageNum} -----\n[ERROR: OCR Failed for page ${pageNum}]\n[ERROR DETAIL]\n${detailLines}\n\n`;
    }

    return `### -- Begin Page ${pageNum} --\n\n[ERROR: OCR Failed for page ${pageNum}]\n[ERROR DETAIL]\n${detailLines}\n\n`;
}

function buildBlankOcrPageContent(pageNum, ndlocrOnly = false) {
    if (ndlocrOnly) {
        return '';
    }
    return `### -- Begin Page ${pageNum} --\n\n### -- End --`;
}

function describeWriteError(filePath, error, label = '出力ファイル') {
    if (error?.code === 'EISDIR') {
        return `${label}と同名のフォルダが既に存在します: ${filePath}`;
    }
    if (error?.code === 'ENOENT') {
        return `${label}の保存先フォルダが見つかりません: ${path.dirname(filePath)}`;
    }
    if (error?.code === 'EPERM') {
        return `${label}を作成または更新できませんでした: ${filePath} (EPERM)。保存先フォルダの権限、クラウド同期、同名ファイルのロックをご確認ください。`;
    }
    if (error?.code === 'EACCES') {
        return `${label}へのアクセスが拒否されました: ${filePath} (EACCES)。保存先フォルダの権限をご確認ください。`;
    }
    return `${label}の書き込みに失敗しました: ${filePath} (${error?.message || error})`;
}

function hasExistingOutputFile(filePath, label = '出力ファイル') {
    if (!fs.existsSync(filePath)) {
        return false;
    }

    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
            throw Object.assign(new Error('not a file'), { code: 'EISDIR' });
        }
        return true;
    } catch (e) {
        throw new Error(describeWriteError(filePath, e, label));
    }
}

function ensureWritableOutputPath(filePath, label = '出力ファイル') {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
        throw new Error(`${label}の保存先フォルダが見つかりません: ${dir}`);
    }

    if (hasExistingOutputFile(filePath, label)) {
        try {
            fs.accessSync(filePath, fs.constants.W_OK);
            return;
        } catch (e) {
            throw new Error(describeWriteError(filePath, e, label));
        }
    }

    const probePath = path.join(
        dir,
        `.mimi-ocr-write-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`
    );

    try {
        fs.writeFileSync(probePath, '', { flag: 'wx' });
    } catch (e) {
        throw new Error(describeWriteError(filePath, e, label));
    } finally {
        if (fs.existsSync(probePath)) {
            try {
                fs.unlinkSync(probePath);
            } catch (_e) {
            }
        }
    }
}

function writeTextFileWithContext(filePath, content, label = '出力ファイル') {
    try {
        fs.writeFileSync(filePath, content, 'utf-8');
    } catch (e) {
        throw new Error(describeWriteError(filePath, e, label));
    }
}

function compactMetadataObject(value) {
    if (Array.isArray(value)) {
        return value
            .map(item => compactMetadataObject(item))
            .filter(item => item !== undefined);
    }
    if (value && typeof value === 'object') {
        const result = {};
        for (const [key, childValue] of Object.entries(value)) {
            const compacted = compactMetadataObject(childValue);
            if (compacted === undefined) continue;
            result[key] = compacted;
        }
        return Object.keys(result).length > 0 ? result : undefined;
    }
    if (value === null || value === undefined || value === '') return undefined;
    return value;
}

function normalizeMetadataPath(filePath) {
    if (!filePath) return null;
    return path.basename(filePath);
}

function loadBuildInfo() {
    const buildInfoPath = path.join(__dirname, 'build_info.json');
    try {
        const content = fs.readFileSync(buildInfoPath, 'utf-8');
        const parsed = JSON.parse(content);
        if (parsed && typeof parsed === 'object') {
            return parsed.number || 'dev';
        }
    } catch (_e) {
    }
    return 'dev';
}

function buildOcrSettingsComment(sourcePath, inputType, runtimeOptions: any = {}) {
    const aiProvider = runtimeOptions.aiProvider || 'gemini';
    const providerConfig = getProviderConfig(aiProvider) || {};
    const ndlocrConfig = getToolConfig('ndlocrLite') || {};
    const metadata = compactMetadataObject({
        tool: 'mimi-ocr',
        build: loadBuildInfo(),
        generatedAt: new Date().toISOString(),
        source: normalizeMetadataPath(sourcePath),
        input: inputType,
        settings: {
            target: runtimeOptions.target || 'general',
            targetAuto: runtimeOptions.targetAuto ? true : null,
            contextFile: normalizeMetadataPath(runtimeOptions.contextFilePath),
            ai: {
                provider: aiProvider,
                model: getProviderModel(aiProvider, 'chat') || providerConfig.model,
                modelPriority: aiProvider === 'gemini' ? getGeminiChatModels() : null
            },
            processMode: runtimeOptions.processMode || 'batch',
            batchSize: runtimeOptions.batchSize ?? null,
            pages: {
                start: runtimeOptions.startPage ?? null,
                end: runtimeOptions.endPage ?? null,
                requestedEnd: runtimeOptions.requestedEndPage ?? null,
                total: runtimeOptions.totalPages ?? null
            },
            ndlocr: runtimeOptions.ndlocrMode || (runtimeOptions.ndlocrOnly ? 'only' : (runtimeOptions.useNdlocr ? 'pre' : 'off')),
            ndlocrSettings: (runtimeOptions.useNdlocr || runtimeOptions.ndlocrOnly) ? {
                parallelJobs: ndlocrConfig.parallelJobs,
                pageChunkSize: ndlocrConfig.pageChunkSize,
                imageDpi: ndlocrConfig.imageDpi
            } : null,
            preferPdfText: runtimeOptions.preferPdfText ? true : null,
            aiRefusedPages: Array.isArray(runtimeOptions.aiRefusedPages) && runtimeOptions.aiRefusedPages.length > 0
                ? runtimeOptions.aiRefusedPages
                : null,
            suspectPages: Array.isArray(runtimeOptions.suspectPages) && runtimeOptions.suspectPages.length > 0
                ? runtimeOptions.suspectPages
                : null,
            crossCheck: runtimeOptions.crossCheck || null,
            searchablePdf: runtimeOptions.searchablePdf ? normalizeMetadataPath(runtimeOptions.searchablePdf) : null,
            hasError: runtimeOptions.hasError ? true : null
        },
        usage: runtimeOptions.usage || null
    });

    const json = JSON.stringify(metadata, null, 2).replace(/--/g, '\\u002d\\u002d');
    return `<!-- mimi-ocr-settings\n${json}\n-->`;
}

/**
 * 出力の末尾メタデータに記録した設定を読む。読めなければ null。
 */
function readRecordedSettings(content) {
    const comments = Array.from(String(content || '').matchAll(/<!--\s*mimi-ocr-settings\s*([\s\S]*?)-->/g));
    if (comments.length === 0) return null;
    try {
        return JSON.parse(comments[comments.length - 1][1])?.settings || null;
    } catch (_e) {
        return null;
    }
}

/**
 * 中間結果の末尾メタデータから、作成時の PDF の総ページ数を読む。読めなければ null。
 */
function readRecordedTotalPages(content) {
    const total = Number(readRecordedSettings(content)?.pages?.total);
    return Number.isInteger(total) && total > 0 ? total : null;
}

/**
 * 記録された出力の型（houhi・general）。記録が無ければ null。
 * ndlocr だけの OCR は AI で整形せず、型の判定もしないので、general の記録は判定の結果として扱わない。
 */
function readRecordedTarget(content) {
    const settings = readRecordedSettings(content);
    if (settings?.target === 'houhi') return 'houhi';
    return settings?.target === 'general' && settings.ndlocr !== 'only' ? 'general' : null;
}

/**
 * 出力の型が「自動」の PDF で、ファイル名をどちらの形にするか。
 * OCR のときに決めて記録した型に合わせる。記録が無ければ、読み取った最初の2頁から判定する。
 */
function readNamingTarget(outputPath) {
    const content = fs.readFileSync(outputPath, 'utf-8');
    const recorded = readRecordedTarget(content);
    if (recorded) return recorded;
    // 頁の区切りは、AI の出力が「### -- Begin Page 1 --」、ndlocr だけの出力が「----- Page 1 -----」。
    const firstPages = stripOcrSettingsComments(content)
        .split(/^(?:### -- Begin Page \d+[^\n]*|-{5} Page \d+ -{5})\s*$/m)
        .filter(page => page.trim())
        .slice(0, 2);
    return detectOcrTarget(firstPages.join('\n')).target;
}

function moveStaleErrorFile(errorPath) {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const stalePath = errorPath.replace(/\.md$/i, `.stale-${stamp}.md`);
    fs.renameSync(errorPath, stalePath);
    return stalePath;
}

function appendOcrSettingsComment(content, sourcePath, inputType, runtimeOptions: any = {}) {
    const body = String(content || '').replace(/^\uFEFF/, '').trimEnd();
    return `${body}\n\n${buildOcrSettingsComment(sourcePath, inputType, runtimeOptions)}\n`;
}

function removeFileIfExists(filePath, label = 'ファイル') {
    if (!fs.existsSync(filePath)) {
        return;
    }

    try {
        fs.unlinkSync(filePath);
    } catch (e) {
        console.warn(`[警告] ${label}を削除できませんでした: ${filePath} (${e.message})`);
    }
}

function normalizeNdlocrText(rawText) {
    const lines = rawText.replace(/\r\n/g, '\n').split('\n');
    const merged = [];

    const endsSentence = (text) => /[。．！？!?：:；;」』）)】\]]$/.test(text);
    const startsStructuredLine = (text) => {
        return /^[・●◯■□◆◇※▶▷▼▽▲△◆◇★☆]/.test(text)
            || /^[-*#]/.test(text)
            || /^\d+[\.)．、]/.test(text)
            || /^\([0-9０-９一二三四五六七八九十]+\)/.test(text)
            || /^[ 　]{2,}/.test(text);
    };

    for (const line of lines) {
        const trimmed = line.trim();

        if (trimmed === '') {
            if (merged.length > 0 && merged[merged.length - 1] !== '') {
                merged.push('');
            }
            continue;
        }

        if (merged.length === 0 || merged[merged.length - 1] === '') {
            merged.push(trimmed);
            continue;
        }

        const prev = merged[merged.length - 1];
        if (endsSentence(prev) || startsStructuredLine(trimmed)) {
            merged.push(trimmed);
        } else {
            merged[merged.length - 1] = prev + trimmed;
        }
    }

    return merged.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function getNdlocrParallelJobs() {
    const ndlocrLite = getToolConfig('ndlocrLite');
    const raw = ndlocrLite?.parallelJobs;

    const cpuCount = (() => {
        try {
            const cpus = os.cpus();
            return Array.isArray(cpus) && cpus.length > 0 ? cpus.length : 1;
        } catch (_e) {
            return 1;
        }
    })();
    const autoJobs = Math.max(1, Math.min(4, Math.ceil(cpuCount / 2)));

    if (raw === undefined || raw === null || raw === '' || String(raw).toLowerCase() === 'auto') {
        return autoJobs;
    }

    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed) || parsed < 1) return autoJobs;
    return Math.min(parsed, 16);
}

function parsePositiveIntSetting(raw, defaultValue, maxValue) {
    if (raw === undefined || raw === null || raw === '') return defaultValue;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed) || parsed < 1) return defaultValue;
    return Math.min(parsed, maxValue);
}

function parseNonNegativeIntSetting(raw, defaultValue, maxValue) {
    if (raw === undefined || raw === null || raw === '') return defaultValue;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed) || parsed < 0) return defaultValue;
    return Math.min(parsed, maxValue);
}

function getNdlocrPageChunkSize() {
    const ndlocrLite = getToolConfig('ndlocrLite');
    return parsePositiveIntSetting(ndlocrLite?.pageChunkSize, 8, 200);
}

function getNdlocrWorkerStartDelayMs() {
    const ndlocrLite = getToolConfig('ndlocrLite');
    return parseNonNegativeIntSetting(ndlocrLite?.workerStartDelayMs, 1500, 60000);
}

function getNdlocrImageDpi() {
    const ndlocrLite = getToolConfig('ndlocrLite');
    return parsePositiveIntSetting(ndlocrLite?.imageDpi, 300, 600);
}

function sleep(ms) {
    if (ms <= 0) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, ms));
}

function chunkArray(items, chunkSize) {
    const chunks = [];
    for (let i = 0; i < items.length; i += chunkSize) {
        chunks.push(items.slice(i, i + chunkSize));
    }
    return chunks;
}

function copyFilesFromDir(srcDir, destDir) {
    if (!fs.existsSync(srcDir)) return;
    for (const fileName of fs.readdirSync(srcDir)) {
        const src = path.join(srcDir, fileName);
        const stat = fs.statSync(src);
        if (!stat.isFile()) continue;
        const dst = path.join(destDir, fileName);
        fs.copyFileSync(src, dst);
    }
}

function removeDirIfExists(dirPath) {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    fs.rmSync(dirPath, { recursive: true, force: true });
}

async function runNdlocrJobQueue(jobs, maxConcurrent, workerStartDelayMs, finalOutDir, prepareJobFn = null) {
    let nextIndex = 0;
    const workerCount = Math.min(maxConcurrent, jobs.length);

    async function worker(slotIndex) {
        if (slotIndex > 0 && workerStartDelayMs > 0) {
            await sleep(slotIndex * workerStartDelayMs);
        }

        while (true) {
            const jobIndex = nextIndex;
            nextIndex++;
            if (jobIndex >= jobs.length) return;

            const job = jobs[jobIndex];
            console.log(`[ndlocr] チャンク ${jobIndex + 1}/${jobs.length} 開始 (ワーカー ${slotIndex + 1}/${workerCount}, ${job.pageCount}ページ)`);
            try {
                if (typeof prepareJobFn === 'function') {
                    await prepareJobFn(job, jobIndex, slotIndex, workerCount);
                }
                await runNdlocr(job.srcDir, job.outDir, true);
                copyFilesFromDir(job.outDir, finalOutDir);
                console.log(`[ndlocr] チャンク ${jobIndex + 1}/${jobs.length} 完了`);
            } finally {
                removeDirIfExists(job.srcDir);
                removeDirIfExists(job.outDir);
            }
        }
    }

    await Promise.all(Array.from({ length: workerCount }, (_v, idx) => worker(idx)));
}

function getRawTextFormattingPrompt(contextInstruction = "") {
    return `
# ROLE
High-precision document formatting engine converting raw OCR text to clean Markdown.

${contextInstruction}
${getTodayDateInstruction()}
# INPUT
Raw text extracted by an OCR engine, separated by page markers. The content may contain some OCR errors or formatting artifacts.

# OUTPUT RULES
1. **Markdown Only**: No conversational text.
2. **Formatting**: Reconstruct the original document's structure into clean Markdown paragraphs. Merge lines that are part of the same logical sentence.
3. **Headings**: Identify probable headings and format them with Markdown (#, ##, etc.).
4. **Errors**: Correct obvious OCR text recognition errors using surrounding context if possible.
5. **Numbers**: Convert ALL full-width numbers to half-width (e.g., "１" -> "1").
6. **Page Markers**:
   - Retain the exact same \`### -- Begin Page N --\` and \`### -- End --\` markers around each page's content in your output.
7. **No Skipping**: Format the entire input text completely from the beginning to the end.
`;
}

function createRawTextRequest(batchPages, pageTextMap, contextInstruction = "") {
    let combinedText = "";
    for (let j = 0; j < batchPages.length; j++) {
        const pNum = batchPages[j];
        const sourceText = pageTextMap.get(pNum) || "[未検出]";
        combinedText += `\n### -- Begin Page ${j + 1} --\n${sourceText}\n### -- End --\n`;
    }

    const prompt = getRawTextFormattingPrompt(contextInstruction);
    return {
        contents: [
            {
                role: "user",
                parts: [
                    { text: prompt },
                    { text: "--- RAW OCR TEXT START ---\n" + combinedText + "\n--- RAW OCR TEXT END ---" }
                ]
            }
        ]
    };
}

async function extractEmbeddedTextFromPdfPages(pdfPath, pageNumbers) {
    const result = new Map();
    if (!pageNumbers || pageNumbers.length === 0) {
        return result;
    }

    const pdfjsLib = await loadPdfjsLib();
    const loadingTask = pdfjsLib.getDocument(buildDocumentParameters(pdfPath));

    let srcPdf = null;
    try {
        srcPdf = await loadingTask.promise;
        for (const pageNum of pageNumbers) {
            const page = await srcPdf.getPage(pageNum);
            const textContent = await page.getTextContent();
            const lines = textContent.items
                .map(item => (item && typeof item.str === 'string') ? item.str.trim() : '')
                .filter(Boolean);

            const joined = lines.join('\n').trim();
            if (joined.replace(/[\s\u3000]/g, '').length > 0) {
                result.set(pageNum, joined);
            }

            if (typeof page.cleanup === 'function') {
                page.cleanup();
            }
        }
    } finally {
        await cleanupPdfResources(srcPdf, loadingTask);
    }

    return result;
}

function normalizeTextForSimilarity(text) {
    return stripOcrPageMarkers(String(text || ''))
        .replace(/<!--\s*mimi-ocr-fallback:[\s\S]*?-->/g, '')
        .normalize('NFKC')
        .replace(/[\s\p{P}\p{S}]/gu, '');
}

function compareTextSimilarity(left, right) {
    const a = normalizeTextForSimilarity(left);
    const b = normalizeTextForSimilarity(right);
    const maxLength = Math.max(a.length, b.length);
    const lengthRatio = maxLength > 0 ? Math.min(a.length, b.length) / maxLength : 0;
    const toBigrams = (value) => {
        const grams = new Set();
        for (let i = 0; i < value.length - 1; i++) grams.add(value.slice(i, i + 2));
        return grams;
    };
    const aBigrams = toBigrams(a);
    const bBigrams = toBigrams(b);
    const union = new Set([...aBigrams, ...bBigrams]);
    let common = 0;
    for (const gram of aBigrams) {
        if (bBigrams.has(gram)) common++;
    }
    const bigramJaccard = union.size > 0 ? common / union.size : 0;
    return { leftLength: a.length, rightLength: b.length, lengthRatio, bigramJaccard };
}

function buildEmbeddedTextFallbackPageContent(pageNum, embeddedText, validation) {
    const jaccard = Number(validation?.bigramJaccard || 0).toFixed(3);
    const lengthRatio = Number(validation?.lengthRatio || 0).toFixed(3);
    return [
        `### -- Begin Page ${pageNum} --`,
        '',
        `<!-- mimi-ocr-fallback: embedded-pdf-text; neighborJaccard=${jaccard}; neighborLengthRatio=${lengthRatio} -->`,
        '',
        String(embeddedText || '').trim(),
        '',
        '### -- End --'
    ].join('\n');
}

async function recoverPagesFromTrustedEmbeddedText(pdfPath, pageNumbers, pageMap, totalPages) {
    const unresolvedPages: number[] = Array.from(new Set<number>(
        (pageNumbers || []).map(pageNum => Number(pageNum))
    ))
        .filter(pageNum => Number.isInteger(pageNum) && pageNum >= 1 && pageNum <= totalPages);
    if (unresolvedPages.length === 0) return [];

    // Fix the trust anchors before adding fallbacks so one recovered page cannot
    // validate the next unresolved page and cascade through a damaged range.
    const trustedNeighborPages = new Set(
        Array.from(pageMap.entries())
            .filter(([, content]) => !String(content || '').includes('mimi-ocr-fallback:'))
            .map(([pageNum]) => Number(pageNum))
    );

    const pagesToRead = new Set<number>(unresolvedPages);
    for (const pageNum of unresolvedPages) {
        if (pageNum > 1) pagesToRead.add(pageNum - 1);
        if (pageNum < totalPages) pagesToRead.add(pageNum + 1);
    }
    const embeddedText = await extractEmbeddedTextFromPdfPages(pdfPath, Array.from(pagesToRead));
    const recovered = [];

    for (const pageNum of unresolvedPages) {
        const candidate = embeddedText.get(pageNum);
        if (normalizeTextForSimilarity(candidate).length < 80) continue;

        const neighborMetrics = [];
        for (const neighborPage of [pageNum - 1, pageNum + 1]) {
            if (!trustedNeighborPages.has(neighborPage) || !embeddedText.has(neighborPage)) continue;
            neighborMetrics.push(compareTextSimilarity(
                embeddedText.get(neighborPage),
                pageMap.get(neighborPage)
            ));
        }
        if (neighborMetrics.length === 0) continue;
        if (neighborMetrics.some(metric => metric.bigramJaccard < 0.75 || metric.lengthRatio < 0.75)) continue;

        const validation = {
            bigramJaccard: neighborMetrics.reduce((sum, metric) => sum + metric.bigramJaccard, 0) / neighborMetrics.length,
            lengthRatio: neighborMetrics.reduce((sum, metric) => sum + metric.lengthRatio, 0) / neighborMetrics.length,
            neighborCount: neighborMetrics.length
        };
        pageMap.set(pageNum, buildEmbeddedTextFallbackPageContent(pageNum, candidate, validation));
        recovered.push({ pageNum, ...validation });
    }
    return recovered;
}

async function getPdfPageCount(pdfPath) {
    const pdfjsLib = await loadPdfjsLib();
    const loadingTask = pdfjsLib.getDocument(buildDocumentParameters(pdfPath));

    let srcPdf = null;
    try {
        srcPdf = await loadingTask.promise;
        return srcPdf.numPages;
    } finally {
        try {
            if (srcPdf && typeof srcPdf.cleanup === 'function') {
                srcPdf.cleanup();
            }
        } catch (_e) {
        }
        try {
            if (srcPdf && typeof srcPdf.destroy === 'function') {
                await srcPdf.destroy();
            }
        } catch (_e) {
        }
        try {
            if (loadingTask && typeof loadingTask.destroy === 'function') {
                await loadingTask.destroy();
            }
        } catch (_e) {
        }
    }
}

async function pdfToText(pdfPath, batchSize = 5, startPage = 1, endPage = null, contextInstruction = "", aiProvider = "gemini", processMode = "batch", useNdlocr = false, ndlocrOnly = false, preferPdfText = false, metadataOptions = {}, ocrOptions: any = {}) {
    if (ndlocrOnly) {
        useNdlocr = true;
    }
    // hint: ndlocr-lite を回し、その読みを頁画像に添える（画像が正）。pre: ndlocr の文字だけを AI に整形させる。
    const ndlocrHint = Boolean(ocrOptions?.ndlocrHint) && !ndlocrOnly;
    if (ndlocrHint) {
        useNdlocr = true;
    }
    const ndlocrModeLabel = !useNdlocr ? 'off' : (ndlocrOnly ? 'only' : (ndlocrHint ? 'hint' : 'pre'));
    // 実行中に分かったことを末尾の metadata に残すための入れ物。
    const runInfo: any = { suspectPages: [], crossCheck: null, usage: null, searchablePdf: null };
    const usageMeter = new UsageMeter();
    const defaultChatModel = getProviderModel(aiProvider, 'chat');
    const buildRuntimeMetadata = (hasError) => ({
        ...metadataOptions,
        aiProvider,
        processMode,
        batchSize,
        startPage,
        endPage: actualEndPage,
        requestedEndPage: endPage,
        totalPages,
        useNdlocr,
        ndlocrOnly,
        ndlocrMode: ndlocrModeLabel,
        preferPdfText,
        aiRefusedPages: listAiRefusedFallbackPages(pageMap),
        suspectPages: runInfo.suspectPages,
        crossCheck: runInfo.crossCheck,
        searchablePdf: runInfo.searchablePdf,
        usage: usageMeter.summary(),
        hasError
    });

    // 出力ファイルが既に存在する場合はスキップ
    const normalPath = pdfPath.replace(/\.pdf$/i, "_paged.md");
    if (hasExistingOutputFile(normalPath, 'OCR結果ファイル')) {
        console.log(`[スキップ] 出力ファイルが既に存在します: ${normalPath}`);
        return normalPath;
    }
    const errorPath = pdfPath.replace(/\.pdf$/i, "_ERROR_paged.md");
    ensureWritableOutputPath(normalPath, 'OCR結果ファイル');
    ensureWritableOutputPath(errorPath, 'OCR中間結果ファイル');

    const ndlocrModeText = { off: 'Off', only: 'Only', hint: 'Hint（画像＋参考）', pre: 'Pre-OCR（文字だけ）' }[ndlocrModeLabel];
    console.log(`[情報] AI: ${ndlocrOnly ? '使用しない' : getAiModelLabel(aiProvider)} / モード: ${processMode === 'sync' ? '同期' : 'バッチ'} / ndlocr: ${ndlocrModeText} / PDFテキスト優先: ${preferPdfText ? 'On' : 'Off'}`);
    const geminiModelPriority = !ndlocrOnly && aiProvider === 'gemini'
        ? getGeminiChatModels()
        : [];
    if (geminiModelPriority.length > 1) {
        console.log(`[情報] Geminiモデル優先順: ${geminiModelPriority.join(' -> ')}`);
    }
    const geminiSafetyModelPriority = geminiModelPriority.length > 0
        ? buildGeminiSafetyModelPriority(geminiModelPriority)
        : [];
    const primaryGeminiRequestMeta = geminiModelPriority.length > 0
        ? { modelIndex: 0, modelId: geminiModelPriority[0] }
        : {};
    const totalPages = await getPdfPageCount(pdfPath);
    let srcDoc = null;
    let pdfBuffer = null;
    let pdfLibLoadFailed = false;
    
    // ページ範囲は PDF の総ページ数に合わせる。範囲が PDF の外なら、空の結果を成功として書かずに止める。
    if (!Number.isInteger(startPage) || startPage < 1) {
        throw new Error(`開始ページの指定が正しくありません: ${startPage}`);
    }
    if (endPage !== null && endPage !== undefined && (!Number.isInteger(endPage) || endPage < startPage)) {
        throw new Error(`終了ページの指定が正しくありません: ${endPage}（開始ページ ${startPage}）`);
    }
    if (startPage > totalPages) {
        throw new Error(`開始ページ ${startPage} が総ページ数 ${totalPages} を超えています: ${path.basename(pdfPath)}`);
    }
    if (endPage && endPage > totalPages) {
        console.log(`[情報] 終了ページ ${endPage} は総ページ数を超えているので、${totalPages} ページまで処理します。`);
    }
    const actualEndPage = Math.min(endPage || totalPages, totalPages);
    console.log(`[情報] 処理開始: ${pdfPath} (${totalPages} ページ中 ${startPage} から ${actualEndPage} ページまで)`);

    // normalPath は関数冒頭で定義済み

    let pageMap = new Map();
    const pageErrorMap = new Map();
    const setPageError = (pageNum, detail) => {
        if (!Number.isFinite(pageNum)) return;
        const next = normalizeErrorDetail(detail);
        const prev = pageErrorMap.get(pageNum);
        if (prev === next) return;
        pageErrorMap.set(pageNum, next);
    };
    const setPageErrorForPages = (pages, detail) => {
        if (!Array.isArray(pages)) return;
        for (const p of pages) {
            setPageError(p, detail);
        }
    };
    const clearPageErrorsForPages = (pages) => {
        if (!Array.isArray(pages)) return;
        for (const p of pages) {
            pageErrorMap.delete(p);
        }
    };
    let resumedFromErrorFile = false;
    let resumedTarget = null;
    if (!ndlocrOnly && fs.existsSync(errorPath)) {
        const existingContent = fs.readFileSync(errorPath, 'utf-8');
        // 中間結果の作成後にページを抜き差しした PDF で再開すると、以降のページが一枚ずつずれる。
        const recordedTotalPages = readRecordedTotalPages(existingContent);
        if (recordedTotalPages && recordedTotalPages !== totalPages) {
            let stalePath;
            try {
                stalePath = moveStaleErrorFile(errorPath);
            } catch (e) {
                throw new Error(
                    `PDFのページ数が中間結果の作成時 (${recordedTotalPages} ページ) と違う (${totalPages} ページ) ため再開できません。` +
                    `中間結果ファイルを退避できませんでした: ${errorPath} (${e.message})。このファイルを削除してから再実行してください。`
                );
            }
            console.warn(
                `[警告] PDFのページ数が中間結果の作成時 (${recordedTotalPages} ページ) と違う (${totalPages} ページ) ため、` +
                `再開せず最初からOCRします。中間結果は ${path.basename(stalePath)} に残しました。`
            );
        } else {
            pageMap = extractPagesFromMarkdown(existingContent);
            if (pageMap.size > 0) {
                resumedFromErrorFile = true;
                resumedTarget = readRecordedTarget(existingContent);
                console.log(`[情報] ${errorPath} から再開します (${pageMap.size} ページ完了済み)`);
            }
        }
    }

    let pageIndices = [];
    for (let i = startPage; i <= actualEndPage; i++) {
        if (!pageMap.has(i)) {
            pageIndices.push(i);
        }
    }

    if (pageIndices.length === 0) {
        console.log(`[情報] すべての対象ページは既に完了しています。`);
        return fs.existsSync(errorPath) ? errorPath : normalPath;
    }

    try {
        console.log(`[空白検出] OCR前に ${pageIndices.length} ページを確認中...`);
        const blankPages = await detectBlankPdfPages(pdfPath, pageIndices);
        const blankPageSet = new Set(blankPages);
        for (const pageNum of blankPages) {
            pageMap.set(pageNum, buildBlankOcrPageContent(pageNum, ndlocrOnly));
            pageErrorMap.delete(pageNum);
        }
        pageIndices = pageIndices.filter(pageNum => !blankPageSet.has(pageNum));
        if (blankPages.length > 0) {
            console.log(`[空白検出] ${blankPages.length} ページをOCR対象から除外しました: ${blankPages.join(', ')}`);
        } else {
            console.log(`[空白検出] 白紙ページはありませんでした。`);
        }
    } catch (e) {
        // 白紙判定自体の失敗でOCR全体を止めず、安全側として全ページをOCRへ回す。
        console.warn(`[空白検出] 判定に失敗したため全ページをOCR処理します: ${e.message}`);
    }

    // A resume file already contains AI-confirmed neighboring pages. If those
    // pages prove that the PDF text layer is faithful, fill isolated failures
    // locally before paying for and repeating the same provider request.
    if (resumedFromErrorFile && pageIndices.length > 0) {
        try {
            const recovered = await recoverPagesFromTrustedEmbeddedText(
                pdfPath,
                pageIndices,
                pageMap,
                totalPages
            );
            if (recovered.length > 0) {
                const recoveredPages = new Set(recovered.map(item => item.pageNum));
                pageIndices = pageIndices.filter(pageNum => !recoveredPages.has(pageNum));
                for (const item of recovered) {
                    pageErrorMap.delete(item.pageNum);
                    console.warn(
                        `[PDFテキスト救済] 再開ページ ${item.pageNum} をAPI再送前にローカル復旧しました ` +
                        `(近接${item.neighborCount}頁、Jaccard=${item.bigramJaccard.toFixed(3)}、長さ比=${item.lengthRatio.toFixed(3)})。`
                    );
                }
            }
        } catch (e) {
            console.warn(`[PDFテキスト救済] 再開時の事前判定に失敗したため通常OCRへ進みます: ${e.message}`);
        }
    }

    let embeddedTextMap = new Map();
    if (preferPdfText && pageIndices.length > 0) {
        try {
            console.log(`[PDFテキスト] 埋め込みテキストを確認中...`);
            embeddedTextMap = await extractEmbeddedTextFromPdfPages(pdfPath, pageIndices);
            console.log(`[PDFテキスト] ${embeddedTextMap.size}/${pageIndices.length} ページで埋め込みテキストを検出`);
        } catch (e) {
            console.warn(`[PDFテキスト] 抽出に失敗したためOCR処理へフォールバックします: ${e.message}`);
            embeddedTextMap = new Map();
        }
    }

    const ndlocrTargetPages = pageIndices.filter(pNum => !embeddedTextMap.has(pNum));

    let ndlocrOutDir = null;
    let tmpDir = null;
    const cleanupNdlocrTempDir = () => {
        if (!tmpDir || !fs.existsSync(tmpDir)) return;
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (e) {
            console.warn(`[警告] 一時ディレクトリの削除に失敗しました: ${e.message}`);
            return;
        }
        tmpDir = null;
    };
    let ndlocrRunCount = 0;
    // ndlocr-lite を指定ページだけ実行し、結果を ndlocrOutDir/page_NNNN.txt に置く。
    // 前処理と、AI に拒否されたページの後始末の両方から呼ぶ。失敗時は例外を投げる。
    const runNdlocrForPages = async (targetPages) => {
        if (!tmpDir) {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndlocr_'));
            ndlocrOutDir = path.join(tmpDir, 'output');
            fs.mkdirSync(ndlocrOutDir);
        }
        ndlocrRunCount += 1;

        const parallelJobs = getNdlocrParallelJobs();
        const pageChunkSize = getNdlocrPageChunkSize();
        const workerStartDelayMs = getNdlocrWorkerStartDelayMs();
        const ndlocrImageDpi = getNdlocrImageDpi();
        const workersRoot = path.join(tmpDir, `workers${ndlocrRunCount}`);
        fs.mkdirSync(workersRoot, { recursive: true });

        const sortedTargetPages = [...targetPages].sort((a, b) => a - b);
        const pageChunks = chunkArray(sortedTargetPages, pageChunkSize);
        const jobs = [];
        for (let i = 0; i < pageChunks.length; i++) {
            const pages = pageChunks[i];
            const jobRoot = path.join(workersRoot, `job${String(i + 1).padStart(4, '0')}`);
            const srcDir = path.join(jobRoot, 'images');
            const outDir = path.join(jobRoot, 'output');
            fs.mkdirSync(srcDir, { recursive: true });
            fs.mkdirSync(outDir, { recursive: true });
            jobs.push({ srcDir, outDir, pageCount: pages.length, pages });
        }

        if (jobs.length === 0) {
            throw new Error('ndlocr の処理チャンクを作成できませんでした');
        }
        
        console.log(`[ndlocr] 対象 ${sortedTargetPages.length} ページを処理します。`);
        console.log(`[ndlocr] 並列ワーカー数: ${parallelJobs}`);
        const workerCount = Math.min(parallelJobs, jobs.length);
        console.log(`[ndlocr] チャンクサイズ: ${pageChunkSize}ページ / チャンク数: ${jobs.length} / 起動間隔: ${workerStartDelayMs}ms / 画像DPI: ${ndlocrImageDpi}`);

        const targetSet = new Set(sortedTargetPages);
        const seenPages = new Set();
        const scanProgress = () => {
            if (!fs.existsSync(ndlocrOutDir)) return;
            for (const fileName of fs.readdirSync(ndlocrOutDir)) {
                const match = fileName.match(/^page_(\d+)\.txt$/i);
                if (!match) continue;
                const pageNum = parseInt(match[1], 10);
                if (!targetSet.has(pageNum) || seenPages.has(pageNum)) continue;
                seenPages.add(pageNum);
                console.log(`[ndlocr] 完了: ページ ${pageNum} (${seenPages.size}/${sortedTargetPages.length})`);
            }
        };

        const timer = setInterval(scanProgress, 1000);
        let renderChain = Promise.resolve();
        const renderWithLock = async (taskFn) => {
            const run = () => taskFn();
            const next = renderChain.then(run, run);
            renderChain = next.catch(() => { });
            return next;
        };
        const prepareJob = async (job) => {
            await renderWithLock(async () => {
                const firstPage = job.pages[0];
                const lastPage = job.pages[job.pages.length - 1];
                const pageLabel = firstPage === lastPage ? `${firstPage}` : `${firstPage}-${lastPage}`;
                console.log(`[ndlocr] 画像化中: ページ ${pageLabel}`);
                await extractPdfPagesToImages(pdfPath, job.srcDir, ndlocrImageDpi, job.pages);
            });
        };

        try {
            await runNdlocrJobQueue(jobs, workerCount, workerStartDelayMs, ndlocrOutDir, prepareJob);
        } finally {
            clearInterval(timer);
            scanProgress();
        }

        console.log(`[ndlocr] ndlocr-lite の処理が完了しました。`);
    };

    const readNdlocrPageText = (pageNum) => {
        if (!ndlocrOutDir) return null;
        const txtPath = path.join(ndlocrOutDir, `page_${String(pageNum).padStart(4, '0')}.txt`);
        return fs.existsSync(txtPath) ? fs.readFileSync(txtPath, 'utf8') : null;
    };

    if (useNdlocr && ndlocrTargetPages.length > 0) {
        try {
            await runNdlocrForPages(ndlocrTargetPages);
        } catch (err) {
            console.error(`[ndlocr エラー] ${err.message}`);
            cleanupNdlocrTempDir();
            throw new Error(`ndlocr-lite の実行に失敗しました。OCRモードの暗黙フォールバックは行いません: ${err.message}`);
        }
    } else if (useNdlocr && ndlocrTargetPages.length === 0) {
        console.log(`[ndlocr] すべての対象ページで埋め込みテキストを検出したため、ndlocr実行をスキップします。`);
    }

    if (ndlocrOnly) {
        console.log(`[ndlocr-only] AI後処理なしでテキストを組み立てます。`);
        for (const pNum of pageIndices) {
            let sourceText = null;
            if (embeddedTextMap.has(pNum)) {
                sourceText = embeddedTextMap.get(pNum);
            } else if (ndlocrOutDir) {
                const fileName = `page_${String(pNum).padStart(4, '0')}.txt`;
                const txtPath = path.join(ndlocrOutDir, fileName);
                if (fs.existsSync(txtPath)) {
                    sourceText = fs.readFileSync(txtPath, 'utf8');
                }
            }

            if (sourceText !== null) {
                const pageContent = normalizeNdlocrText(sourceText);
                pageMap.set(pNum, pageContent);
                pageErrorMap.delete(pNum);
            } else {
                setPageError(pNum, 'ndlocr または埋め込みテキストからページ内容を取得できませんでした。');
            }
        }
    } else {
        const pageTextMap = new Map();
        for (const pNum of pageIndices) {
            if (embeddedTextMap.has(pNum)) {
                pageTextMap.set(pNum, embeddedTextMap.get(pNum));
            } else if (useNdlocr && ndlocrOutDir) {
                const fileName = `page_${String(pNum).padStart(4, '0')}.txt`;
                const txtPath = path.join(ndlocrOutDir, fileName);
                if (fs.existsSync(txtPath)) {
                    pageTextMap.set(pNum, fs.readFileSync(txtPath, 'utf8'));
                }
            }
        }

        // 裁判書面かを決めるための、最初の2頁の文字（ndlocr・埋め込みテキスト）。
        const readTargetSampleText = async () => {
            const samplePages = pageIndices.slice(0, 2);
            let sampleText = samplePages.map(pNum => pageTextMap.get(pNum) || '').join('\n');
            if (!sampleText.trim()) {
                try {
                    const embedded = await extractEmbeddedTextFromPdfPages(pdfPath, samplePages);
                    sampleText = Array.from(embedded.values()).join('\n');
                } catch (_e) {
                }
            }
            if (!sampleText.trim()) {
                try {
                    await runNdlocrForPages([samplePages[0]]);
                    sampleText = readNdlocrPageText(samplePages[0]) || '';
                } catch (e) {
                    console.warn(`[出力の型] 判定用に ndlocr-lite を動かせませんでした: ${e.message}`);
                }
            }
            return sampleText;
        };

        // 出力の型が「自動」なら、最初の頁の文字から裁判書面かを決める。
        // 中断の続きなら、残った頁で判定し直さず、前に決めた型を引き継ぐ（1つの文書の中で型と名前が変わらないように）。
        if (ocrOptions?.targetAuto) {
            const decision = resumedTarget
                ? { target: resumedTarget, resumed: true }
                : detectOcrTarget(await readTargetSampleText());
            contextInstruction = decision.target === 'houhi' ? ocrOptions.targetAuto.houhi : ocrOptions.targetAuto.general;
            metadataOptions = {
                ...metadataOptions,
                target: decision.target,
                targetAuto: true,
                contextFilePath: decision.target === 'houhi' ? ocrOptions.targetAuto.houhiContextFile : null
            };
            console.log(
                `[出力の型] 自動: ${decision.target === 'houhi' ? 'houhi（裁判書面）' : 'general（一般文書）'}` +
                (decision.resumed ? '（中断前の判定を引き継ぎ）'
                    : decision.insufficient ? '（最初の頁に文字が少ないため一般文書）'
                        : `（点数 ${decision.score}: ${decision.reasons.join('、') || '手がかりなし'}）`)
            );
        }

        // hint 方式で頁画像に添える ndlocr の読み（埋め込みテキストの頁は従来どおり文字で送る）。
        const referenceTextMap = ndlocrHint
            ? new Map(Array.from(pageTextMap.entries()).filter(([pNum]) => !embeddedTextMap.has(pNum)))
            : null;
        const referenceFor = (pages) => {
            if (!referenceTextMap) return null;
            const subset = new Map();
            for (const pNum of pages) {
                if (referenceTextMap.has(pNum)) subset.set(pNum, referenceTextMap.get(pNum));
            }
            return subset.size > 0 ? subset : null;
        };

        {
            const estimate = estimateOcrCost(defaultChatModel, pageIndices.length, preferPdfText ? 1 : batchSize);
            console.log(
                `[費用] 目安: ${estimate.pages} 頁で ${formatUsd(estimate.estimatedUsd)}` +
                `（${defaultChatModel}、入力 約${estimate.inputTokens.toLocaleString()} / 出力 約${estimate.outputTokens.toLocaleString()} トークン。再試行があれば増える）`
            );
        }

        // 1. Prepare all requests
        const requests = [];
        const batchMetadata = [];
        const effectiveBatchSize = preferPdfText ? 1 : batchSize;

        for (let i = 0; i < pageIndices.length; i += effectiveBatchSize) {
            const batch = pageIndices.slice(i, i + effectiveBatchSize);

            const hasTextForAllPages = ndlocrHint
                ? batch.every(pNum => embeddedTextMap.has(pNum))
                : batch.every(pNum => pageTextMap.has(pNum));

            if (hasTextForAllPages) {
                requests.push(createRawTextRequest(batch, pageTextMap, contextInstruction));
                batchMetadata.push({ startPage: batch[0], numPages: batch.length, pages: batch, ...primaryGeminiRequestMeta });
                continue;
            }

            if (useNdlocr && !ndlocrHint) {
                const fallbackTextMap = new Map();
                for (const pNum of batch) {
                    fallbackTextMap.set(pNum, pageTextMap.get(pNum) || "[未検出]");
                }
                requests.push(createRawTextRequest(batch, fallbackTextMap, contextInstruction));
                batchMetadata.push({ startPage: batch[0], numPages: batch.length, pages: batch, ...primaryGeminiRequestMeta });
                continue;
            }

            if (aiProvider === 'gemini' && processMode === 'sync') {
                console.log(`[同期] Gemini PDF直読み回避: ページ ${batch.join(',')} を画像化してOCRします${ndlocrHint ? '（ndlocr の読みを参考に添付）' : ''}`);
                requests.push(await createImageOcrRequestFromPdfPages(pdfPath, batch, contextInstruction, referenceFor(batch)));
            } else {
                if (!srcDoc && !pdfLibLoadFailed) {
                    try {
                        pdfBuffer = await fsPromises.readFile(pdfPath);
                        srcDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
                    } catch (e) {
                        pdfBuffer = null;
                        pdfLibLoadFailed = true;
                        console.warn(`[警告] PDFの部分切り出しに失敗したため、ページ画像化でOCRします: ${e.message}`);
                    }
                }

                if (!srcDoc) {
                    console.log(`[情報] ページ ${batch.join(',')} を画像化してOCRします`);
                    requests.push(await createImageOcrRequestFromPdfPages(pdfPath, batch, contextInstruction, referenceFor(batch)));
                    batchMetadata.push({ startPage: batch[0], numPages: batch.length, pages: batch, ...primaryGeminiRequestMeta });
                    continue;
                }

                const newDoc = await PDFDocument.create();
                for (const pNum of batch) {
                    const [copiedPage] = await newDoc.copyPages(srcDoc, [pNum - 1]);
                    newDoc.addPage(copiedPage);
                }

                const batchPdfBytes = await newDoc.save();
                requests.push(createOcrRequest(
                    Buffer.from(batchPdfBytes),
                    batch.length,
                    contextInstruction,
                    buildNdlocrReferenceParts(batch, referenceFor(batch))
                ));
            }
            
            batchMetadata.push({ startPage: batch[0], numPages: batch.length, pages: batch, ...primaryGeminiRequestMeta });
        }

        // PDFDocument は元PDF全体を保持するため、API送信前に参照を解放する。
        // 特に大容量PDFでは、リクエスト本文との同時保持を避ける必要がある。
        srcDoc = null;
        pdfBuffer = null;

        // 2. Run Batch(es) with Retry Logic
        // 全ページが白紙ならリクエストは0件。APIキー確認を含むprovider初期化も行わない。
        const batchProcessor = aiProvider === 'gemini' && requests.length > 0
            ? new GeminiBatchProcessor()
            : null;
        let pendingIndices = requests.map((_, i) => i);
        const MAX_RETRIES = 3;
        const MIN_EMPTY_CONFIRMATIONS = 2;
        // 引用判定は同じページでも数回に一度は通るので、単ページ要求に限り枠を足す。
        const MAX_RECITATION_RETRIES = 5;
        const retryBudget = createIndependentRetryBudget(MAX_RETRIES);
        const emptyResponseCounts = new Map();
        const recitationRetryCounts = new Map();
        const splitBatchIndices = new Set();
        // 表を書き起こさず説明だけを返したページの再試行管理。
        // 直前の本文は捨てずに保持し、再試行が実らなければ元の本文へ戻す。
        const MAX_TABLE_RETRIES = 2;
        const droppedTableAttempts = new Map();
        const droppedTableFallback = new Map();
        // 暴走・断り書き・字数の外れの頁も同じ形で1頁ずつ読み直し、実らなければ元の本文へ戻す。
        const MAX_SUSPECT_RETRIES = 1;
        const suspectAttempts = new Map();
        const suspectFallback = new Map();
        // 出力の上限で切れた頁も同じ形で読み直し、何度読んでも切れるなら、切れた本文を採用して要確認に残す。
        const MAX_CUT_RETRIES = 2;
        const cutAttempts = new Map();
        const cutFallback = new Map();
        // すべてのモデルに拒否されたページ。ループの後で ndlocr-lite の結果を採用する。
        const aiRefusedPages = new Set<number>();

        const progressState = {
            completed: 0,
            total: requests.length,
            startTime: Date.now()
        };

        // ページマップの中間結果をディスクに保存するヘルパー
        const saveIntermediateResults = () => {
            if (pageMap.size === 0 && pageErrorMap.size === 0) return;
            let tmpMarkdown = "";
            for (let i = startPage; i <= actualEndPage; i++) {
                if (pageMap.has(i)) {
                    tmpMarkdown += pageMap.get(i) + "\n\n";
                } else {
                    tmpMarkdown += buildOcrErrorPageContent(i, pageErrorMap.get(i));
                }
            }
            const contentWithMetadata = appendOcrSettingsComment(tmpMarkdown, pdfPath, 'pdf', buildRuntimeMetadata(true));
            writeTextFileWithContext(errorPath, contentWithMetadata, 'OCR中間結果ファイル');
            console.log(`[情報] 中間結果を ${errorPath} に保存しました (${pageMap.size} ページ完了)`);
        };

        const enqueueSinglePageRetries = async (originalIndex, meta, unresolvedPages, nextPendingIndices) => {
            const canCrossFromBatchToSync = (
                processMode === 'batch' &&
                meta.pages.length === 1 &&
                !meta.forceSync
            );
            if (
                aiProvider !== 'gemini' ||
                (meta.pages.length <= 1 && !canCrossFromBatchToSync) ||
                unresolvedPages.length === 0 ||
                splitBatchIndices.has(originalIndex)
            ) {
                return false;
            }

            const recoveryLabel = canCrossFromBatchToSync
                ? '同期inline用の単ページ要求へ切替えます'
                : '独立した単ページ要求へ分割します';
            console.warn(`[再試行] バッチ ${originalIndex} の未解決ページ ${unresolvedPages.join(', ')} を${recoveryLabel}。`);
            try {
                const splitRequests = [];
                for (const pageNum of unresolvedPages) {
                    splitRequests.push({
                        pageNum,
                        request: await createImageOcrRequestFromPdfPages(pdfPath, [pageNum], contextInstruction, referenceFor([pageNum]))
                    });
                }
                for (const item of splitRequests) {
                    const newIndex = requests.length;
                    requests.push(item.request);
                    batchMetadata.push({
                        startPage: item.pageNum,
                        numPages: 1,
                        pages: [item.pageNum],
                        forceSync: processMode === 'batch',
                        modelIndex: Number(meta.modelIndex || 0),
                        modelId: meta.modelId || geminiModelPriority[Number(meta.modelIndex || 0)]
                    });
                    nextPendingIndices.push(newIndex);
                }
                splitBatchIndices.add(originalIndex);
                progressState.total = requests.length;
            } catch (e) {
                const detail = `単ページ再試行用の画像化に失敗: ${e.message}`;
                setPageErrorForPages(unresolvedPages, detail);
                console.warn(`[再試行] ${detail}。`);

                // 一部ページを既に確定した親バッチは再送しない。
                // 全ページ未解決で親側の枠が残る場合だけ、親要求を再試行する。
                const hasResolvedPage = meta.pages.some(pageNum => pageMap.has(pageNum));
                if (!hasResolvedPage && retryBudget.canRetry(originalIndex)) {
                    nextPendingIndices.push(originalIndex);
                }
            }
            return true;
        };

        const grantRecitationRetry = (originalIndex, meta) => {
            if (aiProvider !== 'gemini' || meta.pages.length !== 1) return false;
            const pageNum = meta.pages[0];
            if (pageMap.has(pageNum)) return false;
            const used = recitationRetryCounts.get(pageNum) || 0;
            if (used >= MAX_RECITATION_RETRIES) return false;
            recitationRetryCounts.set(pageNum, used + 1);
            retryBudget.extend(originalIndex);
            console.warn(`[引用判定] ページ ${pageNum} を同じモデルへ再送します (追加 ${used + 1}/${MAX_RECITATION_RETRIES})。`);
            return true;
        };

        const enqueueNextGeminiModel = async (meta, unresolvedPages, nextPendingIndices, response = null) => {
            if (aiProvider !== 'gemini' || unresolvedPages.length === 0) return false;
            const nextModel = selectNextGeminiModel(geminiModelPriority, meta.modelIndex, response, geminiSafetyModelPriority);
            if (!nextModel) return false;
            const { modelIndex: nextModelIndex, modelId: nextModelId } = nextModel;

            console.warn(
                `[モデル切替] ${meta.modelId || geminiModelPriority[Number(meta.modelIndex || 0)]} で未解決の ` +
                `ページ ${unresolvedPages.join(', ')} を ${nextModelId} へ切替えます。`
            );
            try {
                for (const pageNum of unresolvedPages) {
                    const newIndex = requests.length;
                    requests.push(await createImageOcrRequestFromPdfPages(pdfPath, [pageNum], contextInstruction, referenceFor([pageNum])));
                    batchMetadata.push({
                        startPage: pageNum,
                        numPages: 1,
                        pages: [pageNum],
                        forceSync: processMode === 'batch',
                        modelIndex: nextModelIndex,
                        modelId: nextModelId
                    });
                    nextPendingIndices.push(newIndex);
                }
                progressState.total = requests.length;
                return true;
            } catch (e) {
                const detail = `次モデル再試行用の画像化に失敗: ${e.message}`;
                setPageErrorForPages(unresolvedPages, detail);
                console.warn(`[モデル切替] ${detail}。`);
                return false;
            }
        };

        // 同期モードは数件ずつ区切って送り、区切りごとに途中結果を保存する。
        // まとめて送ると、途中で止まったときに、読み終えた頁まで残らない（同期モードは1件ずつ順に送るので、区切っても遅くならない）。
        const SYNC_SAVE_WINDOW = 4;

        while (pendingIndices.length > 0) {
            let laterIndices = [];
            if (processMode === 'sync' && pendingIndices.length > SYNC_SAVE_WINDOW) {
                laterIndices = pendingIndices.slice(SYNC_SAVE_WINDOW);
                pendingIndices = pendingIndices.slice(0, SYNC_SAVE_WINDOW);
            }
            const currentRequests = pendingIndices.map(i => requests[i]);
            const currentMetadata = pendingIndices.map(i => batchMetadata[i]);
            const currentAttempts = pendingIndices.map(i => retryBudget.begin(i));
            const maxCurrentAttempt = Math.max(...currentAttempts);
            if (maxCurrentAttempt > 1) {
                const maxCurrentLimit = Math.max(...pendingIndices.map(i => retryBudget.limit(i)));
                console.log(`[情報] ${pendingIndices.length} 件の要求をリトライ中 (個別試行 最大 ${maxCurrentAttempt}/${maxCurrentLimit})...`);
            }
            
            let batchResults;
            try {
                if (aiProvider === 'claude') {
                    batchResults = await runClaudeBatch(currentRequests, progressState, processMode);
                } else if (aiProvider === 'openai') {
                    const persistenceFile = `${pdfPath}.batch_state.txt`;
                    batchResults = await runOpenAIBatch(currentRequests, progressState, processMode, persistenceFile);
                } else {
                    // Resilience: Use a persistence file for the batch state
                    const persistenceFile = `${pdfPath}.batch_state.txt`;
                    batchResults = await runGeminiRequestsWithRecoveryTransport(
                        currentRequests,
                        currentMetadata,
                        batchProcessor,
                        progressState,
                        persistenceFile,
                        processMode
                    );
                }
            } catch (batchError) {
                console.error(`[エラー] バッチAPI呼び出しが失敗しました: ${batchError.message}`);
                const nextPendingIndices = [];
                for (let i = 0; i < currentMetadata.length; i++) {
                    const originalIndex = pendingIndices[i];
                    const meta = currentMetadata[i];
                    const attempt = currentAttempts[i];
                    const unresolvedPages = meta.pages.filter(pageNum => !pageMap.has(pageNum));
                    const detail = `バッチAPI呼び出し失敗 (試行 ${attempt}/${MAX_RETRIES}): ${batchError.message}`;
                    setPageErrorForPages(unresolvedPages, detail);

                    if (retryBudget.canRetry(originalIndex)) {
                        nextPendingIndices.push(originalIndex);
                        continue;
                    }

                    const splitQueued = await enqueueSinglePageRetries(
                        originalIndex,
                        meta,
                        unresolvedPages,
                        nextPendingIndices
                    );
                    const modelQueued = splitQueued
                        ? false
                        : await enqueueNextGeminiModel(meta, unresolvedPages, nextPendingIndices);
                    if (!splitQueued && !modelQueued && unresolvedPages.length > 0) {
                        console.error(`[エラー] 要求 ${originalIndex} (ページ ${unresolvedPages.join(', ')}) は再試行上限に達しました。`);
                    }
                }

                pendingIndices = laterIndices.concat(nextPendingIndices);
                if (pageMap.size > 0 || pageErrorMap.size > 0) {
                    saveIntermediateResults();
                }
                continue;
            }

            const nextPendingIndices = [];

            for (let i = 0; i < currentRequests.length; i++) {
                const originalIndex = pendingIndices[i];
                const result = batchResults[i] || { error: { message: 'Result missing for this request item' } };
                const meta = batchMetadata[originalIndex];
                usageMeter.addResponse(meta.modelId || defaultChatModel, result.response);
                
                let success = false;
                let text = "";
                let splitPages = [];
                const responseDiagnostic = summarizeAiResponse(result.response);
                const explicitSafetyStop = isExplicitSafetyStop(result.response);
                const recitationStop = isRecitationStop(result.response);

                if (!result.error && result.response?.candidates?.[0]) {
                    const responseParts = result.response.candidates[0].content?.parts || [];
                    // 引用判定で止まった本文は途中までのことがあるので、一字も採用しない。
                    text = recitationStop ? '' : responseParts.map(p => p.text || '').join('');
                    const assessment = applyOcrBatchTextResult(
                        text,
                        meta.pages,
                        pageMap,
                        emptyResponseCounts,
                        { countEmpty: !recitationStop }
                    );
                    const normalized = assessment.normalized;
                    const strictMarkerMatch = normalized.beginCount === meta.numPages && normalized.endCount === meta.numPages;

                    // 出力の上限で切れた頁は末尾が欠けているので、採用せずに読み直す。
                    const cutPage = isOutputLimitStop(result.response) ? findOutputLimitCutPage(text, assessment.usefulPages) : null;
                    if (cutPage !== null && (cutAttempts.get(cutPage) || 0) < MAX_CUT_RETRIES) {
                        // 長いほうの本文を控えておく（読み直しが実らなかったときに戻す）。
                        const cutBlock = pageMap.get(cutPage);
                        if (String(cutBlock || '').length > String(cutFallback.get(cutPage) || '').length) {
                            cutFallback.set(cutPage, cutBlock);
                        }
                        cutAttempts.set(cutPage, (cutAttempts.get(cutPage) || 0) + 1);
                        pageMap.delete(cutPage);
                        assessment.usefulPages = assessment.usefulPages.filter(pageNum => pageNum !== cutPage);
                        assessment.unresolvedPages = meta.pages.filter(pageNum => !pageMap.has(pageNum));
                        setPageErrorForPages([cutPage], `出力の上限（MAX_TOKENS）で応答が途中で切れました。応答診断: ${responseDiagnostic}`);
                        console.warn(`[検知] ページ ${cutPage}: 出力の上限で応答が途中で切れました。このページを読み直します。`);
                    }

                    if (recitationStop) {
                        const detail = `Geminiが引用判定（RECITATION）で本文を返しませんでした。公開済みの文章（ウェブ記事の印刷など）と一致するページで、確率的に起きます。応答診断: ${responseDiagnostic}`;
                        setPageErrorForPages(assessment.unresolvedPages, detail);
                        console.warn(`[引用判定] バッチ ${originalIndex} (ページ ${meta.pages.join(',')}) は RECITATION で本文が返りませんでした。`);
                    } else if (normalized.ok && !(strictMarkerMatch && normalized.validRelativeCount === meta.numPages)) {
                        if (normalized.missingRelativePages.length > 0) {
                            console.warn(`[警告] バッチ ${originalIndex} (ページ ${meta.pages.join(',')}) で空ページまたはマーカー欠落を検出しました。相対ページ ${normalized.missingRelativePages.join(',')} だけを再試行します。`);
                        } else {
                            console.warn(`[警告] バッチ ${originalIndex} (ページ ${meta.pages.join(',')}) のマーカー形式にゆらぎがありましたが、抽出結果を採用しました。開始:${normalized.beginCount}, 終了:${normalized.endCount}`);
                        }
                    } else if (!normalized.ok && !(meta.pages.length === 1 && text.trim().length === 0)) {
                        const detail = `バッチ検証失敗: expected markers=${meta.numPages}, begin=${normalized.beginCount}, end=${normalized.endCount}, validRelative=${normalized.validRelativeCount}`;
                        setPageErrorForPages(assessment.unresolvedPages, detail);
                        console.warn(`[警告] バッチ ${originalIndex} (ページ ${meta.pages.join(',')}) の検証に失敗しました。期待されるマーカー数: ${meta.numPages}, 実際: 開始:${normalized.beginCount}, 終了:${normalized.endCount}。`);
                    }

                    clearPageErrorsForPages(assessment.usefulPages);

                    if (!recitationStop && assessment.emptyPages.length > 0) {
                        const detail = `AI OCRがページマーカーのみ、または空本文を返しました。空本文ページ: ${assessment.emptyPages.join(', ')}。応答診断: ${responseDiagnostic}`;
                        setPageErrorForPages(assessment.emptyPages, detail);
                        console.warn(`[警告] バッチ ${originalIndex} (ページ ${meta.pages.join(',')}) で空本文を検出しました: ${assessment.emptyPages.join(', ')}。`);
                        console.warn(`[診断] ${responseDiagnostic}`);
                    }

                    // 表を書き起こさず説明だけを返したページは、本文を退避してから未解決へ戻す。
                    // 未解決になれば既存の単ページ再試行・モデル切替がそのまま働く。
                    const droppedTablePages = findDroppedTablePages(pageMap, assessment.usefulPages)
                        .filter(pageNum => (droppedTableAttempts.get(pageNum) || 0) < MAX_TABLE_RETRIES);
                    if (droppedTablePages.length > 0) {
                        for (const pageNum of droppedTablePages) {
                            if (!droppedTableFallback.has(pageNum)) {
                                droppedTableFallback.set(pageNum, pageMap.get(pageNum));
                            }
                            droppedTableAttempts.set(pageNum, (droppedTableAttempts.get(pageNum) || 0) + 1);
                            pageMap.delete(pageNum);
                        }
                        const detail = `表が書き起こされず説明文で置き換えられました。対象ページ: ${droppedTablePages.join(', ')}`;
                        setPageErrorForPages(droppedTablePages, detail);
                        console.warn(`[警告] バッチ ${originalIndex} で表の取りこぼしを検出しました: ページ ${droppedTablePages.join(', ')}。再試行します。`);
                    }

                    const suspectPages = findSuspectPages(pageMap, assessment.usefulPages, pageTextMap)
                        .filter(item => (suspectAttempts.get(item.page) || 0) < MAX_SUSPECT_RETRIES);
                    if (suspectPages.length > 0) {
                        for (const item of suspectPages) {
                            if (!suspectFallback.has(item.page)) {
                                suspectFallback.set(item.page, pageMap.get(item.page));
                            }
                            suspectAttempts.set(item.page, (suspectAttempts.get(item.page) || 0) + 1);
                            pageMap.delete(item.page);
                            setPageError(item.page, item.reason);
                            console.warn(`[検知] ページ ${item.page}: ${item.reason}。1頁ずつ読み直します。`);
                        }
                    }

                    const confirmationCandidates = assessment.unresolvedPages.filter(
                        pageNum => (emptyResponseCounts.get(pageNum) || 0) >= MIN_EMPTY_CONFIRMATIONS
                    );
                    if (confirmationCandidates.length > 0) {
                        try {
                            const confirmedBlankPages = await confirmRepeatedEmptyPdfPages(pdfPath, confirmationCandidates);
                            for (const pageNum of confirmedBlankPages) {
                                pageMap.set(pageNum, buildBlankOcrPageContent(pageNum, false));
                            }
                            clearPageErrorsForPages(confirmedBlankPages);
                            if (confirmedBlankPages.length > 0) {
                                console.warn(`[白紙確認] Geminiの反復空応答とスキャナ汚れ許容判定が一致したため、ページ ${confirmedBlankPages.join(', ')} を白紙として確定しました。`);
                            }
                        } catch (e) {
                            console.warn(`[白紙確認] 二次判定に失敗したため空本文ページを白紙確定しません: ${e.message}`);
                        }
                    }

                    const unresolvedPages = meta.pages.filter(pageNum => !pageMap.has(pageNum));
                    success = unresolvedPages.length === 0;
                    if (
                        !success &&
                        !explicitSafetyStop &&
                        aiProvider === 'gemini' &&
                        (meta.pages.length > 1 || (processMode === 'batch' && !meta.forceSync)) &&
                        !splitBatchIndices.has(originalIndex)
                    ) {
                        splitPages = unresolvedPages;
                    }
                } else {
                    const unresolvedPages = meta.pages.filter(pageNum => !pageMap.has(pageNum));
                    const errorMessage = result.error?.message
                        ? normalizeErrorDetail(result.error.message)
                        : `AI応答にOCR本文なし。応答診断: ${responseDiagnostic}`;
                    setPageErrorForPages(unresolvedPages, errorMessage);
                    console.warn(`[警告] バッチ ${originalIndex} のOCR応答を採用できません: ${errorMessage}`);
                    if (
                        !retryBudget.canRetry(originalIndex) &&
                        !explicitSafetyStop &&
                        aiProvider === 'gemini' &&
                        (meta.pages.length > 1 || (processMode === 'batch' && !meta.forceSync)) &&
                        !splitBatchIndices.has(originalIndex)
                    ) {
                        splitPages = unresolvedPages;
                    }
                }

                if (success) {
                    clearPageErrorsForPages(meta.pages);
                } else if (explicitSafetyStop) {
                    // 拒否は同じ要求を同じモデルへ送り直しても変わらない。
                    // 複数ページの要求なら巻き添えのページを救うために1ページずつに分け、
                    // 1ページなら別モデルへ回し、どのモデルも拒否したら AI をあきらめる。
                    const refusedPages = meta.pages.filter(pageNum => !pageMap.has(pageNum));
                    const splitQueued = meta.pages.length > 1
                        ? await enqueueSinglePageRetries(originalIndex, meta, refusedPages, nextPendingIndices)
                        : false;
                    const modelQueued = splitQueued
                        ? false
                        : await enqueueNextGeminiModel(meta, refusedPages, nextPendingIndices, result.response);
                    if (!splitQueued && !modelQueued && refusedPages.length > 0) {
                        refusedPages.forEach(pageNum => aiRefusedPages.add(pageNum));
                        console.warn(
                            `[安全停止] ページ ${refusedPages.join(', ')} は試したすべてのモデルが応答を拒否しました。` +
                            `AIでの後処理をあきらめ、ndlocr-lite の結果を採用します。`
                        );
                    }
                } else if (splitPages.length > 0) {
                    const splitQueued = await enqueueSinglePageRetries(
                        originalIndex,
                        meta,
                        splitPages,
                        nextPendingIndices
                    );
                    if (!splitQueued) {
                        if (retryBudget.canRetry(originalIndex)) {
                            nextPendingIndices.push(originalIndex);
                        } else {
                            await enqueueNextGeminiModel(meta, splitPages, nextPendingIndices, result.response);
                        }
                    }
                } else if (retryBudget.canRetry(originalIndex)) {
                    nextPendingIndices.push(originalIndex);
                } else if (recitationStop && grantRecitationRetry(originalIndex, meta)) {
                    nextPendingIndices.push(originalIndex);
                } else {
                    const unresolvedPages = meta.pages.filter(pageNum => !pageMap.has(pageNum));
                    const modelQueued = await enqueueNextGeminiModel(meta, unresolvedPages, nextPendingIndices, result.response);
                    if (!modelQueued && unresolvedPages.length > 0) {
                        console.error(`[エラー] 要求 ${originalIndex} (ページ ${unresolvedPages.join(', ')}) は再試行上限に達しました。`);
                    }
                }
            }

            pendingIndices = laterIndices.concat(nextPendingIndices);

            // 区切りごと・リトライ間で中間結果を保存（クラッシュ耐性）
            if (pendingIndices.length > 0 && (pageMap.size > 0 || pageErrorMap.size > 0)) {
                saveIntermediateResults();
            }
        }

        // 表の再取得に失敗したページは、退避しておいた本文へ戻す。
        // 表は欠けたままだが、周囲の本文まで失うよりはよい。
        const tableFallbackPages = [];
        for (const [pageNum, fallbackBlock] of droppedTableFallback) {
            if (pageMap.has(pageNum) || !fallbackBlock) continue;
            pageMap.set(pageNum, fallbackBlock);
            tableFallbackPages.push(pageNum);
        }
        if (tableFallbackPages.length > 0) {
            clearPageErrorsForPages(tableFallbackPages);
            console.warn(
                `[警告] ページ ${tableFallbackPages.join(', ')} は再試行しても表を書き起こせませんでした。` +
                `表以外の本文を採用しています。該当ページは目視確認してください。`
            );
        }

        // 読み直しが実らなかった疑わしい頁は、元の本文へ戻す（何も残らないよりはよい）。
        for (const [pageNum, fallbackBlock] of suspectFallback) {
            if (pageMap.has(pageNum) || !fallbackBlock) continue;
            pageMap.set(pageNum, fallbackBlock);
            pageErrorMap.delete(pageNum);
        }
        // 何度読んでも出力の上限で切れた頁は、切れた本文を採用して要確認に残す（何も残らないよりはよい）。
        const cutFallbackPages = [];
        for (const [pageNum, fallbackBlock] of cutFallback) {
            if (pageMap.has(pageNum) || !fallbackBlock) continue;
            pageMap.set(pageNum, fallbackBlock);
            pageErrorMap.delete(pageNum);
            cutFallbackPages.push(pageNum);
        }
        // 最後に残った疑わしい頁を metadata とログに残す。
        runInfo.suspectPages = findSuspectPages(pageMap, pageIndices, pageTextMap);
        for (const pageNum of cutFallbackPages.sort((a, b) => a - b)) {
            if (runInfo.suspectPages.some(item => item.page === pageNum)) continue;
            runInfo.suspectPages.push({ page: pageNum, reason: '出力の上限で本文が途中で切れています' });
        }
        if (runInfo.suspectPages.length > 0) {
            for (const item of runInfo.suspectPages) {
                console.warn(`[要確認] ページ ${item.page}: ${item.reason}。画像で確かめてください。`);
            }
        }

        // AI に拒否されたページは AI での後処理をあきらめ、ndlocr-lite の結果（または埋め込みテキスト）を
        // そのまま採用する。前処理で ndlocr を回していなければ、そのページだけここで回す。
        const refusedPages = Array.from(aiRefusedPages).filter(pageNum => !pageMap.has(pageNum)).sort((a, b) => a - b);
        if (refusedPages.length > 0) {
            const needNdlocr = refusedPages.filter(pageNum => !pageTextMap.has(pageNum) && readNdlocrPageText(pageNum) === null);
            if (needNdlocr.length > 0) {
                console.warn(`[安全停止] ページ ${needNdlocr.join(', ')} を ndlocr-lite で読みます。`);
                try {
                    await runNdlocrForPages(needNdlocr);
                } catch (e) {
                    console.warn(`[安全停止] ndlocr-lite の実行に失敗しました: ${e.message}`);
                }
            }
            for (const pageNum of refusedPages) {
                const embedded = embeddedTextMap.has(pageNum);
                const rawText = embedded ? embeddedTextMap.get(pageNum) : (readNdlocrPageText(pageNum) ?? pageTextMap.get(pageNum) ?? null);
                if (rawText === null || !normalizeNdlocrText(String(rawText)).trim()) {
                    setPageError(pageNum, 'AIが応答を拒否し、ndlocr-lite でも文字を取れませんでした。');
                    continue;
                }
                pageMap.set(pageNum, buildAiRefusedFallbackPageContent(pageNum, rawText, embedded ? 'embedded-pdf-text' : 'ndlocr-lite'));
                pageErrorMap.delete(pageNum);
            }
            const adopted = refusedPages.filter(pageNum => pageMap.has(pageNum));
            if (adopted.length > 0) {
                console.warn(
                    `[安全停止] ページ ${adopted.join(', ')} は AI 補正なしの ndlocr-lite の結果です` +
                    ` (ページ先頭に mimi-ocr-fallback の印)。必要なら目視確認してください。`
                );
            }
        }

        const noTextPages = pageIndices.filter(pageNum => pageMap.has(pageNum) && isNoTextOcrPage(pageMap.get(pageNum)));
        if (noTextPages.length > 0) {
            console.log(
                `[文字なし] ページ ${noTextPages.join(', ')} は AI が「文字なし」と判定しました` +
                ` (白紙・裏写りだけの面・封筒の裏など)。気になる場合は目視確認してください。`
            );
        }

        // 二重読みの照合: AI の読みと ndlocr-lite の読みで、日付・番号・数字の食い違いを画像つきで示す。
        // ndlocr を前処理に使ったときは既定で行う。画像だけで読んだときは --crosscheck で ndlocr を回して行う。
        const crossCheckSetting = ocrOptions?.crossCheck;
        if (crossCheckSetting !== false) {
            const reportPath = pdfPath.replace(/\.pdf$/i, '_照合.html');
            try {
                if (!useNdlocr && crossCheckSetting === true) {
                    const targets = pageIndices.filter(pNum => pageMap.has(pNum) && !embeddedTextMap.has(pNum));
                    if (targets.length > 0) {
                        console.log(`[照合] ndlocr-lite で ${targets.length} 頁を読み、AI の読みと比べます。`);
                        await runNdlocrForPages(targets);
                    }
                }
                const refTextMap = new Map();
                for (const pNum of pageIndices) {
                    if (embeddedTextMap.has(pNum)) continue;
                    const ref = readNdlocrPageText(pNum);
                    if (ref !== null) refTextMap.set(pNum, ref);
                }
                if (refTextMap.size > 0) {
                    const summary = await runCrossCheck({
                        pdfPath,
                        pages: pageIndices,
                        pageMap,
                        refTextMap,
                        ndlocrOutDir,
                        imageDpi: getNdlocrImageDpi(),
                        reportPath,
                        renderPages: extractPdfPagesToImages
                    });
                    runInfo.crossCheck = { pages: summary.pages, mismatches: summary.mismatches, report: summary.report ? path.basename(summary.report) : null };
                    if (summary.report) {
                        console.warn(`[照合] AI と ndlocr-lite の読みで ${summary.mismatches} か所が食い違いました。原本の画像で確かめてください: ${summary.report}`);
                    } else {
                        console.log(`[照合] ${summary.pages} 頁を照合し、日付・番号・数字の食い違いはありませんでした。`);
                        if (fs.existsSync(reportPath)) fs.rmSync(reportPath, { force: true });
                    }
                }
            } catch (e) {
                console.warn(`[照合] 照合に失敗しました（OCR の結果はそのまま保存します）: ${e.message}`);
            }
        }

        const unresolvedAfterAi = pageIndices.filter(pageNum => !pageMap.has(pageNum));
        if (unresolvedAfterAi.length > 0) {
            try {
                const recovered = await recoverPagesFromTrustedEmbeddedText(
                    pdfPath,
                    unresolvedAfterAi,
                    pageMap,
                    totalPages
                );
                for (const item of recovered) {
                    pageErrorMap.delete(item.pageNum);
                    console.warn(
                        `[PDFテキスト救済] ページ ${item.pageNum} を埋め込み文字層から復旧しました ` +
                        `(近接${item.neighborCount}頁、Jaccard=${item.bigramJaccard.toFixed(3)}、長さ比=${item.lengthRatio.toFixed(3)})。`
                    );
                }
            } catch (e) {
                console.warn(`[PDFテキスト救済] ローカル復旧判定に失敗しました: ${e.message}`);
            }
        }
    }

    // 検索できる PDF: 元の頁の画像はそのままに、ndlocr-lite の読みを見えない文字として重ねる。
    // 文書の全頁を読んだときだけ作る（ndlocr は PDF 全体を読む）。既に文字の層がある PDF には作らない。
    if (ocrOptions?.searchablePdf && startPage === 1 && actualEndPage === totalPages) {
        const searchablePath = pdfPath.replace(/\.pdf$/i, '_検索可能.pdf');
        try {
            const probePages = Array.from({ length: Math.min(3, totalPages) }, (_v, i) => i + 1);
            const probe = await extractEmbeddedTextFromPdfPages(pdfPath, probePages);
            if (probe.size === probePages.length) {
                console.log('[検索可能PDF] この PDF には既に文字の層があるので作りません。');
            } else if (fs.existsSync(searchablePath)) {
                console.log(`[検索可能PDF] 既にあります: ${searchablePath}`);
                runInfo.searchablePdf = searchablePath;
            } else {
                const layerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndlocr_pdf_'));
                try {
                    console.log('[検索可能PDF] ndlocr-lite で文字の層を作っています...');
                    await runNdlocr(pdfPath, layerDir, 'pdf', ['--pdf-output', searchablePath, '--json-only']);
                    if (fs.existsSync(searchablePath)) {
                        runInfo.searchablePdf = searchablePath;
                        console.log(`[検索可能PDF] 保存しました: ${searchablePath}`);
                    }
                } finally {
                    try { fs.rmSync(layerDir, { recursive: true, force: true }); } catch (_e) { }
                }
            }
        } catch (e) {
            console.warn(`[検索可能PDF] 作れませんでした（OCR の結果はそのまま保存します）: ${e.message}`);
        }
    }

    runInfo.usage = usageMeter.summary();
    if (runInfo.usage) {
        console.log(`[費用] ${formatUsageSummary(runInfo.usage)}`);
    }

    // 3. Assemble results
    let allMarkdown = "";
    let hasError = false;

    if (ndlocrOnly) {
        for (let i = startPage; i <= actualEndPage; i++) {
            if (pageMap.has(i)) {
                allMarkdown += `----- Page ${i} -----\n${pageMap.get(i)}\n\n`;
            } else {
                allMarkdown += buildOcrErrorPageContent(i, pageErrorMap.get(i), true);
                hasError = true;
            }
        }
    } else {
        for (let i = startPage; i <= actualEndPage; i++) {
            if (pageMap.has(i)) {
                allMarkdown += pageMap.get(i) + "\n\n";
            } else {
                allMarkdown += buildOcrErrorPageContent(i, pageErrorMap.get(i));
                hasError = true;
            }
        }
    }

    cleanupNdlocrTempDir();

    if (hasError) {
        writeTextFileWithContext(errorPath, appendOcrSettingsComment(allMarkdown, pdfPath, 'pdf', buildRuntimeMetadata(true)), 'OCR中間結果ファイル');
        console.log(`[警告] エラーを含んだ状態で ${errorPath} に保存されました`);
        removeFileIfExists(normalPath, 'OCR結果ファイル');
        return errorPath;
    } else {
        writeTextFileWithContext(normalPath, appendOcrSettingsComment(allMarkdown, pdfPath, 'pdf', buildRuntimeMetadata(false)), 'OCR結果ファイル');
        console.log(`[成功] ${normalPath} に保存されました`);
        removeFileIfExists(errorPath, 'OCR中間結果ファイル');
        return normalPath;
    }
}

async function docToText(docPath, contextInstruction = "", aiProvider = "gemini", processMode = "batch", metadataOptions = {}) {
    const normalPath = docPath.replace(/\.doc$/i, "_paged.md");
    if (hasExistingOutputFile(normalPath, 'OCR結果ファイル')) {
        console.log(`[スキップ] 出力ファイルが既に存在します: ${normalPath}`);
        return normalPath;
    }
    ensureWritableOutputPath(normalPath, 'OCR結果ファイル');
    console.log(`[情報] Word文書(doc)の解析を開始: ${docPath} (AI: ${getAiModelLabel(aiProvider)}, モード: ${processMode === 'sync' ? '同期' : 'バッチ'})`);

    try {
        // word-extractorを使用してテキストを抽出
        const extractor = new WordExtractor();
        const extracted = await extractor.extract(docPath);
        const extractedText = extracted.getBody();
        
        if (!extractedText || extractedText.trim().length === 0) {
            throw new Error("テキストを抽出できませんでした");
        }
        
        console.log(`[情報] テキスト抽出完了 (${extractedText.length} 文字)`);

        const batchProcessor = aiProvider === 'gemini' ? new GeminiBatchProcessor() : null;
        const progressState = {
            completed: 0,
            total: 1,
            startTime: Date.now()
        };

        const request = createDocTextRequest(extractedText, contextInstruction);

        const persistenceFile = `${docPath}.batch_state.txt`;
        const usageMeter = new UsageMeter();
        const results = await runSingleBatch([request], batchProcessor, progressState, "word-batch-job", persistenceFile, aiProvider, processMode, usageMeter);
        const usage = usageMeter.summary();
        if (usage) console.log(`[費用] ${formatUsageSummary(usage)}`);
        const result = results[0];

        if (!result.error && result.response?.candidates?.[0]?.content?.parts) {
            let text = responseText(result.response);
            writeTextFileWithContext(normalPath, appendOcrSettingsComment(text, docPath, 'doc', {
                ...metadataOptions,
                usage,
                aiProvider,
                processMode,
                hasError: false
            }), 'OCR結果ファイル');
            console.log(`[成功] ${normalPath} に保存されました`);
            return normalPath;
        } else {
            throw new Error(JSON.stringify(result.error || "内容なし"));
        }
    } catch (e) {
        const errorMsg = `[エラー] Word文書(doc)の処理に失敗しました: ${e.message}`;
        console.error(errorMsg);
        throw e;
    }
}

async function docxToText(docxPath, contextInstruction = "", aiProvider = "gemini", processMode = "batch", metadataOptions = {}) {
    const normalPath = docxPath.replace(/\.docx$/i, "_paged.md");
    if (hasExistingOutputFile(normalPath, 'OCR結果ファイル')) {
        console.log(`[スキップ] 出力ファイルが既に存在します: ${normalPath}`);
        return normalPath;
    }
    ensureWritableOutputPath(normalPath, 'OCR結果ファイル');
    console.log(`[情報] Word文書(docx)の解析を開始: ${docxPath} (AI: ${getAiModelLabel(aiProvider)}, モード: ${processMode === 'sync' ? '同期' : 'バッチ'})`);

    try {
        const zip = new AdminZip(docxPath);
        const dataParts = [];

        // 1. 本文XMLの抽出
        const documentXml = zip.readAsText("word/document.xml");
        if (documentXml) {
            dataParts.push({ text: "--- WORD DOCUMENT XML START ---\n" + documentXml + "\n--- WORD DOCUMENT XML END ---" });
        }

        // 2. 画像ファイルの抽出 (word/media/ 内の全ファイル)
        const entries = zip.getEntries();
        for (const entry of entries) {
            if (entry.entryName.startsWith("word/media/") && !entry.isDirectory) {
                const mimeType = embeddedImageMimeType(entry.entryName);
                if (!mimeType) continue; // AI に送れない形式（EMF・WMF・TIFF・SVG など）は送らない
                const buffer = entry.getData();

                dataParts.push({
                    inlineData: {
                        mimeType: mimeType,
                        data: buffer.toString('base64')
                    }
                });
            }
        }

        const batchProcessor = aiProvider === 'gemini' ? new GeminiBatchProcessor() : null;
        const progressState = {
            completed: 0,
            total: 1,
            startTime: Date.now()
        };

        const request = createDocRequest(
            { dataParts: dataParts, numPages: "Unknown" },
            contextInstruction,
            true
        );

        const persistenceFile = `${docxPath}.batch_state.txt`;
        const usageMeter = new UsageMeter();
        const results = await runSingleBatch([request], batchProcessor, progressState, "word-batch-job", persistenceFile, aiProvider, processMode, usageMeter);
        const usage = usageMeter.summary();
        if (usage) console.log(`[費用] ${formatUsageSummary(usage)}`);
        const result = results[0];

        if (!result.error && result.response?.candidates?.[0]?.content?.parts) {
            let text = responseText(result.response);
            writeTextFileWithContext(normalPath, appendOcrSettingsComment(text, docxPath, 'docx', {
                ...metadataOptions,
                usage,
                aiProvider,
                processMode,
                hasError: false
            }), 'OCR結果ファイル');
            console.log(`[成功] ${normalPath} に保存されました`);
            return normalPath;
        } else {
            throw new Error(JSON.stringify(result.error || "内容なし"));
        }
    } catch (e) {
        const errorMsg = `[エラー] Word文書の処理に失敗しました: ${e.message}`;
        console.error(errorMsg);
        throw e;
    }
}

async function odtToText(odtPath, contextInstruction = "", aiProvider = "gemini", processMode = "batch", metadataOptions = {}) {
    const normalPath = odtPath.replace(/\.odt$/i, "_paged.md");
    if (hasExistingOutputFile(normalPath, 'OCR結果ファイル')) {
        console.log(`[スキップ] 出力ファイルが既に存在します: ${normalPath}`);
        return normalPath;
    }
    ensureWritableOutputPath(normalPath, 'OCR結果ファイル');
    console.log(`[情報] ODT文書の解析を開始: ${odtPath} (AI: ${getAiModelLabel(aiProvider)}, モード: ${processMode === 'sync' ? '同期' : 'バッチ'})`);

    try {
        const zip = new AdminZip(odtPath);
        const dataParts = [];

        // 1. 本文XMLの抽出
        const contentXml = zip.readAsText("content.xml");
        if (contentXml) {
            dataParts.push({ text: "--- ODT CONTENT XML START ---\n" + contentXml + "\n--- ODT CONTENT XML END ---" });
        }

        // 2. スタイルXMLの抽出（構造の理解に役立つ）
        const stylesXml = zip.readAsText("styles.xml");
        if (stylesXml) {
            dataParts.push({ text: "--- ODT STYLES XML START ---\n" + stylesXml + "\n--- ODT STYLES XML END ---" });
        }

        // 3. 画像ファイルの抽出 (Pictures/ 内の全ファイル)
        const entries = zip.getEntries();
        for (const entry of entries) {
            if (entry.entryName.startsWith("Pictures/") && !entry.isDirectory) {
                const mimeType = embeddedImageMimeType(entry.entryName);
                if (!mimeType) continue; // AI に送れない形式（EMF・WMF・TIFF・SVG など）は送らない
                const buffer = entry.getData();

                dataParts.push({
                    inlineData: {
                        mimeType: mimeType,
                        data: buffer.toString('base64')
                    }
                });
            }
        }

        const batchProcessor = aiProvider === 'gemini' ? new GeminiBatchProcessor() : null;
        const progressState = { completed: 0, total: 1, startTime: Date.now() };

        const prompt = getWordPrompt(contextInstruction); // Word用プロンプトを流用（XML→Markdown変換として十分）
        const request = {
            contents: [{
                role: "user",
                parts: [...dataParts, { text: prompt }]
            }]
        };

        const persistenceFile = `${odtPath}.batch_state.txt`;
        const usageMeter = new UsageMeter();
        const results = await runSingleBatch([request], batchProcessor, progressState, "odt-batch-job", persistenceFile, aiProvider, processMode, usageMeter);
        const usage = usageMeter.summary();
        if (usage) console.log(`[費用] ${formatUsageSummary(usage)}`);
        const result = results[0];

        if (!result.error && result.response?.candidates?.[0]?.content?.parts) {
            let text = responseText(result.response);
            writeTextFileWithContext(normalPath, appendOcrSettingsComment(text, odtPath, 'odt', {
                ...metadataOptions,
                usage,
                aiProvider,
                processMode,
                hasError: false
            }), 'OCR結果ファイル');
            console.log(`[成功] ${normalPath} に保存されました`);
            return normalPath;
        } else {
            throw new Error(JSON.stringify(result.error || "内容なし"));
        }
    } catch (e) {
        console.error(`[エラー] ODT文書の処理に失敗しました: ${e.message}`);
        throw e;
    }
}

function getPptxPrompt(contextInstruction = "") {
    return `
# ROLE
High-precision document transcribing engine converting Japanese PowerPoint (.pptx) slide content (XML and associated images) to clean Markdown.

${contextInstruction}
${getTodayDateInstruction()}
# INPUT
The following parts represent a Japanese PowerPoint (.pptx) presentation:
1. **XML Content**: The raw slide XML files containing text and structural tags.
2. **Images**: Visuals (photos, diagrams) extracted from the slides.

# OUTPUT RULES
1. **Markdown Only**: No conversational text.
2. **No Skipping**: Transcribe every slide from the very beginning.
3. **Page Markers**:
   - **Start**: At the start of each slide, output \`### -- Begin Page N --\`.
     - N: Slide number (1-based).
   - **End**: At the end of each slide, output \`### -- End --\`.
4. **Transcription Rules**:
   - **No Indentation**: Standard Markdown paragraphs.
   - **Numbers**: Convert ALL full-width numbers to half-width.
   - **Slide Titles**: Use ## for slide titles.
   - **Bullet Points**: Use standard Markdown list syntax.
   - **Tables**: Format as Markdown tables.
   - **Visuals**: Correlate the provided images with their positions. For each, provide a Japanese explanation formatted as \`(--! Explanation)\`.
   - **Speaker Notes**: If present in the XML, include them formatted as \`> Note: ...\`.
   - **Exclusions**: Omit system tags/metadata. Keep the content clean.
`;
}

async function pptxToText(pptxPath, contextInstruction = "", aiProvider = "gemini", processMode = "batch", metadataOptions = {}) {
    const normalPath = pptxPath.replace(/\.pptx$/i, "_paged.md");
    if (hasExistingOutputFile(normalPath, 'OCR結果ファイル')) {
        console.log(`[スキップ] 出力ファイルが既に存在します: ${normalPath}`);
        return normalPath;
    }
    ensureWritableOutputPath(normalPath, 'OCR結果ファイル');
    console.log(`[情報] PowerPoint文書の解析を開始: ${pptxPath} (AI: ${getAiModelLabel(aiProvider)}, モード: ${processMode === 'sync' ? '同期' : 'バッチ'})`);

    try {
        const zip = new AdminZip(pptxPath);
        const dataParts = [];

        // 1. スライドXMLの抽出（番号順にソート）
        const entries = zip.getEntries();
        const slideEntries = entries
            .filter(e => /^ppt\/slides\/slide\d+\.xml$/.test(e.entryName))
            .sort((a, b) => {
                const numA = parseInt(a.entryName.match(/slide(\d+)/)[1]);
                const numB = parseInt(b.entryName.match(/slide(\d+)/)[1]);
                return numA - numB;
            });

        for (const entry of slideEntries) {
            const xml = zip.readAsText(entry.entryName);
            const slideNum = entry.entryName.match(/slide(\d+)/)[1];
            dataParts.push({ text: `--- SLIDE ${slideNum} XML START ---\n${xml}\n--- SLIDE ${slideNum} XML END ---` });
        }

        // 2. ノートの抽出
        const noteEntries = entries
            .filter(e => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(e.entryName))
            .sort((a, b) => {
                const numA = parseInt(a.entryName.match(/notesSlide(\d+)/)[1]);
                const numB = parseInt(b.entryName.match(/notesSlide(\d+)/)[1]);
                return numA - numB;
            });

        for (const entry of noteEntries) {
            const xml = zip.readAsText(entry.entryName);
            const noteNum = entry.entryName.match(/notesSlide(\d+)/)[1];
            dataParts.push({ text: `--- NOTES FOR SLIDE ${noteNum} START ---\n${xml}\n--- NOTES FOR SLIDE ${noteNum} END ---` });
        }

        // 3. 画像ファイルの抽出 (ppt/media/ 内)
        for (const entry of entries) {
            if (entry.entryName.startsWith("ppt/media/") && !entry.isDirectory) {
                const mimeType = embeddedImageMimeType(entry.entryName);
                if (!mimeType) continue; // AI に送れない形式（EMF・WMF・TIFF・SVG など）は送らない
                const buffer = entry.getData();

                dataParts.push({
                    inlineData: {
                        mimeType: mimeType,
                        data: buffer.toString('base64')
                    }
                });
            }
        }

        console.log(`[情報] ${slideEntries.length} スライドを検出`);

        const batchProcessor = aiProvider === 'gemini' ? new GeminiBatchProcessor() : null;
        const progressState = { completed: 0, total: 1, startTime: Date.now() };

        const prompt = getPptxPrompt(contextInstruction);
        const request = {
            contents: [{
                role: "user",
                parts: [...dataParts, { text: prompt }]
            }]
        };

        const persistenceFile = `${pptxPath}.batch_state.txt`;
        const usageMeter = new UsageMeter();
        const results = await runSingleBatch([request], batchProcessor, progressState, "pptx-batch-job", persistenceFile, aiProvider, processMode, usageMeter);
        const usage = usageMeter.summary();
        if (usage) console.log(`[費用] ${formatUsageSummary(usage)}`);
        const result = results[0];

        if (!result.error && result.response?.candidates?.[0]?.content?.parts) {
            let text = responseText(result.response);
            writeTextFileWithContext(normalPath, appendOcrSettingsComment(text, pptxPath, 'pptx', {
                ...metadataOptions,
                usage,
                aiProvider,
                processMode,
                hasError: false
            }), 'OCR結果ファイル');
            console.log(`[成功] ${normalPath} に保存されました`);
            return normalPath;
        } else {
            throw new Error(JSON.stringify(result.error || "内容なし"));
        }
    } catch (e) {
        console.error(`[エラー] PowerPoint文書の処理に失敗しました: ${e.message}`);
        throw e;
    }
}

async function imageToText(imagePath, contextInstruction = "", aiProvider = "gemini", processMode = "batch", metadataOptions = {}) {
    const ext = path.extname(imagePath).toLowerCase();
    const baseName = path.basename(imagePath, ext);
    const normalPath = path.join(path.dirname(imagePath), baseName + "_paged.md");

    if (hasExistingOutputFile(normalPath, 'OCR結果ファイル')) {
        console.log(`[スキップ] 出力ファイルが既に存在します: ${normalPath}`);
        return normalPath;
    }
    ensureWritableOutputPath(normalPath, 'OCR結果ファイル');

    console.log(`[情報] 画像のOCR処理を開始: ${imagePath} (AI: ${getAiModelLabel(aiProvider)}, モード: ${processMode === 'sync' ? '同期' : 'バッチ'})`);

    try {
        const imageBuffer = fs.readFileSync(imagePath);
        let mimeType = "image/jpeg";
        if (ext === ".png") mimeType = "image/png";
        else if (ext === ".webp") mimeType = "image/webp";
        else if (ext === ".gif") mimeType = "image/gif";
        else if (ext === ".bmp") mimeType = "image/bmp";
        else if (ext === ".tif" || ext === ".tiff") mimeType = "image/tiff";

        const request = createDocRequest({
            dataParts: [{
                inlineData: {
                    mimeType: mimeType,
                    data: imageBuffer.toString('base64')
                }
            }],
            numPages: 1
        }, contextInstruction, false);

        const batchProcessor = aiProvider === 'gemini' ? new GeminiBatchProcessor() : null;
        const progressState = { completed: 0, total: 1, startTime: Date.now() };
        const persistenceFile = `${imagePath}.batch_state.txt`;

        const usageMeter = new UsageMeter();
        const results = await runSingleBatch([request], batchProcessor, progressState, "image-ocr-job", persistenceFile, aiProvider, processMode, usageMeter);
        const usage = usageMeter.summary();
        if (usage) console.log(`[費用] ${formatUsageSummary(usage)}`);
        const result = results[0];

        if (!result.error && result.response?.candidates?.[0]?.content?.parts) {
            let text = responseText(result.response);
            writeTextFileWithContext(normalPath, appendOcrSettingsComment(text, imagePath, 'image', {
                ...metadataOptions,
                usage,
                aiProvider,
                processMode,
                hasError: false
            }), 'OCR結果ファイル');
            console.log(`[成功] ${normalPath} に保存されました`);
            return normalPath;
        } else {
            throw new Error(JSON.stringify(result.error || "内容なし"));
        }
    } catch (e) {
        console.error(`[エラー] 画像のOCR処理に失敗しました: ${e.message}`);
        throw e;
    }
}

module.exports = {
    pdfToText,
    docToText,
    docxToText,
    odtToText,
    pptxToText,
    imageToText,
    getOcrPrompt,
    getRawTextFormattingPrompt,
    getTodayDateInstruction,
    buildNdlocrReferenceParts,
    estimateRequestsPayloadBytes,
    applyOcrBatchTextResult,
    isOutputLimitStop,
    findOutputLimitCutPage,
    confirmRepeatedEmptyPdfPages,
    createIndependentRetryBudget,
    extractPagesFromMarkdown,
    readRecordedTotalPages,
    readRecordedTarget,
    readNamingTarget,
    stripOcrSettingsComments,
    summarizeAiResponse,
    hasUsableAiResponseText,
    isExplicitSafetyStop,
    isRecitationStop,
    isNoTextOcrPage,
    selectNextGeminiModel,
    buildGeminiSafetyModelPriority,
    runSingleBatch,
    runGeminiRequestsWithRecoveryTransport,
    compareTextSimilarity,
    recoverPagesFromTrustedEmbeddedText,
    describesTableWithoutTranscribing,
    findDroppedTablePages
};
