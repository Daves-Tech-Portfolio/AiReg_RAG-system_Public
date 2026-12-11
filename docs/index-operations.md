# Index operations and experiments

[Back to the Index README](../README.md) · [Architecture](architecture.md) · [Source-change workflow](source-change-pr.md)

Use these commands on an isolated local database or the intended protected environment. Check each section for scope and credentials.

## Foundation checks

Requires Node.js 24 and Docker Compose. Run from the repository root.

```sh
cp .env.example .env
npm ci
docker compose up -d --wait
npm run db:migrate
npm test
npm run test:storage
npm run dev
```

In another terminal, run `curl -fsS http://127.0.0.1:3000/api/health`.
This route reports application liveness, release and request ID. Run the
separate storage check on an isolated environment to verify pgvector and
durability across connections. Run migrations with the direct migration role
and use the pooled runtime URL in hosted environments. CI uses only fixture
credentials. Production and preview credentials belong in server-side
environment settings.

## Official source fixture

The source manifest in `fixtures/eu-ai-act-source.json` pins the English
Official Journal edition and checksum. Fetch the exact source from the
official publisher into local fixture storage when needed. Keep raw snapshots
outside Git pending reuse review. The Eval repository holds the independent
provision-level labels.

## Initial source-to-evidence slice

The local fixture indexes four passages from the pinned original English EU AI Act.
The output is search evidence with source and provision metadata. The query
date excludes documents published after that date. `appliesFrom` is evidence
metadata, so a published future date or exception stays available for research.
The Index does not yet implement consolidated law or applicability decisions.

```sh
node scripts/parse-snapshot.mjs fixtures/eu-ai-act-source.json /path/to/verified-snapshot.xhtml >/tmp/aireg-passages.json
npm run db:migrate
npm run ingest -- /tmp/aireg-passages.json
npm run dev
curl -fsS -G http://127.0.0.1:3000/api/search \
  --data-urlencode 'query=Article 4 AI literacy' \
  --data-urlencode 'jurisdiction=EU'
```

Use `--embed` on ingestion and `mode=vector` on queries to compare exact
vector retrieval through WrangleAI. Set `WRANGLEAI_API_KEY` server-side.
On a managed Node 24 runner that routes HTTPS via environment proxy variables,
set `NODE_USE_ENV_PROXY=1` for the command. Lexical search has no model
dependency. Vector and hybrid search expose ranked candidates without a
calibrated score cutoff. Hybrid mode uses reciprocal rank fusion over up to
20 lexical and 20 vector candidates, with both lists read from the same Index
release snapshot. It shares the vector admission budget. Use the independent
Eval repository to compare the three modes.

An authorized hybrid client can send `mode=hybrid&fallback=lexical`. The
request still uses the vector admission budget. Hybrid success reports
`mode: "hybrid"`. If the query embedding fails, the historical vectors were
retired, or the selected release has no compatible vectors, the Index searches
the same release lexically and reports `mode: "lexical"`, `requestedMode:
"hybrid"` and the reason `query_embedding_unavailable`,
`historical_vectors_retired` or `query_vectors_unavailable`. Freshness and
release-generation checks also apply to fallback evidence. The opt-in bounds
the query embedding to four seconds. Authorization, quota and database failures
keep their existing error responses.

Use the local pinned-source import above for a disposable environment.


## Grounded answers

Once the fixture is searchable, start the API with
`INDEX_ANSWERS_ENABLED=1 npm run dev` and a server-side `WRANGLEAI_API_KEY`.
You can pin an alternate model with `INDEX_ANSWER_MODEL` for controlled
comparison. The default is `gpt-4.1-mini` with fallback disabled.

```sh
curl -fsS http://127.0.0.1:3000/api/answer \
  -H 'Content-Type: application/json' \
  -d '{"query":"What must providers and deployers do about AI literacy, and does it start on the general application date?","jurisdiction":"EU","asOf":"2025-02-02"}'
```

The `index.evidence.v1` search contract stays independent of generation.
The Research Agent uses `POST /api/search` with a server-side
`Authorization: Bearer` credential matching `INDEX_AGENT_SEARCH_TOKEN`.
The JSON body carries the scoped keyword query and, for Hybrid mode, the
question to embed in `semanticQuery` (up to 600 UTF-8 bytes). This route
uses the same admission checks and release boundaries as GET search.
The `index.answer.v1` contract returns a status
(`answered`, `insufficient_evidence`, or `conflicting_evidence`), claims,
versioned citations with verbatim source text, and assumptions. The model
chooses evidence IDs. The server resolves them to stored passages and rejects
unknown IDs and malformed output. A valid evidence ID establishes provenance.
Claim support and coverage need independent evaluation.

The answer route defaults to disabled. Run it only in controlled local or
protected preview environments until the public quota and spend controls
are verified. The initial corpus covers the pinned original Official Journal
edition. It provides research evidence for that fixture scope.

## Source discovery and review

Run the additive migration before the operator commands.

```sh
npm run db:migrate
npm run source:review -- replay-fixture
npm run source:review -- discover
npm run source:review -- list
npm run source:review -- reject <CELEX> '<operator>' '<review reason>'
npm run test:review-storage
```

`discover` follows the pinned Publications Office metadata for the AI Act,
checks the reciprocal amendment or corrigendum relationship, and deduplicates
records by CELEX while retaining official alias URLs. It writes an audit
record with checksums, counts and outcome. The review CLI accepts an optional
`SOURCE_REVIEW_DATABASE_URL` and otherwise uses the migration connection.
Run it as an authorised operator. No public review endpoint is exposed.

Discovery persists leads in a separate queue. It neither verifies the
amendment text or applicability nor publishes it. Replays preserve
previous rejection decisions. The fixture replay and storage test require
a local database. The [single-approval source workflow](source-change-pr.md) takes one
owner merge, then automatically embeds, validates and publishes the exact approved change.

## Reviewed index release and rollback

Run the migrations before starting the new API version. Migration bootstraps
the known original fixture only when the pinned checksum and all four provision
IDs match. Evidence already marked reviewed stays immutable. An explicit,
one-time backfill may add a missing vector from the pinned embedding model.

Normal updates use the [single-approval source workflow](source-change-pr.md):
one owner merge authorizes embedding, validation and automatic publication.
The low-level commands below remain available for operator recovery and isolated
release drills; they are not additional human gates in the normal update path.
Use the authorised operator connection for those operations:

```sh
npm run index:release -- status
npm run index:release -- approve <staged-version> <reviewed-sha256> <effective-date> '<reviewer>' '<reason>'
npm run index:release -- promote <approved-version> <expected-generation> '<operator>' '<reason>'
npm run index:release -- rollback <previously-published-version> <expected-generation> '<operator>' '<reason>'
npm run test:release-storage
```

The low-level approval function freezes evidence. The approved source workflow
then automatically calls publication after validation. Publication and rollback
switch the active pointer and append an audit event in the same transaction.
Clients can inspect publication and source check timestamps separately at
`GET /api/index-status`. Search serves the active release by default. An
earlier as-of date may resolve to a historical published release; an explicit
`version` selects a previously published version subject to the date filter.
The current English amendment is still in review.

Production search and hosted paid operations require a server-side
`INDEX_ADMISSION_SECRET` of at least 32 characters. The gateway uses a keyed
digest of Vercel's forwarded visitor address and enforces shared Postgres
per-minute quotas. Do not proxy client-supplied values into that trusted header.
Keep live paid operations disabled until key budgets, hosted admission, and
counter retention are verified. The CLI tests exercise the transaction against
an isolated local schema.

### Original snapshot monitoring and amendment staging

Run `npm run source:review -- check-snapshot` to monitor the pinned publisher
XHTML. It sends conditional validators when the publisher provided them,
validates complete XHTML, and records a checksum or failure without modifying
the active index. This command and discovery can run manually. An approved
scheduled production trigger remains separate.

For the Digital Omnibus amendment fixture, verify the protected fixture pack
with its `verify.py`, then run:

```sh
npm run index:stage-amendment -- /path/to/original.xhtml /path/to/amendment-pack
```

The local-only command verifies the pinned amendment and answer-key hashes and
stages the scoped snapshot with separate evidence attribution for original and
replaced passages. It requires an unrejected official discovery lead. A verified
owner merge is the only human approval; preparation, validation and publication
then run automatically under the trusted source workflow. `version` on evidence identifies
the cited document and `indexVersion` identifies the indexed snapshot.

When the Index knows about a staged revision, answers for dates on or after the
candidate's publication date return `source_update_pending_review` until it has
been published. This conservatively avoids generating current answers from
potentially stale evidence during review.

### Operational traces

Set `INDEX_OTEL_TRACES_ENDPOINT` to the full WrangleAI traces URL and
`INDEX_OTEL_INGEST_TOKEN` to the Index-specific ingest token in server-side
settings. The Index exports OTLP protobuf for search and answer stages as
`ai-regulatory-index`. Trace attributes contain request IDs and outcomes.
Query text, source text, model completions and credentials stay out of spans.
The response includes a trace ID when configured. Local tests verify span
hierarchy and the protobuf wire format with a loopback collector.

## Durable source refresh

Apply migrations before deploying this revision. Refresh is disabled by default.
A refresh-enabled deployment requires the dedicated server-side
`SOURCE_REVIEW_DATABASE_URL` and an `INDEX_REFRESH_OPERATOR_SECRET` of at
least 32 characters. For scheduler calls also set an independent
`CRON_SECRET`. A manual call is `POST /api/refresh?kind=snapshot` with
the operator bearer token and a unique `Idempotency-Key` header. Other
kinds are `discovery` and `reconciliation`. Reuse the key for retries.
A response can report `queued` or `failed` work separately from HTTP
delivery. The operator can repeat a queued job with the same key.

An authenticated scheduler GET processes up to three jobs. It queues one
snapshot job per UTC day, one discovery job per UTC week and one reconciliation
per UTC month, including the current window when the scheduler first starts.
Each invocation runs a queued or expired job at most once and each job has
three attempts. Failed attempts wait at least 60 seconds multiplied by their
attempt number before becoming eligible again. A Postgres session lock serializes refresh work across
instances. A completed snapshot or discovery step is reused after an interrupted
invocation. Use a direct or session-pooled operator connection because the
runner holds a session lock.

The source PR release workflow performs approval recording and automatic publication
after the owner merges the exact reviewed packet.
The refresh route does not approve, publish, or embed a candidate. Rehearse
with the protected deployment and review the job and capacity metrics before
setting the production opt-in. The private production deployment schedules the daily 06:00 UTC trigger. Refresh stays disabled until the deployment has
the server-side opt-in and bindings.

Index ingestion uses a 900 MB ceiling (90% of the 1 GB Neon Free project
allowance). It checks the current Postgres database size plus projected writes
and separately bounds logical vector payload. Reconciliation reports database
size and warns at 720 MB. Neon project-wide usage may also include other
databases or branches. The ingest command checks capacity before requesting any
embeddings, and the database enforces it at write time. Retire vectors from an older published version with
`npm run index:release -- retire-vectors <version> <operator> <reason>`
using the database owner connection. Retirement is idempotent and preserves
reviewed text, version and source anchors. The active version, its immediate
rollback target and unpublished releases cannot be retired. Historical vector
requests for an explicitly retired version return `historical_vectors_retired`
and advertise lexical search. Retired releases cannot become active via rollback.
Postgres may reuse the freed pages before its allocated storage decreases.

With refresh enabled, current-law answers abstain if the snapshot check is
over 48 hours old, discovery is over eight days old, or a changed snapshot
is awaiting review. Explicit historical answers retain their date filters.

### Reviewed withdrawal

The current Index contains one source family, the curated EU AI Act. A verified
reciprocal repeal relationship creates a review lead. The operator checks the
official notice, content checksum, date and whole-family scope before running
`npm run index:release -- withdraw <celex> <generation> <effective-date> <sha256> <operator> <reason>`.
Current evidence is suppressed from the effective date, including explicit version
searches. Earlier dated searches still return published historical evidence.
A separate audited `reverse-withdrawal <celex> <generation> <operator> <reason>`
operator action can correct the review decision. The runner leaves publication
and withdrawal decisions with the operator.

### Protected source review packets

`GET /api/review-packets?celex=32026R1744&limit=1` exposes pending,
verified official discovery leads to a separately authorized reviewer or
research-agent service. Set `INDEX_REVIEW_READ_ENABLED=1` and a distinct
`INDEX_REVIEW_READ_SECRET` of at least 32 characters in the protected Preview.
Send `Authorization: Bearer <review-read-secret>`. The secret is separate from
refresh and mutation credentials. The response is uncached and uses
`index.review.v1`. The `celex` filter is optional and `limit` defaults to 5
with a maximum of 10. `hasMore` indicates a bounded list truncated by this
limit; filter by CELEX to request a particular pending lead.

The protected deployment provisions the scoped read role separately. The
local review-storage drill uses a disposable role to verify the privileges.

An unattached lead has provenance links and no staged evidence. When a linked
staging record exists, the packet contains up to eight differing provision
rows, with source wording side by side and a truncation signal for excerpts
longer than 1,800 characters. The active and staged release records carry
checksums, and each passage gives its own citation, source version and Index
snapshot version. The response identifies pending operator review and never
records an approval, rejection or release action. The passages describe
captured text and are evidence for review. Any legal-change conclusion requires
a reviewer. Approved and rejected leads are excluded.

To exercise the service contract with isolated synthetic rows and a
database role checked for denied writes, run:

```sh
node --env-file-if-exists=.env scripts/review-packets-storage-check.mjs
```

### Source data updates log

`GET /api/source-updates?limit=10` returns `index.source_updates.v1`, newest release-ledger events first. Continue with the returned `nextBefore` generation. The page size is 1–25. Each event identifies the release, previous release, date of publication or rollback, effective date and official root source URL. Changed provisions carry source citation links and versions on both sides when available. The log reflects release activity and omits reviewer identities, review rationale and staged evidence.

## Offline accuracy experiments

Use an isolated local copy of the approved benchmark corpus and a scoped
WrangleAI key. The capture accepts at most 60 questions, compares candidates
within one pinned edition and generation, and keeps generated indexing text
out of citations. Use restricted storage for captures because they contain
source text and blind questions.

```sh
umask 077
node --env-file-if-exists=.env scripts/accuracy-retrieval.mjs CASES.json --indexing > capture.jsonl
```

Omit `--indexing` to skip the additional embedding and generated-context
calls. The existing benchmark vectors already include the source and
provision headings. The optional variants compare those vectors with
passage-only embeddings and embeddings with generated indexing context.
Candidate timing is diagnostic because the sequential variants share
query embeddings. Use protected HTTP tests for deployment latency.

For the optional CPU reranker, install `onnxruntime==1.22.1` and
`tokenizers==0.21.4` in an isolated Python environment. Use the quantized
ONNX file and tokenizer from the following model revision.

- `Xenova/ms-marco-MiniLM-L-6-v2` revision `a09144355adeed5f58c8ed011d209bf8ee5a1fec`
- `onnx/model_quantized.onnx` SHA-256 `e9d8ebf845c413e981c175bfe49a3bfa9b3dcce2a3ba54875ee5df5a58639fbe`
- `tokenizer.json` SHA-256 `d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66`

```sh
python scripts/accuracy-rerank.py capture.jsonl model_quantized.onnx tokenizer.json > reranked.jsonl
```

The private Eval harness compares the output stages and runs fixed-evidence
and blinded answer trials. Fixed-evidence `current` uses the serving draft
and bounded repair path. `single_pass` runs the same draft with repair
disabled. Both bypass live retrieval and freshness checks. Keep sealed
expectations outside the Index checkout.

### Optional scenario facts on the answer API

`POST /api/answer` accepts `query`, `jurisdiction` (default `EU`),
`asOf`, and an optional `context` object. Supply only facts already
known about a scenario:

- `role`: `provider`, `deployer`, or `unknown`.
- `useCase`: a short description of what the system does and who it affects, up to 300 characters.
- `stage`: `development`, `testing`, `deployment`, `in_use`, or `unknown`.
- `highRisk`, `profiling`, `outputUsedInEU`, `controlsInputData`, `providesPublicServices`, `aiInteractionObvious`, `editorialReview`: `yes`, `no`, or `unknown`.

The date scopes the official edition. Scenario facts help select and
interpret evidence and are treated as user-supplied assertions. When
one missing fact would change an answer, the API can return HTTP 200
with `status: "clarification_required"` and a `clarification` object
containing `field` and `question`. Submit the original question again
with the clarified fact in `context`. The response contains no claims
until the fact is resolved.

### Browser demo

Run `npm run dev` and open `http://127.0.0.1:3000/`. The demo uses published
Index data through the existing same-origin API. The source update walkthrough
is an offline projection of the checked fixture under `fixtures/`.

On public Vercel production, lexical search uses the existing database-backed
visitor and global quotas. Vector search and generated answers require a demo
session. After answer qualification, configure `INDEX_ANSWERS_ENABLED=1`,
`INDEX_DEMO_ANSWERS_ENABLED=1`, a random hex `INDEX_DEMO_SESSION_KEY` of at least
32 bytes, and `INDEX_DEMO_PASS_HASHES` as comma-separated SHA-256 digests of
individually issued random demo passes. The pass exchange only accepts the
same HTTPS origin and returns a one-hour cookie. Removing a pass digest or
disabling either answer flag invalidates the corresponding sessions.
