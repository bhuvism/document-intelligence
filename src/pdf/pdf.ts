import { PDFDocument } from 'pdf-lib';

export interface Page {
  /** 1-based. */
  number: number;
  data: Buffer;
  mime: string;
}

export type SourceKind = 'pdf' | 'image/png' | 'image/jpeg' | 'image/webp';

/** Why a file can never be analysed, or null if the error may pass on a retry. */
export function unreadableReason(err: unknown): 'too_many_pages' | 'unreadable' | null {
  const message = (err as Error).message;
  if (/MAX_PAGES/.test(message)) return 'too_many_pages';
  return /Unsupported file type|Invalid PDF|encrypted|password/i.test(message) ? 'unreadable' : null;
}

/** Decided by content, not by file name: attachment names are unreliable. */
export function detectKind(file: Buffer): SourceKind {
  if (file.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  if (file.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (file.toString('latin1', 0, 4) === 'RIFF' && file.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  throw new Error('Unsupported file type: only PDF, PNG, JPEG and WebP are handled');
}

// The renderer keeps each page's decoded images until the PDF is closed (about
// 15 MB for an A4 scan at 200 dpi), so it is reopened every few pages.
const PAGES_PER_OPEN = 2;

export async function renderPages(file: Buffer, scale: number, maxPages: number): Promise<Page[]> {
  const kind = detectKind(file);
  if (kind !== 'pdf') return [{ number: 1, data: file, mime: kind }];

  const { pdf } = await import('pdf-to-img'); // ESM-only package
  const pages: Page[] = [];
  let total = 1; // the real count is read on the first open
  while (pages.length < total) {
    const document = await pdf(file, { scale });
    try {
      total = document.length;
      if (total > maxPages) throw new Error(`PDF has ${total} pages; MAX_PAGES is ${maxPages}`);
      const end = Math.min(total, pages.length + PAGES_PER_OPEN);
      for (let number = pages.length + 1; number <= end; number++) {
        pages.push({ number, data: await document.getPage(number), mime: 'image/png' });
      }
    } finally {
      await document.destroy();
    }
  }
  return pages;
}

/** A new PDF holding pages first..last (1-based, inclusive). */
export async function slicePdf(file: Buffer, first: number, last: number): Promise<Buffer> {
  const source = await PDFDocument.load(file);
  const target = await PDFDocument.create();
  const indices = Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);
  for (const page of await target.copyPages(source, indices)) target.addPage(page);
  return Buffer.from(await target.save());
}
