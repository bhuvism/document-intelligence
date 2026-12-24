import type { PageContent } from '../cloudflare/reader';

type Table = PageContent['tables'][number];

const VALUE = /\b(results?|values?|observed|findings?)\b/i;
const RANGE = /range|reference|normal|interval/i;
const FLAG = /flag|status|remark|abnormal/i;
const UNIT = /\bunits?\b/i;

const number = (s: string) => (/^[<>≤≥]?\s*-?\d[\d,]*(\.\d+)?$/.test(s) ? Number(s.replace(/[<>≤≥,\s]/g, '')) : null);

/** Lower and upper limit of "12.0 - 15.0", "< 200" or "> 40"; null if it is anything else. */
export function parseRange(range: string): [low: number, high: number] | null {
  const n = '(-?\\d[\\d,]*(?:\\.\\d+)?)';
  const num = (s: string) => Number(s.replaceAll(',', ''));
  const between = new RegExp(`^${n}\\s*(?:-|–|to)\\s*${n}$`, 'i').exec(range.trim());
  if (between) return [num(between[1]!), num(between[2]!)];
  const oneSided = new RegExp(`^(<|≤|<=|up to|>|≥|>=)\\s*${n}$`, 'i').exec(range.trim());
  if (!oneSided) return null;
  return /[>≥]/.test(oneSided[1]!) ? [num(oneSided[2]!), Infinity] : [-Infinity, num(oneSided[2]!)];
}

/**
 * Looks for signs of a misread in result tables: a high/low mark that disagrees
 * with the printed range, or a number with neither unit nor range. Names rows by
 * position, not content, because reasons may be logged or listed elsewhere.
 */
export function tableProblems(table: Table): string[] {
  const column = (pattern: RegExp) => table.columns.findIndex((c) => pattern.test(c));
  const range = column(RANGE);
  const value = column(VALUE);
  if (range < 0 || value < 0 || range === value) return [];
  const flag = column(FLAG);
  const unit = column(UNIT);

  const problems: string[] = [];
  table.rows.forEach((row, i) => {
    if (row.length !== table.columns.length) return void problems.push(`row ${i + 1}: cells do not match the columns`);
    const result = number(row[value]!);
    if (result === null) return;
    const limits = parseRange(row[range]!);
    if (!limits) {
      if (!row[range] && (unit < 0 || !row[unit])) problems.push(`row ${i + 1}: no unit or range`);
      return;
    }
    if (flag < 0 || /^[<>≤≥]/.test(row[value]!)) return;
    const expected = result < limits[0] ? 'low' : result > limits[1] ? 'high' : 'normal';
    const mark = row[flag]!.toLowerCase();
    const printed = /^(h|hh|high|↑)\b|^↑/.test(mark) ? 'high' : /^(l|ll|low|↓)\b|^↓/.test(mark) ? 'low' : /^(|n|normal)$/.test(mark) ? 'normal' : null;
    if (printed && printed !== expected) problems.push(`row ${i + 1}: the mark does not match the range`);
  });
  return problems;
}
