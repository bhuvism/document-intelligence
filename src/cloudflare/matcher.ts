import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { WorkersAiClient } from './workers-ai.client';

// deepseek-v4.1-flash: USD per million tokens / USD per neuron, from the Workers AI pricing page.
const NEURONS_PER_INPUT_TOKEN = 0.3 / 0.011 / 1000;
const NEURONS_PER_OUTPUT_TOKEN = 1.2 / 0.011 / 1000;

interface ChatResult {
  choices?: { message?: { content?: unknown } }[];
  response?: unknown;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Asks the matching model one question about some data, answered as JSON. */
@Injectable()
export class Matcher {
  constructor(
    private readonly ai: WorkersAiClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async ask(prompt: string, data: unknown, schema: object): Promise<{ answer: unknown; neurons: number }> {
    const result = await this.ai.run<ChatResult>(this.config.MATCH_MODEL, {
      messages: [
        { role: 'system', content: prompt },
        { role: 'user', content: JSON.stringify(data) },
      ],
      // Reasoning is on by default: many times slower and dearer, and no more accurate here.
      reasoning_effort: 'none',
      temperature: 0,
      max_tokens: 4000,
      response_format: { type: 'json_schema', json_schema: { name: 'answer', schema } },
    });
    const { prompt_tokens = 0, completion_tokens = 0 } = result.usage ?? {};
    return {
      answer: parseAnswer(result.choices?.[0]?.message?.content ?? result.response),
      neurons: prompt_tokens * NEURONS_PER_INPUT_TOKEN + completion_tokens * NEURONS_PER_OUTPUT_TOKEN,
    };
  }
}

/** Errors never quote the answer: errors are logged. */
export function parseAnswer(answer: unknown): unknown {
  if (typeof answer !== 'string') return answer;
  try {
    return JSON.parse(answer.replace(/^\s*```(?:json)?|```\s*$/g, ''));
  } catch {
    throw new Error('the matching model returned incomplete JSON');
  }
}
