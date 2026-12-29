import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { neuronsFor } from '../usage/prices';
import { WorkersAiClient } from './workers-ai.client';

interface ChatResult {
  choices?: { message?: { content?: unknown } }[];
  response?: unknown;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** The model answered, but not in a usable form. */
export class BadAnswerError extends Error {}

/** Asks the matching model one question about some data, answered as JSON. */
@Injectable()
export class Matcher {
  constructor(
    private readonly ai: WorkersAiClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** `careful` uses the stronger model with a little reasoning, for questions that need knowledge of medicine. */
  async ask(prompt: string, data: unknown, schema: object, { careful = false, maxTokens = 4000 } = {}): Promise<{ answer: unknown; neurons: number }> {
    const model = careful ? this.config.CLAIM_MODEL : this.config.MATCH_MODEL;
    let neurons = 0;
    for (let attempt = 1; ; attempt++) {
      const result = await this.ai.run<ChatResult>(model, {
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: JSON.stringify(data) },
        ],
        // Reasoning is on by default: many times slower and dearer, and no more accurate for simple questions.
        reasoning_effort: careful ? 'low' : 'none',
        temperature: 0,
        max_tokens: careful ? 12_000 : maxTokens,
        response_format: { type: 'json_schema', json_schema: { name: 'answer', schema } },
      });
      const { prompt_tokens = 0, completion_tokens = 0 } = result.usage ?? {};
      neurons += neuronsFor(model, prompt_tokens, completion_tokens);
      try {
        return { answer: parseAnswer(result.choices?.[0]?.message?.content ?? result.response), neurons };
      } catch (err) {
        if (attempt === 2) throw err; // a cut-off answer is rare, and the next one is usually whole
      }
    }
  }
}

/** Errors never quote the answer: errors are logged. */
export function parseAnswer(answer: unknown): unknown {
  if (typeof answer !== 'string') return answer;
  try {
    return JSON.parse(answer.replace(/^\s*```(?:json)?|```\s*$/g, ''));
  } catch {
    throw new BadAnswerError('the matching model returned incomplete JSON');
  }
}
