import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topicLabel, topicMatches } from '../src/topicLabel.ts';

test('常见 Codeforces 标签显示中文，搜索仍匹配平台原始英文标签', () => {
  assert.equal(topicLabel('binary search'), '二分查找');
  assert.equal(topicLabel('implementation'), '模拟与实现');
  assert.equal(topicLabel('string suffix structures'), '后缀结构');
  assert.equal(topicLabel('schedules'), '调度');
  assert.equal(topicLabel('communication'), '通信');
  assert.equal(topicLabel('*special'), '特殊题型（Codeforces 标记）');
  assert.equal(topicMatches('二分查找', 'binary search'), true);
});

test('未收录的标签保留原文并明确标记待归类', () => {
  assert.equal(topicLabel('unmapped platform tag'), '待归类 · unmapped platform tag');
});
