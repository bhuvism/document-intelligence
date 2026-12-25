import type { SegmentContent, SegmentResult } from './document.pipeline';

const PERSONAL_LABEL = /\b(name|address|phone|mobile|tel|contact|e-?mail|father|mother|spouse|husband|wife|guardian|nominee|tenant|landlord|lessor|lessee|account|a\/c|aadhaar|pan|passport|licen[cs]e|dob|date of birth|uhid|mrn|patient id)\b/i;
/** Names of organisations are useful and not personal. */
const ORGANISATION = /\b(company|employer|hospital|bank|branch|store|seller|vendor|merchant|insurer|lab|laboratory|institute|college|university|product|item|test|file|plan|scheme)\b/i;
const NAME_FIELD = /(^|_)name$/;

/**
 * A document's text for the insights model, without what identifies a person:
 * names, contacts and long numbers. Dates and amounts stay.
 */
export function redactedText(segment: Pick<SegmentResult, 'fields' | 'content' | 'title'>, opts: { hideTitle?: boolean } = {}): string {
  const { content } = segment;
  if (!content) return '';
  const personal = new Set<string>();
  const add = (value: string) => value.split('\n').map((s) => s.trim()).filter((s) => s.length > 2 && /\p{L}/u.test(s)).forEach((s) => personal.add(s));
  for (const { label, value } of content.details) if (PERSONAL_LABEL.test(label) && !ORGANISATION.test(label)) add(value);
  for (const [key, { value }] of Object.entries(segment.fields ?? {})) {
    if (NAME_FIELD.test(key) && !ORGANISATION.test(key.replaceAll('_', ' ')) && typeof value === 'string') add(value);
  }
  // The largest text on a resume is the person's name.
  if (opts.hideTitle && segment.title && !/resume|curriculum|\bcv\b/i.test(segment.title)) add(segment.title.split(' · ')[0]!);

  let text = lines(content).join('\n');
  for (const value of [...personal].sort((a, b) => b.length - a.length)) {
    text = text.replace(new RegExp(`(?<![\\p{L}\\d])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![\\p{L}\\d])`, 'giu'), '[hidden]');
  }
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[hidden]')
    .replace(/\b(?:https?:\/\/|www\.|linkedin\.com|github\.com)\S*/gi, '[link]')
    .replace(/(?<![\d.,])\+?\d(?:[ -]?\d){8,}(?![\d.,]*\d)/g, (n) => (/^\d{4}-\d{2}-\d{2}/.test(n) || /^(19|20)\d\d\s?-\s?(19|20)\d\d$/.test(n) ? n : '[hidden]'));
}

function lines({ details, tables, notes }: SegmentContent): string[] {
  return [
    ...details.map((d) => [d.label, d.value].filter(Boolean).join(': ')),
    ...tables.flatMap((t) => [t.title, t.columns.join(' | '), ...t.rows.map((r) => r.join(' | '))]),
    ...notes.map((n) => n.text),
  ].filter(Boolean);
}
