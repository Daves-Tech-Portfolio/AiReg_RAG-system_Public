import { australiaGuidance } from './international-evidence.mjs';
import { approvedCapture, ecfrSections, ukEnactedSections } from './global-sources.mjs';
import { japanSectorArticles } from './sector-source-text.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { usCodeIdentity, usCodeStatute } from './staged-corpus.mjs';
import { SaxesParser } from 'saxes';

function requireCompleteXhtml(bytes) {
  const parser = new SaxesParser({ xmlns: true });
  let root = false;
  let body = false;
  parser.on('doctype', (declaration) => {
    if (declaration.includes('[')) throw new Error('Internal XML subsets are unsupported');
  });
  parser.on('opentag', (tag) => {
    if (tag.uri !== 'http://www.w3.org/1999/xhtml') return;
    if (tag.local === 'html') root = true;
    if (tag.local === 'body') body = true;
  });
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close();
  if (!root || !body) throw new Error('Expected a complete official XHTML document');
}

export function snapshotAccessAllowed(source, now = new Date()) {
  if (source.format !== 'sg-act-pdf') return true;
  const hour = now.getUTCHours();
  return hour >= 19 && hour < 23;
}

export async function checkSnapshot(source, previous, request = fetch, { allowMissing = false, now = new Date() } = {}) {
  const url = new URL(source.snapshot_url);
  if (!snapshotAccessAllowed(source, now)) throw new Error('Publisher automated-access window closed');
  const us = ['uscode-45', 'uscode-section'].includes(source.format);
  const identity = us ? usCodeIdentity(url) : null;
  const other = approvedCapture(source.format, url);
  const docx = other && source.format === 'cn-npc-docx';
  const docxMedia = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const binary = other && source.format.endsWith('-pdf');
  const html = other && source.format.endsWith('-html');
  const official = other || (us ? Boolean(identity) && (source.format !== 'uscode-45' || identity === '15_45')
    : url.origin === 'https://publications.europa.eu' && url.pathname.startsWith('/resource/cellar/'));
  const baseline = source.monitorSha256 ?? source.sha256;
  if (!official ||
      url.username || url.password || (!other && url.search) || url.hash || !/^[0-9a-f]{64}$/.test(source.sha256) || !/^[0-9a-f]{64}$/.test(baseline)) {
    throw new Error('Snapshot source is not on the approved publisher');
  }
  const json = other && source.format.endsWith('-json');
  const media = json ? /^application\/json(?:;|$)/i : binary ? /^application\/pdf(?:;|$)/i : other && !html ? /^(?:application|text)\/xml(?:;|$)/i
    : /^(?:application\/xhtml\+xml|text\/html)(?:;|$)/i;
  const headers = { accept: docx ? docxMedia : json ? 'application/json' : binary ? 'application/pdf' : other && !html ? 'application/xml,text/xml' : 'application/xhtml+xml,text/html' };
  if (!us) headers['accept-language'] = 'en';
  if (source.format === 'us-ecfr-xml') {
    headers.accept = 'application/xml';
    headers['accept-encoding'] = 'gzip';
    headers['user-agent'] = 'AI Regulatory Index source monitor/1.0';
  }
  if (previous?.etag) headers['if-none-match'] = previous.etag;
  if (previous?.last_modified) headers['if-modified-since'] = previous.last_modified;
  const response = await request(url.href, { headers, redirect: allowMissing ? 'manual' : 'error',
    signal: AbortSignal.timeout(15000) });
  if (allowMissing && us && (response.status === 404 ||
      (response.status === 302 && response.headers.get('location') === 'https://www.govinfo.gov/error'))) {
    await response.body?.cancel();
    return { status: 'missing' };
  }
  if (response.status === 304) {
    if (!previous?.observed_sha256 || !('if-none-match' in headers || 'if-modified-since' in headers)) {
      throw new Error('Unsolicited not-modified response');
    }
    const sha256 = previous.observed_sha256;
    return { status: sha256 === baseline ? 'unchanged' : 'changed', sha256,
      etag: previous.etag, lastModified: previous.last_modified, fetched: false };
  }
  if (response.status !== 200 || !response.body ||
      !(docx ? [docxMedia, 'application/octet-stream'].includes((response.headers.get('content-type') ?? '').split(';')[0]) : media.test(response.headers.get('content-type') ?? ''))) {
    await response.body?.cancel();
    throw new Error('Snapshot was unavailable or incomplete');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > (source.sectors?.length ? 5 : 4) * 1024 * 1024) throw new Error('Snapshot exceeds byte budget');
    chunks.push(chunk);
  }
  if (!size) throw new Error('Snapshot was empty');
  const bytes = Buffer.concat(chunks);
  let input = bytes;
  if (us) usCodeStatute(bytes, identity);
  else if (docx) {
    if (!bytes.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'))) throw new Error('Expected an official Word document');
  } else if (binary) {
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) || !bytes.subarray(-2048).includes(Buffer.from('%%EOF'))) {
      throw new Error('Expected a complete official PDF');
    }
  } else if (json) {
    if (japanSectorArticles(bytes, source).length !== source.expected.article) throw new Error('Incomplete e-Gov publication');
  } else if (html) {
    if (!new TextDecoder('utf-8', { fatal: true }).decode(bytes).trimEnd().toLowerCase().endsWith('</html>')) {
      throw new Error('Expected a complete official HTML page');
    }
    if (source.monitorChecksumScope === 'selected_guidance_paragraphs') {
      const paragraphs = australiaGuidance(bytes, source);
      if (!paragraphs.length) throw new Error('Expected selected OAIC guidance paragraphs');
      input = JSON.stringify(paragraphs);
    }
  } else if (source.format === 'us-ecfr-xml') {
    ecfrSections(bytes, source);
  } else if (other) {
    const sections = ukEnactedSections(bytes, source);
    if (!sections.length) throw new Error('Expected provisions in the official UK XML');
    if (source.monitorChecksumScope === 'selected_enacted_sections') input = JSON.stringify(sections);
  } else requireCompleteXhtml(bytes);
  const sha256 = createHash('sha256').update(input).digest('hex');
  return { status: sha256 === baseline ? 'unchanged' : 'changed', sha256,
    etag: response.headers.get('etag'), lastModified: response.headers.get('last-modified'), fetched: true };
}

export class SnapshotPublisherError extends Error {}

export async function recordSnapshotCheck(client, source, request = fetch, id = randomUUID()) {
  const { rows: [stored] } = await client.query(
    "SELECT status, observed_sha256 AS sha256 FROM source_snapshot_checks WHERE id = $1 AND status <> 'failed'", [id],
  );
  if (stored) return { id, ...stored, fetched: false };
  const { rows: [previous] } = await client.query(`
    SELECT observed_sha256, etag, last_modified FROM source_snapshot_checks
    WHERE source_url = $1 AND status <> 'failed'
    ORDER BY checked_at DESC, id DESC LIMIT 1
  `, [source.snapshot_url]);
  let result;
  try {
    result = await checkSnapshot(source, previous, request);
  } catch (error) {
    await client.query(
      "INSERT INTO source_snapshot_checks (id, source_url, status) VALUES ($1, $2, 'failed') ON CONFLICT (id) DO NOTHING",
      [id, source.snapshot_url],
    );
    if (source.sectors?.length) throw new SnapshotPublisherError(error.message, { cause: error });
    throw error;
  }
  await client.query(`
    INSERT INTO source_snapshot_checks (id, source_url, status, observed_sha256, etag, last_modified)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, observed_sha256 = EXCLUDED.observed_sha256,
      etag = EXCLUDED.etag, last_modified = EXCLUDED.last_modified, checked_at = now()
    WHERE source_snapshot_checks.status = 'failed'
  `, [id, source.snapshot_url, result.status, result.sha256, result.etag, result.lastModified]);
  return { id, status: result.status, sha256: result.sha256, fetched: result.fetched };
}
