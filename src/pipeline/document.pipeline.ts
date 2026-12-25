import { Inject, Injectable, Logger } from '@nestjs/common';
import { Advisor } from '../cloudflare/advisor';
import { BodyMapper } from '../cloudflare/body-mapper';
import { ClairicExtractor, type ExtractionSource, type ExtractedField } from '../cloudflare/clairic';
import { ClefClassifier } from '../cloudflare/clef';
import { RangePicker } from '../cloudflare/range-picker';
import { PageReader, type PageContent } from '../cloudflare/reader';
import { QuotaExhaustedError } from '../cloudflare/workers-ai.client';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { DOC_TYPES, OTHER_TYPE, type DocTypes } from '../doc-types/doc-types';
import { detectKind, renderPages, slicePdf, type Page } from '../pdf/pdf';
import { tableProblems } from './checks';
import { compareResults, type Comparison } from './compare';
import { addKnownDates, type Insights } from './insights';
import { patientFrom } from './patient';
import { redactedText } from './redact';
import { flag, LOW_CONFIDENCE, segmentPages, unflag, type ClassifiedPage, type Segment } from './segment';

// Stated limits of clairic and of clef-2 / clairic pricing.
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_PAGES_PER_CALL = 32;
const NEURONS_PER_M_TOKENS = 21_818;
// Reading a page takes many seconds, so several are read at once.
const PAGES_READ_AT_ONCE = 4;
const LAB_REPORT = 'lab_report';
const DOCUMENTS_EXPLAINED_AT_ONCE = 4;
/** Too little text to say anything about. */
const MIN_TEXT = 40;

/** Everything on the document as printed, with the page each part came from. */
export interface SegmentContent {
  details: (PageContent['details'][number] & { page: number })[];
  tables: (PageContent['tables'][number] & { page: number })[];
  notes: { page: number; text: string }[];
}

export interface SegmentResult extends Segment {
  /** What kind of document this is, where its type is "other" or unsure, such as "Warranty card". */
  name?: string;
  /** The printed title, useful above all for documents of type "other". */
  title?: string;
  /** The fields listed for this type, under fixed names and with a confidence. */
  fields?: Record<string, ExtractedField>;
  content?: SegmentContent;
  /** Results against the ranges printed on the document itself. */
  comparisons?: Comparison[];
  insights?: Insights;
}

export interface DocumentResult {
  pageCount: number;
  segments: SegmentResult[];
  pages: ClassifiedPage[];
  usage: { classifyTokens: number; extractTokens: number; extractPasses: number; readNeurons: number; compareNeurons: number; insightNeurons: number; estimatedNeurons: number };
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
    private readonly ranges: RangePicker,
    private readonly body: BodyMapper,
    private readonly advisor: Advisor,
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
        if (extraction.truncated) {
          const missing = Object.entries(extraction.fields).filter(([, f]) => f.value === null).map(([name]) => name.replaceAll('_', ' '));
          flag(segment, missing.length > 0 ? `could not read: ${missing.join(', ')}` : 'extraction incomplete');
        }
      } catch (err) {
        if (err instanceof QuotaExhaustedError) throw err;
        flag(segment, 'some fields could not be extracted');
        this.log.error(`pages ${segment.pages.join('-')}: ${(err as Error).message}`);
      }
    }

    const readNeurons = this.config.EXTRACT ? await this.readEverything(rendered, segments) : 0;

    const compareNeurons = this.config.COMPARE ? await this.compare(segments) : 0;

    const insightNeurons = this.config.INSIGHTS ? await this.explain(segments) : 0;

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
        compareNeurons: Math.round(compareNeurons),
        insightNeurons: Math.round(insightNeurons),
        estimatedNeurons: Math.round(((classifyTokens + extractTokens) * NEURONS_PER_M_TOKENS) / 1_000_000 + readNeurons + compareNeurons + insightNeurons),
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

  /** Fills `comparisons` for documents that print ranges. Returns the neurons used. */
  private async compare(segments: SegmentResult[]): Promise<number> {
    let neurons = 0;
    for (const segment of segments) {
      if (!segment.content) continue;
      const { comparisons, problems } = await compareResults(segment.content.tables, patientFrom(segment.content.details), async (questions, patient) => {
        try {
          const picked = await this.ranges.pick(questions, patient);
          neurons += picked.neurons;
          return picked.limits;
        } catch (err) {
          if (err instanceof QuotaExhaustedError) throw err;
          this.log.error(`pages ${segment.pages.join('-')}: ranges not compared: ${(err as Error).message}`);
          return []; // these results become "check"; the rest of the document stands
        }
      });
      if (comparisons.length > 0) segment.comparisons = comparisons;
      if (comparisons.length > 0 && segment.type === LAB_REPORT) neurons += await this.placeOnBody(segment, comparisons);
      for (const problem of problems) flag(segment, problem);
    }
    return neurons;
  }

  /**
   * Fills `insights`, and `name` for documents of type "other". An extra: if it
   * fails, the rest of the result stands and nothing is flagged.
   */
  private async explain(segments: SegmentResult[]): Promise<number> {
    let neurons = 0;
    const today = new Date();
    const one = async (segment: SegmentResult) => {
      const type = this.types[segment.type];
      const kind = type?.insights ?? 'document';
      if (kind === 'none' || segment.comparisons?.some((c) => c.level)) return; // graded results are the summary
      const text = redactedText(segment, { hideTitle: kind === 'resume' });
      if (text.length < MIN_TEXT) return;
      try {
        if (kind === 'resume') {
          const result = await this.advisor.resume(text, today);
          segment.insights = result.insights;
          neurons += result.neurons;
          return;
        }
        // An unsure type is not passed on as a fact, and the document gets a name of its own.
        const known = segment.type !== OTHER_TYPE && segment.confidence >= this.config.MIN_CONFIDENCE;
        const result = await this.advisor.document(text, { type: known ? type!.description : null, today, ...(type?.focus ? { focus: type.focus } : {}) });
        segment.insights = addKnownDates(result.insights, segment.fields ?? {}, this.config.MIN_CONFIDENCE);
        if (!known && result.name) segment.name = result.name;
        if (segment.type === OTHER_TYPE && segment.name) unflag(segment, LOW_CONFIDENCE); // its real type is now known
        neurons += result.neurons;
      } catch (err) {
        if (err instanceof QuotaExhaustedError) throw err;
        this.log.error(`pages ${segment.pages.join('-')}: no insights: ${(err as Error).message}`);
      }
    };
    for (let i = 0; i < segments.length; i += DOCUMENTS_EXPLAINED_AT_ONCE) {
      await Promise.all(segments.slice(i, i + DOCUMENTS_EXPLAINED_AT_ONCE).map(one));
    }
    return neurons;
  }

  /** Only used to present results, so a failure leaves them unplaced and changes nothing else. */
  private async placeOnBody(segment: Segment, comparisons: Comparison[]): Promise<number> {
    try {
      const { places, neurons } = await this.body.map(comparisons.map((c) => c.test));
      for (const c of comparisons) Object.assign(c, places.get(c.test) ?? { area: 'general', topic: 'other' });
      return neurons;
    } catch (err) {
      if (err instanceof QuotaExhaustedError) throw err;
      this.log.error(`pages ${segment.pages.join('-')}: tests not placed: ${(err as Error).message}`);
      return 0;
    }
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
