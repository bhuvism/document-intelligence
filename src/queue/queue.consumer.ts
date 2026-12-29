import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient, ChangeMessageVisibilityCommand, type Message } from '@aws-sdk/client-sqs';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { QuotaExhaustedError } from '../cloudflare/workers-ai.client';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { unreadableReason } from '../pdf/pdf';
import { DocumentPipeline } from '../pipeline/document.pipeline';
import { ObjectStore } from '../storage/object-store';
import { UsageLog } from '../usage/usage';
import { ResultsRepository } from './results.repository';

const VISIBILITY_SECONDS = 900;

export function msUntilNextUtcDay(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime();
}

/**
 * Consumes Emailroom's output queue ({ mongo_id }). One message at a time: it is
 * a separate service, so being slow only grows the queue, never slows ingestion.
 * Failed messages are left to SQS to redeliver; the queue's redrive policy
 * moves repeat failures to the DLQ.
 */
@Injectable()
export class QueueConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger(QueueConsumer.name);
  private readonly abort = new AbortController();
  private sqs?: SQSClient;
  private loop?: Promise<void>;

  constructor(
    private readonly pipeline: DocumentPipeline,
    private readonly store: ObjectStore,
    private readonly results: ResultsRepository,
    private readonly usage: UsageLog,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.QUEUE_ENABLED) {
      this.log.log('queue consumer disabled (QUEUE_ENABLED=false)');
      return;
    }
    const endpoint = this.config.SQS_ENDPOINT;
    this.sqs = new SQSClient({ region: this.config.AWS_REGION, ...(endpoint ? { endpoint } : {}) });
    this.log.log(`consuming ${this.config.SQS_QUEUE_URL!.split('/').pop()} (attachments from ${this.config.ATTACHMENT_STORE})`);
    this.loop = this.run();
  }

  async onApplicationShutdown(): Promise<void> {
    this.abort.abort();
    await this.loop;
  }

  private async run(): Promise<void> {
    while (!this.abort.signal.aborted) {
      try {
        const { Messages } = await this.sqs!.send(
          new ReceiveMessageCommand({
            QueueUrl: this.config.SQS_QUEUE_URL,
            MaxNumberOfMessages: 1,
            WaitTimeSeconds: 20,
            VisibilityTimeout: VISIBILITY_SECONDS,
          }),
          { abortSignal: this.abort.signal },
        );
        for (const message of Messages ?? []) await this.handle(message);
      } catch (err) {
        if (this.abort.signal.aborted) break;
        this.log.error(`receive failed: ${(err as Error).message}`);
        await this.sleep(5_000);
      }
    }
  }

  private async handle(message: Message): Promise<void> {
    try {
      const { mongo_id: mongoId } = JSON.parse(message.Body ?? '{}') as { mongo_id?: string };
      if (!mongoId) throw new Error('message has no mongo_id');
      const attachments = await this.results.attachments(mongoId);
      this.log.log(`mongo_id=${mongoId}: ${attachments.length} attachment(s)`);
      for (const att of attachments) {
        if (!att.s3_bucket || !att.s3_key || (await this.results.alreadyDone(mongoId, att.file_guid))) continue;
        const file = await this.readAttachment(att.s3_bucket, att.s3_key);
        try {
          const { result } = await this.usage.track({ app: 'emailroom', route: 'email', pageCount: (r) => r.pageCount }, () => this.pipeline.process(file));
          await this.results.save(mongoId, att.file_guid, { result });
          const found = result.segments.map((s) => `${s.type}[${s.pages.join('-')}]${s.needsReview ? '(review)' : ''}`);
          this.log.log(`mongo_id=${mongoId} saved: ${found.join(', ')} ~${result.usage.estimatedNeurons} neurons`);
        } catch (err) {
          // Retrying cannot fix an unreadable file: record it and move on.
          if (!unreadableReason(err)) throw err;
          await this.results.save(mongoId, att.file_guid, { error: (err as Error).message });
          this.log.warn(`mongo_id=${mongoId} unreadable attachment: ${(err as Error).message}`);
        }
      }
      await this.sqs!.send(new DeleteMessageCommand({ QueueUrl: this.config.SQS_QUEUE_URL, ReceiptHandle: message.ReceiptHandle }));
    } catch (err) {
      if (err instanceof QuotaExhaustedError) {
        await this.pauseForQuota(message);
        return;
      }
      this.log.error(`message ${message.MessageId} failed, will be redelivered: ${(err as Error).message}`);
    }
  }

  /**
   * An uploader whose endpoint URL ends in the bucket name stores objects under
   * "<bucket>/<key>" while recording only "<key>". Try that before giving up.
   */
  private async readAttachment(bucket: string, key: string): Promise<Buffer> {
    const base = `${this.config.ATTACHMENT_STORE}://${bucket}`;
    try {
      return await this.store.read(`${base}/${key}`);
    } catch (err) {
      if ((err as Error).name !== 'NoSuchKey') throw err;
      this.log.warn(`key not found, trying it under "${bucket}/" (check the uploader's S3 endpoint)`);
      return this.store.read(`${base}/${bucket}/${key}`);
    }
  }

  /** Hand the message back and stop polling, so quota errors never push it to the DLQ. */
  private async pauseForQuota(message: Message): Promise<void> {
    const wait = msUntilNextUtcDay(new Date()) + 60_000;
    this.log.warn(`daily neuron quota used up; pausing ${Math.round(wait / 60_000)} minutes`);
    await this.sqs!.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.config.SQS_QUEUE_URL,
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout: 0,
      }),
    ).catch(() => undefined);
    await this.sleep(wait);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.abort.signal.addEventListener('abort', done);
    });
  }
}
