import type { TrainingSummary } from './training.ts';

/** Portable evidence for local notes or an explicitly requested AI conversation. */
export function trainingSummaryMarkdown(data: TrainingSummary): string {
  const s = data.session;
  const safeCell = (value: string) => value.replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  const lines = [
    `# ${s.title} · ${s.mode === 'mock' ? '模拟训练' : '本地虚拟参赛'}`, '',
    `- 账号：${s.accounts?.map(a => a.platform + ' / ' + (a.handle ?? '手动导入')).join('、') ?? s.account}`,
    `- 开始：${s.startedAt}`,
    `- 预定截止：${s.deadlineAt}${s.status === 'running' ? '（训练进行中）' : ''}`,
    `- 本次快照统计至：${data.observedUntil}${s.finishedAt ? '（已结束）' : ''}`,
    '- 统计窗口：[开始, 快照统计时点)，按所选账号或手动导入记录统计。历史 AC 单独标记。',
    `- 本次通过 ${data.acceptedCount} 题、尝试 ${data.attemptedCount} 题、提交 ${data.submissionCount} 次。`,
    `- 题单：${data.problemSetKnown ? '完整' : '官方题单未取得，以下仅含本地已知题目'}。`,
    `- 同步：${data.sync?.map(a => a.platform + ' ' + a.status).join('，') ?? data.lastSyncAt ?? '尚未同步'}；${data.syncedAfterWindow ? '已运行窗口结束后的同步' : '记录可能不完整'}。`,
    '- 这是本地练习窗口，不是官方参赛成绩；没有可靠榜单依据时不估算 Rating。', '',
    '| 题目 | 题名 | 本次提交 | 本次通过 | 历史已 AC | 首次通过用时 |',
    '| --- | --- | ---: | --- | --- | --- |',
    ...data.problems.map(p => `| ${safeCell(p.problemKey)} | ${safeCell(p.title)} | ${p.attempts} | ${p.accepted ? '是' : '否'} | ${p.solvedBefore ? '是' : '否'} | ${p.firstAcceptedMinutes === null ? '—' : `${p.firstAcceptedMinutes.toFixed(1)} 分钟`} |`), '',
    '## 本次提交时间线', '',
    ...data.submissions.map(row => `- ${row.submittedAt} · ${row.account} · ${row.problemKey} · ${row.verdict} · +${row.elapsedMinutes?.toFixed(1) ?? '?'} 分钟`),
  ];
  if (data.submissionsTruncated) lines.push('', '时间线只包含前 3000 次提交，总数按全部窗口内记录统计。');
  lines.push('', '请依据这些实际记录分析时间分配、卡点与后续补题。仅有提交结果时不要断言具体代码错误；缺少题面时先请求题面。');
  return lines.join('\n');
}
