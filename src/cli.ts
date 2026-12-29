import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PipelineModule } from './app.module';
import { QuotaExhaustedError } from './cloudflare/workers-ai.client';
import { DocumentPipeline } from './pipeline/document.pipeline';
import { score, type ExpectedSegment } from './pipeline/scoring';
import { UsageLog } from './usage/usage';
import { ObjectStore } from './storage/object-store';

const USAGE = `Usage:
  npm run try -- r2://bucket/bundle.pdf [more paths...]
  npm run try -- --bundles bundles.json      (paths with expected boundaries, gives a score)`;

interface Bundle {
  path: string;
  expected?: ExpectedSegment[];
}

async function bundlesFrom(args: string[]): Promise<Bundle[]> {
  if (args[0] !== '--bundles') return args.map((path) => ({ path }));
  if (!args[1]) throw new Error(USAGE);
  return JSON.parse(await readFile(args[1], 'utf8')) as Bundle[];
}

async function main(): Promise<void> {
  const bundles = await bundlesFrom(process.argv.slice(2));
  if (bundles.length === 0) throw new Error(USAGE);

  const app = await NestFactory.createApplicationContext(PipelineModule, { abortOnError: false, logger: ['log', 'warn', 'error'] });
  const store = app.get(ObjectStore);
  const pipeline = app.get(DocumentPipeline);
  const usageLog = app.get(UsageLog);
  await mkdir('results', { recursive: true });

  try {
    for (const [index, bundle] of bundles.entries()) {
      console.log(`\n=== ${bundle.path}`);
      try {
        const file = await store.read(bundle.path);
        const { result, usage } = await usageLog.track({ app: 'cli', route: 'analyze', pageCount: (r) => r.pageCount }, () => pipeline.process(file));
        for (const s of result.segments) {
          const review = s.needsReview ? `  REVIEW: ${s.reviewReasons.join('; ')}` : '';
          console.log(`  pages ${s.pages.join('-')}  ${s.type}  ${s.confidence.toFixed(2)}${review}`);
        }
        console.log(`  ${result.pageCount} page(s) in ${usage.seconds} s, ~${Math.round(usage.neurons)} neurons (about $${usage.usd})`);
        console.table(usage.models.map((m) => ({ ...m, model: m.model.split('/').pop(), tasks: m.tasks.join(', ') })));
        console.table(usage.pages.flatMap((p) => p.models.map((m) => ({ page: p.page, ...m, model: m.model.split('/').pop(), shared: m.shared ? 'yes, estimate' : '' }))));
        if (bundle.expected) {
          const s = score(bundle.expected, result.segments);
          console.log(`  score: ${s.pagesCorrect}/${s.pagesTotal} pages, ${s.segmentsExact}/${s.segmentsTotal} exact segments`);
        }
        const out = join('results', `${index + 1}-${basename(bundle.path).replace(/[^\w.-]/g, '_')}.json`);
        await writeFile(out, JSON.stringify({ path: bundle.path, ...result, usage }, null, 2));
        console.log(`  full result (contains patient data): ${out}`);
      } catch (err) {
        process.exitCode = 1;
        console.error(`  FAILED: ${(err as Error).message}`);
        if (err instanceof QuotaExhaustedError) break;
      }
    }
  } finally {
    await app.close();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
