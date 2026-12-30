/**
 * 予備の API キー。
 *
 * providers.<name>.apiKey には、キーを1つ書くほか、配列か、カンマ・空白・改行で区切って
 * 複数書ける（providers.<name>.apiKeys の配列も同じに扱う）。先頭から順に使い、クレジット切れ・
 * 無効・権限なし・割当て超過でそのキーが使えなくなったら次のキーへ替えて、同じ実行の残りは
 * そのキーで続ける。前のキーへは戻らない（次の実行はまた先頭から試す）。
 *
 * キーの値はログに出さない。何番目のキーかだけを出す。
 */

const PROVIDER_LABELS = { gemini: 'Gemini', openai: 'OpenAI', claude: 'Claude' };

const PROVIDER_ENV_NAMES = {
    gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    openai: ['OPENAI_API_KEY'],
    claude: ['ANTHROPIC_API_KEY'],
};

function normalizeProviderName(providerName) {
    return String(providerName || '').trim().toLowerCase();
}

// 文字列（1つ、又はカンマ・空白・改行区切り）か配列を、重複のないキーの並びにする。
function parseApiKeys(...values) {
    const keys = [];
    const seen = new Set();
    const add = (value) => {
        if (Array.isArray(value)) {
            value.forEach(add);
            return;
        }
        if (typeof value !== 'string') return;
        for (const part of value.split(/[\s,;]+/)) {
            const key = part.trim();
            if (!key || seen.has(key)) continue;
            seen.add(key);
            keys.push(key);
        }
    };
    values.forEach(add);
    return keys;
}

// config.json の providers.<name> と環境変数から、使うキーを順に並べる。
// config.json にキーがあれば環境変数は見ない（これまでの「config が先」と同じ）。
function resolveProviderApiKeys(providerName, providerConfig, env = process.env) {
    const configured = parseApiKeys(providerConfig?.apiKey, providerConfig?.apiKeys);
    if (configured.length > 0) return configured;
    const envNames = PROVIDER_ENV_NAMES[normalizeProviderName(providerName)] || [];
    return parseApiKeys(...envNames.map(name => env?.[name]));
}

function errorText(err) {
    if (!err) return '';
    if (typeof err === 'string') return err;
    const parts = [err.message, err.code, err.type, err.error?.message, err.error?.type, err.error?.code, err.error?.status];
    return parts.filter(part => typeof part === 'string' && part).join(' ');
}

function errorStatus(err) {
    const direct = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
    if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct;
    const text = errorText(err);
    const match = text.match(/"code"\s*:\s*([1-5]\d\d)\b/)
        || text.match(/\b(?:HTTP|status|error|failed)[ :]+([1-5]\d\d)\b/i);
    return match ? Number(match[1]) : 0;
}

// キーそのものが拒まれた（無効・期限切れ・権限なし・アカウント停止）
const KEY_REJECTED_PATTERN = /API[_ ]?key (?:not valid|expired|invalid)|API_KEY_INVALID|invalid_api_key|incorrect api key|invalid x-api-key|authentication_error|account_deactivated|PERMISSION_DENIED|permission_error/i;
// 残高・月や日の上限を使い切った（待っても戻らない）
const CREDIT_EXHAUSTED_PATTERN = /insufficient_quota|credit balance is too low|credits? (?:are|is|have been|has been) (?:depleted|exhausted)|prepayment credits|billing[_ ]hard[_ ]limit|usage limits?\b[^.]*\.\s*You will regain|PerDay|per day|daily (?:limit|quota)/i;
// 1分あたりの上限（少し待てば戻るので、キーは替えずにこれまでどおり待って再試行する）
const SHORT_RATE_LIMIT_PATTERN = /PerMinute|per min(?:ute)?\b|\b[RT]PM\b|rate_limit_error|rate limit reached/i;

// このキーではもう続けられない失敗なら、その理由（ログ用の短い語）を返す。そうでなければ ''。
function describeApiKeyFailure(err) {
    const status = errorStatus(err);
    const text = errorText(err);
    if (status === 401 || status === 403 || KEY_REJECTED_PATTERN.test(text)) return 'キーが無効か、権限がない';
    if (status === 402 || CREDIT_EXHAUSTED_PATTERN.test(text)) return 'クレジットか割当てを使い切った';
    if (status === 429 && !SHORT_RATE_LIMIT_PATTERN.test(text)) return '割当てを超えた';
    return '';
}

function isApiKeyFailure(err) {
    return describeApiKeyFailure(err) !== '';
}

// 待っても戻らないとはっきり分かる失敗か（無効なキー・残高切れ）。
// 理由の書いていない 429 は一時的な混雑のこともあるので含めない（呼び出し側は、まず待って再試行する）。
function isDefiniteApiKeyFailure(err) {
    const status = errorStatus(err);
    const text = errorText(err);
    return status === 401 || status === 402 || status === 403
        || KEY_REJECTED_PATTERN.test(text) || CREDIT_EXHAUSTED_PATTERN.test(text);
}

class ApiKeyChain {
    provider;
    keys;
    index = 0;
    allFailedWarned = false;

    constructor(providerName, keys) {
        this.provider = normalizeProviderName(providerName);
        this.keys = parseApiKeys(keys);
    }

    get label() {
        return PROVIDER_LABELS[this.provider] || this.provider;
    }

    get size() {
        return this.keys.length;
    }

    get current() {
        return this.keys[this.index] || '';
    }

    // failedKey が使えなかったときに呼ぶ。別のキーで続けられるなら true、もう無ければ false。
    // 並行のリクエストが同じキーで続けて失敗しても、キーは1つずつしか進まない。
    advance(failedKey, reason = '') {
        const failedIndex = this.keys.indexOf(failedKey);
        if (failedIndex >= 0 && failedIndex < this.index) return true;
        if (this.index + 1 >= this.keys.length) {
            if (this.keys.length > 1 && !this.allFailedWarned) {
                this.allFailedWarned = true;
                console.warn(`[APIキー] ${this.label} は予備も含めて ${this.keys.length} 本とも使えません${reason ? `（${reason}）` : ''}。`);
            }
            return false;
        }
        this.index += 1;
        console.warn(`[APIキー] ${this.label} の ${this.index} 番目のキーが使えません${reason ? `（${reason}）` : ''}。予備の ${this.index + 1} 番目（全 ${this.keys.length} 本）に替えて続けます。`);
        return true;
    }
}

// request(apiKey) を今のキーで呼び、キーのせいで失敗したら予備のキーで呼び直す。
// キーのせいでない失敗と、予備が尽きたあとの失敗は、そのまま投げる。
async function withApiKeyFallback(chain, request) {
    for (;;) {
        const apiKey = chain.current;
        try {
            return await request(apiKey);
        } catch (err) {
            const reason = describeApiKeyFailure(err);
            if (!reason || !chain.advance(apiKey, reason)) throw err;
        }
    }
}

// HTTP の失敗を、状態コードつきの Error にする（describeApiKeyFailure が状態コードを読めるように）。
function httpError(message, status) {
    const err: any = new Error(message);
    err.status = status;
    return err;
}

module.exports = {
    PROVIDER_ENV_NAMES,
    parseApiKeys,
    resolveProviderApiKeys,
    describeApiKeyFailure,
    isApiKeyFailure,
    isDefiniteApiKeyFailure,
    ApiKeyChain,
    withApiKeyFallback,
    httpError,
};
