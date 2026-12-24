import { Inject, Injectable } from '@nestjs/common';
import { DOC_TYPES, type DocTypes } from '../doc-types/doc-types';
import { WorkersAiClient } from './workers-ai.client';

export const CLEF_MODEL = '@cf/cloudflare/clef-2';

export interface PageClassification {
  type: string;
  confidence: number;
  /** Probability that this page is the first page of a document. */
  startsDocument: number;
  inputTokens: number;
}

interface ClefResult {
  answers: {
    doc_type: { choice: string; confidence: number };
    starts_document: { noul: number };
  };
  usage?: { input_tokens?: number };
}

@Injectable()
export class ClefClassifier {
  constructor(
    private readonly ai: WorkersAiClient,
    @Inject(DOC_TYPES) private readonly types: DocTypes,
  ) {}

  async classifyPage(png: Buffer, mime = 'image/png'): Promise<PageClassification> {
    const result = await this.ai.run<ClefResult>(CLEF_MODEL, {
      model: 'clef-2',
      state: 'One page from an uploaded file that may hold several documents, such as medical, laboratory, insurance or identity papers.',
      images: [{ content_type: mime, base64: png.toString('base64') }],
      questions: {
        doc_type: {
          type: 'choice',
          instructions: 'What type of document is this page?',
          criteria: Object.fromEntries(Object.entries(this.types).map(([id, t]) => [id, t.description])),
        },
        starts_document: {
          type: 'noul',
          instructions:
            'Is this the first page of a document, for example with a letterhead, title or the opening of a letter?',
        },
      },
    });
    return {
      type: result.answers.doc_type.choice,
      confidence: result.answers.doc_type.confidence,
      startsDocument: result.answers.starts_document.noul,
      inputTokens: result.usage?.input_tokens ?? 0,
    };
  }
}
