# document-intelligence: setup notes

Says what each document in a file is, and copies out what it says.
Handles mixed PDF bundles. Runs beside Emailroom and never slows its ingestion.

- **Classify:** `@cf/cloudflare/clef-2`, one page image per call.
- **Segment:** consecutive pages of one type become one document.
- **Read everything:** `@cf/mistralai/mistral-small-3.1-24b-instruct`, one call per page: all
  labels and values, tables and notes, as printed. Needs no configuration, so unknown
  documents are read too. Set `"extract": "fields_only"` on a type to switch it off.
- **Named fields:** `@cf/cloudflare/clairic` (preview), one call per document whose type lists
  `fields`. For values that need a fixed name and a confidence.
- **Compare:** each result with the range printed next to it (`comparisons`). Code compares;
  `@cf/deepseek-ai/deepseek-v4.1-flash-1214` (needs Workers Paid) only picks the part of a longer
  range that applies to the patient, and a limit that is not printed there is refused.
  Each compared result gets a `level`: `attention`, `borderline` (the report's own borderline
  band, or within 5% of a limit) or `normal`. In a `lab_report` it also gets a body `area`
  and a health `topic`, chosen by the same model from the test's name alone.
  `COMPARE=false` switches it off; `MATCH_MODEL` changes the model.
- **Insights:** what the document means for its owner (`insights`), by the same DeepSeek model.
  `"insights"` on a type picks the kind: `document` (the default: summary, dates, amounts, what it
  asks for), `resume` (a review for the person's level) or `none`; `"focus"` says what to look for.
  Documents of type `other`, or of an unsure type, also get a `name`, such as "Warranty card".
  Names, contacts and long numbers are removed from the text first (`src/pipeline/redact.ts`), as
  far as they can be recognised. A remark, date or amount that the text does not hold is dropped.
  Identity documents never go to this model. `INSIGHTS=false` switches it off.
- **Checks:** a high/low mark that disagrees with its printed range, a result that cannot be
  compared, or one with no unit or range, marks the document for review.

Document types and their fields live in MongoDB: the `application_configurations`
document with `usage: "document_types"` (start from
`mongo/document-types.sample.json`). It is read once at startup, so restart after
editing it. A missing, inactive or invalid document stops the service.

## Test with your own bundles

    npm install
    cp .env.example .env      # fill in the CLOUDFLARE_* and R2_* values
    npm run try -- r2://bucket/path/bundle.pdf

Paths: `r2://bucket/key`, a bare key (uses `R2_BUCKET`), an R2 S3-API URL,
`s3://bucket/key`, or `file:/path/to.pdf`.

To get a score, copy `bundles.example.json` to `bundles.json`, mark the page
ranges by hand, then run `npm run try -- --bundles bundles.json`.

Set `EXTRACT=false` to test classification alone; it costs far fewer neurons.

## Run against the queue

    ./scripts/run-local.sh

Needs MongoDB running, and these in `.env`: `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_API_TOKEN`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `QUEUE_ENABLED=true`, `SQS_QUEUE_URL`,
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `MONGO_URI`, `MONGO_DB_NAME`.

## Patient data

Pages are sent to Cloudflare Workers AI. Use masked or approved documents.
`results/`, `samples/`, `*.pdf`, `bundles.json` and `.env` are git-ignored.
Field values are written to result files and MongoDB, never to logs.

## Run as a service

`npm run build && npm start` serves `/health`. With `QUEUE_ENABLED=true` it
consumes Emailroom's output queue and writes to the `email_ai_results` collection.

- Emailroom must have `push_to_downstream_queue` on.
- Nothing else may read that queue.
- Give the queue a redrive policy (DLQ) and 14-day retention.
- When the daily free quota runs out, polling pauses until 00:00 UTC.

## Deploy to Cloudflare

Plain Workers cannot run this (native PDF renderer, continuous queue polling),
so it runs as a [Cloudflare Container](https://developers.cloudflare.com/containers/):
`worker/index.ts` checks the queue every minute: it starts one instance when messages
are waiting and stops it after five quiet minutes, so idle time is not billed.

Other Workers in the account can call it through a service binding to the `Analyzer`
entrypoint. That also starts the container, returns the result, and stores nothing:

- `POST /analyze` with the file as the raw body: for any caller.
- `POST /analyze/object` with `{ "bucket", "key" }`: for files already in R2. The
  bucket must be listed in `ANALYZE_BUCKETS` (`wrangler.jsonc`), and the R2 key must
  be allowed to read it. folio uses this one.

Before the first deploy:

- Workers Paid plan.
- A MongoDB reachable from the internet, with Emailroom writing to the same one.
- Docker running (wrangler builds the image locally).

Then:

    npx wrangler login
    cp .env.production.example .env.production   # fill it in
    npm run deploy                               # first: creates the Worker
    npm run secrets                              # then: uploads .env.production
    npm run logs

Until the secrets exist, each cron run logs which ones are missing.
`GET /health` shows `stopped`, `starting` or `ok`.
Stop any local copy first: two consumers share the queue's messages.

The container scheduling policy used here (`durable_object`) is in public beta.

## Not done yet

Metrics.

`npm test` runs without any credentials.
