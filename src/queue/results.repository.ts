import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { MongoClient, type Collection, type Db } from 'mongodb';
import { APP_CONFIG, type AppConfig } from '../config/config';
import type { DocumentResult } from '../pipeline/document.pipeline';

export interface StoredAttachment {
  file_guid: string;
  s3_bucket?: string;
  s3_key?: string;
}

const RESULTS = 'email_ai_results';

/** Reads Emailroom's email documents; writes only to its own collection. */
@Injectable()
export class ResultsRepository implements OnModuleInit, OnModuleDestroy {
  private client?: MongoClient;
  private db!: Db;
  private emails!: Collection;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async onModuleInit(): Promise<void> {
    if (!this.config.QUEUE_ENABLED) return;
    this.client = new MongoClient(this.config.MONGO_URI, { maxPoolSize: 8, minPoolSize: 0, maxIdleTimeMS: 300_000 });
    await this.client.connect();
    this.db = this.client.db(this.config.MONGO_DB_NAME);
    // Must match the collection email-reader writes to.
    this.emails = this.db.collection('emails');
    await this.db.collection(RESULTS).createIndex({ mongo_id: 1, file_guid: 1 }, { unique: true });
  }

  async onModuleDestroy(): Promise<void> {
    await this.client?.close();
  }

  async attachments(mongoId: string): Promise<StoredAttachment[]> {
    const doc = await this.emails.findOne({ mongo_id: mongoId }, { projection: { attachments: 1 } });
    if (!doc) throw new Error(`no email document for mongo_id=${mongoId}`);
    return (doc.attachments ?? []) as StoredAttachment[];
  }

  async alreadyDone(mongoId: string, fileGuid: string): Promise<boolean> {
    return !!(await this.db.collection(RESULTS).findOne({ mongo_id: mongoId, file_guid: fileGuid }, { projection: { _id: 1 } }));
  }

  async save(mongoId: string, fileGuid: string, outcome: { result: DocumentResult } | { error: string }): Promise<void> {
    await this.db.collection(RESULTS).updateOne(
      { mongo_id: mongoId, file_guid: fileGuid },
      { $set: { ...outcome, processed_at: new Date() } },
      { upsert: true },
    );
  }
}
