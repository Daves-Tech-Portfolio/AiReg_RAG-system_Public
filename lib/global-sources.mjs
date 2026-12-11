import { internationalCaptures } from './international-evidence.mjs';
import { australianCompilation, japaneseRevision, npcVersion, sectorCaptures } from './sector-source-text.mjs';
import { captureSections } from './staged-corpus.mjs';

export function ecfrCaptureIdentity(url) {
  const match = /^\/api\/versioner\/v1\/full\/(\d{4}-\d{2}-\d{2})\/title-(\d+)\.xml$/.exec(url.pathname);
  const section = url.searchParams.get('section');
  if (url.origin !== 'https://www.ecfr.gov' || !match || !/^\d+\.\d+[a-z]?$/.test(section ?? '') ||
      ![`?section=${section}`, `?part=${section.split('.')[0]}&section=${section}`].includes(url.search)) return null;
  return { date: match[1], title: match[2], section };
}

export function ecfrSections(bytes, source) {
  const identity = ecfrCaptureIdentity(new URL(source.captureUrl));
  if (!identity || !approvedCanonical(source.format, new URL(source.canonicalUrl), new URL(source.captureUrl))) {
    throw new Error('Unexpected eCFR identity');
  }
  let count = 0;
  const sections = captureSections(bytes, tag => {
    if (tag.attributes.TYPE !== 'SECTION') return null;
    count++;
    if (!/^DIV[1-9]$/.test(tag.name) || tag.attributes.N !== identity.section) {
      throw new Error('Unexpected eCFR section in snapshot');
    }
    return { locator: `cfr_${identity.title}_${identity.section.replace('.', '_')}`, fragment: null, kind: 'section' };
  });
  if (count !== 1 || !sections[0]?.text.startsWith(`§ ${identity.section} `)) {
    throw new Error('eCFR section is missing its official heading');
  }
  return sections;
}

export function approvedCapture(format, url) {
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
  if (sectorCaptures.has(format)) return url.href === sectorCaptures.get(format);
  if (format === 'au-legislation-html') return Boolean(australianCompilation(url));
  if (format === 'cn-npc-docx') return Boolean(npcVersion(url));
  if (format === 'jp-egov-json') return Boolean(japaneseRevision(url));
  if (Object.hasOwn(internationalCaptures, format)) return url.href === internationalCaptures[format];
  if (format === 'us-ecfr-xml') return Boolean(ecfrCaptureIdentity(url));
  if (format === 'uk-dated-xml') {
    return url.origin === 'https://www.legislation.gov.uk' && !url.search &&
      /^\/(?:uksi|ukpga)\/\d{4}\/\d+(?:\/section\/\d+)?\/\d{4}-\d{2}-\d{2}\/data\.xml$/.test(url.pathname);
  }
  if (format === 'uk-enacted-xml') {
    return url.hostname === 'www.legislation.gov.uk' && /^\/ukpga\/\d{4}\/\d+\/enacted\/data\.xml$/.test(url.pathname) && !url.search;
  }
  if (format === 'sg-act-pdf') {
    return url.hostname === 'sso.agc.gov.sg' && url.pathname === '/Act/PDPA2012' &&
      /^\?ValidDate=\d{8}&ViewType=Pdf$/.test(url.search);
  }
  if (format === 'coe-treaty-pdf') {
    return url.hostname === 'rm.coe.int' && url.pathname === '/1680afae3c' && !url.search;
  }
  return false;
}

export function approvedCanonical(format, url, capture) {
  if (format === 'au-legislation-html') {
    const edition = australianCompilation(capture);
    return Boolean(edition && url.href === `https://www.legislation.gov.au/${edition.id}/${edition.date}/text`);
  }
  if (format === 'cn-npc-docx') {
    const version = npcVersion(capture);
    return Boolean(version && url.href === `https://flk.npc.gov.cn/detail?id=${version}`);
  }
  if (format === 'jp-egov-json') {
    const revision = japaneseRevision(capture);
    return Boolean(revision && url.href === `https://laws.e-gov.go.jp/law/${revision.split('_')[0]}/${revision}`);
  }
  if (format === 'au-cps230-html') return url.href === 'https://www.legislation.gov.au/F2026L00475/asmade/text';
  if (format === 'us-ecfr-xml') {
    const identity = ecfrCaptureIdentity(capture);
    return Boolean(identity && url.href ===
      `https://www.ecfr.gov/on/${identity.date}/title-${identity.title}/section-${identity.section}`);
  }
  if (['uk-enacted-xml', 'uk-dated-xml'].includes(format)) return url.href === capture.href.replace(/\/data\.xml$/, '');
  if (format === 'sa-pdpl-pdf') return url.href === 'https://dgp.sdaia.gov.sa/wps/portal/pdp/knowledgecenter';
  if (format === 'ae-pdpl-pdf') return url.href === capture.href.replace(/\/download$/, '');
  if (format === 'nist-rmf-pdf') return url.href === 'https://doi.org/10.6028/NIST.AI.100-1';
  return url.href === capture.href;
}

export function ukEnactedSections(bytes, source) {
  const selected = new Set(source.provisions);
  return captureSections(bytes, tag => {
    const part = /^(?:section|regulation)-([1-9]\d*[A-Z]?)$/.exec(tag.attributes.id);
    if (tag.name !== 'P1' || !part || !selected.has(part[1])) return null;
    return { locator: `sec_${part[1]}`, fragment: part[0], kind: 'section' };
  });
}

function normalized(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

export function councilTreatyArticles(text) {
  if (!text.includes('Council of Europe Treaty Series - No. 225') ||
      !text.includes('Framework Convention on Artificial Intelligence')) throw new Error('Unexpected treaty identity');
  const headers = [...text.matchAll(/^\s*Article ([1-9]\d*) – (\S[^\n]*)$/gm)];
  if (headers.length !== 36 || headers.some((row, index) => Number(row[1]) !== index + 1)) {
    throw new Error('Treaty article numbering is incomplete');
  }
  return headers.map((row, index) => ({
    locator: `art_${row[1]}`, fragment: null, kind: 'article',
    text: normalized(text.slice(row.index, headers[index + 1]?.index)
      .split(/^\s*(?:Chapter [IVXLCDM]+ – |Done in Vilnius,)/m)[0]
      .replace(/^\s*\d{1,2}\s*$/gm, '')),
  }));
}

export function singaporePdpaSections(text, source) {
  const version = source.lawsInEffectAsOf.split('-').reverse().join('/');
  const marker = `Informal Consolidation – version in force from ${version}`;
  if (!text.includes('THE STATUTES OF THE REPUBLIC OF SINGAPORE') ||
      !text.includes('PERSONAL DATA PROTECTION') || !text.includes(marker)) throw new Error('Unexpected Singapore Act version');
  const bodyStart = text.indexOf('An Act to govern');
  if (bodyStart < 0) throw new Error('Singapore Act statutory body missing');
  const body = text.slice(bodyStart)
    .split('\n').filter(line => !line.trim().startsWith(marker) &&
      !/^\s*Personal Data Protection\s*$/.test(line) &&
      !/^\s*(?:2020 Ed\.|\d+)\s+Act 2012\s+(?:2020 Ed\.|\d+)\s*$/.test(line) &&
      !/^\s*\[\d+\/\d+\]\s*$/.test(line)).join('\n');
  const starts = [...body.matchAll(/^ {0,3}([1-9]\d*[A-Z]{0,2})\.(?:—|\s)/gm)];
  const selected = new Set(source.provisions);
  return starts.flatMap((row, index) => {
    if (!selected.has(row[1])) return [];
    const previous = body.slice(0, row.index).trimEnd().split('\n').at(-1).trim();
    let notice = body.slice(row.index, starts[index + 1]?.index).trimEnd();
    if (starts[index + 1]) {
      const nextTitle = notice.lastIndexOf('\n');
      if (nextTitle > 0 && /^[A-Z][^.!;:]{2,120}$/.test(notice.slice(nextTitle + 1).trim())) {
        notice = notice.slice(0, nextTitle);
      }
    }
    notice = notice.split(/^\s*(?:PART \d+[A-Z]?|Division \d+)[\s—]/m)[0];
    return [{ locator: `sec_${row[1]}`, fragment: null, kind: 'section', text: normalized(`${previous} ${notice}`) }];
  });
}
