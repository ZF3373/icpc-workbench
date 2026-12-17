/** 模板课程外链数据（第二轮：OI Wiki / Library Checker / visualgo）的边界与覆盖测试。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CURRICULUM } from '../src/templates/curriculum.ts';
import {
  OI_WIKI_REFS,
  OI_WIKI_TEMPLATE_LINKS,
  TEMPLATE_RESOURCE_LINKS,
  oiWikiLinksForTemplate,
  oiWikiRefsOf,
  resourceLinksForTemplate,
} from '../../shared/src/resourceLinks.ts';

test('OI Wiki 逐讲映射：覆盖 ≥75% 的课，URL 全部合法', () => {
  const all = CURRICULUM.flatMap((c) => c.templates.map((t) => t.id));
  const covered = all.filter((id) => oiWikiLinksForTemplate(id).length > 0);
  assert.ok(covered.length >= Math.ceil(all.length * 0.75), '覆盖 ' + covered.length + '/' + all.length);
  for (const [id, links] of Object.entries(OI_WIKI_TEMPLATE_LINKS)) {
    assert.ok(all.includes(id), id + ' 不应是未知课程');
    for (const link of links) {
      assert.match(link.url, /^https:\/\/oi-wiki\.org\//);
      assert.ok(link.title.trim().length > 0);
    }
  }
  assert.deepEqual(oiWikiLinksForTemplate('not-a-real-course-id'), []);
});

test('OI Wiki 分类级延伸阅读：11 个内置分类都有数据，且标注 source=oi-wiki', () => {
  for (const cat of CURRICULUM) {
    const refs = oiWikiRefsOf(cat.key);
    assert.ok(refs.length > 0, cat.key + ' 应有 OI wiki refs');
    assert.ok(refs.every((r) => r.source === 'oi-wiki' && r.url.startsWith('https://oi-wiki.org/')));
  }
  assert.deepEqual(oiWikiRefsOf('custom'), []);
  assert.ok(Object.keys(OI_WIKI_REFS).length >= 11);
});

test('Library Checker / visualgo 逐讲链接：kind 合法、URL 均为 https 外链', () => {
  const all = new Set(CURRICULUM.flatMap((c) => c.templates.map((t) => t.id)));
  let n = 0;
  for (const [id, links] of Object.entries(TEMPLATE_RESOURCE_LINKS)) {
    assert.ok(all.has(id), id + ' 不应是未知课程');
    assert.ok(links.length > 0);
    for (const link of links) {
      assert.ok(link.kind === 'library-checker' || link.kind === 'visualgo');
      assert.match(link.url, /^https:\/\//);
      if (link.kind === 'library-checker') assert.match(link.url, /^https:\/\/judge\.yosupo\.jp\/problem\//);
      n++;
    }
  }
  assert.ok(n >= 40);
  assert.deepEqual(resourceLinksForTemplate('not-a-real-course-id'), []);
});
