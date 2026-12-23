# Open Brain REST Gateway

`open-brain-rest` is the Supabase Edge Function used by the Next.js dashboard for the non-Agent-Memory OB1 surfaces:

- Dashboard stats and recent thoughts
- Thoughts browse/detail/edit/delete
- Search
- Workflow kanban updates
- Duplicate review
- Audit review
- Add to Brain

Agent Memory stays in `integrations/agent-memory-api`. This gateway only handles the base `thoughts` operational surface.

## Required Secrets

Set these as Supabase function secrets:

| Secret | Use |
| --- | --- |
| `MCP_ACCESS_KEY` | Dashboard/API access key, sent as `x-brain-key` |
| `OPENROUTER_API_KEY` | Embeddings and metadata extraction |
| `SUPABASE_URL` | Provided automatically by Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | Provided automatically by Supabase |

## Required Database Shape

Apply the base OB1 schema plus:

- `schemas/enhanced-thoughts/schema.sql`
- `schemas/workflow-status/migration.sql`

The function expects `thoughts.id` to be a UUID. The dashboard now treats thought IDs as strings end to end.

## Endpoints

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/health` | GET | Auth/API health check |
| `/stats` | GET | Aggregate count, type, and topic stats |
| `/thoughts` | GET | Paginated thought browse with filters |
| `/thought/:id` | GET/PUT/DELETE | Detail, edit, delete |
| `/capture` | POST | Save one thought |
| `/search` | POST | Semantic or text search |
| `/duplicates` | GET | Near-duplicate scan |
| `/thought/:id/connections` | GET | Metadata-overlap connections |
| `/thought/:id/reflection` | GET/POST | Reflection reads/writes when the optional table exists |
| `/ingestion-jobs`, `/ingestion-jobs/:id` | GET | Smart-ingest jobs and their items |
| `/ingestion-jobs/:id/execute` | POST | Run a dry-run job through `smart-ingest` |
| `/ingest` | POST | Hand text to the `smart-ingest` function, which extracts thoughts |

## Restricted Thoughts

The gateway serves and stores only the `standard` and `personal` tiers. There is no opt-out: `exclude_restricted` is ignored if a client still sends it.

- Lists, search, stats, duplicates and connections leave restricted thoughts out. Opening one by ID, or its connections or reflections, returns `403`.
- Capture, ingest, update and reflection writes return `403` when they contain a secret (key, password, SSN, card number), set a restricted tier, or target a restricted thought. Nothing is stored or sent to the AI provider.
- Search `total` counts only up to one row past the current page, because a full count would reveal restricted matches. It is exact on the last page.
- `/ingest` forwards a client's `source_metadata` to `smart-ingest`, but returns `403` if it contains `sensitivity_tier` or `sensitivity`, whatever the value.
- `DELETE /thought/:id` does not check the tier.

`sensitivity.ts` is a copy of the check the MCP servers use; keep the copies identical.

Run the tests from this folder (Deno 2, no secrets, no live calls):

```bash
deno test --allow-env --allow-read --allow-sys --no-lock --no-check
```

## Deploy

From a Supabase workdir, copy or symlink this folder to `supabase/functions/open-brain-rest`, then deploy:

```bash
supabase functions deploy open-brain-rest --no-verify-jwt --use-api --project-ref YOUR_PROJECT_REF
```

The dashboard should point `NEXT_PUBLIC_API_URL` at:

```text
https://YOUR_PROJECT_REF.supabase.co/functions/v1/open-brain-rest
```

## Smoke Test

Run the live smoke harness against a deployed function:

```bash
OB1_REST_URL="https://YOUR_PROJECT_REF.supabase.co/functions/v1/open-brain-rest" \
OB1_REST_KEY="YOUR_MCP_ACCESS_KEY" \
node integrations/open-brain-rest/smoke/live-smoke.mjs
```

The smoke creates three temporary rows, verifies health, capture, browse, stats, text search, workflow update, duplicate scan, and audit filtering, then deletes the rows. Pass `--keep` only when you intentionally want to inspect the created rows.

## Dashboard Demo Seed

To seed the same data story used by the screenshot/PDF/video walkthrough:

```bash
OB1_REST_URL="https://YOUR_PROJECT_REF.supabase.co/functions/v1/open-brain-rest" \
OB1_REST_KEY="YOUR_MCP_ACCESS_KEY" \
node integrations/open-brain-rest/smoke/seed-dashboard-demo.mjs --apply
```

Run without `--apply` first for a dry run. The seed writes through `/capture`, so it exercises the real dashboard gateway and embedding path.

## Notes

- Duplicate review uses a local token-similarity scan in v1. It is intentionally simple and cheap for solo/small-team OB1 deployments.
- Semantic search and capture require `OPENROUTER_API_KEY`.
- Ingest routes need the `smart-ingest` function and the `schemas/smart-ingest` tables.
- Reflection routes are compatibility surfaces. If the optional table is missing, the dashboard still works for the core thoughts/workflow/search/audit surfaces.
