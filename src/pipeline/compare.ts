import type { BodyArea, HealthTopic } from '../cloudflare/body-mapper';
import type { RangeQuestion } from '../cloudflare/range-picker';
import type { PageContent } from '../cloudflare/reader';
import { resultColumns } from './checks';
import type { Patient } from './patient';
import {
  assumesNotPregnant, grade, isPrinted, judge, judgeWords, lacksPatient, parseMark, parseRange, parseResult,
  type Level, type Limits, type Outcome,
} from './ranges';

/** One result against the range printed next to it. */
export interface Comparison {
  page: number;
  /** Position in the document's `content.tables`, and of the row in that table. Both from 0. */
  table: number;
  row: number;
  test: string;
  result: string;
  unit: string;
  /** The range as printed. */
  reference: string;
  /** The limits used; missing where that side is open or none were used. */
  low?: number;
  high?: number;
  outcome: Outcome;
  /** The result as one number, where it is one. */
  value?: number;
  /** Missing if the result could not be compared. */
  level?: Level;
  /** Borderline only because it is within the range but close to a limit. */
  close?: true;
  /** Which part of the body the test is about; lab reports only. */
  area?: BodyArea;
  /** What to read about the test; lab reports only. */
  topic?: HealthTopic;
  /** The range also has limits for pregnancy, and the report does not mention one. */
  assumesNotPregnant?: true;
}

export type PickRanges = (questions: RangeQuestion[], patient: Patient) => Promise<(Limits | null)[]>;

/**
 * Compares every result with its printed range. Code reads plain ranges and does
 * all the comparing; `pick` is asked only which part of a longer range applies.
 * What cannot be settled is "check", never a guess.
 */
export async function compareResults(
  tables: (PageContent['tables'][number] & { page: number })[],
  patient: Patient,
  pick: PickRanges,
): Promise<{ comparisons: Comparison[]; problems: string[] }> {
  const comparisons: Comparison[] = [];
  const mismatched = new Map<number, Set<number>>(); // table → rows, counted from 1
  const open: { comparison: Comparison; settle: (limits: Limits) => void }[] = [];

  tables.forEach((table, t) => {
    const at = resultColumns(table);
    if (!at) return;
    table.rows.forEach((cells, row) => {
      if (cells.length !== table.columns.length || !cells[at.value]) return;
      const unit = at.unit < 0 ? '' : cells[at.unit]!;
      const reference = cells[at.range]!;
      const comparison: Comparison = {
        page: table.page, table: t, row, test: cells[at.test]!, result: cells[at.value]!, unit, reference, outcome: 'check',
      };
      comparisons.push(comparison);
      if (!reference) return void (comparison.outcome = 'no_reference');

      const result = parseResult(comparison.result, unit);
      if (!/\d/.test(reference)) {
        comparison.outcome = judgeWords(comparison.result, reference);
        Object.assign(comparison, grade(comparison.outcome, null, [-Infinity, Infinity], reference));
        return;
      }
      if (!result) return;
      if (result.low === result.high) comparison.value = result.low;

      const settle = (limits: Limits) => {
        if (Number.isFinite(limits[0])) comparison.low = limits[0];
        if (Number.isFinite(limits[1])) comparison.high = limits[1];
        comparison.outcome = judge(result, limits, reference);
        Object.assign(comparison, grade(comparison.outcome, result, limits, reference));
        const mark = result.mark ?? (at.flag < 0 ? null : parseMark(cells[at.flag]!));
        const expected = { below: 'low', above: 'high', within: 'normal' }[comparison.outcome as string];
        if (mark && expected && mark !== expected) mismatched.set(t, (mismatched.get(t) ?? new Set()).add(row + 1));
      };
      const limits = parseRange(reference, unit);
      if (limits) return settle(limits);
      if (lacksPatient(reference, patient)) return;
      if (assumesNotPregnant(reference, patient)) comparison.assumesNotPregnant = true;
      open.push({ comparison, settle });
    });
  });

  if (open.length > 0) {
    const picked = await pick(open.map(({ comparison: { test, unit, reference } }) => ({ test, unit, range: reference })), patient);
    open.forEach(({ comparison, settle }, i) => {
      const limits = picked[i];
      if (limits && isPrinted(limits, comparison.reference)) settle(limits);
    });
  }

  const problems = [...mismatched].sort(([a], [b]) => a - b).map(([t, rows]) => {
    const list = [...rows].sort((a, b) => a - b).join(', ');
    return `page ${tables[t]!.page}, table ${rows.size === 1 ? 'row' : 'rows'} ${list}: the high/low mark does not match the range`;
  });
  const pages = new Map<number, number>();
  for (const c of comparisons) if (c.outcome === 'check') pages.set(c.page, (pages.get(c.page) ?? 0) + 1);
  for (const [page, n] of pages) problems.push(`page ${page}: ${n} ${n === 1 ? 'result' : 'results'} could not be compared with the printed range`);
  return { comparisons, problems };
}
