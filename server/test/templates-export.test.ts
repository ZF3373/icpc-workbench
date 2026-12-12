import { listenForTest } from './test-listen.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createDb } from '../src/db/index.ts';
import { templatesRoutes } from '../src/routes/templates.ts';
import { CURRICULUM } from '../src/templates/curriculum.ts';

async function withServer(
  fn: (base: string) => Promise<void>,
  options: Parameters<typeof templatesRoutes>[1] = {},
): Promise<void> {
  const db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  app.use('/api/templates', templatesRoutes(db, options));
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/templates`;
  try {
    await fn(base);
  } finally {
    srv.close();
    db.close();
  }
}

const jsonHeaders = { 'Content-Type': 'application/json' };

/** 导出端点：空库 → 友好提示，无模板正文 */
test('export.md: empty library yields a hint with no template bodies', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/export.md`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="icpc-templates\.md"/);
    const md = await res.text();
    assert.match(md, /ICPC 算法模板库 · 导出/);
    assert.match(md, /自建模板：0 篇 · 内置模板笔记：0 篇/);
    assert.match(md, /暂无可导出的模板/);
    // 不应出现任何模板代码围栏或正文标题
    assert.doesNotMatch(md, /### \d+\./);
  });
});

/** 导出端点：自建模板与内置笔记都按课程分类分块，不再按来源分章 */
test('export.md: custom template + builtin note grouped by course category', async () => {
  await withServer(async (base) => {
    // 自建模板
    const created = await fetch(`${base}/custom`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        categoryKey: 'ds',
        name: '吉司机线段树（自用）',
        difficulty: 5,
        tags: ['线段树', '势能分析'],
        code: 'struct SegBeats { int n; };',
        idea: '区间最值操作的势能分析版本',
        complexity: 'O(n log^2 n)',
        url: 'https://example.com/seg-beats',
      }),
    });
    const { id } = (await created.json()) as { id: string };
    // 自建模板置为已掌握 + 记笔记
    await fetch(`${base}/${id}/status`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ status: 'mastered' }),
    });
    await fetch(`${base}/${id}/note`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ note: '注意势能释放条件' }),
    });

    // 内置条目写入内容（第一个分类第一个模板）
    const builtin = CURRICULUM[0].templates[0];
    await fetch(`${base}/${builtin.id}/content`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        code: '// my binary search',
        idea: '找第一个 >= x',
        complexity: 'O(log n)',
        url: 'https://notes.example/x',
      }),
    });
    await fetch(`${base}/${builtin.id}/status`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ status: 'learning' }),
    });

    const md = await (await fetch(`${base}/export.md`)).text();

    // 统计行：来源计数保留，另交代分块数
    assert.match(md, /自建模板：1 篇 · 内置模板笔记：1 篇 · 2 个分类/);

    // 分块标题是课程分类，按大纲顺序；「自建模板 / 内置模板笔记」两章不再存在
    const first = CURRICULUM[0];
    const ds = CURRICULUM.find((cat) => cat.key === 'ds')!;
    assert.notEqual(first.key, 'ds');
    assert.match(md, new RegExp(`## 一、${first.name}（1 篇）`));
    assert.match(md, new RegExp(`## 二、${ds.name}（1 篇）`));
    assert.doesNotMatch(md, /自建模板（\d+ 篇）/);
    assert.doesNotMatch(md, /内置模板笔记（\d+ 篇）/);
    assert.ok(md.indexOf(`## 一、${first.name}`) < md.indexOf(`## 二、${ds.name}`));

    // 内置条目块：大纲 → 我的思路 → 我的模板
    assert.match(md, new RegExp(`### 1\\. ${builtin.name}`));
    assert.match(md, /\*\*大纲要点\*\*/);
    assert.match(md, /我的思路/);
    assert.match(md, /我的模板/);
    assert.match(md, /找第一个 >= x/);
    assert.match(md, /\/\/ my binary search/);
    assert.match(md, /https:\/\/notes\.example\/x/);
    assert.match(md, /\*\*状态：\*\* 学习中/);

    // 自建条目：同一套版式，标题后跟「· 自建」，链接叫「出处」
    assert.match(md, /### 1\. 吉司机线段树（自用） · 自建/);
    assert.match(md, /线段树、势能分析/);
    assert.match(md, /O\(n log\^2 n\)/);
    assert.match(md, /https:\/\/example\.com\/seg-beats/);
    assert.match(md, /\*\*状态：\*\* 已掌握/);
    assert.match(md, /\*\*笔记：\*\* 注意势能释放条件/);
    assert.match(md, /struct SegBeats \{ int n; \};/);
    assert.match(md, /思路与备注/);
    assert.match(md, /模板代码/);

    // 分类不再逐条重复（它已经是分块标题）
    assert.doesNotMatch(md, /\*\*分类：\*\*/);
  });
});

/** 同一分类下：内置条目在前、自建模板接在后面，共用同一个块 */
test('export.md: custom template shares its course category block with builtin notes', async () => {
  await withServer(async (base) => {
    const cat = CURRICULUM[2];
    const builtin = cat.templates[0];

    await fetch(`${base}/${builtin.id}/content`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ code: 'int a;', idea: '', complexity: '', url: '' }),
    });
    await fetch(`${base}/custom`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        categoryKey: cat.key,
        name: '自建同分类模板',
        difficulty: 2,
        tags: [],
        code: 'int b;',
      }),
    });

    const md = await (await fetch(`${base}/export.md`)).text();
    assert.match(md, new RegExp(`## 一、${cat.name}（2 篇）`));
    assert.match(md, new RegExp(`### 1\\. ${builtin.name}`));
    assert.match(md, /### 2\. 自建同分类模板 · 自建/);
    assert.ok(md.indexOf(`### 1. ${builtin.name}`) < md.indexOf('### 2. 自建同分类模板 · 自建'));
  });
});

/** 用户自建标签单独成块，标题上标明是自建标签 */
test('export.md: user-created tag becomes its own block marked as 自建标签', async () => {
  await withServer(async (base) => {
    const created = await fetch(`${base}/categories`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: '我的专题', description: '自己攒的' }),
    });
    const { key } = (await created.json()) as { key: string };
    await fetch(`${base}/custom`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        categoryKey: key,
        name: '可持久化并查集',
        difficulty: 4,
        tags: [],
        code: 'int fa[N];',
      }),
    });

    const md = await (await fetch(`${base}/export.md`)).text();
    assert.match(md, /## 一、我的专题（自建标签 · 1 篇）/);
    assert.match(md, /### 1\. 可持久化并查集 · 自建/);
  });
});

/** 内置条目未写入内容时不被导出（避免倒出整本空大纲） */
test('export.md: builtin item without written content is excluded', async () => {
  await withServer(async (base) => {
    const md = await (await fetch(`${base}/export.md`)).text();
    assert.match(md, /内置模板笔记：0 篇/);
    // 任何内置模板名都不应出现
    for (const cat of CURRICULUM) {
      for (const t of cat.templates) {
        assert.ok(!md.includes(t.name), `未写入的内置模板 ${t.id} 不应被导出`);
      }
    }
  });
});

/** 用户代码里含 ``` 反引号串时，围栏自动加长，不破坏 Markdown 结构 */
test('export.md: code fences grow to outbid backticks in user code', async () => {
  await withServer(async (base) => {
    await fetch(`${base}/custom`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        categoryKey: 'basic',
        name: '反引号测试',
        difficulty: 1,
        tags: [],
        code: '```\nint x = 0;\n```\n// has 4 backticks ````',
        idea: '边界',
      }),
    });
    const md = await (await fetch(`${base}/export.md`)).text();
    // 应出现至少 5 个反引号开头的围栏（用户代码最长串是 4 个）
    assert.match(md, /`````+cpp/);
    assert.match(md, /`````+cpp[\s\S]*int x = 0;/);
  });
});

test('export.pdf: converts the structured export bundle into a PDF attachment', async () => {
  const pdf = Buffer.from('%PDF-1.7\nICPC templates\n%%EOF');
  let receivedCounts: [number, number] | null = null;

  await withServer(
    async (base) => {
      await fetch(`${base}/custom`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          categoryKey: 'basic',
          name: 'PDF 导出测试',
          difficulty: 2,
          tags: ['测试'],
          code: 'int main() { return 0; }',
          idea: '验证 PDF 入口',
        }),
      });

      const res = await fetch(`${base}/export.pdf`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.match(
        res.headers.get('content-disposition') ?? '',
        /attachment; filename="icpc-templates-\d{4}-\d{2}-\d{2}\.pdf"/,
      );
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), pdf);
      assert.deepEqual(receivedCounts, [1, 0]);
    },
    {
      compilePdf: async (bundle) => {
        receivedCounts = [bundle.customCount, bundle.builtinNoteCount];
        return pdf;
      },
    },
  );
});
