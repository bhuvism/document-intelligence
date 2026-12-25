import type { PageClassification } from '../cloudflare/clef';
import { BLANK_TYPE } from '../doc-types/doc-types';

export interface ClassifiedPage extends PageClassification {
  number: number;
}

export interface Segment {
  type: string;
  pages: [first: number, last: number];
  confidence: number;
  needsReview: boolean;
  reviewReasons: string[];
}

/**
 * Groups consecutive pages into documents. A new one starts when the type
 * changes or the model sees a first page (so two approval letters in a row stay
 * apart). An unsure page that does not look like a first page is treated as a
 * continuation and flagged. Blank pages belong to no document.
 */
export function segmentPages(
  pages: ClassifiedPage[],
  opts: { minConfidence: number; newDocumentThreshold: number },
): Segment[] {
  const segments: Segment[] = [];
  let current: Segment | undefined;

  for (const page of pages) {
    const unsure = page.confidence < opts.minConfidence;
    const starts = page.startsDocument >= opts.newDocumentThreshold;
    if (page.type === BLANK_TYPE && !unsure) continue;

    if (current && !starts && (page.type === current.type || unsure)) {
      current.pages[1] = page.number;
      if (page.type === current.type) current.confidence = Math.min(current.confidence, page.confidence);
    } else {
      current = {
        type: page.type,
        pages: [page.number, page.number],
        confidence: page.confidence,
        needsReview: false,
        reviewReasons: [],
      };
      segments.push(current);
    }
    if (unsure) flag(current, `page ${page.number}: ${LOW_CONFIDENCE} (${page.confidence.toFixed(2)} ${page.type})`);
  }
  return segments;
}

export const LOW_CONFIDENCE = 'low confidence';

export function unflag(segment: Segment, about: string): void {
  segment.reviewReasons = segment.reviewReasons.filter((r) => !r.includes(about));
  segment.needsReview = segment.reviewReasons.length > 0;
}

export function flag(segment: Segment, reason: string): void {
  segment.needsReview = true;
  segment.reviewReasons.push(reason);
}
