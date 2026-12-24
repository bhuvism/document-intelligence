import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Inject, Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { parseObjectPath } from './object-path';

const MAX_OBJECT_BYTES = 100 * 1024 * 1024;

@Injectable()
export class ObjectStore {
  private readonly clients = new Map<'r2' | 's3', S3Client>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async read(path: string): Promise<Buffer> {
    const ref = parseObjectPath(path, this.config.R2_BUCKET);
    if (ref.store === 'file') return readFile(ref.path);

    const res = await this.client(ref.store).send(new GetObjectCommand({ Bucket: ref.bucket, Key: ref.key }));
    if ((res.ContentLength ?? 0) > MAX_OBJECT_BYTES) {
      throw new Error(`${path} is ${res.ContentLength} bytes; the limit is ${MAX_OBJECT_BYTES}`);
    }
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  private client(store: 'r2' | 's3'): S3Client {
    let client = this.clients.get(store);
    if (!client) {
      client = store === 'r2' ? this.r2() : this.s3();
      this.clients.set(store, client);
    }
    return client;
  }

  private r2(): S3Client {
    const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_ENDPOINT } = this.config;
    if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
      throw new Error('Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY to read r2:// paths');
    }
    return new S3Client({
      region: 'auto',
      endpoint: R2_ENDPOINT ?? `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      forcePathStyle: Boolean(R2_ENDPOINT),
      credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    });
  }

  private s3(): S3Client {
    const endpoint = this.config.S3_ENDPOINT;
    return new S3Client({
      region: this.config.AWS_REGION,
      ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    });
  }
}
