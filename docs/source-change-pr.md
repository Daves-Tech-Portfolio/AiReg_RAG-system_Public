# Single-approval source-change publication

The recurring source-update path has one human decision: the configured owner reviews and merges the exact source-change PR. That merge authorizes missing embeddings, release validation and automatic atomic publication. No second manual publish action or GitHub environment approval is required. Rollback remains an audited recovery operation.

```mermaid
flowchart TD
    Source["Official update detected and validated"] --> Stage["Stage versioned passages and source comparison"]
    Stage --> Review["Owner reviews exact change and merges PR"]
    Review --> Embed["Generate missing embeddings through WrangleAI"]
    Embed --> Validate["Validate approved content and complete compatible vectors"]
    Validate --> Publish["Atomically publish with expected-generation check"]
    Publish --> Serve["Retrieval can use the published version subject to effective date"]
    Embed -. "Failure" .-> Previous["Keep previous serving release; retry original job"]
    Validate -. "Failure" .-> Previous
    Publish -. "Failure" .-> Previous
```

## Exact approval and publication identity

The proposal job creates a PR only for the curated, source-verified amendment. Contract `index.source_change_pr.v2` binds the original release/checksum/generation, target checksum, official publication and effective dates, reviewed before/after text hashes and the policy `automatic_after_validation`. Branch and packet paths include contract version, base generation and target checksum. Earlier v1 preparation-only packets cannot trigger automatic publication. Closed proposals stay closed; a changed generation needs a newly reviewed packet. The current adapter supports the pinned amendment, not arbitrary incoming legal documents.

The release job verifies the owner by login and immutable user ID against GitHub's authoritative merge record. It accepts only a bot-authored same-repository PR with one approved data file, identical packet bytes at the final head and merge commit, and the deterministic packet path. It executes an immutable trusted code revision, never code from the source-change branch.

Under the existing release advisory lock, the job rejects changed base generations and active scope withdrawals, recomputes the ready source packet, verifies every staged passage and attribution, generates missing vectors using a budgeted ingestion key, and rechecks both the packet and complete compatible embeddings. It records approval for the exact owner/PR/head, then calls the existing generation-checked publication transaction. Updating the active pointer, first-publication timestamp and release ledger is atomic. Publication does not change the legal effective date; dated evidence selection continues to enforce it.

Embeddings can be stored in an inactive version before publication. If later validation or publication fails, the active release remains unchanged and the GitHub job reports failure. Completed vectors are retained for a retry. The database approval record is written only after preparation validation; if publication subsequently fails, that exact approval can be resumed without another human decision. An already-published matching job is a no-op; an old approval cannot automatically re-publish after rollback or a newer generation.

## Private deployment boundary

The workflow and hosted setup scripts run in the operational repository.
This review copy includes the packet formats and release logic. The GitHub
adapter uses placeholder repository identifiers. Run the local verification
commands to exercise the lifecycle on disposable PostgreSQL.

## Failure, retries and recovery

Retry the failed GitHub job for the original merge. It revalidates owner, PR head, checksum and expected generation; successful embeddings are reused. A publication transaction failure preserves the previous active pointer and ledger. Duplicate delivery after success returns `already_published`, with no new embedding calls or publication event. If a newer release, rollback, scope withdrawal or changed source invalidates the approval, stop rather than silently publishing stale evidence. A genuinely changed source packet requires a new human review; a transient infrastructure failure does not.

Failures appear as failed workflow runs with sanitized phase identifiers. Standard GitHub failure notifications can alert maintainers; notification delivery is not asserted by the local implementation. Operator rollback remains available through `index:release`, independent of routine automatic publication.

## Verification

The workflow's manual `verify_only` dispatch checks both hosted database
roles with the configured trusted revision. It skips proposal creation and
publication. A passing binding check verifies access and role scope. Full
hosted acceptance needs an approved packet, successful embedding and
publication, a search check against the new release, and an audited rollback.

For isolated storage tests:

```sh
AIREG_OFFICIAL_SOURCE_DIR=/path/to/protected/source npm test
node scripts/source-pr-storage-check.mjs
AIREG_OFFICIAL_SOURCE_DIR=/path/to/protected/source node scripts/candidate-manifest-storage-check.mjs
```

Storage commands require `DATABASE_MIGRATION_URL` for an isolated local database. They create and remove their own fixture schemas. Controls cover exact owner/packet identity, old-contract rejection, preparation/validation failures, scoped publication permissions, real publication rollback on an audit-insert failure, retry without re-embedding, one publication event, and replay after rollback. No real source approval, live embedding request or production publication is performed by these tests.

### Isolated Preview rehearsal

Use the existing source snapshots and expected comparison from protected storage.
Bind `AIREG_DRILL_DATABASE_URL` only to a dedicated empty PostgreSQL database with
`sslmode=verify-full`. Set `AIREG_DRILL_DB_HOST` to its direct hostname and
`AIREG_DRILL_DB_NAME` to its database name. The rehearsal rejects existing
application relations and rejects a database matching any configured Index or
source workflow binding. Use a credential scoped to the disposable database.

On an authorized runner with the fixture path and the drill binding:

```sh
VERCEL_ENV=preview node scripts/candidate-manifest-storage-check.mjs --preview-drill
```

For a paid embedding rehearsal, additionally set
`AIREG_SOURCE_DRILL_LIVE_EMBEDDING=1` with the server-side WrangleAI model key.
The fixture permits one embedding batch of at most four passages. The rehearsal
uses a simulated merge, a temporary schema and the shared staged-candidate and
publication logic. It verifies an injected failure, an idempotent retry and
rollback. Reserve the real owner's approval for a separate official change PR.

## Routine coverage and discovery reviews

The operational Vercel refresh reads a pinned official source registry. This review copy includes a [disabled registry placeholder](../sources/registry.json) and omits deployment schedules. It checks each registered snapshot daily and runs weekly linked and independent discovery. Snapshot checks store separate timestamps and content hashes per source. Registry snapshots are pinned to exact bytes. A newer edition, linked amendment or official listing appears as separate review evidence rather than overwriting a pinned edition.

The Monday proposal job reads the refresh ledger. It assigns and requests review from the configured owner for new and existing open bot PRs. A prepared amendment still uses the existing exact-packet approval and automatic publication path. For a lead that has not been prepared by a publication adapter, the job opens a metadata-only PR under `sources/reviews/`. Merging it records the review finding. It cannot activate the source. General source preparation and publication for GDPR, FTC and newly discovered instruments remain open.

Before enabling this revision, apply migration 017 to grant the proposal role read-only access to snapshot observations, deploy the registry-driven refresh, merge the workflow and scripts into trusted main, and update `SOURCE_REVIEW_CODE_SHA`. Run the binding verification and then the proposal job against the intended private repository. GitHub must allow the Actions token to open PRs, assign the configured owner and request their review.

## Expanded historical manifests

Apply migrations 018 and 019 to the intended database after the staged schema and scoped role identities exist. Migration 018 creates the separate expanded pointer and append-only audit. If the stage or roles were created later, reapply the grants in migration 019 as the owner. The proposal and release roles receive read access to existing staged evidence. Only the release role can advance the expanded pointer and append its audit.

After the backend gate approves a specific historical manifest for review, set `SOURCE_REVIEW_EXPANDED_READY_ID` to that manifest in the trusted source workflow. Keep the existing private repository, pinned workflow code and specified owner. The new packet binds source checksums and metadata, exact membership, payload hashes, vector model and count, and expected expanded generation. The merge handler revalidates those checks and complete staged vectors before moving the pointer atomically. Missing or invalid vectors stop publication. This path reuses the prepared embeddings from expanded ingestion.

Expanded search is available only through credential-protected POST `/api/search` with `corpus: "expanded"`. It resolves the audited active manifest; no environment variable or request field can select an inactive candidate. Qualify inactive candidates through the isolated read-only retrieval adapter. The legacy GET evidence and answer paths keep their existing release pointer and access controls. Roll back with `npm run index:release -- expanded-rollback <expected generation> <operator> <reason>` using the authorized operator database role. The rollback checks the integrity of the audited predecessor and records a new generation.
