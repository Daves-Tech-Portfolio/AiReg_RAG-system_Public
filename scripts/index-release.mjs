import pg from 'pg';
import { readExpandedState, rollbackExpandedRelease } from '../lib/expanded-release.js';
import { approveStagedVersion, publishVersion, getIndexStatus, retireHistoricalVectors, reviewScopeWithdrawal } from '../lib/index-releases.js';

const [action, ...args] = process.argv.slice(2);
const counts = { status: 0, 'expanded-status': 0, 'expanded-rollback': 3, approve: 5, promote: 4, rollback: 4, 'retire-vectors': 3, withdraw: 6, 'reverse-withdrawal': 4 };
if (!Object.hasOwn(counts, action) || args.length !== counts[action]) {
  throw new Error('Usage: npm run index:release -- status | approve <version> <sha256> <effective date> <reviewer> <reason> | promote|rollback <version> <expected generation> <operator> <reason> | expanded-status | expanded-rollback <expected generation> <operator> <reason> | retire-vectors <version> <operator> <reason> | withdraw <celex> <generation> <effective date> <sha256> <operator> <reason> | reverse-withdrawal <celex> <generation> <operator> <reason>');
}
const connectionString = process.env.SOURCE_REVIEW_DATABASE_URL || process.env.DATABASE_MIGRATION_URL;
if (!connectionString) throw new Error('Operator database binding is required');
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
await client.connect();
try {
  const [version, revision, operator, rationale] = args;
  const result = action === 'expanded-status' ? await readExpandedState(client)
    : action === 'expanded-rollback' ? await rollbackExpandedRelease(client, {
      expectedGeneration: /^\d+$/.test(args[0]) ? Number(args[0]) : NaN,
      operator: args[1], rationale: args[2],
    })
    : action === 'status' ? await getIndexStatus(client)
    : action === 'approve' ? await approveStagedVersion(client, { version, checksum: revision, effectiveFrom: args[2], operator: args[3], rationale: args[4] })
      : action === 'retire-vectors' ? await retireHistoricalVectors(client, { version, operator: args[1], rationale: args[2] })
    : action === 'withdraw' || action === 'reverse-withdrawal' ? await reviewScopeWithdrawal(client, {
      action, celex: version, expectedGeneration: /^\d+$/.test(revision) ? Number(revision) : NaN,
      effectiveFrom: args[2], checksum: args[3],
      operator: action === 'withdraw' ? args[4] : operator, rationale: action === 'withdraw' ? args[5] : rationale,
    })
    : await publishVersion(client, {
        action, version, expectedGeneration: /^\d+$/.test(revision) ? Number(revision) : NaN, operator, rationale,
      });
  console.log(JSON.stringify(result));
} finally {
  await client.end();
}
