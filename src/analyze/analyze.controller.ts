import { Body, Controller, Headers, HttpCode, HttpException, Inject, Logger, Post } from '@nestjs/common';
import { z } from 'zod';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { FULL, parseNeeds } from '../pipeline/needs';
import { DocumentPipeline, type ReadPage, type SegmentResult } from '../pipeline/document.pipeline';
import { ObjectStore } from '../storage/object-store';
import { UsageLog, type UsageReport } from '../usage/usage';
import { appFrom, jobFrom, orCode } from './errors';

interface Reply {
  pageCount: number;
  segments: SegmentResult[];
  /** What this file cost: tokens and neurons per model and per page. */
  usage: UsageReport;
}

type Sent = Record<string, string | undefined>;

const objectRef = z.object({ bucket: z.string().min(1), key: z.string().min(1).max(1024) });

/**
 * Analyses one document and returns the result; nothing is stored here. Only the
 * Worker can reach the container, so there is no login.
 */
@Controller('analyze')
export class AnalyzeController {
  private readonly log = new Logger(AnalyzeController.name);

  constructor(
    private readonly pipeline: DocumentPipeline,
    private readonly store: ObjectStore,
    private readonly usage: UsageLog,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** The file itself, as the raw request body. Works for any caller, wherever it keeps files. */
  @Post()
  @HttpCode(200)
  async file(@Body() file: unknown, @Headers() headers: Sent): Promise<Reply> {
    if (!Buffer.isBuffer(file) || file.length === 0) throw new HttpException({ error: 'empty' }, 400);
    return this.reply(file, headers);
  }

  /**
   * `{ bucket, key }` of a file in R2, downloaded only when its turn comes. The
   * bucket must be listed in ANALYZE_BUCKETS: the R2 key can also read email
   * attachments, which callers of this endpoint have no business with.
   */
  @Post('object')
  @HttpCode(200)
  async object(@Body() body: unknown, @Headers() headers: Sent): Promise<Reply> {
    const ref = objectRef.safeParse(body);
    if (!ref.success) throw new HttpException({ error: 'bad_request' }, 400);
    const { bucket, key } = ref.data;
    if (!this.config.ANALYZE_BUCKETS.includes(bucket)) throw new HttpException({ error: 'bucket_not_allowed' }, 403);
    return this.reply(() => this.store.read(`r2://${bucket}/${key}`), headers);
  }

  /** Copies out the pages of the file in the request body, and does nothing else with it. */
  @Post('read')
  @HttpCode(200)
  async read(@Body() file: unknown, @Headers('x-app') app?: string): Promise<{ pages: ReadPage[]; usage: UsageReport }> {
    if (!Buffer.isBuffer(file) || file.length === 0) throw new HttpException({ error: 'empty' }, 400);
    return orCode(this.log, async () => {
      const { result: { pages }, usage } = await this.usage.track({ app: appFrom(app), route: 'read', pageCount: (r) => r.pages.length }, () => this.pipeline.read(file));
      this.log.log(`read ${pages.length} page(s), ${summary(usage)}`);
      return { pages, usage };
    });
  }

  private reply(source: Buffer | (() => Promise<Buffer>), headers: Sent): Promise<Reply> {
    const needs = parseNeeds((name) => headers[`x-${name}`]) ?? FULL; // our Worker has checked them
    return orCode(this.log, async () => {
      const { result: { pageCount, segments }, usage } = await this.usage.track({ app: appFrom(headers['x-app']), route: 'analyze', pageCount: (r) => r.pageCount, ...jobFrom(headers['x-job'], headers['x-waited-ms']) }, () => this.pipeline.process(source, needs));
      this.log.log(`analysed ${pageCount} page(s), ${segments.length} document(s), ${summary(usage)}`);
      return { pageCount, segments, usage };
    });
  }
}

const summary = (u: UsageReport) => `~${Math.round(u.neurons)} neurons, ${u.seconds} s after waiting ${u.waitSeconds} s (job ${u.job})`;
