import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * 生产构建首屏资源回归门禁。
 *
 * 只统计 index.html 里由 script/modulepreload/stylesheet 实际引用的 JS/CSS；
 * 路由懒加载 chunk 不计入。当前基线约 1.79 MB / gzip 0.54 MB，
 * 预算留出合理增长空间，同时确保 Markdown / CodeMirror / recharts 不会重新被首屏预加载。
 */
const dist = path.resolve('dist');
const htmlPath = path.join(dist, 'index.html');
if (!fs.existsSync(htmlPath)) {
  console.error('[entry-budget] 找不到 dist/index.html，请先执行 npm run build -w client');
  process.exit(1);
}

const html = fs.readFileSync(htmlPath, 'utf8');
const refs = [...new Set(
  [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]),
)].filter((ref) => /\.(js|css)$/.test(ref));

const RAW_BUDGET = 2_800_000;
const GZIP_BUDGET = 800_000;
const FORBIDDEN_PRELOAD = /markdown|codemirror|recharts/i;
let rawTotal = 0;
let gzipTotal = 0;
const forbidden = [];
const missing = [];

for (const ref of refs) {
  const file = path.join(dist, ref.replace(/^\//, ''));
  if (!fs.existsSync(file)) {
    missing.push(ref);
    continue;
  }
  const bytes = fs.readFileSync(file);
  const gzip = zlib.gzipSync(bytes, { level: 9 }).length;
  rawTotal += bytes.length;
  gzipTotal += gzip;
  if (FORBIDDEN_PRELOAD.test(path.basename(ref))) forbidden.push(ref);
  console.log(`  ${ref.padEnd(58)} ${bytes.length.toLocaleString('en-US').padStart(10)} B  gz ${gzip.toLocaleString('en-US').padStart(9)} B`);
}

const kb = (n) => (n / 1024).toFixed(0);
console.log(`[entry-budget] 首屏 ${refs.length} 个 JS/CSS 文件：${kb(rawTotal)} KB / gzip ${kb(gzipTotal)} KB`);
let failed = false;
if (missing.length > 0) {
  console.error(`[entry-budget] index.html 引用了不存在的文件：${missing.join(', ')}`);
  failed = true;
}
if (rawTotal > RAW_BUDGET) {
  console.error(`[entry-budget] 首屏资源 ${rawTotal} B 超出预算 ${RAW_BUDGET} B`);
  failed = true;
}
if (gzipTotal > GZIP_BUDGET) {
  console.error(`[entry-budget] 首屏 gzip ${gzipTotal} B 超出预算 ${GZIP_BUDGET} B`);
  failed = true;
}
if (forbidden.length > 0) {
  console.error(`[entry-budget] 重型模块被首屏预加载：${forbidden.join(', ')}`);
  failed = true;
}
if (failed) process.exit(1);
