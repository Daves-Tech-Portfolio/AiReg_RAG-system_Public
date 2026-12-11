import { monitoredSources } from '../lib/source-registry.js';

export async function readMonitoringFindings(client, readyCelex) {
  const { rows: checks } = await client.query(`
    SELECT DISTINCT ON (source_url) source_url, status, observed_sha256
    FROM public.source_snapshot_checks
    WHERE source_url = ANY($1::text[]) AND status <> 'failed'
    ORDER BY source_url, checked_at DESC, id DESC
  `, [monitoredSources.map(source => source.snapshot_url)]);
  const findings = [];
  for (const source of monitoredSources) {
    const baseline = source.monitorSha256 ?? source.sha256;
    const check = checks.find(row => row.source_url === source.snapshot_url);
    if (check?.status === 'changed' && /^[a-f0-9]{64}$/.test(check.observed_sha256 ?? '') &&
        check.observed_sha256 !== baseline) {
      findings.push({ kind: 'snapshot_changed', sourceId: source.id, officialUrl: source.canonicalUrl,
        snapshotUrl: source.snapshot_url, checksumScope: source.monitorChecksumScope ?? 'raw_snapshot',
        previousSha256: baseline, observedSha256: check.observed_sha256 });
    }
  }

  const { rows: [discovery] } = await client.query(`
    SELECT detail
    FROM public.source_checks
    WHERE trigger_kind = 'official' AND status = 'completed' AND detail ? 'monitoring'
    ORDER BY checked_at DESC, id DESC LIMIT 1
  `);
  const monitoring = discovery?.detail.monitoring;
  if (!monitoring) return findings;
  const { linked, newRegulation, editions = [] } = monitoring;
  const linkedIds = new Set([readyCelex]);
  for (const { subject, candidates } of linked) {
    for (const { celex, relationship, urls } of candidates) {
      if (linkedIds.has(celex)) continue;
      linkedIds.add(celex);
      findings.push({ kind: 'linked_update', subject, id: celex, relationship, officialUrls: urls });
    }
  }
  for (const lead of newRegulation.leads) {
    if (!linkedIds.has(lead.id)) findings.push({ kind: 'new_regulation', ...lead });
  }
  return [...findings, ...editions];
}
