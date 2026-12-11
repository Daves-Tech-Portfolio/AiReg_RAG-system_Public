import { createHash } from 'node:crypto';
import { SaxesParser } from 'saxes';

export const passageProfile = 'official-text-blocks-v1';
const maxPassageLength = 2400;
const euLocator = /^(art_[1-9]\d*|rct_[1-9]\d*|anx_(?:[IVXLCDM]+|[1-9]\d*))$/;
const consolidatedAiActId = 'eu-ai-act-02024r1689-20260727-en';
const consolidatedAiActUrl = 'https://eur-lex.europa.eu/eli/reg/2024/1689/2026-07-27/eng';
const insertedArticle = /^(art_[1-9]\d*)([a-z])$/;
const consolidationMarkers = /[▼►](?:B|[MAC]\d+)(?!\w)|◄/gu;
const blocks = new Set(['p', 'div', 'li', 'td', 'tr', 'br', 'heading', 'content', 'num', 'Text', 'Pnumber', 'Title', 'Para', 'P', 'HEAD']);

export const digest = value => createHash('sha256').update(value).digest('hex');

export function captureSections(snapshot, match) {
  const stack = [];
  const sections = new Map();
  let current;
  const parser = new SaxesParser();
  parser.ENTITIES.mdash = '—';
  parser.ENTITIES.ndash = "–";
  parser.on('doctype', declaration => {
    if (declaration.includes('[')) throw new Error('Internal XML declarations are unsupported');
  });
  parser.on('opentag', tag => {
    const section = match(tag);
    if (section) {
      if (current || sections.has(section.locator)) throw new Error('Nested or duplicate legal section');
      current = { ...section, parts: [] };
      sections.set(section.locator, current);
    }
    stack.push(section ? current : null);
    if (current && blocks.has(tag.name.split(':').at(-1))) current.parts.push(' ');
  });
  parser.on('text', text => { if (current) current.parts.push(text); });
  parser.on('closetag', tag => {
    if (current && blocks.has(tag.name.split(':').at(-1))) current.parts.push(' ');
    if (stack.pop()) current = undefined;
  });
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(snapshot)).close();
  return [...sections.values()].map(({ parts, ...section }) => ({
    ...section, text: parts.join('').replace(/\s+/gu, ' ').trim(),
  }));
}

export function europeanSections(snapshot, source) {
  const consolidated = source?.id === consolidatedAiActId;
  if (consolidated && source.canonicalUrl !== consolidatedAiActUrl) {
    throw new Error('Consolidated AI Act source does not match its dated English edition');
  }
  const editorialLayers = consolidated || source?.format === 'eu-consolidated';
  const selected = source?.provisions ? new Set(source.provisions) : null;
  const sections = captureSections(snapshot, tag => {
    const fragment = tag.attributes.id;
    if (tag.name !== 'div' || !fragment) return null;
    const inserted = editorialLayers ? insertedArticle.exec(fragment) : null;
    if (!inserted && !euLocator.test(fragment)) return null;
    const kind = fragment.startsWith('art_') ? 'article' : fragment.startsWith('rct_') ? 'recital' : 'annex';
    const locator = inserted ? inserted[1] + inserted[2].toUpperCase() : fragment;
    return selected && !selected.has(locator) ? null : { locator, fragment, kind };
  });
  if (!editorialLayers) return sections;
  // EUR-Lex change markers identify editorial layers, not words of the provision.
  return sections.map(section => ({
    ...section, text: section.text.replace(consolidationMarkers, ' ').replace(/\s+/gu, ' ').trim(),
  }));
}

export function usCodeStatute(snapshot, identity = '15_45') {
  const html = new TextDecoder('utf-8', { fatal: true }).decode(snapshot);
  const fields = html.split('<!-- field-start:statute -->');
  const body = fields[1]?.split('<!-- field-end:statute -->');
  if (!html.includes(`documentid:${identity} `) || fields.length !== 2 || body?.length !== 2 || !body[0].trim()) {
    throw new Error('Unknown GPO section or statutory body');
  }
  return body[0];
}

export function usCodeSection45(snapshot) {
  const statute = usCodeStatute(snapshot);
  const headings = [...statute.matchAll(/<h4 class="subsection-head">\(([a-z])\)/g)];
  if (headings.map(([, label]) => label).join('') !== 'abcdefghijklmn' || statute.slice(0, headings[0].index).trim()) {
    throw new Error('Unexpected Section 45 subsection coverage');
  }
  return headings.flatMap((heading, i) => {
    const locator = `usc_15_45/${heading[1]}`;
    const fragment = statute.slice(heading.index, headings[i + 1]?.index);
    return captureSections(Buffer.from(`<section>${fragment}</section>`), tag => tag.name === 'section'
      ? { locator, fragment: null, kind: 'subsection' } : null);
  });
}

export function usCodeIdentity(url) {
  if (url.origin !== 'https://www.govinfo.gov' || url.username || url.password || url.search || url.hash) return null;
  const match = /^\/content\/pkg\/USCODE-(\d{4})-title(\d+)\/html\/USCODE-\1-title\2-chap[\w-]+-sec([\da-z-]+)\.htm$/.exec(url.pathname);
  return match && `${match[2]}_${match[3]}`;
}

export function usCodeSection(snapshot, source) {
  const identity = usCodeIdentity(new URL(source.captureUrl));
  if (!identity || identity !== usCodeIdentity(new URL(source.canonicalUrl))) throw new Error('Unexpected U.S. Code identity');
  const statute = usCodeStatute(snapshot, identity);
  const headings = [...statute.matchAll(/<h4 class="subsection-head">\(([a-z]+)\)/g)];
  const root = `usc_${identity}`;
  const sections = headings.map((heading, i) => ({
    locator: `${root}/${heading[1]}`, kind: 'subsection',
    text: statute.slice(heading.index, headings[i + 1]?.index),
  }));
  const preamble = statute.slice(0, headings[0]?.index);
  if (preamble.trim()) sections.unshift({ locator: root, kind: 'section', text: preamble });
  return sections.flatMap(({ locator, kind, text }) =>
    captureSections(Buffer.from(`<section>${text}</section>`), tag => tag.name === 'section'
      ? { locator, fragment: null, kind } : null));
}

export function splitSection(text) {
  const parts = [];
  let remaining = text;
  while (remaining.length > maxPassageLength) {
    let boundary = remaining.lastIndexOf(' ', maxPassageLength);
    if (boundary < maxPassageLength / 2 && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(remaining.slice(0, maxPassageLength))) {
      const clause = [...remaining.slice(0, maxPassageLength).matchAll(/[。！？；]/gu)].at(-1);
      if (clause?.index > boundary) boundary = clause.index + 1;
      if (boundary <= 0) boundary = Array.from(remaining.slice(0, maxPassageLength - 1)).slice(0, -1).join('').length;
    }
    if (boundary <= 0) throw new Error('A source token exceeds the passage limit');
    parts.push(remaining.slice(0, boundary));
    remaining = remaining.slice(boundary + 1);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export function parsePinnedSource(snapshot, source, extract) {
  if (snapshot.length !== source.bytes || digest(snapshot) !== source.sha256) {
    throw new Error(`Snapshot identity mismatch for ${source.id}`);
  }
  const sections = extract(snapshot, source);
  const counts = {};
  const members = sections.flatMap(({ locator, fragment, kind, text }) => {
    if (!text) throw new Error(`Empty legal section ${locator}`);
    const url = fragment ? `${source.canonicalUrl}#${fragment}` : source.canonicalUrl;
    counts[kind] = (counts[kind] ?? 0) + 1;
    return splitSection(text).map((chunk, index) => ({
      sourceId: source.id, locator, kind, ordinal: index + 1, url,
      payloadHash: digest(chunk), text: chunk,
    }));
  });
  if (!Object.entries(source.expected).every(([kind, count]) => (counts[kind] ?? 0) === count)
      || Object.keys(counts).some(kind => !Object.hasOwn(source.expected, kind))) {
    throw new Error(`Legal section count differs from the pinned manifest for ${source.id}`);
  }
  return { counts, members };
}
