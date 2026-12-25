import { Global, Module } from '@nestjs/common';
import { ClairicExtractor } from './cloudflare/clairic';
import { ClefClassifier } from './cloudflare/clef';
import { Advisor } from './cloudflare/advisor';
import { BodyMapper } from './cloudflare/body-mapper';
import { Matcher } from './cloudflare/matcher';
import { RangePicker } from './cloudflare/range-picker';
import { PageReader } from './cloudflare/reader';
import { WorkersAiClient } from './cloudflare/workers-ai.client';
import { APP_CONFIG, loadConfig, type AppConfig } from './config/config';
import { DOC_TYPES, loadDocTypes } from './doc-types/doc-types';
import { DocumentPipeline } from './pipeline/document.pipeline';
import { ObjectStore } from './storage/object-store';

@Global()
@Module({
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadConfig() },
    {
      provide: DOC_TYPES,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) => loadDocTypes(c.MONGO_URI, c.MONGO_DB_NAME),
    },
  ],
  exports: [APP_CONFIG, DOC_TYPES],
})
export class ConfigModule {}

/** Everything the test CLI needs: no queue (MongoDB only for the document types). */
@Module({
  imports: [ConfigModule],
  providers: [WorkersAiClient, ClefClassifier, ClairicExtractor, PageReader, Matcher, RangePicker, BodyMapper, Advisor, ObjectStore, DocumentPipeline],
  exports: [ObjectStore, DocumentPipeline],
})
export class PipelineModule {}
