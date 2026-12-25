import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BodyMapper } from '../src/cloudflare/body-mapper';
import { Matcher, parseAnswer } from '../src/cloudflare/matcher';
import { parseLimits, RangePicker } from '../src/cloudflare/range-picker';
import type { WorkersAiClient } from '../src/cloudflare/workers-ai.client';
import { loadConfig } from '../src/config/config';
import { compareResults, type PickRanges } from '../src/pipeline/compare';
import { patientFrom } from '../src/pipeline/patient';
import { borderlineBand, grade, isPrinted, judge, judgeWords, lacksPatient, parseRange, parseResult } from '../src/pipeline/ranges';

test('reads plain ranges, and leaves the rest alone', () => {
  assert.deepEqual(parseRange('12.0 - 15.0'), [12, 15]);
  assert.deepEqual(parseRange('(1,50,000 – 4,10,000)'), [150000, 410000]);
  assert.deepEqual(parseRange('4-10 10^3/uL', '10^3/uL'), [4, 10]);
  assert.deepEqual(parseRange('< 5.7'), [-Infinity, 5.7]);
  assert.deepEqual(parseRange('Up to 1.2'), [-Infinity, 1.2]);
  assert.deepEqual(parseRange('> 40'), [40, Infinity]);
  for (const other of ['Negative', 'M 13-17 / F 12-15', '15 - 12', 'Desirable: < 200']) assert.equal(parseRange(other), null, other);
});

test('compares numbers, including the exact limits', () => {
  const outcome = (result: string, range: string, unit = '') => judge(parseResult(result, unit)!, parseRange(range)!, range);
  assert.equal(outcome('10.8', '12 - 15'), 'below');
  assert.equal(outcome('15', '12 - 15'), 'within');
  assert.equal(outcome('15.1', '12 - 15'), 'above');
  assert.equal(outcome('5.7', '< 5.7'), 'above');
  assert.equal(outcome('5.7', '<= 5.7'), 'within');
  assert.equal(outcome('5.7', 'Up to 5.7'), 'within');
  assert.equal(outcome('40', '> 40'), 'below');
  assert.equal(outcome('< 0.5', '< 0.5'), 'within');
  assert.equal(outcome('< 0.5', '0.35 - 5'), 'check'); // could be either side of 0.35
  assert.equal(outcome('< 0.35', '0.35 - 5'), 'below');
  assert.equal(outcome('> 100', '30 - 100'), 'above');
  assert.equal(outcome('2-3 /hpf', '0 - 5', '/hpf'), 'within');
  assert.equal(outcome('4-6', '0 - 5'), 'check');
  assert.equal(parseResult('10.8 L')!.mark, 'low');
  assert.equal(parseResult('10.8 g/dL', 'mg/dL'), null); // the units disagree
  assert.equal(parseResult('1:80'), null);
});

test('compares worded results', () => {
  assert.equal(judgeWords('Non Reactive', 'Non-reactive'), 'within');
  assert.equal(judgeWords('Nil', 'Absent'), 'within');
  assert.equal(judgeWords('Reactive', 'Non reactive'), 'differs');
  assert.equal(judgeWords('Pale yellow', 'Clear'), 'check');
});

test('takes sex and age only when they are clear', () => {
  const from = (...pairs: [string, string][]) => patientFrom(pairs.map(([label, value]) => ({ label, value })));
  assert.deepEqual(from(['Age / Sex', '42 Y / Female']), { sex: 'female', age: '42 years' });
  assert.deepEqual(from(['Age/Gender', '8 Months/M']), { sex: 'male', age: '8 months' });
  assert.deepEqual(from(['Sex', 'F'], ['Age', '34']), { sex: 'female', age: '34 years' });
  assert.deepEqual(from(['Age', '3 M'], ['Gender', 'Male']), { sex: 'male', age: '3 months' });
  assert.deepEqual(from(['Age / Sex', '42 M']), {}); // months, or a man?
  assert.deepEqual(from(['Sex', 'M'], ['Sex', 'F']), {});
  assert.deepEqual(from(['Patient Name', 'F Male']), {});
});

test('knows when a range needs something the report does not say', () => {
  assert.equal(lacksPatient('M 22-322 / F 10-291', {}), true);
  assert.equal(lacksPatient('M 22-322 / F 10-291', { sex: 'male' }), false);
  assert.equal(lacksPatient('Adult: 40-129', { sex: 'male' }), true);
  assert.equal(lacksPatient('Follicular 3-10; Luteal 1-9', { sex: 'female', age: '30 years' }), true);
  assert.equal(lacksPatient('Desirable: < 200 mg/dL', {}), false);
  assert.equal(isPrinted([12, 15], 'Male 13-17, Female 12-15'), true);
  assert.equal(isPrinted([12, 15.5], 'Male 13-17, Female 12-15'), false);
  assert.equal(isPrinted([-Infinity, Infinity], '12-15'), false);
});

const columns = ['Test', 'Result', 'Unit', 'Reference Range', 'Flag'];
const run = (rows: string[][], pick: PickRanges, patient = { sex: 'female', age: '34 years' } as const) =>
  compareResults([{ page: 1, title: '', columns, rows }], patient, pick);

test('asks the model only about unclear ranges, and refuses invented limits', async () => {
  const rows = [
    ['Haemoglobin', '11.4', 'g/dL', 'Male: 13 - 17 Female: 12 - 15', 'L'],
    ['Ferritin', '9', 'ng/mL', 'M 22-322 / F 10-291', ''],
    ['TSH', '3.9', 'uIU/mL', 'Adult 0.35-4.94; Pregnancy T1 0.1-2.5', ''],
    ['WBC', '7', '10^3/uL', '4 - 10', ''],
    ['HBsAg', 'Reactive', '', 'Non reactive', ''],
    ['Uric acid', '6.4', 'mg/dL', '', ''],
    ['FSH', '7', 'mIU/mL', 'Follicular 3-10; Luteal 1-9', ''],
  ];
  const asked: string[] = [];
  const { comparisons, problems } = await run(rows, async (questions) => {
    asked.push(...questions.map((q) => q.test));
    assert.ok(!JSON.stringify(questions).includes('11.4'));
    return [[12, 15], [15, 150], [0.35, 4.94]];
  });
  assert.deepEqual(asked, ['Haemoglobin', 'Ferritin', 'TSH']);
  assert.deepEqual(comparisons.map((c) => c.outcome), ['below', 'check', 'within', 'within', 'differs', 'no_reference', 'check']);
  assert.deepEqual([comparisons[0]!.low, comparisons[0]!.high], [12, 15]);
  assert.equal(comparisons[2]!.assumesNotPregnant, true);
  assert.deepEqual(problems, ['page 1: 2 results could not be compared with the printed range']);
});

test('reports a printed mark that disagrees, and survives a silent model', async () => {
  const none: PickRanges = async () => [];
  const rows = [['Hb', '18', 'g/dL', '12 - 15', ''], ['WBC', '7', 'x', '4 - 10', ''], ['TSH', '9', 'x', '1 - 4', 'L']];
  assert.deepEqual((await run(rows, none)).problems, ['page 1, table rows 1, 3: the high/low mark does not match the range']);
  assert.equal((await run([['Hb', '18', 'g/dL', 'Women 12 - 15', 'H']], none)).comparisons[0]!.outcome, 'check');
  assert.deepEqual((await run([['Hb', '18']], none)).comparisons, []);
});

test('model answers: unsure, missing or repeated rows are not used', () => {
  const row = (n: number, sure = true) => ({ row: n, low: 1, high: null, sure });
  assert.deepEqual(parseLimits({ rows: [row(1), row(2, false), row(4), row(4)] }, 4), [[1, Infinity], null, null, null]);
  assert.throws(() => parseAnswer('{"rows": [{"row"'), /incomplete JSON/);
});

test('long reports are asked about in parts, in order', async () => {
  const sizes: number[] = [];
  const ai = {
    run: async (_model: string, input: { messages: { content: string }[] }) => {
      const { rows } = JSON.parse(input.messages[1]!.content) as { rows: { row: number; range: string }[] };
      sizes.push(rows.length);
      return { choices: [{ message: { content: { rows: rows.map((r) => ({ row: r.row, low: Number(r.range), high: null, sure: true })) } } }], usage: {} };
    },
  } as unknown as WorkersAiClient;
  const config = loadConfig({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b', MONGO_URI: 'mongodb://x' });
  const questions = Array.from({ length: 95 }, (_, i) => ({ test: 't', unit: '', range: String(i) }));
  const { limits } = await new RangePicker(new Matcher(ai, config)).pick(questions, {});
  assert.deepEqual(sizes, [40, 40, 15]);
  assert.deepEqual(limits.map((l) => l![0]), Array.from({ length: 95 }, (_, i) => i));
});

test('finds the band a report itself calls borderline', () => {
  assert.deepEqual(borderlineBand('Desirable: < 200\nBorderline: 200 - 239\nHigh: >= 240'), [200, 239]);
  assert.deepEqual(borderlineBand('Desirable: < 200 Borderline: 200 - 239 High: >= 240'), [200, 239]);
  assert.deepEqual(borderlineBand('< 200 Desirable, 200-239 Borderline high, 240-499 High'), [200, 239]);
  assert.deepEqual(borderlineBand('Deficient <20; Insufficient 20-29; Sufficient 30-100'), [20, 29]);
  assert.equal(borderlineBand('Male 13 - 17, Female 12 - 15'), null);
  assert.equal(borderlineBand('Borderline: > 200 High 240-499'), null);
  assert.equal(borderlineBand('< 200 Normal 200-239 Borderline 240-499 High'), null); // which one is it?
});

test('grades results without raising false alarms', () => {
  const level = (result: string, range: string, limits = parseRange(range)!) => {
    const r = parseResult(result)!;
    const g = grade(judge(r, limits, range), r, limits, range);
    return g && g.level + (g.close ? ' (close)' : '');
  };
  assert.equal(level('10.8', '12 - 15'), 'attention');
  assert.equal(level('13.5', '12 - 15'), 'normal');
  assert.equal(level('12.1', '12 - 15'), 'borderline (close)');
  assert.equal(level('5.6', '< 5.7'), 'borderline (close)');
  assert.equal(level('0', '0 - 5'), 'normal'); // 0 is the start of the scale
  assert.equal(level('< 0.5', 'Up to 0.5'), 'normal'); // not one number
  const cholesterol = 'Desirable: < 200; Borderline: 200 - 239; High: >= 240';
  assert.equal(level('212', cholesterol, [-Infinity, 200]), 'borderline');
  assert.equal(level('251', cholesterol, [-Infinity, 200]), 'attention');
  assert.equal(level('< 0.5', '0.35 - 5'), null);
});

test('places each test once, and ignores areas and rows that do not exist', async () => {
  let sent: unknown;
  const matcher = {
    ask: async (_p: string, data: unknown) => {
      sent = data;
      return { answer: { tests: [{ row: 1, area: 'thyroid', topic: 'tsh' }, { row: 2, area: 'aura', topic: 'tsh' }, { row: 9, area: 'liver', topic: 'other' }] }, neurons: 1 };
    },
  } as unknown as Matcher;
  const { places } = await new BodyMapper(matcher).map(['TSH', 'XYZ', 'TSH']);
  assert.deepEqual(sent, [{ row: 1, test: 'TSH' }, { row: 2, test: 'XYZ' }]);
  assert.deepEqual([...places], [['TSH', { area: 'thyroid', topic: 'tsh' }]]);
});
