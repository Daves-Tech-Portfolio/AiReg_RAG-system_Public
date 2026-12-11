import { parse } from 'parse5';
import { SaxesParser } from 'saxes';

export const sectorCaptures = new Map([
  ['cn-cac-recommender-html', 'https://www.cac.gov.cn/2022-01/04/c_1642894606364259.htm'],
  ['cn-pipl-html', 'https://www.cac.gov.cn/2021-08/20/c_1631050028355286.htm'],
  ['au-cps230-html', 'https://www.legislation.gov.au/F2026L00475/asmade/2026-04-29/text/original/epub/OEBPS/document_1/document_1.html'],
]);

export function japaneseRevision(url) {
  const pattern = /^\/api\/2\/law_data\/((\d{3}AC\d{10})_(\d{8})_(?:\d{3}AC\d{10}|000000000000000))$/;
  return url.origin === 'https://laws.e-gov.go.jp' && ['?response_format=json'].includes(url.search)
    ? pattern.exec(url.pathname)?.[1] : undefined;
}

function walk(node, predicate) {
  return [...(predicate(node) ? [node] : []), ...(node.childNodes ?? []).flatMap(child => walk(child, predicate))];
}
const attr = (node, key) => node.attrs?.find(row => row.name === key)?.value;
const tidy = value => value.replace(/\s+/gu, ' ').trim();
function text(node) {
  if (['script', 'style'].includes(node.tagName)) return '';
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes ?? []).map(text).join('') + (['p', 'li', 'br'].includes(node.tagName) ? ' ' : '');
}
const document = bytes => parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

export function chinaSectorArticles(bytes, source) {
  const root = document(bytes);
  const title = {
    'cn-cac-recommender-html': '互联网信息服务算法推荐管理规定',
    'cn-pipl-html': '中华人民共和国个人信息保护法',
  }[source.format];
  const body = walk(root, node => attr(node, 'id') === 'BodyLabel');
  if (!title || body.length !== 1 || !text(body[0]).includes(title)) throw new Error('Unexpected CAC publication');
  const paragraphs = walk(body[0], node => node.tagName === 'p').map(p => tidy(text(p)))
    .filter(line => !/^第[一二三四五六七八九十]+章/u.test(line));
  return selectedChineseArticles(paragraphs, source);
}

export function npcVersion(url) {
  const version = url.searchParams.get('bbbs');
  return url.origin === 'https://flk.npc.gov.cn' && url.pathname === '/law-search/download/pc' &&
    /^[a-f0-9]{32}$/.test(version ?? '') && url.search === `?format=docx&bbbs=${version}` ? version : undefined;
}

export function npcSectorArticles(xml, source) {
  const paragraphs = [];
  const parser = new SaxesParser({ xmlns: true });
  const wordNamespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  let paragraph = null;
  let literal = false;
  parser.on('doctype', () => { throw new Error('Unexpected Word document DOCTYPE'); });
  parser.on('opentag', ({ uri, local }) => {
    if (uri === wordNamespace && local === 'p') paragraph = [];
    if (uri === wordNamespace && local === 't') literal = true;
  });
  parser.on('text', value => { if (literal && paragraph) paragraph.push(value); });
  parser.on('closetag', ({ uri, local }) => {
    if (uri === wordNamespace && local === 't') literal = false;
    if (uri === wordNamespace && local === 'p' && paragraph) {
      paragraphs.push(tidy(paragraph.join('')));
      paragraph = null;
    }
  });
  parser.write(xml).close();
  const version = npcVersion(new URL(source.captureUrl));
  const titles = {
    '2c909fdd678bf17901678bf7eba9086b': '中华人民共和国商业银行法',
    '2c909fdd678bf17901678bf8af050b81': '中华人民共和国电子商务法',
    'ff80818182cf5c220182fd54401023d6': '中华人民共和国反电信网络诈骗法',
  };
  if (!titles[version] || !paragraphs.some(line => line === titles[version])) throw new Error('Unexpected NPC legal text');
  return selectedChineseArticles(paragraphs.filter(line => !/^第[一二三四五六七八九十]+章/u.test(line)), source);
}

function selectedChineseArticles(paragraphs, source) {
  const sections = new Map();
  const digits = '零一二三四五六七八九';
  let current;
  for (const paragraph of paragraphs) {
    const label = /^第([一二三四五六七八九十]+)条/u.exec(paragraph)?.[1];
    if (label) {
      const [high, low] = label.split('十');
      const number = low === undefined ? digits.indexOf(high) : (high ? digits.indexOf(high) : 1) * 10 + (low ? digits.indexOf(low) : 0);
      current = `art_${number}`;
      if (sections.has(current)) throw new Error('Duplicate Chinese provision');
      sections.set(current, []);
    }
    if (current) sections.get(current).push(paragraph);
  }
  return source.provisions.flatMap(locator => sections.has(locator) ? [{
    locator, fragment: null, kind: 'article', text: sections.get(locator).join(' '),
  }] : []);
}

export function japanSectorArticles(bytes, source) {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const revision = japaneseRevision(new URL(source.captureUrl));
  const root = data.law_full_text;
  if (!revision || data.revision_info?.law_revision_id !== revision ||
      data.law_info?.law_id !== revision.split('_')[0] || root?.tag !== 'Law' || root.attr?.Lang !== 'ja') {
    throw new Error('Unexpected e-Gov statutory revision');
  }
  const main = root.children?.find(node => node.tag === 'LawBody')?.children?.find(node => node.tag === 'MainProvision');
  if (!main) throw new Error('Missing main statutory text');
  const byLocator = new Map();
  function visit(node) {
    if (node?.tag === 'Article') {
      const locator = 'art_' + node.attr?.Num?.replaceAll('_', '-');
      if (byLocator.has(locator)) throw new Error('Duplicate Japanese article');
      byLocator.set(locator, node);
      return;
    }
    for (const child of node?.children ?? []) visit(child);
  }
  function plain(node) {
    if (typeof node === 'string') return node;
    if (node.tag === 'Rt') return '';
    const content = (node.children ?? []).map(plain).join('');
    return ['ArticleTitle', 'ArticleCaption', 'Paragraph', 'Item', 'Subitem1', 'Subitem2'].includes(node.tag)
      ? content + ' ' : content;
  }
  visit(main);
  return source.provisions.flatMap(locator => byLocator.has(locator) ? [{
    locator, fragment: 'Mp-At_' + locator.slice(4).replaceAll('-', '_'), kind: 'article',
    text: tidy(plain(byLocator.get(locator))),
  }] : []);
}

export function apraCps230Paragraphs(bytes, source) {
  const root = document(bytes);
  const rows = walk(root, node => node.tagName === 'li' && attr(node, 'class') === 'PSBodyTextL1');
  if (!text(root).includes('CPS 230') || !rows[5] || !text(rows[5]).includes('commences on 1 July 2026') ||
      !rows[31] || !text(rows[31]).includes('not later than 72 hours')) {
    throw new Error('Unexpected registered CPS 230 numbering');
  }
  return source.provisions.flatMap(locator => {
    const row = rows[Number(locator.slice(5)) - 1];
    return row ? [{ locator, fragment: null, kind: 'paragraph', text: tidy(text(row)) }] : [];
  });
}

export function australianCompilation(url) {
  const pattern = /^\/(C\d{4}A\d{5})\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})\/text\/original\/epub\/OEBPS\/document_([1-4])\/document_\4\.html$/;
  const match = pattern.exec(url.pathname);
  return url.origin === 'https://www.legislation.gov.au' && !url.search && match && match[2] === match[3]
    ? { id: match[1], date: match[2] } : undefined;
}

export function australianActSections(bytes, source) {
  const root = document(bytes);
  const headings = walk(root, node => node.tagName === 'p' && /^ActHead[1-5]$/.test(attr(node, 'class') ?? '') &&
    /^navPoint_\d+$/.test(attr(node, 'id') ?? ''));
  let scope = headings;
  if (source.id === 'au-consumer-law-20261027') {
    const start = headings.findIndex(node => /^Schedule 2—The Australian Consumer Law$/u.test(tidy(text(node))));
    if (start < 0) throw new Error('Schedule 2 is unavailable');
    const next = headings.findIndex((node, i) => i > start && /^Schedule \d+/u.test(tidy(text(node))));
    scope = headings.slice(start + 1, next < 0 ? undefined : next);
  }
  const nodes = scope.filter(node => attr(node, 'class') === 'ActHead5');
  const selected = new Set(source.provisions);
  const sections = [];
  for (const heading of nodes) {
    const label = /^(\d+[A-Z]*) +/.exec(tidy(text(heading)))?.[1];
    const locator = 'sec_' + label;
    if (!selected.has(locator)) continue;
    const content = [text(heading)];
    const siblings = heading.parentNode.childNodes;
    for (const child of siblings.slice(siblings.indexOf(heading) + 1)) {
      if (/^(?:ActHead[1-5]|ENote)/.test(attr(child, 'class') ?? '')) break;
      content.push(text(child));
    }
    if (content.length < 2) throw new Error('Australian statutory section body unavailable');
    sections.push({ locator, fragment: null, kind: 'section', text: tidy(content.join(' ')) });
  }
  if (new Set(sections.map(row => row.locator)).size !== sections.length) throw new Error('Duplicate Australian section');
  return sections;
}
