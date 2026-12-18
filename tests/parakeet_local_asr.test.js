const assert = require('node:assert/strict');
const test = require('node:test');

const { buildParakeetRawItems } = require('../dist/src/transcribe_audio.js');
const { _internal } = require('../dist/src/lib/tool_resolver.js');
const {
    normalizeAudioModelSelection,
    parseAudioModelSelection,
} = require('../dist/src/gui/audio_model_state.js');

test('Parakeet items keep diarized speakers and times without inventing names', () => {
    const items = buildParakeetRawItems({
        duration: 12,
        diarized: true,
        items: [
            { start: 0.1, end: 0.75, speaker: 1, text: 'はい。' },
            { start: 0.75, end: 6.2, speaker: 2, text: '本日はお一人でよろしいでしょうか。' },
            { start: 6.2, end: 7.5, speaker: 1, text: '  はい、そうです。 ' },
            { start: 8, end: 9, speaker: 2, text: '   ' },
        ],
    });
    assert.deepEqual(items, [
        { speaker: '話者1', speakerId: 'spk:1', startMs: 100, endMs: 750, endTime: '00:00:00.750', time: '00:00:00.100', text: 'はい。' },
        { speaker: '話者2', speakerId: 'spk:2', startMs: 750, endMs: 6200, endTime: '00:00:06.200', time: '00:00:00.750', text: '本日はお一人でよろしいでしょうか。' },
        { speaker: '話者1', speakerId: 'spk:1', startMs: 6200, endMs: 7500, endTime: '00:00:07.500', time: '00:00:06.200', text: 'はい、そうです。' },
    ]);
});

test('Parakeet without diarization marks speakers unknown and gives no speaker ID', () => {
    const items = buildParakeetRawItems({ diarized: false, items: [{ start: 3, end: 4.5, text: '期日' }] });
    assert.equal(items.length, 1);
    assert.equal(items[0].speaker, '話者不明');
    assert.equal(items[0].speakerId, undefined);
    assert.equal(items[0].startMs, 3000);
});

test('Parakeet torch index defaults to CUDA 13 wheels except on macOS, and pypi clears it', () => {
    const expected = process.platform === 'darwin' ? '' : 'https://download.pytorch.org/whl/cu130';
    assert.equal(_internal.parakeetTorchIndexUrl({}), expected);
    assert.equal(_internal.parakeetTorchIndexUrl({ torchIndexUrl: 'https://download.pytorch.org/whl/cu128' }), 'https://download.pytorch.org/whl/cu128');
    assert.equal(_internal.parakeetTorchIndexUrl({ torchIndexUrl: 'pypi' }), '');
});

test('GUI keeps the Parakeet selection local by default', () => {
    assert.equal(normalizeAudioModelSelection('parakeet:auto'), 'parakeet:auto:off');
    assert.equal(normalizeAudioModelSelection('parakeet:auto:gemini'), 'parakeet:auto:gemini');
    assert.deepEqual(parseAudioModelSelection('parakeet:auto:off'), {
        provider: 'parakeet',
        model: 'auto',
        postprocessAi: 'off',
    });
});

test('removed local providers stop with a message instead of switching engines', () => {
    const { normalizeOptions } = require('../dist/src/transcribe_audio.js');
    for (const provider of ['reazon-k2', 'vibevoice-asr']) {
        assert.throws(() => normalizeOptions({ provider }), /--provider=parakeet/);
    }
});
