import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chineseOrdinal } from '../src/templates/sectionNumber.ts';

test('chineseOrdinal covers the section range a template export can reach', () => {
  assert.equal(chineseOrdinal(1), '一');
  assert.equal(chineseOrdinal(9), '九');
  assert.equal(chineseOrdinal(10), '十');
  assert.equal(chineseOrdinal(11), '十一');
  assert.equal(chineseOrdinal(19), '十九');
  assert.equal(chineseOrdinal(20), '二十');
  assert.equal(chineseOrdinal(21), '二十一');
  assert.equal(chineseOrdinal(100), '100');
});

test('chineseOrdinal falls back for non-positive or non-integer input', () => {
  assert.equal(chineseOrdinal(0), '0');
  assert.equal(chineseOrdinal(-3), '-3');
  assert.equal(chineseOrdinal(2.5), '2.5');
});
