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

test('drops document insights that the text does not support', async () => {
  const { name, insights } = await new Advisor(answers({
    name: 'Warranty card', summary: 'Covers your mixer until 5 June 2028.',
    dates: [{ label: 'Warranty ends', date: '2028-06-05', printed: '05/06/2028', role: 'expiry' }, { label: 'Made up', date: '2029-01-01', printed: '01/01/2029', role: 'expiry' }],
    amounts: [{ label: 'Price', value: '₹ 4,999' }, { label: 'Fee', value: '₹ 99' }],
    actions: [{ action: 'Register it online', quote: 'register within 30 days' }, { action: 'See a lawyer', quote: 'legal advice' }],
  })).document('Mixer ₹ 4,999. Valid until 05/06/2028. Please register within 30 days.', { type: null, today });
  assert.equal(name, 'Warranty card');
  assert.deepEqual([insights.dates.length, insights.amounts.length, insights.actions], [1, 1, ['Register it online']]);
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
