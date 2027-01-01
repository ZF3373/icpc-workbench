import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyProblemTarget, historyRowKey, type HistoryRowIdentity } from '../src/historyView.ts';

test('historyRowKey：逐条视图按提交 id 去重，同一题多条提交不撞键', () => {
  const rows: HistoryRowIdentity[] = [
    { id: 11, submissionId: 11, problemId: 7, platform: 'codeforces', problemPlatform: 'codeforces', problemKey: '1000A' },
    { id: 12, submissionId: 12, problemId: 7, platform: 'codeforces', problemPlatform: 'codeforces', problemKey: '1000A' },
  ];
  assert.equal(historyRowKey(rows[0]!), 's-11');
  assert.equal(historyRowKey(rows[1]!), 's-12');
  assert.notEqual(historyRowKey(rows[0]!), historyRowKey(rows[1]!));
});

test('historyRowKey：按题聚合行退回 problemId，且兼容旧服务端的 id 字段', () => {
  assert.equal(historyRowKey({ problemId: 7, platform: 'codeforces', problemKey: '1000A' }), 'p-7');
  assert.equal(historyRowKey({ id: 3, problemId: 7 }), 's-3');
  assert.equal(historyRowKey({ platform: 'luogu', problemKey: 'P1001' }), 'k-luogu-P1001');
});

test('historyProblemTarget：始终用题目平台，不被提交来源覆盖', () => {
  assert.deepEqual(
    historyProblemTarget({ platform: 'codeforces', problemPlatform: 'codeforces', problemKey: '1000A' }),
    { platform: 'codeforces', problemKey: '1000A' },
  );
  assert.equal(historyProblemTarget({ problemPlatform: undefined, platform: undefined, problemKey: 'x' }), null);
  assert.equal(historyProblemTarget({ platform: 'codeforces', problemKey: undefined }), null);
});
