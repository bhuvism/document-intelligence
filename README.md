# document-intelligence

Finds out what each document in a file is, and copies out what it says.

## 1. Run it locally

You need Node.js 22 or newer, Docker, and a Cloudflare API token with the **Workers AI**
permission. Pages are sent to Cloudflare Workers AI, so use made-up or approved documents.

```bash
npm install
cp .env.example .env      # fill in CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN

# MongoDB, with the sample document types
docker run -d --name di-mongo -p 27017:27017 mongo:7
until docker exec di-mongo mongosh --quiet --eval "db.version()" >/dev/null 2>&1; do sleep 1; done
docker exec -i di-mongo mongoimport --quiet -d emailroom -c application_configurations < mongo/document-types.sample.json

# Make a sample PDF and read it
node scripts/make-sample.mjs
npm run try -- file:samples/synthetic-bundle.pdf
```

The full result is written to `results/`.

Ask Claude to run it without any hassle.

## 2. How it works, end to end

```text
WORK ARRIVES, one of two ways
A. Email attachments                       B. Another Worker, such as Folio
SQS queue { mongo_id }                     POST /analyze/object { bucket, key }
  │  1. A timer checks the queue             │  1. Comes over a private service binding
  │     every minute                         │     (POST /analyze takes the file itself;
  │                                          │     POST /analyze/read stops after step 8
  │                                          │     and skips 6 and 7: it only copies pages)
  └────────────────────┬─────────────────────┘
                       ▼
Worker (worker/index.ts)
  │     B can also send a job (POST /jobs or /jobs/object): it gets an ID at once and asks for the
  │     result later (GET /jobs/<id>). The job board starts it again after a crash or restart
  │  2. Starts a container if none has a free place (up to CONTAINERS), and stops it after 5 quiet minutes
  ▼
Containers (NestJS): each works on up to 8 files at once, the others wait their turn.
  │     Before every AI call they ask the Worker, which counts the calls of all of them together
  ├──► MongoDB               3. At startup: loads the document types and their fields
  ├──► R2 or S3              4. Reads the file
  │  5. Turns every page into an image
  ▼
CLASSIFY: clef-2, one call per page
  │  6. Which type is this page? Does a new document start here?
  │  7. Neighbouring pages of one document are joined
  ▼
READ EVERYTHING: mistral-small-3.1, one call per page
  │  8. Copies out details, tables and notes as printed. Needs no configuration,
  │     and is skipped for types set to "fields_only", such as identity papers
  ▼
NAMED FIELDS: clairic, one or more calls per document
  │  9. Only for types that list fields: fixed names, with a confidence
  ▼
COMPARE: results against the range printed on the report itself
  │ 10. Code reads plain ranges and does all the comparing. For longer ones ("Men 13-17,
  │     Women 12-15") deepseek-v4.1-flash picks the part for the patient's sex and age;
  │     it is sent no name and no result. Unclear means "check", never a guess
  │     Lab reports: each result is graded (attention, borderline, normal) and the model
  │     places each test name on a part of the body, for the summary in Folio
  ▼
EXPLAIN: what each document means for its owner
  │     Only as far as the calling app needs it: every document, only lab reports and resumes, or none
  │ 11. Explains each document: names and contacts are removed from its text, then deepseek,
  │     in one call for the whole file,
  │     writes a summary, dates and to-dos, reviews a resume, or names an "other" document.
  │     Code drops whatever the text does not hold. ID cards are never sent
  ▼
CHECK
  │ 12. Marks a document for review: low confidence, a high/low mark that does not
  │     match its range, a result with no unit or range, or a page that failed
  ▼
RESULT
  ├──► A. MongoDB "email_ai_results"   13. Saved, then the queue message is deleted
  └──► B. Returned to the caller       13. Nothing is stored; for a job, the result for one day

USAGE of every AI call, on all paths
  │ 14. Model, page, tokens, neurons, seconds and waiting time. Never a file name or any text
  ├──► `usage` in the reply to B
  └──► D1 database: the Worker collects the records every minute (npm run usage)

CLAIM QUESTIONS from Folio, which need judgement but no file
POST /claims/match    Bill lines + agreed items → which item is each line, and is it already
  │                   part of a package? GLM 5.3 answers, DeepSeek answers independently, and
  │                   a line is "sure" only if both name the same item. No patient name, no amounts
POST /claims/fields   Printed amounts with labels → which one is the co-pay, the TDS and so on.
                      The answer is a position in the list, so an amount cannot be made up
```
