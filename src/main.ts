import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AnalyzeController } from './analyze/analyze.controller';
import { PipelineModule, ConfigModule } from './app.module';
import { ClaimsController } from './claims/claims.controller';
import { APP_CONFIG, type AppConfig } from './config/config';
import { HealthController } from './health/health.controller';
import { QueueConsumer } from './queue/queue.consumer';
import { ResultsRepository } from './queue/results.repository';
import { UsageController } from './usage/usage.controller';

@Module({
  imports: [ConfigModule, PipelineModule],
  controllers: [HealthController, AnalyzeController, ClaimsController, UsageController],
  providers: [ResultsRepository, QueueConsumer],
})
class ServiceModule {}

async function main(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(ServiceModule);
  app.useBodyParser('raw', { type: 'application/octet-stream', limit: '25mb' });
  app.useBodyParser('json', { limit: '5mb' }); // an agreement can list thousands of items
  app.enableShutdownHooks();
  const config = app.get<AppConfig>(APP_CONFIG);
  await app.listen(config.PORT);
  new Logger('main').log(`listening on :${config.PORT}`);
}

void main();
