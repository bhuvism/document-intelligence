# Load tests

They send made-up files to a **copy** of this service, so the live one is not disturbed.

```text
k6 on your Mac
  │  HTTPS, with a key: sends a file, gets a job ID, asks for the result every 3 seconds
  ▼
document-intelligence-load-test     holds the made-up files (load-test/)
  │  private link, as app "load-test-a" or "load-test-b"
  ▼
document-intelligence-test          the same code, own containers and usage records
  │                                 (wrangler.test.jsonc); never reads the email queue
  ▼
fake AI, or Workers AI
```

## Set up

Needs Docker running, `npx wrangler login`, k6 (`brew install k6`) and a filled-in `.env.production`.

    npm run loadtest:setup             # fake AI
    npm run loadtest:setup -- real     # real AI; run the first one to go back

It can be repeated. Run it again after changing the code, or the tests measure the old version.
The address and the key are kept in `load-test/.env`, which git ignores.

## Fake or real AI

- **Fake** replaces only the calls to the models. It waits about as long as they do and gives
  made-up answers. The limits per minute, the PDF work and the memory are real. It costs only the
  container's running time. It cannot show how Cloudflare itself behaves under load.
- **Real** costs about $0.002 a page, and shares the account's limits with the live service: a big
  test slows down real users. Real AI needs `REAL=yes`, and `spike`, `steady` and `apps` refuse it.

## Tests

| Command | Question | AI | Takes |
|---|---|---|---|
| `npm run loadtest -- single` | How do time and cost grow with pages? | either; real about $0.35 | 10-20 min |
| `npm run loadtest -- rising` | From how many files a minute do they wait? | either; real about $1.80 | 12 min and the queue |
| `npm run loadtest -- spike` | 100 files at one moment: wait, or fail? | fake | about 10 min |
| `npm run loadtest -- steady` | One hour: does time or memory keep growing? | fake | 1 hour |
| `npm run loadtest -- apps` | Does one busy app slow down another? | fake | about 5 min |

Settings go behind the name:

- `FILE=scan-20`: the file for all tests except `single`, normally `scan-6`. Files are `clear-` or `scan-` with 1, 6, 20 or 60 pages.
- `FILES=clear-1,scan-6`: the list for `single`.
- `COUNT=50`: files sent at once in `spike` and `apps`.
- `EXPLAIN=special EXTRACT=fields`: what the files are needed for (SETUP.md, "What an app needs"). The made-up
  files are ordinary documents, so `special` calls DeepSeek for none of them.
- `RATE=10 MINUTES=60`: `steady`. `UPTO=30 MINUTES=3`: `rising`, in steps of 5 a minute.

**Crash test:** does a file survive when its container dies? Start this:

    npm run loadtest -- steady RATE=20 MINUTES=5 EXPLAIN=special

After two minutes, run this in another terminal:

    npm run loadtest -- crash

It ends all containers of the test copy at once and says how many files they were working on. No file may
fail. The interrupted ones show many seconds "waiting", because that includes the lost try. The command
works only with fake AI, so never on the live service.

A deploy is no crash test: a busy Durable Object keeps its old code for up to five minutes, and a
container is only replaced after that, if the code or a setting changed.

Each test first sends one small file, which wakes the container and is not counted.

## Results

k6 prints each file, then the typical time, the time that 95% stay under, and the longest wait
for a free place. A request that gets no answer is repeated, and counted. Two minutes later the usage records are there too:

    npm run usage -- --test
    npm run usage -- job <id> --test

Memory: Cloudflare dashboard > Containers > document-intelligence-test.

Every file is sent through `POST /jobs` with a key of its own, or the same made-up file would be one single job.

## Remove

    npx wrangler delete -c load-test/wrangler.jsonc --env-file /dev/null
    npx wrangler delete -c wrangler.test.jsonc --env-file /dev/null
    npx wrangler d1 delete document-intelligence-test-usage --env-file /dev/null
    npx wrangler r2 bucket delete document-intelligence-test-jobs --env-file /dev/null   # once it is empty
