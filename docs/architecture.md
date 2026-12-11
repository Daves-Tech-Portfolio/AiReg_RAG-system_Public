# Index architecture and decisions

[Live catalogue](https://airegragsystem.vercel.app/) ·
[Research Agent](https://airegresearchagent.vercel.app/) ·
[System walkthrough](https://airegragsystem.vercel.app/how-it-works)

The Index owns source provenance, publication and retrieval. The Agent consumes
the versioned evidence contract and owns scenario interpretation.

```mermaid
flowchart LR
    Publishers[Official publishers] --> Registry[Source registry and snapshot checks]
    Registry --> Review[Owner reviews exact change in GitHub]
    Review --> Prepare[Parse, embed and validate candidate]
    Prepare --> Release[Publish release atomically]
    Release --> DB[(PostgreSQL and pgvector)]
    DB --> API[Versioned evidence API]
    API --> Agent[Research Agent]
```

The diagram describes the release design. The live catalogue and
`/api/index-status` identify what production is currently serving.

This decision record follows [AgenticAF](https://agenticaf.io/framework-overview).
Each entry records the decision context, alternatives, trade-offs, evidence and
the conditions that would justify revisiting it.

## IDX-ADR-01 · One database holds versioned passages and vectors

**Context and alternatives.** Source identity and retrieval must agree on which
edition a query can see. Options included a separate vector service and keeping
passage metadata and vectors in PostgreSQL.

**Decision and consequences.** Use PostgreSQL and pgvector for source, passage and
vector data. Resolve the release before retrieval. One store simplifies
transactional publication and reduces duplicate infrastructure. Index growth
and query contention still need measurement.

**Evidence and revisit.** The local storage check exercises pgvector and
cross-connection durability. Revisit if database consumption approaches the
project's storage budget or representative load shows retrieval contention.

## IDX-ADR-02 · Publish after one review of a specific source change

**Context and alternatives.** Publisher content can change independently of the
app. Options included unattended activation and a second manual publication step.

**Decision and consequences.** Human review binds approval to the exact change
packet and official-source checksums. Build and validate an inactive candidate
before activating it by generation. Keep the prior release available for
rollback. Failed validation preserves active search.

**Evidence and revisit.** See [the source review procedure](source-change-pr.md).
Evaluate activation and rollback on a disposable database before enabling a new
serving slice. Revisit if there is a content or parser change outside the reviewed
snapshot or if retries can race a newer release.

## IDX-ADR-03 · Qualify evidence search separately from answer synthesis

**Context and alternatives.** A search result can be relevant while a generated
interpretation overstates its authority. Options included vector-only search,
lexical search, and hybrid retrieval with independent answer evaluation.

**Decision and consequences.** Support lexical lookup independent of the model
router. Evaluate lexical, vector and hybrid retrieval against independent
provision labels. Evaluate any generated commentary separately for source
support, jurisdiction and useful disclosure of gaps. Historical editions can
support reading and citation without establishing current legal effect.

**Evidence and revisit.** Run `npm test` using Node.js 24 and the pinned snapshot
for source-dependent checks. Inspect publisher, edition and locator in returned
evidence. Consult the Source Index for production availability. Revisit when
blind scenario results expose recall gaps, unsupported claims, or unacceptable
latency or cost.

## Boundary with Agent session data

The Index stores versioned evidence and its release metadata. The Agent owns research sessions, access expiry and cleanup. See the [live walkthrough](https://airegragsystem.vercel.app/how-it-works#session-data) and the [Agent retention decision](https://github.com/Daves-Tech-Portfolio/AiReg_Agent_Public/blob/main/docs/architecture.md#agt-adr-05--keep-hosted-research-state-for-one-session).
