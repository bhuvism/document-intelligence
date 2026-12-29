import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Advisor } from '../src/cloudflare/advisor';
import type { Matcher } from '../src/cloudflare/matcher';
import { addKnownDates, inventsNumbers, levelFor, monthsWorked, quoted, sameDate } from '../src/pipeline/insights';
import { redactedText } from '../src/pipeline/redact';

const answers = (...list: unknown[]) => ({ ask: async () => ({ answer: list.shift(), neurons: 1 }) }) as unknown as Matcher;
const today = new Date('2026-12-25');

test('hides what identifies a person, and keeps dates, amounts and companies', () => {
  const text = redactedText({
    title: 'Asha Example',
    fields: { full_name: { value: 'Asha Example', confidence: 1 } },
    content: {
      details: [
        { page: 1, label: 'Tenant', value: 'Ravi Sample' }, { page: 1, label: 'Mobile', value: '+91 98765 43210' },
        { page: 1, label: 'Company Name', value: 'Sample Motors' }, { page: 1, label: 'Period', value: '2019 - 2023' },
      ],
      tables: [],
      notes: [{ page: 1, text: 'RAVI SAMPLE pays ₹ 1,25,000 on 05/06/2026. Call 9876543210, asha@example.com or linkedin.com/in/asha. Asha Example, card 1234 5678 9012.' }],
    },
  }, { hideTitle: true });
  for (const gone of [/ravi/i, /asha/i, /98765/, /5678/, /linkedin/]) assert.doesNotMatch(text, gone);
  for (const kept of ['Sample Motors', '2019 - 2023', '₹ 1,25,000', '05/06/2026']) assert.ok(text.includes(kept), kept);
});

test('believes only quotes, dates and numbers that are in the document', () => {
  assert.ok(quoted('Led a team of 5', 'I “led a team  of 5” people'));
  assert.ok(!quoted('Led a team of 5', 'Led a team of 50'));
  assert.ok(sameDate('2026-06-05', '05/06/2026') && sameDate('2026-06-05', '5 June 2026') && sameDate('2026-01-31', "31-Jan-'26"));
  assert.ok(!sameDate('2026-06-06', '05/06/2026') && !sameDate('2026-02-30', '30/02/2026') && !sameDate('2026-06-05', 'June 2026'));
  assert.ok(inventsNumbers('Cut costs by 40%', 'Cut costs') && !inventsNumbers('Cut costs by [how much]', 'Cut costs'));
});

test('counts overlapping jobs once', () => {
  assert.equal(monthsWorked([{ title: 'a', start: '2020-01', end: '2020-12' }, { title: 'b', start: '2020-07', end: '2021-06' }], today), 18);
  assert.equal(monthsWorked([{ title: 'a', start: '2026-01' }], today), 12);
  assert.equal(monthsWorked([], today), null);
  assert.deepEqual([null, 35, 36, 95, 96].map(levelFor), ['early', 'early', 'mid', 'mid', 'senior']);
});

const entry = (document: number, over: object = {}) => ({ document, name: 'Letter', summary: `About ${document}.`, dates: [], amounts: [], actions: [], ...over });

test('explains all documents of a file in one call, each only from its own text', async () => {
  const calls: { documents: { document: number; text: string }[] }[] = [];
  const matcher = { ask: async (_p: string, data: never) => {
    calls.push(data);
    // Out of order, and the first is given an amount that is only in the second.
    return { neurons: 1, answer: { documents: [
      entry(2, { summary: 'Two.', amounts: [{ label: 'Paid', value: '₹ 200' }] }),
      entry(1, { summary: 'You pay 200.', amounts: [{ label: 'Paid', value: '₹ 200' }, { label: 'Due', value: '₹ 100' }] }),
    ] } };
  } } as unknown as Matcher;
  const { answers: out, neurons } = await new Advisor(matcher).documents([{ text: 'Due ₹ 100', type: null }, { text: 'Paid ₹ 200', type: 'Receipt' }], today);
  assert.equal(calls.length, 1);
  assert.equal(neurons, 1);
  assert.deepEqual(out.map((o) => [o!.insights.summary, o!.insights.amounts.map((m) => m.value)]), [['', ['₹ 100']], ['Two.', ['₹ 200']]]);
});

test('a document left out or answered badly is asked again alone', async () => {
  const asked: number[] = [];
  const advisor = (first: unknown) => new Advisor({ ask: async (_p: string, data: { documents: { text: string }[] }) => {
    asked.push(data.documents.length);
    if (data.documents.length > 1) return { neurons: 1, answer: first };
    return { neurons: 1, answer: data.documents[0]!.text === 'hopeless' ? {} : { documents: [entry(1)] } };
  } } as unknown as Matcher);
  const docs = ['a', 'b', 'hopeless'].map((text) => ({ text, type: null }));
  const { answers: out } = await advisor({ documents: [entry(1), { document: 2, name: 'half' }, entry(9)] }).documents(docs, today);
  assert.deepEqual(asked, [3, 1, 1]);
  assert.deepEqual(out.map(Boolean), [true, true, false]);
  await assert.rejects(new Advisor({ ask: async () => { throw new Error('HTTP 500'); } } as unknown as Matcher).documents(docs, today), /500/);
});

test('long or many documents are spread over a few calls', async () => {
  const sizes: number[] = [];
  const advisor = new Advisor({ ask: async (_p: string, data: { documents: unknown[] }) => {
    sizes.push(data.documents.length);
    return { neurons: 1, answer: { documents: data.documents.map((_, i) => entry(i + 1)) } };
  } } as unknown as Matcher);
  const run = async (n: number, chars: number) => {
    sizes.length = 0;
    await advisor.documents(Array.from({ length: n }, () => ({ text: 'x'.repeat(chars), type: null })), today);
    return [...sizes];
  };
  assert.deepEqual(await run(20, 100), [8, 8, 4]);
  assert.deepEqual(await run(3, 90_000), [2, 1]); // each is cut to 24,000 characters
  assert.deepEqual(await run(0, 0), []);
});

test('drops document insights that the text does not support', async () => {
  const { answers: [first] } = await new Advisor(answers({ documents: [{
    document: 1, name: 'Warranty card', summary: 'Covers your mixer until 5 June 2028.',
    dates: [{ label: 'Warranty ends', date: '2028-06-05', printed: '05/06/2028', role: 'expiry' }, { label: 'Made up', date: '2029-01-01', printed: '01/01/2029', role: 'expiry' }],
    amounts: [{ label: 'Price', value: '₹ 4,999' }, { label: 'Fee', value: '₹ 99' }, { label: 'Deposit', value: 'INR 1,500' }, { label: 'Part of a number', value: '₹ 999' }],
    actions: [{ action: 'Register it online', quote: 'register within 30 days' }, { action: 'See a lawyer', quote: 'legal advice' }],
  }] })).documents([{ text: 'Mixer ₹ 4,999. Deposit Rs.1,500. Valid until 05/06/2028. Please register within 30 days.', type: null }], today);
  const { name, insights } = first!;
  assert.equal(name, 'Warranty card');
  assert.deepEqual([insights.dates.length, insights.amounts.map((m) => m.value), insights.actions], [1, ['₹ 4,999', '1,500'], ['Register it online']]);
  assert.equal(insights.summary, 'Covers your mixer until 5 June 2028.');
});

test('keeps only resume remarks that quote the resume, and no invented facts', async () => {
  const cv = 'Engineer, Jan 2022 - Present. Built payment APIs in Go. Responsible for testing.';
  const { insights } = await new Advisor(answers(
    { jobs: [{ title: 'Engineer', start: '2022-01', end: 'present', printed: 'Jan 2022 - Present' }, { title: 'CEO', start: '2001-01', end: '2021-12', printed: '2001 - 2021' }], skills: ['Go', 'Rust'], search_titles: ['Backend Engineer'], country: 'India' },
    { verdict: 'good', summary: 'A clear start.', strengths: [{ point: 'Concrete work', quote: 'Built payment APIs in Go' }, { point: 'Leader', quote: 'Led 10 people' }],
      improvements: [{ point: 'Say what came of it', quote: 'Responsible for testing', rewrite: 'Raised test coverage to 90%' }, { point: 'Add results', quote: 'Built payment APIs in Go', rewrite: 'Built payment APIs in Go used by [how many users]' }] },
  )).resume(cv, today);
  assert.deepEqual([insights.months, insights.level, insights.roles.length], [60, 'mid', 1]);
  assert.deepEqual(insights.search, { titles: ['Backend Engineer'], skills: ['Go'] });
  assert.equal(insights.strengths.length, 1);
  assert.deepEqual(insights.improvements.map((i) => i.rewrite), [undefined, 'Built payment APIs in Go used by [how many users]']);
});

test('adds a sure end date that the explanation left out', () => {
  const base = { kind: 'document' as const, summary: '', amounts: [], actions: [], dates: [{ label: 'Pay by', date: '2027-01-09', printed: '09/01/2027', role: 'deadline' as const }] };
  const { dates } = addKnownDates(base, {
    due_date: { value: '2027-01-09', confidence: 0.9 }, end_date: { value: '2027-01-31', confidence: 0.8 },
    expiry_date: { value: '2030-01-01', confidence: 0.4 }, start_date: { value: '2026-03-01', confidence: 0.9 },
  }, 0.75);
  assert.deepEqual(dates.map((d) => `${d.label} ${d.date} ${d.role}`), ['Pay by 2027-01-09 deadline', 'End date 2027-01-31 expiry']);
});
