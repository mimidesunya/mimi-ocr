const test = require('node:test');
const assert = require('node:assert/strict');

const { mergePageMarkers } = require('../dist/src/merge_pages.js');

test('merge: a bare End marker does not swallow the following page', () => {
    const paged = [
        '### -- Begin Page 1 --',
        '一頁目の本文。',
        '### -- End --',
        '',
        '### -- Begin Page 2 --',
        '二頁目の本文。',
        '### -- End (Printed Page 2) --',
        '',
        '### -- Begin Page 3 (Continuation) --',
        '三頁目の本文。',
        '### -- End --',
        '',
    ].join('\n');

    const merged = mergePageMarkers(paged);
    assert.match(merged, /一頁目の本文。/);
    assert.match(merged, /二頁目の本文。/);
    assert.match(merged, /三頁目の本文。/);
    assert.doesNotMatch(merged, /### --/);
    // 続きの印が無い継ぎ目は空行、ある継ぎ目は段落をつなぐ。
    assert.equal(merged.trim(), '一頁目の本文。\n\n二頁目の本文。三頁目の本文。');
});

test('merge: empty pages and Windows line endings keep every page body', () => {
    const paged = [
        '### -- Begin Page 1 --', '', '### -- End --', '',
        '### -- Begin Page 2 (Printed Page 1) --', '本文A -- 途中にダッシュ -- がある。', '### -- End (Printed Page 1) (Continuation) --', '',
        '### -- Begin Page 3 --', '本文B。', '### -- End --', '',
    ].join('\r\n');

    const merged = mergePageMarkers(paged);
    assert.match(merged, /本文A -- 途中にダッシュ -- がある。本文B。/);
    assert.doesNotMatch(merged, /### --/);
});

test('deblank: a blank last page is dropped although the settings comment follows it', () => {
    const { analyzePages, buildFilteredMarkdown, splitSettingsComment } = require('../dist/src/remove_blank_pages.js');
    const paged = [
        '### -- Begin Page 1 --', '本文のあるページ。これは十分な長さの本文です。', '### -- End --', '',
        '### -- Begin Page 2 --', '', '### -- End --', '',
        '<!-- mimi-ocr-settings', '{"build":"x","model":"gemini-3.1-flash-lite","pages":"1-2"}', '-->', '',
    ].join('\n');

    const { body, settings } = splitSettingsComment(paged);
    assert.match(settings, /^<!-- mimi-ocr-settings/);
    const pages = analyzePages(body, 10);
    assert.deepEqual(pages.map(page => page.isBlank), [false, true]);

    const filtered = buildFilteredMarkdown(pages);
    assert.match(filtered, /本文のあるページ/);
    assert.doesNotMatch(filtered, /Begin Page 2/);
});

test('split: output names stay inside the folder and never collide with the source or each other', (t) => {
    const original = console.warn;
    console.warn = () => {};
    t.after(() => { console.warn = original; });
    const { normalizeSplitEntries } = require('../dist/src/split_pages.js');

    const entries = normalizeSplitEntries([
        { filename: '訴状.md', start_page: 1, end_page: 2 },
        { filename: '訴状.md', start_page: 3, end_page: 4 },
        { filename: '..\\..\\Windows\\evil.md', start_page: 5, end_page: 5 },
        { filename: 'scan.pdf', start_page: 6, end_page: 6 },
        { filename: '甲1号証: 契約書?', start_page: 7, end_page: 7 },
        { filename: '..', start_page: 8, end_page: 8 },
    ], ['scan_paged.md', 'scan.pdf']);

    assert.deepEqual(entries.map(entry => entry.filename), [
        '訴状.md',
        '訴状_2.md',
        'evil.md',
        'scan_2.md',
        '甲1号証_ 契約書_.md',
        'split_6.md',
    ]);
    assert.deepEqual(entries.map(entry => [entry.start_page, entry.end_page]), [[1, 2], [3, 4], [5, 5], [6, 6], [7, 7], [8, 8]]);
});
