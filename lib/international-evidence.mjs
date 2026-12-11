import { parse } from 'parse5';

export const internationalCaptures = {
  'in-dpdp-pdf': 'https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf',
  'sa-pdpl-pdf': 'https://dgp.sdaia.gov.sa/wps/wcm/connect/d60cac13-b94f-4e58-9af5-14c4979c376d/%D9%86%D8%B8%D8%A7%D9%85_%D8%AD%D9%85%D8%A7%D9%8A%D8%A9_%D8%A7%D9%84%D8%A8%D9%8A%D8%A7%D9%86%D8%A7%D8%AA_%D8%A7%D9%84%D8%B4%D8%AE%D8%B5%D9%8A%D8%A9.pdf?MOD=AJPERES&CONVERT_TO=url&CACHEID=ROOTWORKSPACE-d60cac13-b94f-4e58-9af5-14c4979c376d-q1h53SN',
  'cn-cac-html': 'https://www.cac.gov.cn/2023-07/13/c_1690898327029107.htm',
  'jp-ppc-pdf': 'https://www.ppc.go.jp/files/pdf/APPI_english.pdf',
  'ae-pdpl-pdf': 'https://uaelegislation.gov.ae/en/legislations/1972/download',
  'au-oaic-guidance-html': 'https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-11-app-11-security-of-personal-information',
  'nist-rmf-pdf': 'https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.100-1.pdf',
};

function tidy(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

function blocks(text, pattern, key, kind, source) {
  const headers = [...text.matchAll(pattern)];
  const selected = new Set(source.provisions);
  const seen = new Set();
  return headers.flatMap((header, index) => {
    const locator = key(header[1]);
    if (!selected.has(locator)) return [];
    if (seen.has(locator)) throw new Error('Ambiguous official locator');
    seen.add(locator);
    return [{ locator, fragment: null, kind, text: tidy(text.slice(header.index, headers[index + 1]?.index)) }];
  });
}

export function nistFunctions(text, source) {
  if (!text.includes('Artificial Intelligence Risk Management') || !text.includes('NIST AI 100-1')) {
    throw new Error('Unexpected NIST publication');
  }
  const trimmed = text.split(/^6\.\s+AI RMF Profiles\s*$/m)[0]
    .replace(/^NIST AI 100-1\s+AI RMF 1\.0\s*$/gm, '')
    .replace(/^\s*\d{1,2}\s*$/gm, '');
  return blocks(trimmed, /^5\.[1-4][ \t]+(Govern|Map|Measure|Manage)[ \t]*$/gm,
    label => label.toLowerCase(), 'function', source);
}

export function uaeArticles(text, source) {
  if (!text.includes('Federal Decree by Law No. (45) of 2021') || !text.includes('Protection of Personal Data')) {
    throw new Error('Unexpected UAE publication');
  }
  return blocks(text.replace(/^\s*Federal Decree by Law No\. \(45\) of 2021 Concerning the Protection of Personal Data\s+\d+\s*$/gm, ''),
    /^\s*Article \((\d+)\)[ \t]*$/gm, id => `art_${id}`, 'article', source);
}

export function japanArticles(text, source) {
  if (!text.includes('Personal Information Protection Commission, Japan') || !text.includes('(Tentative Translation)')) {
    throw new Error('Unexpected PPC translation');
  }
  return blocks(text.replace(/^\s*\d{1,2}\s*$/gm, ''), /^Article (\d+(?:-\d+)?)(?=\s|$)/gm,
    id => `art_${id}`, 'article', source);
}

function nodes(node, predicate) {
  return [...(predicate(node) ? [node] : []), ...(node.childNodes ?? []).flatMap(child => nodes(child, predicate))];
}

function attr(node, name) {
  return node.attrs?.find(attribute => attribute.name === name)?.value;
}

function content(node) {
  if (['script', 'style'].includes(node.tagName)) return '';
  if (node.nodeName === '#text') return node.value;
  const separator = ['p', 'div', 'br', 'h2', 'h3', 'li'].includes(node.tagName) ? ' ' : '';
  return (node.childNodes ?? []).map(content).join('') + separator;
}

export function chinaArticles(bytes, source) {
  const root = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const page = nodes(root, node => attr(node, 'id') === 'BodyLabel');
  if (page.length !== 1 || !content(page[0]).includes('生成式人工智能服务管理暂行办法')) {
    throw new Error('Unexpected CAC publication');
  }
  const paragraphs = nodes(page[0], node => node.tagName === 'p').map(node => tidy(content(node)));
  const legal = paragraphs.filter(text => !/^第[一二三四五六]章/u.test(text)).join('\n');
  const digits = '零一二三四五六七八九';
  const numeral = label => {
    const [high, low] = label.split('十');
    return low === undefined ? digits.indexOf(high) : (high ? digits.indexOf(high) : 1) * 10 + (low ? digits.indexOf(low) : 0);
  };
  return blocks(legal, /^第([一二三四五六七八九十]+)条/gm, label => `art_${numeral(label)}`, 'article', source);
}

export function australiaGuidance(bytes, source) {
  const document = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const article = nodes(document, node => attr(node, 'id') === 'component_257069');
  if (article.length !== 1 || !content(article[0]).includes('APP 11.1')) throw new Error('Unexpected OAIC guidance');
  const paragraphs = nodes(article[0], node => node.tagName === 'p' &&
    attr(node, 'class')?.split(/\s+/).includes('gov-is-numbered-paragraph')).map(node => tidy(content(node)));
  return blocks(paragraphs.join('\n'), /^(11\.\d+)(?= )/gm, label => `app_${label.replace('.', '_')}`, 'paragraph', source);
}

export function saudiArticles(text, source) {
  const logical = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  const headers = [...logical.matchAll(/^[ \t]*المادة ([\p{Script=Arabic} ]+):[ \t]*$/gmu)];
  if (headers.length !== 43 || headers[0][1] !== 'الأولى' || headers[42][1] !== 'الثالثة والأربعون' ||
      new Set(headers.map(row => row[1])).size !== 43) throw new Error('Unexpected Saudi PDPL article structure');
  const selection = new Set(source.provisions);
  return headers.flatMap((row, index) => {
    const locator = `art_${index + 1}`;
    return selection.has(locator) ? [{
      locator, fragment: null, kind: 'article',
      text: tidy(logical.slice(row.index, headers[index + 1]?.index)),
    }] : [];
  });
}

export function indiaSections(text, source) {
  if (!text.includes('THE DIGITAL PERSONAL DATA PROTECTION ACT, 2023') || !text.includes('CG-DL-E-12082023-248045')) {
    throw new Error('Unexpected India Gazette publication');
  }
  const main = text.split(/^THE SCHEDULE\s*$/m)[0]
    .replace(/^.*THE GAZETTE OF INDIA EXTRAORDINARY.*$/gm, '')
    .replace(/^.*GAZETTE OF INDIA.*$/gm, '')
    .replace(/^.*(?:SEC\. 1|PART II).*(?:INDIA|EXTRAORDINARY).*$/gm, '');
  return blocks(main, /^([1-9]\d?)\.[ \t]*(?=\S)/gm, id => `sec_${id}`, 'section', source);
}
