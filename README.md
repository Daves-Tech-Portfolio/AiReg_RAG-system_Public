# AI Regulatory Index

[Browse the live Source Index](https://airegragsystem.vercel.app/) · [Ask the Research Agent](https://airegresearchagent.vercel.app/) · [How this system works](https://airegragsystem.vercel.app/how-it-works)

The Index is the evidence layer for the AI Regulatory Research Agent. Its catalogue lists official publications and records their publishers, jurisdictions, dates and search coverage. The evidence API retrieves passages with their source URLs, provision locators and edition metadata.

## How it works

The Index monitors registered authorities and prepares change packets for human review. For recurring source reviews, approval authorizes preparation and any missing embeddings, followed by validation and atomic publication. Expanded releases prepare vectors before review and revalidate the exact candidate at publication. PostgreSQL and pgvector support keyword and vector retrieval. Hybrid search combines candidates from both signals within the eligible release and scope.

The [Research Agent](https://github.com/Daves-Tech-Portfolio/AiReg_Agent_Public) uses this evidence to write cited briefs. The [retrieval benchmark](https://airegragsystem.vercel.app/how-it-works#retrieval-benchmark) shows how the three search modes performed on a pinned release. See the [source approval design](docs/source-change-pr.md) and [source registry overview](sources/README.md).

## Architecture decisions

The [Index decision records](docs/architecture.md) cover shared passage and vector storage, one-review publication, and separate retrieval and synthesis qualification. The live [AgenticAF design table](https://airegragsystem.vercel.app/how-it-works#design-controls) shows the system-wide decisions, controls, and limits.

## Run locally

Use Node.js 24. The unit suite uses fixture inputs. Docker with Compose adds a disposable pgvector database for ingestion and retrieval checks.

```sh
npm ci
npm test
cp .env.example .env
docker compose up -d --wait
npm run db:migrate
npm run test:storage
npm run dev
```

Open [the local catalogue](http://127.0.0.1:3000/). The fixture storage check exercises ingestion and retrieval. The live corpus and scheduled publication are managed in the deployed service. See the [CI workflow](.github/workflows/foundation.yml) for release, rollback and expanded retrieval checks.

Source references identify the original publisher and edition. See [source notices](SOURCE-NOTICES.md).
