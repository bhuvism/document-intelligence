/** What a document means for its owner. Everything here was checked against the document's text. */
export type Insights = DocumentInsights | ResumeInsights;

export interface DocumentInsights {
  kind: 'document';
  summary: string;
  /** `date` is YYYY-MM-DD; `printed` is how the document writes it. */
  dates: { label: string; date: string; printed: string; role: 'deadline' | 'expiry' | 'other' }[];
  amounts: { label: string; value: string }[];
  actions: string[];
  partial?: true;
}

export type CareerLevel = 'early' | 'mid' | 'senior';

export interface ResumeInsights {
  kind: 'resume';
  verdict: 'strong' | 'good' | 'needs_work';
  summary: string;
  /** Months in work, counting overlapping jobs once. Null if no job dates could be read. */
  months: number | null;
  level: CareerLevel;
  roles: Role[];
  strengths: { point: string; quote: string }[];
  improvements: { point: string; quote?: string; rewrite?: string }[];
  /** Enough to look for jobs, and nothing that identifies the person. */
  search: { titles: string[]; skills: string[]; country?: string };
  partial?: true;
}

/** Months as YYYY-MM; no `end` means the job goes on. */
export interface Role { title: string; start: string; end?: string }

const flat = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―]/g, '-').replace(/\.(?!\p{N})/gu, ' ').replace(/[^\p{L}\p{N}%₹$€£.+#]+/gu, ' ').trim();

/** Whether the document really says this. */
export function quoted(quote: string, text: string): boolean {
  const q = flat(quote);
  return q.length >= 2 && ` ${flat(text)} `.includes(` ${q} `);
}

/** A rewrite may use only numbers that the document holds; anything new must be left as a blank. */
export function inventsNumbers(rewrite: string, text: string): boolean {
  const numbers = (s: string) => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/^0+(?=\d)/, ''));
  const known = new Set(numbers(text));
  return numbers(rewrite).some((n) => !known.has(n));
}

/** Adds due and end dates that were extracted as named fields but not mentioned. */
export function addKnownDates(insights: DocumentInsights, fields: Record<string, { value: unknown; confidence: number | null }>, minConfidence: number): DocumentInsights {
  const dates = [...insights.dates];
  for (const [name, { value, confidence }] of Object.entries(fields)) {
    const role = /expiry|end_date/.test(name) ? 'expiry' : /due|reply_by/.test(name) ? 'deadline' : null;
    if (!role || typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || (confidence ?? 0) < minConfidence) continue;
    if (dates.some((d) => d.date === value)) continue;
    const label = name.replaceAll('_', ' ');
    dates.push({ label: label.charAt(0).toUpperCase() + label.slice(1), date: value, printed: value, role });
  }
  return { ...insights, dates };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Whether a YYYY-MM-DD date is what the printed one says. Day-first and month-first both count. */
export function sameDate(date: string, printed: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const numbers = (printed.match(/\d+/g) ?? []).map(Number);
  const take = (...wanted: number[]) => {
    const i = numbers.findIndex((n) => wanted.includes(n));
    if (i < 0) return false;
    numbers.splice(i, 1);
    return true;
  };
  return take(year, year % 100) && take(day) && (new RegExp(`${MONTHS[month - 1]}`, 'i').test(printed) || take(month));
}

/** Months covered by at least one job. Both the first and the last month count. */
export function monthsWorked(roles: Role[], today: Date): number | null {
  const index = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
  const now = today.getUTCFullYear() * 12 + today.getUTCMonth();
  const covered = new Set<number>();
  for (const { start, end } of roles) for (let m = index(start); m <= Math.min(now, end ? index(end) : now); m++) covered.add(m);
  return covered.size > 0 ? covered.size : null;
}

export const levelFor = (months: number | null): CareerLevel => (months === null || months < 36 ? 'early' : months < 96 ? 'mid' : 'senior');
