import { Injectable } from '@nestjs/common';
import { WorkersAiClient } from './workers-ai.client';

export const CLAIRIC_MODEL = '@cf/cloudflare/clairic';

export interface ExtractedField {
  value: unknown;
  confidence: number | null;
}

export interface Extraction {
  fields: Record<string, ExtractedField>;
  /** clairic reports that some answer is invalid or incomplete. */
  truncated: boolean;
  inputTokens: number;
  passes: number;
}

export type ExtractionSource =
  | { pdf: Buffer }
  | { images: { data: Buffer; mime: string }[] };

interface ClairicResult {
  answers: Record<string, { value: unknown; confidence?: number }>;
  truncated?: boolean;
  usage?: { input_tokens?: number; passes?: number };
}

@Injectable()
export class ClairicExtractor {
  constructor(private readonly ai: WorkersAiClient) {}

  async extract(source: ExtractionSource, fields: Record<string, unknown>): Promise<Extraction> {
    const media =
      'pdf' in source
        ? { documents: [{ content_type: 'application/pdf', base64: source.pdf.toString('base64') }] }
        : { images: source.images.map((i) => ({ content_type: i.mime, base64: i.data.toString('base64') })) };
    const result = await this.ai.run<ClairicResult>(CLAIRIC_MODEL, { model: 'clairic', fields, ...media });
    return {
      fields: Object.fromEntries(
        Object.entries(result.answers).map(([name, a]) => [name, { value: a.value, confidence: a.confidence ?? null }]),
      ),
      truncated: result.truncated ?? false,
      inputTokens: result.usage?.input_tokens ?? 0,
      passes: result.usage?.passes ?? 0,
    };
  }
}
