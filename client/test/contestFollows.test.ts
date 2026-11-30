/**
 * 关注比赛（contestsView.ts 的关注部分）单元测试：
 * 关注条目 → 卡片数据的还原、关注页签的可见范围与排序、阶段判定、提醒窗口判定。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  followPhase, followedToContestInfo, reminderDue, visibleFollows,
  type FollowedContestView,
} from '../src/pages/contestsView.ts'

const MIN = 60_000
const NOW = Date.parse('2026-11-30T12:00:00.000Z')

const f = (contestKey: string, over: Partial<FollowedContestView> = {}): FollowedContestView => ({
  contestKey, platform: 'codeforces', name: `Contest ${contestKey}`,
  startTimeMs: NOW + 2 * 86_400_000, durationMinutes: 120, url: null, createdAt: '2026-11-30T00:00:00.000Z',
  ...over,
})

describe('followedToContestInfo', () => {
  it('id 还原为 contestKey（关注按钮靠它 PUT/DELETE），时间待定保持 null', () => {
    const c = followedToContestInfo(f('cf-1'))
    assert.equal(c.id, 'cf-1')
    assert.equal(c.startTimeIso, new Date(NOW + 2 * 86_400_000).toISOString())
    assert.equal(c.url, '')
    assert.equal(followedToContestInfo(f('cf-2', { startTimeMs: null })).startTimeIso, null)
  })
})

describe('visibleFollows', () => {
  it('只保留未开始 / 进行中 / 30 天内结束的场次，按开赛时间升序，时间待定排最后', () => {
    const out = visibleFollows([
      f('tbd', { startTimeMs: null, createdAt: '2026-11-29T00:00:00.000Z' }),
      f('old', { startTimeMs: NOW - 40 * 86_400_000 }),
      f('late', { startTimeMs: NOW + 5 * 86_400_000 }),
      f('early', { startTimeMs: NOW + 86_400_000 }),
      f('recent', { startTimeMs: NOW - 10 * 86_400_000 }),
      f('tbd2', { startTimeMs: null, createdAt: '2026-11-28T00:00:00.000Z' }),
    ], NOW)
    // 开赛时间升序：已结束的（recent）在最前，然后是即将开始的；时间待定按关注先后排最后
    assert.deepEqual(out.map(x => x.contestKey), ['recent', 'early', 'late', 'tbd2', 'tbd'])
  })
  it('刚结束仍在 30 天内 → 保留（用户能看到刚打完的关注场次）', () => {
    const out = visibleFollows([f('just-ended', { startTimeMs: NOW - 3 * 60_000, durationMinutes: 2 })], NOW)
    assert.equal(out.length, 1)
  })
})

describe('followPhase', () => {
  it('待定 / 未开始 / 进行中 / 已结束', () => {
    assert.equal(followPhase(f('x', { startTimeMs: null }), NOW), null)
    assert.equal(followPhase(f('x', { startTimeMs: NOW + MIN }), NOW), 'upcoming')
    assert.equal(followPhase(f('x', { startTimeMs: NOW - MIN, durationMinutes: 120 }), NOW), 'running')
    assert.equal(followPhase(f('x', { startTimeMs: NOW - 200 * MIN, durationMinutes: 120 }), NOW), 'finished')
  })
})

describe('reminderDue（只对关注场次、每场一次、窗口内）', () => {
  it('窗口内未提醒 → 返回分钟数；已提醒 / 已开赛 / 超窗口 / 待定 → null', () => {
    const windowMs = 30 * MIN
    assert.equal(reminderDue(f('a', { startTimeMs: NOW + 20 * MIN }), {}, NOW, windowMs), 20)
    assert.equal(reminderDue(f('a', { startTimeMs: NOW + 20 * MIN }), { a: 'x' }, NOW, windowMs), null, '已提醒过')
    assert.equal(reminderDue(f('a', { startTimeMs: NOW + 45 * MIN }), {}, NOW, windowMs), null, '超出窗口')
    assert.equal(reminderDue(f('a', { startTimeMs: NOW - MIN }), {}, NOW, windowMs), null, '已开赛')
    assert.equal(reminderDue(f('a', { startTimeMs: null }), {}, NOW, windowMs), null, '时间待定')
    assert.equal(reminderDue(f('a', { startTimeMs: NOW + 20_000 }), {}, NOW, windowMs), 1, '不足 1 分钟按 1 分钟显示')
  })
})
