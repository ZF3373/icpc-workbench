/**
 * 凭据字段表的「唯一真相」守卫（node:test）。
 *
 * 背景缺陷（2026-09 实测）：Cookie 字段表被上移到 shared/src/credentials.ts 后，
 * 设置页仍保留一份本地 COOKIE_FORM，其中 QOJ 还是旧的三字段口径（session/clearance/ua）。
 * 结果保存 QOJ 时前端发出已废弃的 `session` 字段，服务端按共享表校验直接 400
 * 「未知 Cookie 字段: session」——保存按钮失效，且界面渲染出与说明文字矛盾的三个输入框。
 *
 * 服务端拒绝是正确的守卫（禁止旧字段名写坏数据）。现在字段表只由插件声明、服务端下发，
 * 客户端不得再自带一份 —— 这里钉住这条口径，并验证客户端只做「按名分框 / 过滤 configOnly」
 * 这类纯派生，不引入第二份真相。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { credentialFieldsFor, setPluginCredentialFields } from '../src/platformCredentialFields.ts';
import { cookieDefsOf } from '../src/cookies.ts';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '..', 'src');

/** 递归收集目录下的 .ts/.tsx 源文件 */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('客户端不得自带 Cookie 字段表（唯一真相在插件清单，经服务端下发）', () => {
  const offenders = sourceFiles(CLIENT_SRC)
    .filter((f) => /cookieName\s*:/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(path.resolve(__dirname, '..'), f));
  assert.deepEqual(
    offenders,
    [],
    `发现本地 Cookie 字段表定义（字段表只能由插件声明、服务端下发）：\n  ${offenders.join('\n  ')}`,
  );
});

test('字段表完全由服务端下发：没声明的平台得到空表，不回退任何内置默认值', () => {
  setPluginCredentialFields({
    qoj: [
      { key: 'uojsessid', cookieName: 'UOJSESSID', label: 'UOJSESSID' },
      { key: 'clearance', cookieName: 'cf_clearance', label: 'cf_clearance' },
      { key: 'ua', cookieName: '', label: '浏览器 UA', configOnly: true },
    ],
  });
  assert.deepEqual(
    credentialFieldsFor('qoj').map((d) => d.key),
    ['uojsessid', 'clearance', 'ua'],
  );
  assert.deepEqual(credentialFieldsFor('no-such-oj'), []);
  setPluginCredentialFields(undefined);
  assert.deepEqual(credentialFieldsFor('qoj'), []);
});

test('拼 Cookie 只取真正写进 Cookie 的字段（configOnly 的 UA 等不进 Cookie）', () => {
  setPluginCredentialFields({
    qoj: [
      { key: 'uojsessid', cookieName: 'UOJSESSID', label: 'UOJSESSID' },
      { key: 'clearance', cookieName: 'cf_clearance', label: 'cf_clearance' },
      { key: 'ua', cookieName: '', label: '浏览器 UA', configOnly: true },
    ],
    jisuanke: [
      { key: 's', cookieName: 's', label: 's' },
      { key: 'jskuss', cookieName: 'JSKUSS', label: 'JSKUSS' },
    ],
  });
  // 两个 Cookie 都是「按名分框」的普通字段 —— 不使用 raw 透传
  const qoj = cookieDefsOf('qoj');
  assert.deepEqual(
    qoj.map((d) => d.key),
    ['uojsessid', 'clearance'],
  );
  assert.ok(!qoj.some((d) => d.raw === true), 'QOJ 两项 Cookie 不得用 raw');
  assert.deepEqual(
    cookieDefsOf('jisuanke').map((d) => d.cookieName),
    ['s', 'JSKUSS'],
  );
  setPluginCredentialFields(undefined);
});

test('已移除的旧字段名不会从客户端复活（服务端会以「未知 Cookie 字段」拒绝）', () => {
  setPluginCredentialFields({
    qoj: [
      { key: 'uojsessid', cookieName: 'UOJSESSID', label: 'UOJSESSID' },
      { key: 'clearance', cookieName: 'cf_clearance', label: 'cf_clearance' },
    ],
  });
  assert.ok(!credentialFieldsFor('qoj').some((d) => d.key === 'session'));
  setPluginCredentialFields(undefined);
});
