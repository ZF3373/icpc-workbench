import { test } from 'node:test';
import assert from 'node:assert/strict';
import { problemIdentityOf } from '../src/problemIdentity.ts';

test('problemIdentityOf 与服务端题目身份归一保持一致', () => {
  assert.equal(problemIdentityOf('luogu', 'CF1000A'), 'codeforces:1000a');
  assert.equal(problemIdentityOf('luogu', 'CF 1000A'), 'luogu:cf 1000a');
  assert.equal(problemIdentityOf('codeforces', ' 1000A '), 'codeforces:1000a');
  assert.equal(problemIdentityOf('luogu', 'AT_abc321_a'), 'atcoder:abc321a');
  assert.equal(problemIdentityOf('atcoder', 'abc321_a'), 'atcoder:abc321a');
  assert.equal(problemIdentityOf('luogu', 'P1001'), 'luogu:p1001');
});
