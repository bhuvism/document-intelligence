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
- **Claims:** `POST /claims/match` and `POST /claims/fields` answer Folio's questions about hospital
  claims. `CLAIM_MODEL` (`@cf/zai-org/glm-5.3`, low reasoning) decides and `MATCH_MODEL` checks it.
  A match also says which further items the line names (`also`), and whether the item covers more than this line (`part`).
  Chosen on 91 made-up bill lines: over three runs of each set GLM named one wrong rate, which the
  second opinion is there to catch. DeepSeek with reasoning was as accurate, but about ten times slower.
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
entrypoint. That also starts the container. Best is to send a **job**: the answer comes at once,
and nothing is lost if a connection breaks or the container restarts. folio sends its documents this way.

| Request | Answer |
|---|---|
| `POST /jobs`, the file as the raw body (up to 25 MB) | `202 { job, state }` |
| `POST /jobs/object`, `{ "bucket", "key" }` of a file in R2 | `202 { job, state }` |
| `GET /jobs/<id>` | `{ job, state }`; `result` once `done`, `error` if `failed` |
| `DELETE /jobs/<id>` | `204`: job, file and result are gone |

- **States:** `waiting`, `working`, `done`, `failed`. Ask every few seconds.
- **Same request, same job:** sending the same file again within a day of its result gives the same
  job, so its AI calls are not paid for twice. An `Idempotency-Key` header decides instead what is
  the same; use a new key to have a file read again. A failed job may simply be sent again.
- **Only what is needed:** see "What an app needs" below. The same file for other needs is another job.
- **Private to each app:** the app is the name on its service binding, so give every app its own.
  Another app's job is `404`. Apps without a name share `unknown`.
- **Fair:** the app with the fewest files in progress goes first, then order of arrival.
- **Interruptions:** if the container crashes, restarts or does not start, the job is tried again, up
  to three times, the last time alone in case the file itself is the cause. Then: `failed`, `unavailable`.
  Work in progress starts from the beginning, so its AI calls are paid for again.
- **Patient data:** the file is deleted when its job ends, the result one day later. Whatever is
  left behind goes after 7 days, by a rule on the bucket. `DELETE` removes both sooner.

`worker/job-api.ts` answers the requests, `worker/job-board.ts` hands out the work (a Durable Object
with the list in its own database), `worker/job-store.ts` holds the rules.

These keep one connection open until the result is there, and store nothing. A file whose connection
breaks, or that takes over 12 minutes with its waiting time, gets no answer:

- `POST /analyze` with the file as the raw body: for any caller.
- `POST /analyze/object` with `{ "bucket", "key" }`: for files already in R2. The
  bucket must be listed in `ANALYZE_BUCKETS` (`wrangler.jsonc`), and the R2 key must
  be allowed to read it. The same goes for `/jobs/object`.
- `POST /analyze/read` with the file as the raw body: only copies out each page, with the
  text stored in the PDF beside it. No sorting, fields or insights. folio uses it for tariffs.

Before the first deploy:

- Workers Paid plan.
- A MongoDB reachable from the internet, with Emailroom writing to the same one.
- Docker running (wrangler builds the image locally).

Then:

    npx wrangler login
    cp .env.production.example .env.production   # fill it in
    npm run bucket:remote                        # the place for files and results of jobs
    npm run deploy                               # creates the Worker
    npm run db:remote                            # creates the tables for usage records
    npm run secrets                              # then: uploads .env.production
    npm run logs

After this first time, GitHub can do it: [DEPLOY.md](DEPLOY.md).

Until the secrets exist, each cron run logs which ones are missing.
`GET /health` shows `stopped`, `starting` or `ok`.
Stop any local copy first: two consumers share the queue's messages.

The container scheduling policy used here (`durable_object`) is in public beta.

## What an app needs

Sorting the pages and reading the named fields always happen. The rest is up to the app, and
what is left out costs nothing (`src/pipeline/needs.ts`):

| Setting | Value | Meaning |
|---|---|---|
| `explain` | `all` (usual) | every document gets a summary, key dates and actions; resumes get a review |
| | `special` | only lab reports and resumes |
| | `none` | no document, so DeepSeek is never called; lab ranges that only a model can read stay open |
| `extract` | `everything` (usual) | all details, tables and notes on the pages |
| | `fields` | only the named fields; a document that is explained is still read in full |

An app sets its usual choice on its service binding, next to its name:

    "props": { "app": "claims-batch", "explain": "special", "extract": "fields" }

One request can ask for something else: `POST /jobs?explain=all&extract=everything`. This also works on
`/jobs/object`, `/analyze` and `/analyze/object`. A wrong word in the request is `400 bad_request`, and
in the binding `500 bad_settings`. A type's own `extract` and `insights` settings in MongoDB still apply:
an identity card is never explained. Folio uses `explain: "special"` and gets everything read.

An app that sends many ordinary documents should use `special` or `none`: DeepSeek allows only 18
calls a minute (see "Scaling").

## Tokens and cost

Every AI call is measured: model, task, pages, tokens in and out, neurons, working time,
waiting time and retries. No file name, storage key or document text is kept.

- **In the reply:** `/analyze`, `/analyze/object` and `/analyze/read` return `usage`, with totals per model
  and per page. A call about several pages is divided equally among them and marked `shared`,
  so that part is an estimate.
- **Stored for 90 days:** the Worker collects the records every minute and saves them in the D1
  database `document-intelligence-usage` (`migrations/`): `jobs`, `calls`, and the view
  `page_usage` with one row per page and call. This includes email attachments and jobs that
  failed. A container that crashes or is replaced loses about a minute of records.
  (Analytics Engine was tried first, but it kept only 5 of the 17 records of one file.)
- **Reading them** (with your `wrangler login`; the token in `.env` is only for Workers AI):

      npm run usage                # the last day: per model, per app, latest jobs
      npm run usage -- 7           # the last 7 days
      npm run usage -- job <id>    # one file, page by page; the id is in the reply and the list

- **Cost of a job and of a page** (`scripts/cost.mjs`), at list prices and before the amounts
  included in Workers Paid:
  - *AI:* the neurons of its calls.
  - *Container:* memory, disk, processor and Durable Object for the seconds it worked. Jobs that
    overlap share those seconds, and the pages of a job share them equally. Processor use is not
    measured, so it is taken as fully used: this part is the most it can be.
  - *Not in a job's cost:* the quiet minutes before the container stops, shown on their own line;
    and requests, storage and traffic, which are far smaller.
- **Who is asking:** a calling Worker names itself on its service binding with
  `"props": { "app": "folio" }`. Without it, its work is listed as `unknown`.
- Neurons are worked out from the prices in `src/usage/prices.ts`. The Cloudflare bill decides.

## Load tests

See [LOAD-TEST.md](LOAD-TEST.md).

## Scaling

One container works on `FILES_AT_ONCE` files (8), because nearly all of the time is spent
waiting for the models. PDFs are still opened one at a time: that is the step that needs memory.
In load tests with fake AI and half a processor core, one container did about 11 typical 6-page
files a minute. Two containers with a full core each (`vcpu` in `worker/instance.ts`) did about 28,
with `explain: "special"`. The README has the results of each step.

- `memoryMib` in `worker/instance.ts` (3 GB) has room for 8: eight 60-page scans of 43 MB peaked at
  1,318 MB. More than 8 needs a new measurement, because running out of memory stops every
  file in progress.
- `src/cloudflare/call-book.ts` keeps each model below its calls per minute. A call over the
  limit waits instead of failing. DeepSeek allows 20 a minute, so all documents of
  a file are explained in one call (up to 8 documents or 48,000 characters). Lab reports and
  resumes need calls of their own. It is still the first limit that a busy service meets.

**Several containers.** `CONTAINERS` in `wrangler.jsonc` (2) is how many may run at once. The job
board fills the first one before it uses the next, so in quiet times only one runs. Each stops
after 5 quiet minutes. Emails and requests that are not jobs always go to the first.

**One count of AI calls.** Cloudflare's limits are per account, so `worker/ai-limits.ts` counts the
calls of all containers together. A container asks it before every call, at an address that exists
only inside the container. If there is no answer, it keeps to its share of the limit.

**How far this goes.** What each limit allows for typical 6-page files, with one DeepSeek call each:

| Limit | Files a minute |
|---|---|
| Two containers, a full core each | about 28 |
| DeepSeek, 18 calls a minute | 18, counting only files that are explained |
| clairic, 150 | about 37 |
| mistral-small-3.1, 270 | 45 |

If every file is explained, more than two containers help only with a higher DeepSeek limit. For apps with
`explain: "special"`, raise `CONTAINERS`: one for every 8 files in progress. Cloudflare raises it through the
form on its [limits page](https://developers.cloudflare.com/workers-ai/platform/limits/). Then set
`PAID_MODEL_CALLS` (a tenth below the new number) and raise `CONTAINERS`.

**Moving from one container:** `npm run db:remote` first (usage records now name the container),
then `npm run deploy`.

## Not done yet

Metrics.

`npm test` runs without any credentials.
