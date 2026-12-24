import { BLANK_TYPE } from '../doc-types/doc-types';
import type { Segment } from './segment';

export interface ExpectedSegment {
  pages: [number, number];
  type: string;
}

/** How a result compares with hand-marked boundaries. */
export function score(expected: ExpectedSegment[], actual: Segment[]) {
  const byPage = (segments: ExpectedSegment[]) => {
    const map = new Map<number, string>();
    for (const s of segments) for (let p = s.pages[0]; p <= s.pages[1]; p++) map.set(p, s.type);
    return map;
  };
  const got = byPage(actual);
  const want = byPage(expected.filter((s) => s.type !== BLANK_TYPE));
  const correct = [...want].filter(([page, type]) => got.get(page) === type).length;
  const exact = expected.filter((e) =>
    actual.some((a) => a.type === e.type && a.pages[0] === e.pages[0] && a.pages[1] === e.pages[1]),
  ).length;
  return { pagesCorrect: correct, pagesTotal: want.size, segmentsExact: exact, segmentsTotal: expected.length };
}
