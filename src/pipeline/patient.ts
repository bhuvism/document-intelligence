/** All that a reference range can depend on. No name or number is needed. */
export interface Patient {
  sex?: 'female' | 'male';
  /** As a phrase, such as "42 years". */
  age?: string;
}

const UNITS: Record<string, string> = { y: 'years', m: 'months', w: 'weeks', d: 'days' };

/** Reads sex and age from the printed details. Anything unclear or contradictory is left out. */
export function patientFrom(details: { label: string; value: string }[]): Patient {
  const sexes = new Set<'female' | 'male'>();
  const ages = new Set<string>();
  for (const { label, value } of details) {
    const isSex = /\b(sex|gender)\b/i.test(label);
    const isAge = /\bage\b/i.test(label);
    if (!isSex && !isAge) continue;
    // "42 M" under "Age / Sex" could be 42 months or a 42-year-old man.
    if (isSex && /^\s*\d+\s*m\s*$/i.test(value)) continue;

    const rest = value.replace(/\d+(\.\d+)?\s*(years?|yrs?|y|months?|mths?|m|weeks?|w|days?|d)?(\(s\))?(?![a-z])/gi, ' ');
    if (isSex || /[/,]|male/i.test(value)) {
      if (/\b(female|f|woman|girl)\b/i.test(rest)) sexes.add('female');
      if (/\b(male|m|man|boy)\b/i.test(rest)) sexes.add('male');
    }
    const age = isAge && /(\d{1,3})(?:\.\d+)?\s*([ymwd])?/i.exec(value);
    if (age) ages.add(`${Number(age[1])} ${UNITS[(age[2] ?? 'y').toLowerCase()]}`);
  }
  return {
    ...(sexes.size === 1 ? { sex: [...sexes][0]! } : {}),
    ...(ages.size === 1 ? { age: [...ages][0]! } : {}),
  };
}
