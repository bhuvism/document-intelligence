import { MongoClient } from 'mongodb';
import { z } from 'zod';

export const BLANK_TYPE = 'blank_page';
export const OTHER_TYPE = 'other';

const fieldSpec = z.looseObject({ type: z.string() });
const schema = z.record(
  z.string().regex(/^[a-z0-9_]+$/),
  z.object({
    description: z.string().min(1),
    // Copy out all content, or only the fields listed below.
    extract: z.enum(['everything', 'fields_only']).default('everything'),
    fields: z.record(z.string(), fieldSpec).default({}),
    // "document" explains it, "resume" reviews it, "none" leaves it alone.
    insights: z.enum(['document', 'resume', 'none']).default('document'),
    // What the explanation should look for, such as "notice period and deposit".
    focus: z.string().optional(),
  }),
);

export type DocTypes = z.infer<typeof schema>;

export const DOC_TYPES = Symbol('DOC_TYPES');

export const DOC_TYPES_USAGE = 'document_types';
const APP_CONFIG_COLLECTION = 'application_configurations';

const appConfig = z.object({
  isactive: z.boolean(),
  configuration: z.object({ types: schema }),
});

/**
 * Validates the application_configurations document. Anything wrong stops the
 * service: classifying with a partial list would silently mislabel documents.
 */
export function parseDocTypes(document: unknown): DocTypes {
  const where = `${APP_CONFIG_COLLECTION} document with usage "${DOC_TYPES_USAGE}"`;
  if (!document) throw new Error(`No ${where}; insert mongo/document-types.sample.json`);
  const parsed = appConfig.safeParse(document);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid ${where}:\n  ${problems.join('\n  ')}`);
  }
  if (!parsed.data.isactive) throw new Error(`The ${where} has isactive=false`);

  const types = parsed.data.configuration.types;
  if (!types[OTHER_TYPE]) {
    throw new Error(`The ${where} must define "${OTHER_TYPE}", or unknown documents get forced into a real type`);
  }
  const count = Object.keys(types).length;
  if (count < 2 || count > 255) throw new Error(`clef-2 needs 2 to 255 types, found ${count}`);
  return types;
}

/** Read once at startup, on a connection that is closed straight after. */
export async function loadDocTypes(uri: string, dbName: string): Promise<DocTypes> {
  const client = new MongoClient(uri, { maxPoolSize: 1, serverSelectionTimeoutMS: 10_000 });
  try {
    await client.connect();
    return parseDocTypes(
      await client.db(dbName).collection(APP_CONFIG_COLLECTION).findOne({ usage: DOC_TYPES_USAGE }),
    );
  } finally {
    await client.close();
  }
}
