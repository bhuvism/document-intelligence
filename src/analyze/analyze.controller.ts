import { Body, Controller, HttpCode, HttpException, Inject, Logger, Post } from '@nestjs/common';
import { z } from 'zod';
import { QuotaExhaustedError } from '../cloudflare/workers-ai.client';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { unreadableReason } from '../pdf/pdf';
import { DocumentPipeline, type SegmentResult } from '../pipeline/document.pipeline';
import { ObjectStore } from '../storage/object-store';

interface Reply {
  pageCount: number;
  segments: SegmentResult[];
}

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
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** The file itself, as the raw request body. Works for any caller, wherever it keeps files. */
  @Post()
  @HttpCode(200)
  async file(@Body() file: unknown): Promise<Reply> {
    if (!Buffer.isBuffer(file) || file.length === 0) throw new HttpException({ error: 'empty' }, 400);
    return this.reply(file);
  }

  /**
   * `{ bucket, key }` of a file in R2, downloaded only when its turn comes. The
   * bucket must be listed in ANALYZE_BUCKETS: the R2 key can also read email
   * attachments, which callers of this endpoint have no business with.
   */
  @Post('object')
  @HttpCode(200)
  async object(@Body() body: unknown): Promise<Reply> {
    const ref = objectRef.safeParse(body);
    if (!ref.success) throw new HttpException({ error: 'bad_request' }, 400);
    const { bucket, key } = ref.data;
    if (!this.config.ANALYZE_BUCKETS.includes(bucket)) throw new HttpException({ error: 'bucket_not_allowed' }, 403);
    return this.reply(() => this.store.read(`r2://${bucket}/${key}`));
  }

  private async reply(source: Buffer | (() => Promise<Buffer>)): Promise<Reply> {
    try {
      const { pageCount, segments, usage } = await this.pipeline.process(source);
      this.log.log(`analysed ${pageCount} page(s), ${segments.length} document(s), ~${usage.estimatedNeurons} neurons`);
      return { pageCount, segments };
    } catch (err) {
      // Codes, not messages: the caller decides what its users are told.
      const { name, message } = err as Error;
      const reason = unreadableReason(err);
      if (reason) throw new HttpException({ error: reason }, 422);
      if (err instanceof QuotaExhaustedError) throw new HttpException({ error: 'quota' }, 429);
      if (name === 'NoSuchKey') throw new HttpException({ error: 'not_found' }, 404);
      this.log.error(`analysis failed: ${name}: ${message}`);
      throw new HttpException({ error: name === 'AccessDenied' ? 'storage_access_denied' : 'failed' }, 500);
    }
  }
}
