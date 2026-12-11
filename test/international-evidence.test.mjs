import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chinaArticles, nistFunctions } from '../lib/international-evidence.mjs';

test('Chinese articles retain their continuation paragraphs and omit the next article', () => {
  const html = Buffer.from('<div id="BodyLabel"><p>生成式人工智能服务管理暂行办法</p>' +
    '<p><strong>第二条</strong> 适用范围。</p><p>例外情形。</p><p>第三条 其他内容。</p></div>');
  assert.deepEqual(chinaArticles(html, { provisions: ['art_2'] }), [
    { locator: 'art_2', fragment: null, kind: 'article', text: '第二条 适用范围。 例外情形。' },
  ]);
});
test('the NIST adapter separates Core function bodies from the table of contents and profiles', () => {
  const text = 'NIST AI 100-1\nArtificial Intelligence Risk Management\n' +
    '5.1   Govern  21\n5.1   Govern\nGovern contents\n5.2   Map\nMap contents\n6.   AI RMF Profiles\nProfile contents';
  const sections = nistFunctions(text, { provisions: ['govern', 'map'] });
  assert.deepEqual(sections.map(({ locator, text }) => [locator, text]),
    [['govern', '5.1 Govern Govern contents'], ['map', '5.2 Map Map contents']]);
});
