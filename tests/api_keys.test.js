const test = require('node:test');
const assert = require('node:assert/strict');

const {
    parseApiKeys,
    resolveProviderApiKeys,
    describeApiKeyFailure,
    isDefiniteApiKeyFailure,
    ApiKeyChain,
    withApiKeyFallback,
    httpError,
} = require('../dist/src/lib/api_keys.js');
const { fingerprintRequests, storedBatchMatches } = require('../dist/src/lib/batch_state.js');

function silenceWarnings(t) {
    const original = console.warn;
    const lines = [];
    console.warn = (...args) => { lines.push(args.join(' ')); };
    t.after(() => { console.warn = original; });
    return lines;
}

test('API keys: one key, several keys in one string, and arrays are all accepted', () => {
    assert.deepEqual(parseApiKeys('key-a'), ['key-a']);
    assert.deepEqual(parseApiKeys(' key-a, key-b ;key-c\nkey-d '), ['key-a', 'key-b', 'key-c', 'key-d']);
    assert.deepEqual(parseApiKeys(['key-a', ' key-b '], 'key-a,key-c'), ['key-a', 'key-b', 'key-c']);
    assert.deepEqual(parseApiKeys('', null, undefined, []), []);
});

test('API keys: config keys come first, environment variables only when config has none', () => {
    const env = { GEMINI_API_KEY: 'env-a,env-b', GOOGLE_API_KEY: 'env-c', OPENAI_API_KEY: 'env-openai', ANTHROPIC_API_KEY: 'env-claude' };
    assert.deepEqual(resolveProviderApiKeys('gemini', { apiKey: 'cfg-a', apiKeys: ['cfg-b'] }, env), ['cfg-a', 'cfg-b']);
    assert.deepEqual(resolveProviderApiKeys('gemini', {}, env), ['env-a', 'env-b', 'env-c']);
    assert.deepEqual(resolveProviderApiKeys('openai', null, env), ['env-openai']);
    assert.deepEqual(resolveProviderApiKeys('claude', { apiKey: '' }, env), ['env-claude']);
    assert.deepEqual(resolveProviderApiKeys('openai', {}, {}), []);
});

test('API keys: credit and key failures switch keys, short rate limits and server errors do not', () => {
    assert.ok(describeApiKeyFailure(httpError('OpenAI API error 401: {"error":{"code":"invalid_api_key"}}', 401)));
    assert.ok(describeApiKeyFailure(httpError('You exceeded your current quota {"type":"insufficient_quota"}', 429)));
    assert.ok(describeApiKeyFailure({ status: 400, message: 'Your credit balance is too low to access the Anthropic API.' }));
    assert.ok(describeApiKeyFailure(new Error('{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}')));
    assert.ok(describeApiKeyFailure(new Error('{"error":{"code":429,"message":"Quota exceeded for quota metric GenerateRequestsPerDayPerProjectPerModel","status":"RESOURCE_EXHAUSTED"}}')));

    assert.equal(describeApiKeyFailure(httpError('Rate limit reached for requests per min (RPM)', 429)), '');
    assert.equal(describeApiKeyFailure(new Error('{"error":{"code":429,"message":"Quota exceeded: GenerateContentInputTokensPerModelPerMinute"}}')), '');
    assert.equal(describeApiKeyFailure(httpError('server error', 500)), '');
    assert.equal(describeApiKeyFailure(new Error('fetch failed')), '');
    assert.equal(describeApiKeyFailure(httpError('bad request', 400)), '');

    // 理由の書いていない 429 は、予備へ替える対象だが「はっきりした失敗」ではない（先に待って再試行する）。
    assert.ok(describeApiKeyFailure(httpError('Too Many Requests', 429)));
    assert.equal(isDefiniteApiKeyFailure(httpError('Too Many Requests', 429)), false);
    assert.equal(isDefiniteApiKeyFailure(httpError('{"type":"insufficient_quota"}', 429)), true);
});

test('API keys: a failed key is replaced by the spare and the run stays on the spare', async (t) => {
    const warnings = silenceWarnings(t);
    const chain = new ApiKeyChain('openai', ['sk-first-secret', 'sk-second-secret']);
    const used = [];
    const request = async (apiKey) => {
        used.push(apiKey);
        if (apiKey === 'sk-first-secret') throw httpError('insufficient_quota', 429);
        return `ok:${apiKey}`;
    };

    assert.equal(await withApiKeyFallback(chain, request), 'ok:sk-second-secret');
    assert.equal(await withApiKeyFallback(chain, request), 'ok:sk-second-secret');
    assert.deepEqual(used, ['sk-first-secret', 'sk-second-secret', 'sk-second-secret']);
    assert.equal(chain.current, 'sk-second-secret');
    // ログにはキーの番号だけを出し、キーの値は出さない。
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /1 番目.*2 番目/);
    assert.doesNotMatch(warnings.join('\n'), /sk-first-secret|sk-second-secret/);
});

test('API keys: concurrent failures on the same key move forward by one key only', async (t) => {
    silenceWarnings(t);
    const chain = new ApiKeyChain('gemini', ['key-1', 'key-2', 'key-3']);
    const request = async (apiKey) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        if (apiKey === 'key-1') throw httpError('API key expired', 400);
        return apiKey;
    };
    const results = await Promise.all([1, 2, 3, 4].map(() => withApiKeyFallback(chain, request)));
    assert.deepEqual(results, ['key-2', 'key-2', 'key-2', 'key-2']);
    assert.equal(chain.current, 'key-2');
});

test('API keys: errors unrelated to the key, and failures after the last spare, are thrown as they are', async (t) => {
    const warnings = silenceWarnings(t);
    const chain = new ApiKeyChain('claude', ['key-1', 'key-2']);
    await assert.rejects(withApiKeyFallback(chain, async () => { throw httpError('overloaded', 529); }), /overloaded/);
    assert.equal(chain.current, 'key-1');

    await assert.rejects(withApiKeyFallback(chain, async () => { throw httpError('credit balance is too low', 400); }), /credit balance/);
    assert.equal(chain.current, 'key-2');
    assert.ok(warnings.some(line => /2 本とも使えません/.test(line)));

    const single = new ApiKeyChain('openai', ['only-key']);
    await assert.rejects(withApiKeyFallback(single, async () => { throw httpError('invalid_api_key', 401); }), /invalid_api_key/);
});

test('batch resume: a stored job is reused only for the same requests and model', () => {
    const request = (text, data) => ({ request: { contents: [{ role: 'user', parts: [{ text }, { inlineData: { mimeType: 'application/pdf', data } }] }] } });
    const pagesA = [request('page 1-2', 'AAAA'), request('page 3-4', 'BBBB')];
    const pagesB = [request('page 5-6', 'CCCC'), request('page 7-8', 'DDDD')];
    const fingerprintA = fingerprintRequests(pagesA);
    assert.equal(fingerprintA, fingerprintRequests(pagesA.map(item => JSON.parse(JSON.stringify(item)))));
    assert.notEqual(fingerprintA, fingerprintRequests(pagesB));

    const stored = { jobName: 'batches/x', modelId: 'model-a', requestCount: 2, requestFingerprint: fingerprintA };
    assert.equal(storedBatchMatches(stored, { model: 'model-a', requestCount: 2, requestFingerprint: fingerprintA }), true);
    assert.equal(storedBatchMatches(stored, { model: 'model-a', requestCount: 2, requestFingerprint: fingerprintRequests(pagesB) }), false);
    assert.equal(storedBatchMatches(stored, { model: 'model-b', requestCount: 2, requestFingerprint: fingerprintA }), false);
    assert.equal(storedBatchMatches(stored, { model: 'model-a', requestCount: 3, requestFingerprint: fingerprintA }), false);
    // 指紋の無い古い再開用ファイルは、件数とモデルが合えば使う。
    assert.equal(storedBatchMatches({ batchId: 'b', model: 'model-a', requestCount: 2 }, { model: 'model-a', requestCount: 2, requestFingerprint: fingerprintA }), true);
});
