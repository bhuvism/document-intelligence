import type { PageContent } from '../cloudflare/reader';

type Table = PageContent['tables'][number];

const VALUE = /\b(results?|values?|observed|findings?)\b/i;
const RANGE = /range|reference|normal|interval/i;
const FLAG = /flag|status|remark|abnormal/i;
const UNIT = /\bunits?\b/i;
const TEST = /test|investigation|parameter|analyte|examination|description/i;

/** Which column is which, or null if the table does not hold results with ranges. */
export function resultColumns(table: Table) {
  const column = (is: (c: string) => boolean) => table.columns.findIndex(is);
  const range = column((c) => RANGE.test(c) && !FLAG.test(c));
  const value = column((c) => VALUE.test(c) && !RANGE.test(c));
  if (range < 0 || value < 0) return null;
  const test = column((c) => TEST.test(c));
  return { range, value, test: test < 0 ? 0 : test, flag: column((c) => FLAG.test(c)), unit: column((c) => UNIT.test(c)) };
}

/**
 * Looks for signs of a misread in result tables: cells that do not line up, or a
 * number with neither unit nor range. Names rows by position, not content,
 * because reasons may be logged or listed elsewhere.
 */
export function tableProblems(table: Table): string[] {
  const at = resultColumns(table);
  if (!at) return [];
  const problems: string[] = [];
  table.rows.forEach((row, i) => {
    if (row.length !== table.columns.length) problems.push(`row ${i + 1}: cells do not match the columns`);
    else if (/^\d[\d,.]*$/.test(row[at.value]!) && !row[at.range] && (at.unit < 0 || !row[at.unit])) problems.push(`row ${i + 1}: no unit or range`);
  });
  return problems;
}
