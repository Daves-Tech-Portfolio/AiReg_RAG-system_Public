import { createHash } from 'node:crypto';
import { SaxesParser } from 'saxes';

const host = 'publications.europa.eu';
const rdf = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const cdm = 'http://publications.europa.eu/ontology/cdm#';
const rootCelex = '32024R1689';
const maxBytes = 12 * 1024 * 1024;
const celexPattern = /^3\d{4}[RL]\d{4}(?:R\(\d{2}\))?$/;

function officialUrl(input, allowRdfHttp = false) {
  const url = new URL(input);
  if (url.hostname !== host || url.port || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith('/resource/') ||
      !(url.protocol === 'https:' || (allowRdfHttp && url.protocol === 'http:'))) {
    throw new Error('Unexpected official metadata URL');
  }
  url.protocol = 'https:';
  return url.href;
}

export function normalizeObservations(observations, knownCelex = [rootCelex], subject = rootCelex) {
  if (!Array.isArray(observations) || observations.length > 100) throw new Error('Invalid observation batch');
  const known = new Set(knownCelex);
  const seen = new Set();
  const candidates = new Map();
  let knownCount = 0;
  let duplicates = 0;
  for (const observation of observations) {
    if (!celexPattern.test(observation?.celex)) throw new Error('Invalid CELEX identifier');
    const url = officialUrl(observation.url);
    const current = candidates.get(observation.celex);
    if (current && (current.subject !== observation.subject || current.relationship !== observation.relationship)) {
      throw new Error('Conflicting candidate identity');
    }
    if (seen.has(observation.celex)) {
      duplicates++;
      if (current && !current.urls.includes(url)) current.urls.push(url);
      continue;
    }
    seen.add(observation.celex);
    if (known.has(observation.celex)) {
      knownCount++;
      continue;
    }
    if (observation.subject !== subject || !['amends', 'corrects', 'repeals'].includes(observation.relationship)) {
      throw new Error('Unsupported source relationship');
    }
    candidates.set(observation.celex, {
      celex: observation.celex, subject: observation.subject, relationship: observation.relationship, urls: [url],
    });
  }
  return { known: knownCount, duplicates, candidates: [...candidates.values()] };
}

function readDescription(xml, subjectUrl) {
  const wanted = officialUrl(subjectUrl, true);
  const fields = [];
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  let subjectDepth = null;
  let found = false;
  let field;
  parser.on('doctype', () => { throw new Error('Unexpected RDF DOCTYPE'); });
  parser.on('opentag', (tag) => {
    depth++;
    const attribute = (name) => Object.values(tag.attributes).find((a) => a.uri === rdf && a.local === name)?.value;
    if (tag.uri === rdf && tag.local === 'Description' && attribute('about')?.replace('http:', 'https:') === wanted) {
      subjectDepth = depth;
      found = true;
    }
    if (subjectDepth !== null && depth === subjectDepth + 1 && tag.uri === cdm) {
      field = { depth, predicate: tag.local, resource: attribute('resource'), value: '' };
    }
  });
  parser.on('text', (value) => { if (field && field.depth === depth) field.value += value; });
  parser.on('closetag', () => {
    if (field?.depth === depth) {
      fields.push(field);
      field = undefined;
    }
    if (subjectDepth === depth) subjectDepth = null;
    depth--;
  });
  parser.write(xml).close();
  if (!found) throw new Error('Official metadata describes a different subject');
  return fields;
}

async function fetchRdf(entry, request, deadline) {
  let url = officialUrl(entry);
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(15000)]);
  for (let redirects = 0; redirects < 4; redirects++) {
    const response = await request(url, { headers: { accept: 'application/rdf+xml' }, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('Official redirect is missing a location');
      url = officialUrl(new URL(location, url), true);
      continue;
    }
    if (!response.ok || !response.body || !response.headers.get('content-type')?.toLowerCase().includes('application/rdf+xml')) {
      await response.body?.cancel();
      throw new Error('Official metadata response was unavailable or incomplete');
    }
    const parts = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error('Official metadata exceeds byte budget');
      parts.push(chunk);
    }
    const raw = Buffer.concat(parts);
    if (!raw.length) throw new Error('Official metadata was empty');
    return { xml: new TextDecoder('utf-8', { fatal: true }).decode(raw), sha256: createHash('sha256').update(raw).digest('hex') };
  }
  throw new Error('Official metadata exceeded redirect budget');
}

export async function discoverOfficial(request = fetch, subject = rootCelex) {
  if (!celexPattern.test(subject)) throw new Error('Invalid monitoring CELEX identifier');
  const rootUrl = `https://${host}/resource/celex/${subject}`;
  const deadline = AbortSignal.timeout(45000);
  const root = await fetchRdf(rootUrl, request, deadline);
  const rootDescription = readDescription(root.xml, rootUrl);
  const linkKinds = new Map([['amended_by', 'amends'], ['corrected_by', 'corrects'], ['repealed_by', 'repeals']]);
  const linked = new Map();
  for (const field of rootDescription) {
    if (linkKinds.has(field.predicate) && field.resource) {
      const url = officialUrl(field.resource, true);
      const kind = linkKinds.get(field.predicate);
      if (linked.has(url) && linked.get(url) !== kind) throw new Error('Conflicting publisher relationships');
      linked.set(url, kind);
    }
  }
  if (linked.size > 20) throw new Error('Official metadata exceeded candidate budget');
  const provenance = [{ uri: rootUrl, sha256: root.sha256 }];
  const observations = [{ celex: subject, url: rootUrl }];
  for (const [url, relationship] of linked) {
    const record = await fetchRdf(url, request, deadline);
    const description = readDescription(record.xml, url);
    const aliases = [...new Set(description.filter((field) => field.predicate === 'work_id_document' &&
      field.value.trim().startsWith('celex:')).map((field) => field.value.trim().slice(6)))];
    if (aliases.length !== 1 || !celexPattern.test(aliases[0]) || !description.some((field) =>
      field.predicate === relationship && field.resource && officialUrl(field.resource, true) === rootUrl)) {
      throw new Error('Candidate failed reciprocal publisher verification');
    }
    provenance.push({ uri: url, sha256: record.sha256 });
    observations.push({ celex: aliases[0], url, relationship, subject });
    observations.push({ celex: aliases[0], url: `https://${host}/resource/celex/${encodeURIComponent(aliases[0])}`,
      relationship, subject });
  }
  return { observations, provenance };
}
