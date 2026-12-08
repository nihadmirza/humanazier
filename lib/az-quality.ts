/**
 * Internal Azerbaijani rewrite quality analyzer & language guard (silent, server-side).
 * 1. Prevents wrong-language LLM drift (Chinese, Russian, English, pure Turkish)
 *    so the route can automatically retry at lower temperature.
 * 2. Detects pure bibliography/DOI chunks so English citations are preserved verbatim.
 * 3. Detects leftover verbatim n-gram overlap, `-mışdır/-mişdir` chains, repetitive
 *    openers, AI clichés, Turkish calques, and heavy passive voice for Pass 2 polish.
 */

import { isAzerbaijaniText, splitIntoSentences, toLowerLocale } from './text-utils';

const PLACEHOLDER_RE = /__PROTECT_\d+__/g;

// Foreign scripts that should never appear in Azerbaijani output unless present in source
const FOREIGN_SCRIPT_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u097f]/;

const ENGLISH_STOPWORDS = new Set([
  'the', 'and', 'that', 'with', 'this', 'from', 'have', 'which', 'their', 'there',
  'would', 'could', 'should', 'these', 'those', 'between', 'through', 'however',
  'therefore', 'because', 'while', 'where', 'about', 'into', 'being', 'been',
]);

const AZ_CLICHES = [
  'qeyd etmək vacibdir ki', 'qeyd etmək lazımdır ki', 'xüsusilə qeyd etmək lazımdır',
  'xüsusilə vurğulamaq lazımdır', 'nəzərə almaq lazımdır ki',
  'mühüm rol oynayır', 'əsas rol oynayır', 'həlledici rol oynayır',
  'mühüm əhəmiyyət kəsb edir', 'böyük əhəmiyyət kəsb edir', 'həlledici əhəmiyyət kəsb edir',
  'böyük əhəmiyyət daşıyır', 'mühüm əhəmiyyət daşıyır', 'xüsusi əhəmiyyətə malikdir',
  'əsas istiqamətlərindən biridir', 'ən mühüm üstünlüklərindən biri', 'digər mühüm üstünlük',
  'geniş tətbiq sahələri yaradır', 'aktual tədqiqat istiqamətlərindəndir',
  'vahid sistemdə birləşdirir', 'bütün mərhələlərini əhatə edir',
  'nəticələri aşağıdakı kimidir', 'aşağıdakı kimidir',
  'müqayisə etməyə imkan verir', 'öz əksini tapmışdır', 'şərait yaratmışdır',
  'nəticə etibarilə', 'nəticə olaraq', 'yekun olaraq', 'xülasə olaraq',
  'müasir dünyada', 'müasir dövrdə', 'rəqəmsal əsrdə', 'qloballaşan dünyada',
  'özündə ehtiva edir', 'böyük potensiala malikdir', 'müsbət təsir göstərir',
  'imkan verəcəkdir', 'bundan əlavə', 'bununla yanaşı',
];

const AZ_CALQUES = [
  'gerçəkləşdirmək', 'gerçəkləşdirilir', 'gerçəkləşdirir',
  'önəmli', 'özəllik', 'özəlliklər', 'özəllikləri',
  'sürəc', 'sürəci', 'sürəclər', 'düzəy', 'uyğulama', 'uyğulamalar',
  'gəlişmiş', 'dəyərləndirmək', 'örtüşən',
];

const AZ_MISDIR_RE = /(?<!\p{L})\p{L}{3,}(?:mışdır|mişdir|muşdur|müşdür)(?!\p{L})/giu;

function cleanWords(text: string): string[] {
  return toLowerLocale(text.replace(PLACEHOLDER_RE, ' '), true)
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

function buildNgrams(words: string[], n: number): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i <= words.length - n; i++) {
    set.add(words.slice(i, i + n).join(' '));
  }
  return set;
}

/**
 * Detect whether a chunk consists almost entirely of academic bibliography /
 * citation entries (DOIs, year citations like `(2024).`, journal volume/pages).
 * These must be preserved verbatim rather than rewritten or translated.
 */
export function isBibliographyOnlyChunk(chunk: string): boolean {
  const lines = chunk
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0);
  if (lines.length === 0) return false;
  let refLines = 0;
  for (const line of lines) {
    const hasDoiOrProtect = /doi\.org|__PROTECT_\d+__/i.test(line);
    const hasYearCitation = /\(\d{4}\)\./.test(line);
    const hasNumberedRef = /^\d{1,3}\.\s*[A-ZÇƏĞIİÖŞÜ][\p{L}-]+,\s*[A-ZÇƏĞIİÖŞÜ]\./u.test(line);
    if (hasNumberedRef || (hasYearCitation && (hasDoiOrProtect || /\d+\(\d+\),\s*\d+[-–]\d+/.test(line)))) {
      refLines++;
    }
  }
  // If most non-empty lines are citations (and the chunk lacks Azerbaijani prose), skip rewriting
  return refLines >= 2 && refLines / lines.length >= 0.5 && !/[əƏ]/.test(chunk);
}

/**
 * Validate that an LLM rewrite of an Azerbaijani source chunk is genuinely in
 * Azerbaijani and did not drift into English, Chinese, Russian, Arabic, or
 * pure Turkish (no `ə`/`Ə`).
 */
export function isOutputValidAzerbaijani(sourceChunk: string, output: string): { valid: boolean; reason?: string } {
  const cleanedOut = (output || '').replace(PLACEHOLDER_RE, ' ').trim();
  const cleanedSrc = (sourceChunk || '').replace(PLACEHOLDER_RE, ' ').trim();

  if (!cleanedOut) return { valid: false, reason: 'empty_output' };

  // 1. Reject unexpected foreign scripts (CJK, Cyrillic, Arabic, etc.) not in the source
  if (FOREIGN_SCRIPT_RE.test(cleanedOut) && !FOREIGN_SCRIPT_RE.test(cleanedSrc)) {
    return { valid: false, reason: 'foreign_script_detected' };
  }

  const outWords = cleanWords(cleanedOut);
  const srcWords = cleanWords(cleanedSrc);

  // If the source itself wasn't Azerbaijani (e.g., short English heading/table), allow it
  if (!isAzerbaijaniText(cleanedSrc)) {
    return { valid: true };
  }

  // 2. Reject English drift: count English stopwords that weren't in the source
  if (outWords.length >= 12) {
    const srcEnHits = srcWords.filter(w => ENGLISH_STOPWORDS.has(w)).length;
    const outEnHits = outWords.filter(w => ENGLISH_STOPWORDS.has(w)).length;
    if (outEnHits >= 4 && outEnHits > srcEnHits + 3 && outEnHits / outWords.length >= 0.12) {
      return { valid: false, reason: 'english_drift' };
    }
  }

  // 3. Reject Turkish / non-Azerbaijani drift: if source uses 'ə'/'Ə' and output
  //    has 15+ words with ZERO 'ə'/'Ə' characters, the model switched to Turkish or another language.
  if (/[əƏ]/.test(cleanedSrc) && outWords.length >= 15 && !/[əƏ]/.test(cleanedOut)) {
    return { valid: false, reason: 'missing_azerbaijani_schwa' };
  }

  // 4. Overall Azerbaijani detector check for substantial outputs
  if (outWords.length >= 10 && !isAzerbaijaniText(cleanedOut)) {
    return { valid: false, reason: 'not_azerbaijani' };
  }

  return { valid: true };
}

export interface AzPolishAudit {
  needsPolish: boolean;
  issues: string[];
  verbatimOverlapRatio: number;
  verbatimSamples: string[];
  repetitiveOpeners: string[];
  passiveRatio: number;
  misdirCount: number;
  misdirRatio: number;
}

export function findAzerbaijaniRewriteIssues(original: string, candidate: string): AzPolishAudit {
  const issues: string[] = [];
  const origWords = cleanWords(original);
  const candWords = cleanWords(candidate);

  // 1. Verbatim 5-gram overlap check (catches copied clause chains)
  let verbatimOverlapRatio = 0;
  const verbatimSamples: string[] = [];
  if (origWords.length >= 12 && candWords.length >= 12) {
    const orig5 = buildNgrams(origWords, 5);
    const cand5 = buildNgrams(candWords, 5);
    let hits = 0;
    for (const gram of cand5) {
      if (orig5.has(gram)) {
        hits++;
        if (verbatimSamples.length < 5) verbatimSamples.push(gram);
      }
    }
    verbatimOverlapRatio = cand5.size > 0 ? hits / cand5.size : 0;
    if (verbatimOverlapRatio > 0.12 || verbatimSamples.length >= 3) {
      issues.push(
        `Orijinal mətndən sözbəsöz qalan ifadələri tamamilə yeni cümlə quruluşu ilə əvəzlə: "${verbatimSamples.slice(0, 3).join('", "')}"`
      );
    }
  }

  // 2. Remaining AI clichés and Turkish calques
  const candLower = toLowerLocale(candidate.replace(PLACEHOLDER_RE, ' '), true);
  const foundCliches = AZ_CLICHES.filter(p => candLower.includes(p));
  if (foundCliches.length > 0) {
    issues.push(`Bu AI şablon ifadələrini çıxar və təbii ifadə ilə əvəzlə: "${foundCliches.slice(0, 4).join('", "')}"`);
  }

  const foundCalques = AZ_CALQUES.filter(c =>
    new RegExp(`(?<![\\p{L}\\p{N}])${c}(?![\\p{L}\\p{N}])`, 'iu').test(candLower)
  );
  if (foundCalques.length > 0) {
    issues.push(`Türkiyə türkcəsi təsirini Azərbaycan ədəbi qarşılığı ilə dəyiş: "${foundCalques.slice(0, 4).join('", "')}"`);
  }

  // 3. Repetitive 2-word sentence openers (e.g. starting 3+ sentences with "FIR süzgəcləri")
  const sentences = splitIntoSentences(candidate.replace(PLACEHOLDER_RE, ' '));
  const openerCounts = new Map<string, { count: number; display: string }>();
  for (const s of sentences) {
    const rawWs = s.match(/[\p{L}\p{N}]+/gu) ?? [];
    const normWs = cleanWords(s);
    if (normWs.length >= 2 && rawWs.length >= 2) {
      const key = `${normWs[0]} ${normWs[1]}`;
      const existing = openerCounts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        openerCounts.set(key, { count: 1, display: `${rawWs[0]} ${rawWs[1]}` });
      }
    }
  }
  const repetitiveOpeners = [...openerCounts.values()]
    .filter((entry) => entry.count >= 3)
    .sort((a, b) => b.count - a.count)
    .map((entry) => entry.display);
  if (repetitiveOpeners.length > 0) {
    issues.push(`Eyni başlanğıcla təkrarlanan cümlələrin girişini müxtəlifləşdir: "${repetitiveOpeners.slice(0, 3).join('", "')}"`);
  }

  // 4. `-mışdır / -mişdir / -muşdur / -müşdür` epidemic (strongest Azerbaijani academic AI tell)
  const misdirMatches = candidate.replace(PLACEHOLDER_RE, ' ').match(AZ_MISDIR_RE) ?? [];
  const misdirCount = misdirMatches.length;
  const misdirRatio = sentences.length >= 3 ? misdirCount / sentences.length : 0;
  if (misdirCount >= 3 || misdirRatio > 0.25) {
    issues.push(
      `Ardıcıl "-mışdır/-mişdir/-muşdur/-müşdür" sonluqlarını (${misdirCount} dəfə) seyrəlt: onları təbii "-dı/-di", "-ıb/-ib", indiki zaman ("-ır/-ir") və fəal xəbərlərlə növbələşdir.`
    );
  }

  // 5. Excessive passive voice ratio (> 32%)
  const azPassiveRe = /(?<!\p{L})\p{L}+(?:ıl|il|ul|ül|ın|in|un|ün)(?:dı|di|du|dü|mış|miş|muş|müş|ır|ir|ur|ür|acaq|əcək|maqdadır|məkdədir)(?!\p{L})/giu;
  let passiveHits = 0;
  for (const s of sentences) {
    const m = s.match(azPassiveRe);
    if (m) passiveHits += m.length;
  }
  const passiveRatio = sentences.length >= 3 ? passiveHits / sentences.length : 0;
  if (passiveRatio > 0.36) {
    issues.push('Məchul növ fellərin ("istifadə olunur", "tətbiq edilir", "təmin edilir", "hesablanmışdır") sayını azaldıb icraçı aydın olan yerlərdə fəal fellər işlət.');
  }

  return {
    needsPolish: issues.length > 0,
    issues,
    verbatimOverlapRatio: Math.round(verbatimOverlapRatio * 100) / 100,
    verbatimSamples,
    repetitiveOpeners,
    passiveRatio: Math.round(passiveRatio * 100) / 100,
    misdirCount,
    misdirRatio: Math.round(misdirRatio * 100) / 100,
  };
}
