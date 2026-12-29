import { Global, Module } from '@nestjs/common';
import { ClairicExtractor } from './cloudflare/clairic';
import { ClefClassifier } from './cloudflare/clef';
import { Advisor } from './cloudflare/advisor';
import { BillMatcher } from './cloudflare/bill-matcher';
import { BodyMapper } from './cloudflare/body-mapper';
import { FakeAi } from './cloudflare/fake-ai';
import { FieldPicker } from './cloudflare/field-picker';
import { Matcher } from './cloudflare/matcher';
import { RangePicker } from './cloudflare/range-picker';
import { PageReader } from './cloudflare/reader';
import { WorkersAiClient } from './cloudflare/workers-ai.client';
import { APP_CONFIG, loadConfig, type AppConfig } from './config/config';
import { DOC_TYPES, loadDocTypes } from './doc-types/doc-types';
import { DocumentPipeline } from './pipeline/document.pipeline';
import { ObjectStore } from './storage/object-store';
import { UsageLog } from './usage/usage';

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
  providers: [
    { provide: WorkersAiClient, inject: [APP_CONFIG], useFactory: (c: AppConfig) => (c.FAKE_AI ? new FakeAi(c) : new WorkersAiClient(c)) },
    ClefClassifier, ClairicExtractor, PageReader, Matcher, RangePicker, BodyMapper, Advisor, BillMatcher, FieldPicker, ObjectStore, DocumentPipeline, UsageLog,
  ],
  exports: [UsageLog, ObjectStore, DocumentPipeline, BillMatcher, FieldPicker],
})
export class PipelineModule {}
