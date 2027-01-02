/**
 * 和暦の日付を西暦に直す。
 *
 * 自動改名で、AI が本文の「令和8年7月28日」を 2036-07-28 にしたことがある（2027-01-02）。
 * AI の返した日付をそのまま信じず、本文の和暦から計算した日付で確かめるのに使う。
 */

const ERA_BASE_YEARS = Object.freeze({
    明治: 1867,
    大正: 1911,
    昭和: 1925,
    平成: 1988,
    令和: 2018,
});

const KANJI_DIGITS = Object.freeze({
    〇: 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
});

const NUMBER_PART = '[0-9〇零一二三四五六七八九十百]{1,4}';
// 「令和8年度」は年度なので拾わない。月・日は省けるが、日だけは拾わない。
const WAREKI_DATE_SOURCE = `(明治|大正|昭和|平成|令和)\\s*(元|${NUMBER_PART})\\s*年(?!度)(?:\\s*(${NUMBER_PART})\\s*月(?:\\s*(${NUMBER_PART})\\s*日)?)?`;

/** 「8」「８」「八」「二十八」「二八」「元」を数にする。読めなければ NaN */
function parseJapaneseNumber(text: any): number {
    const value = String(text ?? '').normalize('NFKC').replace(/\s+/g, '');
    if (!value) return NaN;
    if (value === '元') return 1;
    if (/^\d+$/.test(value)) return Number(value);
    if (!/^[〇零一二三四五六七八九十百]+$/.test(value)) return NaN;

    // 「二〇」のような桁の並び
    if (!/[十百]/.test(value)) {
        return Number([...value].map(ch => KANJI_DIGITS[ch]).join(''));
    }

    let total = 0;
    let current = 0;
    for (const ch of value) {
        if (ch === '百') {
            total += (current || 1) * 100;
            current = 0;
        } else if (ch === '十') {
            total += (current || 1) * 10;
            current = 0;
        } else {
            current = KANJI_DIGITS[ch];
        }
    }
    return total + current;
}

/** 元号と元号の年から西暦の年を出す（令和元年→2019、令和8年→2026）。読めなければ NaN */
function warekiToWesternYear(era: string, eraYear: any): number {
    const base = ERA_BASE_YEARS[era];
    const n = typeof eraYear === 'number' ? eraYear : parseJapaneseNumber(eraYear);
    if (base === undefined || !Number.isInteger(n) || n < 1 || n > 99) return NaN;
    return base + n;
}

/**
 * 本文から和暦の日付を拾う。月・日が書かれていなければ 0 にする。
 * 全角数字や「㋿」「㍻」は NFKC でそろえてから読む。
 */
function findWarekiDates(text: any): Array<{ year: number, month: number, day: number, text: string }> {
    const normalized = String(text ?? '').normalize('NFKC');
    const pattern = new RegExp(WAREKI_DATE_SOURCE, 'g');
    const found = [];
    for (const match of normalized.matchAll(pattern)) {
        const year = warekiToWesternYear(match[1], match[2]);
        const month = match[3] ? parseJapaneseNumber(match[3]) : 0;
        const day = match[4] ? parseJapaneseNumber(match[4]) : 0;
        if (!Number.isFinite(year)) continue;
        if (!Number.isInteger(month) || month < 0 || month > 12) continue;
        if (!Number.isInteger(day) || day < 0 || day > 31) continue;
        found.push({ year, month, day, text: match[0].replace(/\s+/g, '') });
    }
    return found;
}

/**
 * AI が返した日付（YYYY-MM-DD、月日は 00 可）を本文の和暦で確かめる。
 *
 * 年が本文のどの和暦の年とも合わず、本文に西暦としても書かれていないとき、
 * 月日が同じ和暦の日付が一つの年に決まるなら、その年に直す。
 * 決めきれないときは直さない（AI の答えを残す）。
 */
function reconcileDateWithWareki(date: any, text: any): { date: string, corrected: boolean, source?: string } {
    const value = String(date ?? '');
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return { date: value, corrected: false };

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const candidates = findWarekiDates(text);
    if (candidates.length === 0) return { date: value, corrected: false };
    if (candidates.some(candidate => candidate.year === year)) return { date: value, corrected: false };
    // 本文に西暦で書かれた年なら、AI はそれを選んだとみなす
    if (String(text ?? '').normalize('NFKC').includes(String(year))) return { date: value, corrected: false };

    const matches = month && day
        ? candidates.filter(candidate => candidate.month === month && candidate.day === day)
        : month
            ? candidates.filter(candidate => candidate.month === month)
            : candidates;
    const years = [...new Set(matches.map(candidate => candidate.year))];
    if (years.length !== 1) return { date: value, corrected: false };

    return {
        date: `${years[0]}-${match[2]}-${match[3]}`,
        corrected: true,
        source: matches.find(candidate => candidate.year === years[0]).text,
    };
}

/** AI への指示に添える換算の目安 */
function buildWarekiConversionNote(): string {
    return '令和N年＝(2018+N)年（令和元年＝2019年、令和8年＝2026年）、平成N年＝(1988+N)年、昭和N年＝(1925+N)年';
}

module.exports = {
    parseJapaneseNumber,
    warekiToWesternYear,
    findWarekiDates,
    reconcileDateWithWareki,
    buildWarekiConversionNote,
};
