import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agree, BillMatcher, parseDiscounts, parseMatches } from '../src/cloudflare/bill-matcher';
import { parsePicks } from '../src/cloudflare/field-picker';
import type { Matcher } from '../src/cloudflare/matcher';

const line = (n: number, item: number | null, sure = true, covered = false, also: number[] = [], part = false) => ({ line: n, item, also, part, covered, sure });

test('leaves missing, repeated and impossible matches to a person', () => {
  const answer = { lines: [line(1, 2), line(2, 9), line(3, 1), line(3, 2), line(5, null)] };
  assert.deepEqual(parseMatches(answer, 5, 3).map((m) => [m.item, m.sure]), [[1, true], [null, false], [null, false], [null, false], [null, true]]);
  assert.throws(() => parseMatches({ lines: 'none' }, 1, 1), /unexpected shape/);
});

test('is sure only where both models name the same item', () => {
  const m = (item: number | null, covered = false) => ({ item, also: [], part: false, covered, sure: true });
  assert.deepEqual(agree([m(1), m(1), m(null), m(3, true)], [m(1), m(2), m(4), m(null)]).map((x) => [x.item, x.sure]), [[1, true], [1, false], [null, false], [3, true]]);
});

test('a combined charge names all its items, and is sure only if both models name the same ones', () => {
  const [both, unknown, twice] = parseMatches({ lines: [line(1, 1, true, false, [2]), line(2, 1, true, false, [9]), line(3, 1, true, false, [1, 2, 2])] }, 3, 3);
  assert.deepEqual([both, unknown!.sure, unknown!.also, twice!.also], [{ item: 0, also: [1], part: false, covered: false, sure: true }, false, [], [1]]);
  const m = (item: number | null, also: number[] = [], part = false) => ({ item, also, part, covered: false, sure: true });
  const out = agree([m(0, [1]), m(0), m(0, [1]), m(2), m(3)], [m(1, [0]), m(0, [1]), m(0), m(2, [], true), m(4, [5])]);
  assert.deepEqual(out.map((x) => [x.item, x.also, x.part, x.sure]), [[0, [1], false, true], [0, [1], false, false], [0, [1], false, false], [2, [], true, true], [3, [], false, false]]);
});

test('asks about long bills in parts and keeps the order', async () => {
  const asked: number[] = [];
  const matcher = {
    ask: async (_: string, data: { lines: { line: number; text: string }[] }) => {
      asked.push(data.lines.length);
      return { answer: { lines: data.lines.map((l) => line(l.line, Number(l.text))) }, neurons: 1 };
    },
  } as unknown as Matcher;
  const lines = Array.from({ length: 60 }, (_, i) => String((i % 7) + 1));
  const items = Array.from({ length: 7 }, (_, i) => ({ name: `Item ${i}`, section: 'Tests', includes: '' }));
  const { matches, discounts } = await new BillMatcher(matcher).match({ lines, items, discounts: [] });
  assert.deepEqual(matches.map((m) => m.item), lines.map((l) => Number(l) - 1));
  assert.deepEqual([asked.sort((a, b) => a - b), discounts], [[10, 10, 25, 25, 25, 25], []]);
});

test('a discount only touches sections that exist', () => {
  const answer = { discounts: [{ discount: 1, sections: [1, 2, 2], sure: true }, { discount: 2, sections: [5], sure: true }] };
  assert.deepEqual(parseDiscounts(answer, 3, ['Rooms', 'Tests']), [{ sections: ['Rooms', 'Tests'], sure: true }, { sections: [], sure: false }, { sections: [], sure: false }]);
});

test('a picked amount is always one that was printed', () => {
  const picks = [{ field: 'paid', fact: 2 }, { field: 'tds', fact: 9 }, { field: 'copay', fact: null }, { field: 'bill', fact: 1 }, { field: 'bill', fact: 2 }, { field: 'approved', fact: 1 }];
  assert.deepEqual(parsePicks({ picks }, ['paid', 'tds', 'copay', 'bill'], 3), { paid: 1 });
});
