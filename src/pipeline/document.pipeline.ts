import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClairicExtractor, type ExtractionSource, type ExtractedField } from '../cloudflare/clairic';
import { ClefClassifier } from '../cloudflare/clef';
import { PageReader, type PageContent } from '../cloudflare/reader';
import { QuotaExhaustedError } from '../cloudflare/workers-ai.client';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { DOC_TYPES, type DocTypes } from '../doc-types/doc-types';
import { detectKind, renderPages, slicePdf, type Page } from '../pdf/pdf';
import { tableProblems } from './checks';
import { flag, segmentPages, type ClassifiedPage, type Segment } from './segment';

// Stated limits of clairic and of clef-2 / clairic pricing.
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_PAGES_PER_CALL = 32;
const NEURONS_PER_M_TOKENS = 21_818;
// Reading a page takes many seconds, so several are read at once.
const PAGES_READ_AT_ONCE = 4;

/** Everything on the document as printed, with the page each part came from. */
export interface SegmentContent {
  details: (PageContent['details'][number] & { page: number })[];
  tables: (PageContent['tables'][number] & { page: number })[];
  notes: { page: number; text: string }[];
}

export interface SegmentResult extends Segment {
  /** The printed title, useful above all for documents of type "other". */
  title?: string;
  /** The fields listed for this type, under fixed names and with a confidence. */
  fields?: Record<string, ExtractedField>;
  content?: SegmentContent;
}

export interface DocumentResult {
  pageCount: number;
  segments: SegmentResult[];
  pages: ClassifiedPage[];
  usage: { classifyTokens: number; extractTokens: number; extractPasses: number; readNeurons: number; estimatedNeurons: number };
}

@Injectable()
export class DocumentPipeline {
  private readonly log = new Logger(DocumentPipeline.name);
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly classifier: ClefClassifier,
    private readonly extractor: ClairicExtractor,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DOC_TYPES) private readonly types: DocTypes,
    private readonly reader: PageReader,
  ) {}

  /**
   * One document at a time, in order of arrival: email attachments and direct
   * requests share this container, and two large scans do not fit in its memory.
   * Pass a function to load the file only when its turn comes.
   */
  process(source: Buffer | (() => Promise<Buffer>)): Promise<DocumentResult> {
    const result = this.last.then(async () => this.run(typeof source === 'function' ? await source() : source));
    this.last = result.catch(() => undefined);
    return result;
  }

  /** Field values are patient data: they are returned, never logged. */
  private async run(file: Buffer): Promise<DocumentResult> {
    const rendered = await renderPages(file, this.config.RENDER_SCALE, this.config.MAX_PAGES);

    // One page at a time keeps well inside rate limits and stops at once on quota.
    const pages: ClassifiedPage[] = [];
    for (const page of rendered) {
      const c = await this.classifier.classifyPage(page.data, page.mime);
      pages.push({ number: page.number, ...c });
      this.log.log(`page ${page.number}/${rendered.length}: ${c.type} (${c.confidence.toFixed(2)})`);
    }

    const segments: SegmentResult[] = segmentPages(pages, {
      minConfidence: this.config.MIN_CONFIDENCE,
      newDocumentThreshold: this.config.NEW_DOCUMENT_THRESHOLD,
    });

    let extractTokens = 0;
    let extractPasses = 0;
    for (const segment of this.config.EXTRACT ? segments : []) {
      const fields = this.types[segment.type]?.fields ?? {};
      if (Object.keys(fields).length === 0) continue;
      try {
        const source = await this.sourceFor(file, rendered, segment);
        if (!source) continue;
        const extraction = await this.extractor.extract(source, fields);
        segment.fields = extraction.fields;
        extractTokens += extraction.inputTokens;
        extractPasses += extraction.passes;
        if (extraction.truncated) flag(segment, 'extraction incomplete');
      } catch (err) {
        if (err instanceof QuotaExhaustedError) throw err;
        flag(segment, 'some fields could not be extracted');
        this.log.error(`pages ${segment.pages.join('-')}: ${(err as Error).message}`);
      }
    }

    const readNeurons = this.config.EXTRACT ? await this.readEverything(rendered, segments) : 0;

    const classifyTokens = pages.reduce((sum, p) => sum + p.inputTokens, 0);
    return {
      pageCount: rendered.length,
      segments,
      pages,
      usage: {
        classifyTokens,
        extractTokens,
        extractPasses,
        readNeurons: Math.round(readNeurons),
        estimatedNeurons: Math.round(((classifyTokens + extractTokens) * NEURONS_PER_M_TOKENS) / 1_000_000 + readNeurons),
      },
    };
  }

  /** Fills `content` for each document whose type allows it. Returns the neurons used. */
  private async readEverything(rendered: Page[], segments: SegmentResult[]): Promise<number> {
    const work = segments
      .filter((s) => (this.types[s.type]?.extract ?? 'everything') === 'everything')
      .flatMap((segment) => rendered.filter((p) => p.number >= segment.pages[0] && p.number <= segment.pages[1]).map((page) => ({ segment, page })));
    const read = new Map<number, PageContent>();
    let neurons = 0;
    let next = 0;
    let stop = false;

    const worker = async () => {
      while (!stop && next < work.length) {
        const { segment, page } = work[next++]!;
        try {
          const result = await this.reader.read(page.data, page.mime);
          read.set(page.number, result.content);
          neurons += result.neurons;
          this.log.log(`page ${page.number}/${rendered.length}: read`);
        } catch (err) {
          if (err instanceof QuotaExhaustedError) {
            stop = true;
            throw err;
          }
          flag(segment, `page ${page.number}: could not be read in full`);
          this.log.error(`page ${page.number}: ${(err as Error).message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: PAGES_READ_AT_ONCE }, worker));

    for (const { segment, page } of work) {
      const content = read.get(page.number);
      if (!content) continue;
      const all = (segment.content ??= { details: [], tables: [], notes: [] });
      segment.title ||= content.title;
      all.details.push(...content.details.map((d) => ({ page: page.number, ...d })));
      all.tables.push(...content.tables.map((t) => ({ page: page.number, ...t })));
      all.notes.push(...content.notes.map((text) => ({ page: page.number, text })));
      for (const table of content.tables) for (const p of tableProblems(table)) flag(segment, `page ${page.number}, table ${p}`);
    }
    return neurons;
  }

  /** The segment as a small PDF if it fits clairic's limit, else as page images. */
  private async sourceFor(file: Buffer, rendered: Page[], segment: Segment): Promise<ExtractionSource | null> {
    const [first, last] = segment.pages;
    const end = Math.min(last, first + MAX_PAGES_PER_CALL - 1);
    if (end < last) flag(segment, `only pages ${first}-${end} were extracted (model page limit)`);

    if (detectKind(file) === 'pdf') {
      try {
        const slice = await slicePdf(file, first, end);
        if (slice.length <= MAX_FILE_BYTES) return { pdf: slice };
      } catch (err) {
        this.log.warn(`could not split PDF, sending page images: ${(err as Error).message}`);
      }
    }
    const images = rendered.filter((p) => p.number >= first && p.number <= end);
    const tooBig =
      images.some((p) => p.data.length > MAX_FILE_BYTES) ||
      images.reduce((sum, p) => sum + Math.ceil(p.data.length / 3) * 4, 0) > MAX_BODY_BYTES - 64 * 1024;
    if (tooBig) {
      flag(segment, 'too large for extraction; lower RENDER_SCALE or split the file');
      return null;
    }
    return { images: images.map((p) => ({ data: p.data, mime: p.mime })) };
  }
}
