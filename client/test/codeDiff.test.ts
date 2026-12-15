import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareCode } from '../src/components/codeDiff.ts';

test('代码比较：改动、插入、删除与空行可重建两个原文版本', () => {
  const before = 'int a = 1;\n\nreturn a;';
  const after = 'int a = 2;\n\ncout << a;\nreturn a;';
  const result = compareCode(before, after);
  assert.equal(result.filter(row => row.kind !== 'add').map(row => row.text).join('\n'), before);
  assert.equal(result.filter(row => row.kind !== 'remove').map(row => row.text).join('\n'), after);
  assert.equal(result.filter(row => row.kind === 'remove').length, 1);
  assert.equal(result.filter(row => row.kind === 'add').length, 2);
});

test('代码比较：CRLF归一后相同，重复行顺序保持', () => {
  assert.ok(compareCode('a\r\nb\r\n', 'a\nb\n').every(row => row.kind === 'same'));
  const diff = compareCode('x\nx\ny', 'x\ny\nx');
  assert.equal(diff.filter(row => row.kind !== 'remove').map(row => row.text).join('\n'), 'x\ny\nx');
});

test('代码比较：资源上限先校验，避免大段输入阻塞界面', () => {
  assert.throws(() => compareCode('a\n'.repeat(500), 'a'), /500 行/);
  assert.throws(() => compareCode('a'.repeat(120001), 'a'), /120,000/);
});
