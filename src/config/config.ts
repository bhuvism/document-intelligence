import { z } from 'zod';

const bool = (fallback: boolean) =>
  z.enum(['true', 'false']).default(fallback ? 'true' : 'false').transform((v) => v === 'true');

const schema = z.object({
  CLOUDFLARE_ACCOUNT_ID: z.string().min(1, 'required'),
  CLOUDFLARE_API_TOKEN: z.string().min(1, 'required'),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_ENDPOINT: z.string().optional(), // only for tests against another S3-compatible store
  // Buckets that POST /analyze/object may read, separated by commas. None by default.
  ANALYZE_BUCKETS: z.string().default('').transform((v) => v.split(',').map((b) => b.trim()).filter(Boolean)),
  RENDER_SCALE: z.coerce.number().positive().default(1.2),
  MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.75),
  NEW_DOCUMENT_THRESHOLD: z.coerce.number().min(0).max(1).default(0.5),
  MAX_PAGES: z.coerce.number().int().positive().default(60),
  // Files worked on at the same time. Most of that time is spent waiting for the models.
  FILES_AT_ONCE: z.coerce.number().int().min(1).max(8).default(4),
  // Set by the Worker: how many containers share the AI limits, and where their calls are counted.
  CONTAINERS: z.coerce.number().int().min(1).default(1),
  AI_LIMITS_URL: z.string().optional(),
  // Calls a minute to each model that needs Workers Paid. Cloudflare allows 20 unless you have an agreement.
  PAID_MODEL_CALLS: z.coerce.number().int().positive().optional(),
  EXTRACT: bool(true),
  COMPARE: bool(true), // results against their printed ranges
  INSIGHTS: bool(true), // names "other" documents and explains what each one means
  MATCH_MODEL: z.string().default('@cf/deepseek-ai/deepseek-v4.1-flash-1214'),
  // Matches hospital bill lines to agreed rates; MATCH_MODEL then checks its choices.
  CLAIM_MODEL: z.string().default('@cf/zai-org/glm-5.3'),
  // Load tests only: made-up answers instead of Workers AI.
  FAKE_AI: bool(false),
  PORT: z.coerce.number().int().default(8090),
  QUEUE_ENABLED: bool(false),
  // Where Emailroom's attachments live. It records them as s3_bucket/s3_key even when that is R2.
  ATTACHMENT_STORE: z.enum(['r2', 's3']).default('r2'),
  AWS_REGION: z.string().default('ap-south-1'),
  SQS_QUEUE_URL: z.string().optional(),
  SQS_ENDPOINT: z.string().optional(),
  S3_ENDPOINT: z.string().optional(),
  MONGO_URI: z.string().min(1, 'required'),
  MONGO_DB_NAME: z.string().default('emailroom'),
});

const checked = schema.superRefine((c, ctx) => {
  if (!c.QUEUE_ENABLED) return;
  if (c.FAKE_AI) ctx.addIssue({ code: 'custom', path: ['FAKE_AI'], message: 'not allowed with QUEUE_ENABLED=true: made-up answers would be saved for real emails' });
  for (const key of ['SQS_QUEUE_URL'] as const) {
    if (!c[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'required when QUEUE_ENABLED=true' });
  }
});

export type AppConfig = z.infer<typeof schema>;

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // An empty line in .env means "not set", not an empty value.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const parsed = checked.safeParse(cleaned);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration (see .env.example):\n  ${problems.join('\n  ')}`);
  }
  return parsed.data;
}
