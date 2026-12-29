import { createHash } from 'node:crypto';
import { CLAIRIC_MODEL } from './clairic';
import { CLEF_MODEL } from './clef';
import { READER_MODEL } from './reader';
import { WorkersAiClient } from './workers-ai.client';

const TYPE = 'discharge_summary';

/**
 * Stands in for Workers AI in load tests (FAKE_AI=true), so heavy traffic costs nothing.
 * Only the network call is replaced: limits per minute, retries, PDF work and memory stay
 * real. Times and tokens follow a real 6-page file of 2026-12-28. The answers are made up,
 * and the same page always gets the same one.
 */
export class FakeAi extends WorkersAiClient {
  /** Kept apart in the usage records, and without a price. */
  protected override recordedAs(model: string): string {
    return `fake/${model.split('/').pop()}`;
  }

  protected override async send(model: string, body: string): Promise<Response> {
    const { ms, result } = answer(model, JSON.parse(body) as Record<string, any>, createHash('sha1').update(body).digest().readUInt32BE());
    await new Promise((resolve) => setTimeout(resolve, ms * (0.8 + 0.4 * Math.random()))); // never quite the same, as in real life
    return Response.json({ success: true, result });
  }
}

/** `seed` is a number that belongs to this request. */
function answer(model: string, input: Record<string, any>, seed: number): { ms: number; result: unknown } {
  if (model === CLEF_MODEL) {
    const types = Object.keys(input.questions.doc_type.criteria);
    return {
      ms: 220,
      result: {
        // About every second page starts a new document.
        answers: { doc_type: { choice: types.includes(TYPE) ? TYPE : types[0], confidence: 0.95 }, starts_document: { noul: seed % 2 ? 0.95 : 0.05 } },
        usage: { input_tokens: 1259 },
      },
    };
  }
  if (model === CLAIRIC_MODEL) {
    const answers = Object.fromEntries(Object.keys(input.fields).map((name) => [name, { value: 'Made up', confidence: 0.95 }]));
    return { ms: 880, result: { answers, usage: { input_tokens: 4457, passes: 1 } } };
  }
  if (model === READER_MODEL) {
    const tokens = 280 + (seed % 440); // the more text on a page, the longer it takes
    const page = {
      title: 'Made-up page',
      details: Array.from({ length: 12 }, (_, i) => ({ label: `Label ${i + 1}`, value: `Value ${seed % 1000}` })),
      tables: [{ title: 'Items', columns: ['Item', 'Amount'], rows: Array.from({ length: 10 }, (_, i) => [`Item ${i + 1}`, `${i + 1}00`]) }],
      notes: ['This text was made up for a load test. '.repeat(Math.ceil(tokens / 12))],
    };
    return { ms: 500 + tokens * 17, result: chat(page, 1176, tokens) };
  }
  // The explanation of a file's documents; load tests ask nothing else of these models.
  const { documents = [] } = JSON.parse(input.messages.at(-1).content) as { documents?: { document: number }[] };
  const tokens = 530 * Math.max(documents.length, 1);
  const explained = documents.map(({ document }) => ({ document, name: 'Made-up document', summary: 'This document was made up for a load test.', dates: [], amounts: [], actions: [] }));
  return { ms: tokens * 5.3, result: chat({ documents: explained }, 690 * Math.max(documents.length, 1), tokens) };
}

const chat = (content: unknown, prompt_tokens: number, completion_tokens: number) => ({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens, completion_tokens } });
