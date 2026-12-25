import type { Patient } from './patient';

/** differs: a worded result that is not the expected one. check: a person must look. */
export type Outcome = 'within' | 'below' | 'above' | 'differs' | 'no_reference' | 'check';

/** Limits of a range; an open side is infinite. */
export type Limits = [low: number, high: number];

const NUMBER = '-?\\d[\\d,]*(?:\\.\\d+)?';
const toNumber = (s: string) => Number(s.replaceAll(',', ''));
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9%]/g, '');

/** "12.0 - 15.0", "(4-10) g/dL", "< 200" or "Up to 1.2"; null if it is anything else. */
export function parseRange(range: string, unit = ''): Limits | null {
  let text = range.trim();
  if (unit && text.toLowerCase().endsWith(unit.toLowerCase())) text = text.slice(0, -unit.length).trim();
  text = text.replace(/^[([](.*)[)\]]$/, '$1').trim();
  const between = new RegExp(`^(${NUMBER})\\s*(?:-|–|—|to)\\s*(${NUMBER})$`, 'i').exec(text);
  if (between) {
    const limits: Limits = [toNumber(between[1]!), toNumber(between[2]!)];
    return limits[0] <= limits[1] ? limits : null;
  }
  const oneSided = new RegExp(`^(<=?|≤|up ?to|less than|>=?|≥|more than)\\s*(${NUMBER})$`, 'i').exec(text);
  if (!oneSided) return null;
  const limit = toNumber(oneSided[2]!);
  return /[>≥]|more/i.test(oneSided[1]!) ? [limit, Infinity] : [-Infinity, limit];
}

export type Mark = 'high' | 'low' | 'normal';

/** A printed high/low mark; null if it is something else. */
export function parseMark(mark: string): Mark | null {
  const m = mark.trim().toLowerCase();
  if (/^(h|hh|high)$|^[↑▲]/.test(m)) return 'high';
  if (/^(l|ll|low)$|^[↓▼]/.test(m)) return 'low';
  return /^(|n|normal)$/.test(m) ? 'normal' : null;
}

interface Result {
  low: number;
  high: number;
  /** A mark printed next to the number, as in "10.8 L". */
  mark: Mark | null;
}

/** "10.8", "10.8 L", "< 0.5" or "2-3 /hpf" as the span the true value lies in. */
export function parseResult(text: string, unit = ''): Result | null {
  const found = new RegExp(`^\\*?\\s*(<=?|≤|>=?|≥)?\\s*(${NUMBER})(?:\\s*(?:-|–|to)\\s*(${NUMBER}))?\\s*(.*)$`, 'i').exec(text.trim());
  if (!found) return null;
  const [, sign, first, second, tail] = found;
  const rest = tail!.replace('*', '').trim();
  const mark = rest ? parseMark(rest) : null;
  if (rest && !mark && !(unit ? plain(rest) === plain(unit) : /^[a-zµμ%/^][\wµμ%/^.\s]*$/i.test(rest))) return null;
  const a = toNumber(first!);
  if (second) return sign ? null : { low: a, high: toNumber(second), mark };
  if (!sign) return { low: a, high: a, mark };
  return sign.startsWith('<') || sign === '≤' ? { low: -Infinity, high: a, mark } : { low: a, high: Infinity, mark };
}

/** Compares a number with its limits. `printed` tells "< 5.7" (5.7 is above) from "4 - 5.7" (it is within). */
export function judge(result: Result, [low, high]: Limits, printed: string): Outcome {
  const strict = (sign: string, limit: number) =>
    [...printed.matchAll(new RegExp(`(?:${sign})\\s*(${NUMBER})`, 'gi'))].some((m) => toNumber(m[1]!) === limit);
  const highOut = Number.isFinite(high) && strict('<(?!=)|less than', high);
  const lowOut = Number.isFinite(low) && strict('>(?!=)|more than', low);
  const point = result.low === result.high;

  if (result.high < low || (result.high === low && ((point && lowOut) || result.low === -Infinity))) return 'below';
  if (result.low > high || (result.low === high && ((point && highOut) || result.high === Infinity))) return 'above';
  const fitsLow = result.low >= low && !(lowOut && result.low === low);
  // "< 5" lies fully under a limit of "< 5"; a plain 5 does not.
  const fitsHigh = result.high <= high && !(highOut && result.high === high && result.low !== -Infinity);
  return fitsLow && fitsHigh ? 'within' : 'check';
}

const NEGATIVE = new Set(['negative', 'nonreactive', 'absent', 'nil', 'notdetected', 'notseen', 'none']);
const POSITIVE = new Set(['positive', 'reactive', 'present', 'detected', 'seen']);

/** Compares worded results, such as "Reactive" with "Non reactive". */
export function judgeWords(result: string, expected: string): Outcome {
  const [r, e] = [plain(result), plain(expected)];
  if (r === e || (NEGATIVE.has(r) && NEGATIVE.has(e))) return 'within';
  if ((NEGATIVE.has(e) && POSITIVE.has(r)) || (POSITIVE.has(e) && NEGATIVE.has(r))) return 'differs';
  return 'check';
}

const BY_SEX = /\b(?:fe)?males?\b|\b(?:wo)?m[ae]n\b|\b(?:boys?|girls?)\b/i;
const BY_SEX_LETTER = /(?:^|[\s(/,;])[MF](?=[\s:)\-–]|$)/;
const BY_AGE = /\b(?:adults?|child(?:ren)?|infants?|newborns?|neonates?|p(?:a)?ediatric|elderly|years?|yrs?|months?|mths?|weeks?|days?)\b/i;
const BY_CYCLE = /follicular|luteal|ovulat|mid[- ]?cycle|menopaus/i;
const BY_PREGNANCY = /pregnan|trimester/i;

/** Whether the range depends on something about the patient that the report does not say. */
export function lacksPatient(range: string, patient: Patient): boolean {
  if ((BY_SEX.test(range) || BY_SEX_LETTER.test(range)) && !patient.sex) return true;
  if (BY_AGE.test(range) && !patient.age) return true;
  return BY_CYCLE.test(range) && patient.sex !== 'male';
}

export const assumesNotPregnant = (range: string, patient: Patient) => BY_PREGNANCY.test(range) && patient.sex !== 'male';

/** True if every limit is a number printed in the range: a model must choose, never invent. */
export function isPrinted([low, high]: Limits, range: string): boolean {
  const printed = new Set([...range.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => toNumber(m[0])));
  const limits = [low, high].filter(Number.isFinite);
  return limits.length > 0 && low <= high && limits.every((n) => printed.has(Math.abs(n)));
}

export type Level = 'attention' | 'borderline' | 'normal';

const MIDDLE_BAND = /border ?-?line|insufficien|pre-?diabet|impaired|near optimal|intermediate/i;
/** Within this share of the range from a limit counts as close to it. */
const CLOSE = 0.05;

/** The band that the report itself names as borderline, as in "Borderline: 200 - 239". */
export function borderlineBand(range: string): Limits | null {
  const band = `(${NUMBER})\\s*(?:-|–|—|to)\\s*(${NUMBER})`;
  const name = `(?:${MIDDLE_BAND.source})`;
  for (const part of range.split(/[;\n]|,(?!\d)/)) {
    // The name must stand right beside its numbers, and beside only one band.
    const found = [`${name}[^\\d<>≤≥]*${band}`, `${band}[^\\d<>≤≥]*${name}`].map((p) => new RegExp(p, 'i').exec(part)).filter((m) => m !== null);
    if (found.length === 1) return [toNumber(found[0]![1]!), toNumber(found[0]![2]!)];
  }
  return null;
}

/**
 * How much a compared result stands out. Borderline is the report's own
 * borderline band, or within the range but close to a limit. Null: not compared.
 */
export function grade(outcome: Outcome, result: Result | null, [low, high]: Limits, printed: string): { level: Level; close?: true } | null {
  const value = result && result.low === result.high ? result.low : null;
  if (outcome === 'differs') return { level: 'attention' };
  if (outcome === 'below' || outcome === 'above') {
    const band = borderlineBand(printed);
    return { level: value !== null && band && value >= band[0] && value <= band[1] ? 'borderline' : 'attention' };
  }
  if (outcome !== 'within') return null;
  if (value !== null) {
    const width = Number.isFinite(low) && Number.isFinite(high) ? high - low : Math.abs(Number.isFinite(high) ? high : low);
    // A lower limit of 0 is where the scale starts, not something to be close to.
    const room = Math.min(high - value, low === 0 ? Infinity : value - low);
    if (width > 0 && room <= width * CLOSE + 1e-9) return { level: 'borderline', close: true };
  }
  return { level: 'normal' };
}
