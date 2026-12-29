/**
 * The size of the container. scripts/cost.mjs works out its price from this.
 * Room for FILES_AT_ONCE up to 8: eight 60-page scans of 43 MB each peaked at 1,318 MB on a Mac.
 * Processor time is billed as used, so a full core costs about the same as half of one. With half,
 * eight files at once seemed to slow each other down: about 41 s for a file instead of 28 s.
 */
export const INSTANCE = { vcpu: 1, memoryMib: 3072, diskMb: 4000 };
/** The first container. Only this one reads the email queue and answers requests that are not jobs. */
export const FIRST_HOST = 'consumer';
/** The containers by number, from 0. */
export const hostName = (n: number): string => (n === 0 ? FIRST_HOST : `${FIRST_HOST}-${n + 1}`);
/** CONTAINERS in wrangler.jsonc: how many may run at once. */
export const hostCount = (setting: string | undefined): number => Math.max(1, Math.floor(Number(setting)) || 1);
