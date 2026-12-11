const get = id => document.getElementById(id);
const locale = 'en-GB';
const jurisdictions = new Intl.DisplayNames([locale], { type: 'region' });
const languages = new Intl.DisplayNames([locale], { type: 'language' });
const formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' });
const authorityNames = {
  regulation: 'Regulation', directive: 'Directive', statute: 'Legislation',
  treaty: 'Treaty', statute_translation: 'Legislation in translation',
  administrative_measures: 'Administrative measures', regulator_guidance: 'Regulator guidance',
  voluntary_framework: 'Voluntary framework',
};
const sectorNames = { finance: 'Finance', ecommerce: 'E-commerce', telecom: 'Telecoms', healthcare: 'Healthcare', employment: 'Employment', 'public-sector': 'Public sector' };
const translationNotes = {
  official_publisher_tentative_translation_japanese_controls: 'Publisher’s tentative English translation. The Japanese text controls.',
  official_publisher_translation_arabic_controls: 'Publisher’s English translation. The Arabic text controls.',
};

function market(code) {
  return code === 'INTL' ? 'International' : jurisdictions.of(code);
}

function formatDate(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? formatter.format(date) : null;
}

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  if (className) node.className = className;
  return node;
}

async function read(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error('Source data unavailable');
  return response.json();
}

let sources = [];
let release = null;
let hasStatus = false;

function coverage(source) {
  if (release?.expandedCoverage?.sources?.some(row => row.sourceId === source.id && row.members > 0)) {
    return ['searchable', 'Historical passage search'];
  }
  if (!source.releasedVersion && release?.expandedCoverage?.available) return ['qualification', 'Publisher access'];
  if (source.releasedVersion && source.releasedVersion === release?.version) return ['searchable', 'Available to search'];
  return ['unknown', hasStatus ? 'Edition not confirmed active' : 'Live status unavailable'];
}

function record(source, expandedRecord) {
  const item = element('li');
  item.dataset.sourceId = source.id;
  const details = element('details', null, 'source-record');
  details.open = expandedRecord;
  const summary = element('summary');
  const [, status] = coverage(source);
  const meta = element('span', null, 'source-summary');
  const badge = element('span', status, 'source-state');
  badge.dataset.state = coverage(source)[0];
  meta.append(element('span', `${market(source.jurisdiction)} · ${authorityNames[source.authority]}`), badge);
  summary.append(element('span', source.title, 'source-heading'), meta);
  details.append(summary);

  const fields = element('dl', null, 'source-meta');
  const values = [
    ['Issuer', source.issuer], ['Jurisdiction', market(source.jurisdiction)], ['Region', source.region],
    ['Authority', authorityNames[source.authority]], ['Sector', source.sectors?.map(value => sectorNames[value]).join(', ')], ['Edition', source.edition],
    ['Published', formatDate(source.publishedOn)], ['Edition date', formatDate(source.editionDate)],
    ['Code edition cut-off', formatDate(source.lawsInEffectAsOf)],
    ['Language', source.language ? languages.of(source.language) : null],
    ['Translation', translationNotes[source.translationStatus]],
    ['Last successful Index source check', release && source.releasedVersion === release.version
      ? formatDate(release.lastSuccessfulSourceCheckAt) : null],
  ];
  for (const [label, value] of values) {
    if (!value) continue;
    const pair = element('div');
    pair.append(element('dt', label), element('dd', value));
    fields.append(pair);
  }
  details.append(fields);
  const expanded = release?.expandedCoverage?.sources?.some(row => row.sourceId === source.id);
  if (expanded) details.append(element('p', 'Historical captured edition available for approved research. This does not establish current law or applicability.', 'hint'));
  if (source.releasedVersion && coverage(source)[0] === 'searchable') {
    const note = release.pendingOfficialSourceSince || release.pendingOfficialSourceDateUnknown || release.unresolvedSnapshotChange
      ? 'Publisher changes are under review. Use the official source to check later amendments and applicability.'
      : 'The Index searches selected passages in this edition. Check the official source for amendments and applicability.';
    details.append(element('p', note, 'hint'));
  } else if (coverage(source)[0] === 'qualification') {
    details.append(element('p', 'Open the official publication below. This edition is awaiting release for passage search.', 'hint'));
  }
  item.className = 'panel source-card';
  item.append(details);
  if (source.id === 'sg-pdpa-2012-2026-10-16') {
    item.append(element('p', 'Singapore legislation is subject to copyright of the Singapore Government and is reproduced with the permission of AGC. Check Singapore Statutes Online for the latest version. This is an informal consolidation; check the authoritative Gazette. No government endorsement is implied.', 'hint'));
    const terms = element('a', 'Singapore Statutes Online terms');
    terms.href = 'https://sso.agc.gov.sg/Terms-of-Use';
    item.append(terms);
  }
  const publisherUrl = new URL(source.canonicalUrl);
  if (publisherUrl.protocol === 'https:') {
    const link = element('a', 'Open official source');
    link.href = publisherUrl.href;
    link.setAttribute('aria-label', `Open official source: ${source.title}`);
    link.className = 'source-publisher';
    item.append(link);
  }
  return item;
}

function render() {
  const jurisdiction = get('catalogue-market').value;
  const state = get('catalogue-coverage').value;
  const matches = sources.filter(source =>
    (!jurisdiction || source.jurisdiction === jurisdiction) && (!state || coverage(source)[0] === state));
  const list = get('source-list');
  const openRecords = new Set([...list.querySelectorAll('details[open]')].map(details => details.parentElement.dataset.sourceId));
  const focused = document.activeElement;
  const focusedId = list.contains(focused) ? focused.closest('[data-source-id]')?.dataset.sourceId : undefined;
  list.replaceChildren(...matches.map(source => record(source, openRecords.has(source.id))));
  if (focusedId) {
    const card = list.querySelector(`[data-source-id="${CSS.escape(focusedId)}"]`);
    const control = focused.matches('summary') ? card?.querySelector('summary') :
      [...(card?.querySelectorAll('a') ?? [])].find(link => link.href === focused.href);
    control?.focus({ preventScroll: true });
  }
  get('sources-status').textContent = matches.length ? `${matches.length} of ${sources.length} sources` : 'No sources match your filters.';
}

get('filters').addEventListener('submit', event => { event.preventDefault(); render(); });
get('filters').addEventListener('input', render);

const statusPromise = read('/api/index-status').then(response => {
  if (response.contract !== 'index.status.v1') return;
  release = response;
  hasStatus = true;
}).catch(() => {});

try {
  ({ sources } = await read('/source-catalogue.json'));
  const markets = [...new Set(sources.map(source => source.jurisdiction))].sort((a, b) => market(a).localeCompare(market(b), locale));
  for (const code of markets) {
    const option = element('option', market(code));
    option.value = code;
    get('catalogue-market').append(option);
  }
  render();
  await statusPromise;
  const active = release?.version && sources.find(source => source.releasedVersion === release.version);
  if (release?.expandedCoverage?.releaseId && release.expandedCoverage.sources.length) {
    get('release-note').textContent = `Historical passage search is released for ${release.expandedCoverage.sources.length} captured source editions. Availability is scoped by jurisdiction and date; check current law and applicability with the official publisher.`;
  } else if (active) {
    const checked = formatDate(release.lastSuccessfulSourceCheckAt);
    get('release-note').textContent = `Search currently covers selected passages from the original EU AI Act edition. Open any publication directly from the catalogue.${checked ? ` Last successful source check: ${checked}.` : ''}`;
  } else {
    get('release-note').textContent = 'Live search coverage could not be confirmed. The catalogue remains available for reference.';
  }
  render();
} catch {
  get('sources-status').textContent = 'The catalogue is temporarily unavailable.';
  get('release-note').textContent = 'Try again later to see the latest Index release status.';
}
