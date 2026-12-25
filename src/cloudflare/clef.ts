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
      state: 'One page from an uploaded file that may hold several documents, such as identity, medical, insurance, financial, work or household papers.',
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
            'Is this the first page of a new document? A first page shows whose document it is or what it is, with a letterhead, a document title, ' +
            "a person's name and contact details, or the opening of a letter. A page that opens with a section heading such as Skills, Education, " +
            'Projects or Terms, or in the middle of a list, continues the page before it and is not a first page.',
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
