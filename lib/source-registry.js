import { createHash } from 'node:crypto';
import registry from '../sources/registry.json' with { type: 'json' };
import { ecfrCaptureIdentity } from './global-sources.mjs';
import { japaneseRevision } from './sector-source-text.mjs';
import { checkSnapshot } from './snapshot-monitor.js';
import { discoverOfficial, normalizeObservations } from './discovery.js';

export const monitoredSources = registry.sources.map(source => ({
  ...source, ...registry.monitor[source.id], snapshot_url: source.captureUrl,
}));

export async function discoverRegisteredEu(request = fetch) {
  const eu = monitoredSources.filter(source => source.celex);
  return Promise.all(eu.map(async ({ celex }) => {
    const batch = celex === '32024R1689' ? await discoverOfficial(request, celex) : await discoverLinkedRecord(celex, request);
    return { subject: celex, ...batch, ...normalizeObservations(batch.observations, [celex], celex) };
  }));
}

async function officialJson(url, accept, request) {
  const response = await request(url.href, { headers: { accept }, redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok || !response.body || !response.headers.get('content-type')?.toLowerCase().includes('json')) {
    await response.body?.cancel();
    throw new Error('Official discovery feed unavailable');
  }
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > 1024 * 1024) throw new Error('Official discovery feed exceeded its byte budget');
    parts.push(part);
  }
  const body = Buffer.concat(parts);
  return { data: JSON.parse(body.toString('utf8')), uri: url.href, sha256: createHash('sha256').update(body).digest('hex') };
}

async function discoverLinkedRecord(celex, request) {
  if (!/^3\d{4}[RL]\d{4}$/.test(celex)) throw new Error('Unexpected monitored EU instrument');
  const url = new URL(registry.discovery.eu);
  if (url.href !== 'https://publications.europa.eu/webapi/rdf/sparql') throw new Error('Unexpected discovery endpoint');
  url.searchParams.set('query', `
    PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
    SELECT DISTINCT ?root ?work ?id ?kind ?date WHERE {
      ?root cdm:resource_legal_id_celex ?rootid .
      FILTER(STR(?rootid) = "${celex}")
      OPTIONAL {
        VALUES (?forward ?reverse ?kind) {
          (cdm:amended_by cdm:amends "amends")
          (cdm:corrected_by cdm:corrects "corrects")
          (cdm:repealed_by cdm:repeals "repeals")
        }
        ?root ?forward ?work .
        OPTIONAL { ?work ?reverse ?root ; cdm:resource_legal_id_celex ?id .
          OPTIONAL { ?work cdm:work_date_document ?date } }
      }
    } LIMIT 21
  `);
  const feed = await officialJson(url, 'application/sparql-results+json', request);
  const rows = feed.data.results?.bindings;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 20) throw new Error('EU linked record unavailable or truncated');
  const observations = [{ celex, url: `https://publications.europa.eu/resource/celex/${celex}` }];
  for (const row of rows) {
    if (!/^https?:\/\/publications\.europa\.eu\/resource\/cellar\/[a-f0-9-]{36}$/.test(row.root?.value ?? '')) {
      throw new Error('EU linked record is missing its official root');
    }
    if (!row.work) continue;
    const id = row.id?.value;
    if (!/^3\d{4}[RL]\d{4}(?:R\(\d{2}\))?$/.test(id ?? '')) {
      throw new Error('EU linked instrument lacks reciprocal verification');
    }
    observations.push({ celex: id, url: `https://publications.europa.eu/resource/celex/${encodeURIComponent(id)}`,
      subject: celex, relationship: row.kind?.value });
  }
  return { observations, provenance: [{ uri: feed.uri, sha256: feed.sha256 }] };
}

function listingTitle(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000) throw new Error('Invalid official title');
  return value;
}

export async function discoverNewRegulation(request = fetch, now = new Date()) {
  const until = now.toISOString().slice(0, 10);
  const since = new Date(now.getTime() - 21 * 86400000).toISOString().slice(0, 10);
  const eu = new URL(registry.discovery.eu);
  const us = new URL(registry.discovery.us);
  if (eu.href !== 'https://publications.europa.eu/webapi/rdf/sparql' ||
      us.href !== 'https://www.federalregister.gov/api/v1/documents.json') throw new Error('Unexpected discovery endpoint');
  eu.searchParams.set('query', `
    PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
    PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
    SELECT DISTINCT ?id ?title ?date WHERE {
      ?work cdm:resource_legal_id_celex ?id ; (cdm:official-journal-act_date_publication|cdm:date_publication) ?date .
      ?expr cdm:expression_belongs_to_work ?work ; cdm:expression_title ?title ;
        cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
      FILTER(?date >= "${since}"^^xsd:date && ?date <= "${until}"^^xsd:date)
      FILTER(REGEX(STR(?id), "^3[0-9]{4}[RL][0-9]{4}$") &&
        (CONTAINS(LCASE(STR(?title)), "artificial intelligence") ||
         CONTAINS(LCASE(STR(?title)), "personal data protection")))
    } ORDER BY DESC(?date) ?id LIMIT 40
  `);
  us.search = new URLSearchParams({
    'conditions[term]': '"artificial intelligence"',
    'conditions[type][]': 'RULE',
    'conditions[publication_date][gte]': since,
    'conditions[publication_date][lte]': until,
    per_page: '40', order: 'newest',
  });
  for (const field of ['document_number', 'title', 'publication_date', 'html_url', 'type']) {
    us.searchParams.append('fields[]', field);
  }
  const [euFeed, usFeed] = await Promise.all([
    officialJson(eu, 'application/sparql-results+json', request),
    officialJson(us, 'application/json', request),
  ]);
  const inWindow = date => /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') && date >= since && date <= until;
  const known = new Set(monitoredSources.map(({ celex }) => celex).filter(Boolean));
  const euRows = euFeed.data.results?.bindings;
  const usRows = usFeed.data.results;
  if (!Array.isArray(euRows) || !Array.isArray(usRows) || euRows.length > 40 || usRows.length > 40) {
    throw new Error('Unexpected official listing format');
  }
  const candidates = new Map();
  for (const row of euRows) {
    const id = row.id?.value;
    const date = row.date?.value;
    if (!/^3\d{4}[RL]\d{4}$/.test(id ?? '') || !inWindow(date)) throw new Error('Invalid EU listing entry');
    if (known.has(id)) continue;
    const officialUrl = `https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:${id}`;
    candidates.set(id, { id, date, dateKind: 'publication_date', title: listingTitle(row.title?.value),
      officialUrl, jurisdiction: 'EU' });
  }
  for (const row of usRows) {
    const id = row.document_number;
    const url = new URL(row.html_url);
    if (!/^\d{4}-\d{5}$/.test(id ?? '') || row.type !== 'Rule' || !inWindow(row.publication_date) ||
        url.origin !== 'https://www.federalregister.gov' || url.username || url.password ||
        !url.pathname.startsWith('/documents/') || !url.pathname.split('/').includes(id)) {
      throw new Error('Invalid US listing entry');
    }
    candidates.set(id, { id, date: row.publication_date, dateKind: 'publication_date',
      title: listingTitle(row.title), officialUrl: url.href, jurisdiction: 'US' });
  }
  return { leads: [...candidates.values()], coverage: { since, until, truncated: euRows.length === 40 || usFeed.data.total_pages > 1 },
    provenance: [euFeed, usFeed].map(({ uri, sha256 }) => ({ uri, sha256 })) };
}

export async function discoverCodeEditions(request = fetch, now = new Date()) {
  const sources = monitoredSources.filter(row => ['uscode-45', 'uscode-section', 'us-ecfr-xml',
    'jp-egov-json'].includes(row.format));
  const probes = await Promise.allSettled(sources.map(async source => {
    if (source.format === 'us-ecfr-xml') return discoverEcfrEdition(source, request, now);
    if (source.format === 'jp-egov-json') return discoverJapanEdition(source, request, now);
    const edition = Number(source.editionDate.slice(0, 4));
    for (const year of [now.getUTCFullYear(), now.getUTCFullYear() - 1]) {
      if (year <= edition) continue;
      const snapshotUrl = source.snapshot_url.replaceAll(`USCODE-${edition}-`, `USCODE-${year}-`);
      const check = await checkSnapshot({ ...source, snapshot_url: snapshotUrl }, null, request, { allowMissing: true });
      if (check.status === 'missing') continue;
      return { kind: 'new_edition', sourceId: source.id, officialUrl: snapshotUrl,
        editionYear: year, previousSha256: source.sha256, observedSha256: check.sha256 };
    }
    return null;
  }));
  return {
    leads: probes.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []),
    unavailable: probes.flatMap((result, index) => result.status === 'rejected' ? [sources[index].id] : []),
  };
}

async function discoverEcfrEdition(source, request, now) {
  const { date, title, section } = ecfrCaptureIdentity(new URL(source.snapshot_url));
  const endpoint = new URL(`https://www.ecfr.gov/api/versioner/v1/versions/title-${title}.json`);
  endpoint.search = new URLSearchParams({ part: section.split('.')[0], section });
  const feed = await officialJson(endpoint, 'application/json', request);
  const rows = feed.data.content_versions;
  if (!Array.isArray(rows) || !rows.length || rows.some(row => row.identifier !== section || row.title !== title)) {
    throw new Error('Unexpected eCFR edition feed');
  }
  const cutoff = now.toISOString().slice(0, 10);
  const latest = rows.filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.date) && row.date > date && row.date <= cutoff)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!latest) return null;
  const officialUrl = latest.removed ? endpoint.href : `https://www.ecfr.gov/on/${latest.date}/title-${title}/section-${section}`;
  return { kind: 'new_edition', sourceId: source.id, officialUrl, editionDate: latest.date,
    change: latest.removed ? 'removed' : 'revised', previousSha256: source.sha256,
    feedUrl: feed.uri, feedSha256: feed.sha256 };
}

async function discoverJapanEdition(source, request, now) {
  const pinned = japaneseRevision(new URL(source.snapshot_url));
  const [lawId] = pinned.split('_');
  const endpoint = new URL(`https://laws.e-gov.go.jp/api/2/law_revisions/${lawId}?response_format=json`);
  const feed = await officialJson(endpoint, 'application/json', request);
  if (feed.data.law_info?.law_id !== lawId || !Array.isArray(feed.data.revisions)) {
    throw new Error('Unexpected e-Gov revision feed');
  }
  const cutoff = now.toISOString().slice(0, 10);
  const latest = feed.data.revisions.find(row => row.current_revision_status === 'CurrentEnforced' &&
    row.amendment_enforcement_date > source.lawsInEffectAsOf && row.amendment_enforcement_date <= cutoff);
  if (!latest) return null;
  const identity = latest.law_revision_id;
  const candidate = new URL(`https://laws.e-gov.go.jp/api/2/law_data/${identity}?response_format=json`);
  if (japaneseRevision(candidate) !== identity || !identity.startsWith(lawId + '_')) {
    throw new Error('Unexpected e-Gov revision identity');
  }
  return { kind: 'new_edition', sourceId: source.id,
    officialUrl: `https://laws.e-gov.go.jp/law/${lawId}/${identity}`, editionDate: latest.amendment_enforcement_date,
    previousSha256: source.sha256, feedUrl: feed.uri, feedSha256: feed.sha256 };
}
