import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * 单一装配源守卫（原「双入口一致性」）。
 *
 * 历史：服务器装配代码曾有两份平行入口——`src/index.ts`（tsx 开发）与 `src/sea.ts`
 * （SEA 打包 / Docker）各挂载一遍路由。历史缺陷：新增路由只改了 index.ts，dev 下
 * 一切正常，打包出的桌面版却 404（2026-10 的 shell-auth 凭据桥即中招）。
 *
 * 现在两个入口都只调 `buildApp()`（src/app.ts），挂载清单只有一份。本测试退化为
 * 结构守卫：
 * 1. app.ts 里确实存在全部 /api 挂载与 /api/health（装配源没被搬空）；
 * 2. index.ts / sea.ts **不再**出现 `app.use('/api/...')` 字面量挂载——有人把路由
 *    挂回入口文件即红（那正是当年漂移的形态）；
 * 3. 安全中间件（hostGuard / csrfGuard / securityHeaders / compression）只装配在
 *    app.ts，且顺序正确、早于第一个 /api 路由。
 */

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', 'src');

function srcOf(file: string): string {
  return readFileSync(join(srcDir, file), 'utf-8');
}

/** 从源码提取 app.use('xxx') 的挂载路径 */
function mountsOf(src: string): string[] {
  return [...src.matchAll(/app\.use\(\s*'([^']+)'/g)].map((m) => m[1]).sort();
}

test('app.ts 是唯一装配源：挂载了 /api 路由、/widget 与 /api/health', () => {
  const src = srcOf('app.ts');
  const mounts = mountsOf(src);
  assert.ok(mounts.length >= 20, `app.ts 挂载数量异常（${mounts.length}），装配源可能被搬空`);
  assert.ok(mounts.includes('/api/import'), 'app.ts 缺 /api/import');
  assert.ok(mounts.includes('/api/settings'), 'app.ts 缺 /api/settings');
  assert.ok(mounts.includes('/api/settings/shell-auth'), 'app.ts 缺桌面壳凭据桥 /api/settings/shell-auth');
  assert.ok(mounts.includes('/api/plugins'), 'app.ts 缺 /api/plugins');
  assert.ok(mounts.includes('/mcp'), 'app.ts 缺 /mcp');
  assert.ok(mounts.includes('/widget'), 'app.ts 缺 /widget');
  assert.match(src, /app\.get\(\s*'\/api\/health'/, 'app.ts 缺少 /api/health（探活/发现依赖）');
});

test('index.ts 与 sea.ts 不得再自行挂载 /api 路由（防止装配再次分叉）', () => {
  for (const file of ['index.ts', 'sea.ts']) {
    const src = srcOf(file);
    const apiMounts = mountsOf(src).filter((m) => m.startsWith('/api') || m === '/mcp' || m === '/widget');
    assert.deepEqual(
      apiMounts,
      [],
      `${file} 出现了路由挂载 ${JSON.stringify(apiMounts)}——路由只能挂在 src/app.ts，否则两份入口会再次漂移`,
    );
  }
});

test('index.ts 与 sea.ts 都调用 buildApp / bootData / loadPluginsBeforeServe / rebuildKnowledgeIndex', () => {
  for (const file of ['index.ts', 'sea.ts']) {
    const src = srcOf(file);
    for (const call of ['buildApp(', 'bootData(', 'loadPluginsBeforeServe(', 'rebuildKnowledgeIndex(']) {
      assert.ok(src.includes(call), `${file} 未调用 ${call}`);
    }
  }
});

/**
 * 安全中间件装配契约（原双入口版沿用）。
 *
 * `app.use(hostGuard(host))` 这类无字面量参数的中间件对 mountsOf 不可见。2026-10
 * 的 Host 头校验正因此漏装到 sea.ts。现在只装配在 app.ts 一处，这里锁定它的存在
 * 与先后顺序。
 */
const SECURITY_MIDDLEWARES = [
  'requestLogger',
  'hostGuard',
  'csrfGuard',
  'compressionMiddleware',
  'securityHeaders',
];

/** 取出一次 `app.use(...)` 的完整参数文本（按括号配平扫描）。 */
function argsOfAppUse(src: string, openParenAt: number): string {
  let depth = 0;
  for (let i = openParenAt; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(openParenAt + 1, i).trim();
    }
  }
  throw new Error('app.use( 括号未闭合——解析器与源码形态脱节？');
}

/** 提取中间件装配清单（参数不以引号/正则起头者），元素取首个标识符。 */
function middlewaresOf(src: string): string[] {
  const found: string[] = [];
  for (const m of src.matchAll(/app\.use\(/g)) {
    const arg = argsOfAppUse(src, m.index + 'app.use('.length - 1);
    if (arg.startsWith("'") || arg.startsWith('"') || arg.startsWith('/')) continue;
    const ident = arg.match(/^[\w$.]+/);
    if (ident) found.push(ident[0]);
  }
  return found;
}

test('app.ts 装配安全中间件，顺序正确且早于第一个 /api 路由', () => {
  const src = srcOf('app.ts');
  const installed = middlewaresOf(src);
  const positions = SECURITY_MIDDLEWARES.map((name) => installed.indexOf(name));
  for (const [i, name] of SECURITY_MIDDLEWARES.entries()) {
    assert.ok(positions[i]! >= 0, `app.ts 未装配 ${name}`);
  }
  for (let i = 1; i < positions.length; i += 1) {
    assert.ok(
      positions[i]! > positions[i - 1]!,
      `app.ts: 安全中间件顺序错位——${SECURITY_MIDDLEWARES[i - 1]} 必须早于 ${SECURITY_MIDDLEWARES[i]}`,
    );
  }
  const firstRouteAt = src.search(/app\.use\(\s*'\/api\//);
  const securityAt = Math.min(...positions);
  assert.ok(
    firstRouteAt >= 0 && securityAt < firstRouteAt,
    `app.ts: 安全中间件必须早于第一个 /api 路由挂载（securityAt=${securityAt}, firstRouteAt=${firstRouteAt}）`,
  );
  // SSE 不能被压缩是硬约束（text/event-stream 在 compressible 里是可压缩的，默认 filter 挡不住）
  const middlewareSrc = srcOf('middleware.ts');
  assert.match(
    middlewareSrc,
    /SSE_PATHS[\s\S]*'\/api\/ai\/chat'/,
    'middleware.ts 的 SSE_PATHS 必须包含 /api/ai/chat——漏了它流式回答会被 gzip 攒块',
  );
});

test('入口文件不得绕过 app.ts 自行装配 hostGuard / csrfGuard', () => {
  for (const file of ['index.ts', 'sea.ts']) {
    const src = srcOf(file);
    assert.ok(!src.includes('app.use(hostGuard'), `${file} 自行装配了 hostGuard——中间件只能挂在 app.ts`);
    assert.ok(!src.includes('app.use(csrfGuard'), `${file} 自行装配了 csrfGuard——中间件只能挂在 app.ts`);
  }
});
