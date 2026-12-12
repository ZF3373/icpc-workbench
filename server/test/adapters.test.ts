import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAdapter, listAdapters, register } from '../src/adapters/registry.ts';
import { registerFixturePlatforms } from './helpers/fixturePlatforms.ts';
import type { PlatformAdapter } from '../src/adapters/types.ts';

const fakeAdapter: PlatformAdapter = {
  platform: 'codeforces',
  async fetchUserSubmissions() {
    return [];
  },
  problemUrl({ problemKey }) {
    return `https://codeforces.com/problemset/problem/${String(problemKey)}`;
  },
};

/**
 * 适配器注册表（插件化后行为有变，注意这三点）：
 *
 * 1. 内置平台在 import 平台目录时就自动注册（幂等），initAdapters 只是「带上 dataDir」再注册一次；
 * 2. register() 可以覆盖（同 id 后写生效）；
 * 3. getAdapter 的真相已收归平台注册表，这里只是它的视图。
 */
test('registry: register / getAdapter / listAdapters', () => {
  register(fakeAdapter);
  assert.equal(getAdapter('codeforces'), fakeAdapter, 'register 覆盖同名适配器');
  assert.equal(listAdapters().length >= 1, true);
  // 内置平台的适配器由平台注册表装配（initAdapters 后齐备）
  registerFixturePlatforms();
  assert.ok(getAdapter('luogu'), '内置平台的适配器应在注册表里');
  // 未注册的 id 仍然是 undefined（而不是抛错）
  assert.equal(getAdapter('no-such-platform'), undefined);
});

test('adapter.problemUrl produces expected link', () => {
  assert.equal(
    fakeAdapter.problemUrl({ problemKey: '1919C' }),
    'https://codeforces.com/problemset/problem/1919C',
  );
});
