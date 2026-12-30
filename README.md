# document-intelligence

[![ci](https://github.com/bhuvism/document-intelligence/actions/workflows/ci.yaml/badge.svg)](https://github.com/bhuvism/document-intelligence/actions/workflows/ci.yaml)

Send it a PDF with mixed pages: a bill, a lab report, an identity card. It finds out where each
document starts, what it is and what it says, and returns that as JSON.

Reading a page takes an AI model seconds, and every model has a limit of calls per minute. So the
real work of this project is everything around the models: **what happens when 100 files arrive at
once, a container dies, or an account runs into a limit.**

TypeScript · NestJS · Cloudflare Workers, Containers, Durable Objects, R2, D1 and Workers AI

## Results

About 100 scanned 6-page files sent at the same moment. Each test showed the next bottleneck:

| What limited it | What changed | All files done after | Files a minute, once busy |
|---|---|---|---|
| One container, 8 files at a time | *(start)* | 10 min 12 s | 10 |
| Places in the container | A second container, with one shared count of AI calls | 6 min 18 s | 18 |
| One model's limit of calls per minute | That model is only called where the caller needs it ¹ | 5 min 10 s | 23 |
| Half a processor core for 8 files | A full core | **3 min 56 s** | **28** |

No file failed in any of these tests.

How to read this: the AI was **simulated**, with the response times of a real run, so the tests cost
almost nothing. Limits, PDF work and memory were real, on Cloudflare. Each row is one run.
¹ From this row on, the files got no written explanation. With explanations, the limit is still 18 a minute.

**Does it last?** At 20 files a minute for 55 minutes, all 1,103 files finished. The typical file took 28 s of
work at the start and 27 s at the end, and none waited longer than a second. Memory peaked at about 570 MB of
3 GB and went down again under full load, so nothing suggests a leak.

**And when everything crashes?** At 20 files a minute, both containers were killed at the same moment, with
10 files in progress. New containers started within seconds, the 10 files started again, and all 100 files
of the test finished. The slowest took 82 s instead of about 31 s, and after about a minute and a half
everything was back to normal.

The method and all tests are in [docs/LOAD-TEST.md](docs/LOAD-TEST.md).

## Architecture

```mermaid
flowchart LR
    app["Calling app"]
    api["Worker<br/>private entrypoint"]
    board["Job board<br/>Durable Object + SQLite"]
    r2[("R2<br/>files, results")]
    pool["Containers<br/>2, with 8 files each<br/>started when needed"]
    limits["Shared call counter<br/>Durable Object"]
    ai["Workers AI<br/>a model for each step"]
    usage[("D1<br/>tokens, cost")]
    app -->|"file → job ID<br/>job ID → result"| api
    api -->|"add job"| board
    api --> r2
    board -->|"when a place is free"| pool
    board -->|"store result"| r2
    pool -->|"1. may I call?"| limits
    pool -->|"2. read pages"| ai
    pool -.->|"every minute"| usage
```

Inside a container, a file goes through fixed steps, each with the model that suits it:

**sort the pages** → **read named fields** → **copy out everything** → **compare lab results with their ranges** → **explain**

Every step is described in [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Decisions and their price

**A job board instead of a plain queue.** It has to know how many files each container holds, let a
small app pass a busy one, recognise a file sent twice, and tell a caller how its job is doing.
*Price:* one object coordinates everything, and retries are my own code to maintain.

**Work may be repeated, but not lost.** Jobs and files are stored before anything starts. If a
container dies, its jobs go back to their old place in line, for three tries in all. A last try runs
alone, so a file that crashes containers takes no other file down.
*Price:* the AI calls of an interrupted file are paid for twice.

**Eight files per container.** A file mostly waits for models, so one at a time wastes the container.
Memory sets the upper end: eight 60-page scans peaked at 1.3 GB of 3 GB.
*Price:* the files share one core. With half a core, that was the bottleneck.

**One count of AI calls for all containers.** The limits are per account, so two containers that each
count for themselves would go over. A call that is over the limit waits instead of failing.
*Price:* one extra question before every call, about 0.01 s when the container is not busy. If the
counter does not answer, each container keeps to its share of the limit.

**A fixed workflow, not an agent.** The steps are the same for every file, so there is nothing for a
model to decide. Cost and time stay predictable, and a mistake can be traced to one step. Models read
and recognise; code compares, calculates and drops quotes, dates and numbers that are not in the document.
*Price:* a new kind of task needs new code.

## What each file costs

Every AI call is recorded with its page, model, tokens and waiting time, but never with a file name or
any text. `npm run usage` turns that into the cost of each job and page. Thirty real 3-page files
cost **just under 1 cent each** in AI calls, at list prices.

An app that needs less pays less. In a local test with simulated AI, the same 6-page file took:

| The app asks for | Time |
|---|---|
| Everything | 40 s |
| No explanation for ordinary documents | 27 s |
| Only classification and named fields | 9 s |

## Try it

You need Node.js 24 and Docker. The tests need neither an account nor a database:

```bash
npm ci
npm test
```

To read a made-up file:

```bash
cp .env.example .env

# MongoDB, with the sample document types
docker run -d --name di-mongo -p 27017:27017 mongo:7
until docker exec di-mongo mongosh --quiet --eval "db.version()" >/dev/null 2>&1; do sleep 1; done
docker exec -i di-mongo mongoimport --quiet -d emailroom -c application_configurations < mongo/document-types.sample.json

node scripts/make-sample.mjs
FAKE_AI=true CLOUDFLARE_ACCOUNT_ID=none CLOUDFLARE_API_TOKEN=none npm run try -- file:samples/synthetic-bundle.pdf
```

This uses simulated AI, so the answers are made up. For real ones, put your Cloudflare account ID and a
token with the **Workers AI** permission in `.env`, and leave out the three settings before
`npm run try`. Pages are then sent to Cloudflare, so use only made-up or approved documents.

Deploying, settings and limits: [docs/SETUP.md](docs/SETUP.md). The pipeline: [docs/DEPLOY.md](docs/DEPLOY.md).

## Not proven yet

- **More than an hour of steady load.** The longest test ran for 55 minutes.
- **Real AI under heavy load.** Simulated AI cannot show how Workers AI itself behaves then.
- **More than about 37 files a minute.** There the next model's limit is reached, and only Cloudflare can raise it.
- **Accuracy at scale.** It was checked on small, mostly made-up sets.

## Where to look

| | |
|---|---|
| [worker/job-store.ts](worker/job-store.ts) | who gets the next free place, retries, repeated requests |
| [worker/ai-limits.ts](worker/ai-limits.ts), [src/cloudflare/call-book.ts](src/cloudflare/call-book.ts) | the shared count of AI calls |
| [src/pipeline/document.pipeline.ts](src/pipeline/document.pipeline.ts) | the steps of a file |
| [src/cloudflare/fake-ai.ts](src/cloudflare/fake-ai.ts), [load-test/](load-test) | how load is tested without paying for AI |
