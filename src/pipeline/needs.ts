/** What the caller of an analysis needs. Each step that is left out saves its AI calls. */
export interface Needs {
  /**
   * Which documents get a summary, key dates and actions, or a review:
   * "all", only the "special" ones (lab reports and resumes), or "none".
   */
  explain: 'all' | 'special' | 'none';
  /** "everything" printed on the pages, or only the named "fields" of each type. */
  extract: 'everything' | 'fields';
}

export const FULL: Needs = { explain: 'all', extract: 'everything' };

const ALLOWED: { [K in keyof Needs]: readonly Needs[K][] } = {
  explain: ['all', 'special', 'none'],
  extract: ['everything', 'fields'],
};

/** Reads both choices; what is not given stays as in `usual`. Null if a value is not one of the above. */
export function parseNeeds(get: (name: keyof Needs) => string | null | undefined, usual: Needs = FULL): Needs | null {
  const explain = get('explain') ?? usual.explain;
  const extract = get('extract') ?? usual.extract;
  if (!(ALLOWED.explain as readonly string[]).includes(explain) || !(ALLOWED.extract as readonly string[]).includes(extract)) return null;
  return { explain, extract } as Needs;
}
