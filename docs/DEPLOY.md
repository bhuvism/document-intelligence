# Automatic deploys

```mermaid
flowchart LR
  PR[Pull request] --> T[Tests] & I[Build image and scan it]
  M[Merge to main] --> T2[Tests] & I2[Build, scan, store image]
  T2 & I2 --> S[Test copy + smoke test]
  S --> A{You approve}
  A --> P[Live service]
```

| File | What it does |
|---|---|
| `.github/workflows/ci.yaml` | The order of things for this project |
| `.github/workflows/deploy-cloudflare.yaml` | Deploys one image to one environment. Reusable: contains nothing about this project |
| `.github/workflows/rollback.yaml` | Goes back to an earlier version, by hand |
| `.github/dependabot.yml` | Weekly updates of actions, base image and packages |
| `scripts/pin-image.mjs` | Makes wrangler use the finished image instead of building one |
| `scripts/smoke.mjs` | Sends one made-up page to the test copy and waits for the result. Free: the AI is simulated |

## Set it up once

Until step 4, the pipeline only tests, builds, scans and stores.

**1. Both services exist.** The live one (see [SETUP.md](SETUP.md)) and the test copy (`npm run loadtest:setup`).
Settings of the service itself, such as `MONGO_URI`, stay in Cloudflare. GitHub never sees them.

**2. Two Cloudflare tokens only for deploys**, one for each environment. Dashboard → *Manage account* →
*Account API tokens* → *Create*. Each token has two policies:

| Policy | Permission | For |
|---|---|---|
| Specified Workers: only the Worker of this environment | Individual Workers: Editor | code, settings, schedule, rollback |
| Entire account | Containers: Edit | the image |
| Entire account | D1: Edit | the tables |

The Worker is `document-intelligence-test` for `staging` and `document-intelligence` for `production`, so the token
of the test copy cannot change the live Worker. The bucket needs no permission: connecting it is part of deploying
([Cloudflare's list](https://developers.cloudflare.com/workers/authorization/workers/)). That list does not mention
containers or Durable Objects; if a deploy reports a missing permission, add that one. The older `Workers Scripts: Edit`
still works, but covers every Worker in the account.

**3. Two environments in GitHub.** *Settings → Environments*:

| | `staging` | `production` |
|---|---|---|
| Required reviewers | none | you |
| Allow administrators to bypass | | off |
| Deployment branches | `main` only | `main` only |
| `CLOUDFLARE_DEPLOY_TOKEN` | yes | yes |
| `CLOUDFLARE_ACCOUNT_ID` | yes | yes |
| `LOAD_TEST_URL`, `LOAD_TEST_KEY` (from `load-test/.env`) | yes | no |

Add these as **environment** secrets, not as repository secrets. Those of `production` stay locked until you approve.
Leave "Prevent self-review" off if you work alone, or nobody can approve.

**4. Switch it on.** *Settings → Secrets and variables → Actions → Variables*: `DEPLOY_ENABLED` = `true`.

**5. Protect `main`.** *Settings → Rules → Rulesets*: require a pull request and the checks `test` and `image`.

## Every day

1. Open a pull request. Merge it when the checks are green.
2. The test copy is updated and checked.
3. GitHub asks for your approval. Approve, and exactly the tested image goes live.

If `main` has moved on by then, the older run refuses to deploy. Approve the newest one.

**Going back:** *Actions → rollback → Run workflow*, with the version ID from the summary of the deploy.
It restores code, settings and image, but **no data**, and it does not work across a change to the
Durable Object classes. Then undo the commit too, or the next deploy brings the fault back.

**Changing tables:** the tables are updated before the code, so for a moment the old code runs with the new
tables. Only add things. Remove a column in a later deploy, once nothing uses it.

**A deploy during work:** expect every deploy to replace the containers, because each build gets a new sha256.
Files in progress start again from the beginning, and their AI calls are paid for twice. Prefer a quiet moment.

## Why it is built this way

- **Build once.** `wrangler deploy` would build a new image for each environment, so the live one would never have
  been tested. Here the image is named by its sha256, which cannot point to anything else later.
- **Few rights.** Each job gets only the rights it needs. A pull request never gets a Cloudflare token.
- **Fixed versions.** Actions are named by commit, because a version tag can be moved to other code.
- **Fewer parts, fewer holes.** The final image has no npm. The first scan found 22 serious holes, all of them in npm.
- **The scan stops only for what can be fixed**: serious holes with a fix available. A new hole can therefore turn
  an unchanged project red. Usually the update from Dependabot solves it.

## Use it in another project

Copy `deploy-cloudflare.yaml` and `pin-image.mjs`, and call it:

```yaml
  production:
    needs: image
    permissions: { contents: read, packages: read }
    uses: ./.github/workflows/deploy-cloudflare.yaml
    with:
      environment: production
      config: wrangler.jsonc
      image: ${{ needs.image.outputs.image }}
      image-name: my-service
    secrets: inherit
```

It needs one container that uses `images`. For another cloud, the jobs `test` and `image` stay the same and only the
deploy file is replaced. Once three projects use it, move it to a repository of its own.
