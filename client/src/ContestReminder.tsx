import { useEffect } from 'react'
import { App as AntdApp } from 'antd'
import { useNavigate } from 'react-router-dom'
import { get } from './api'
import { readJson, writeJson } from './persistence.ts'
import { reminderDue, type FollowedContestView } from './pages/contestsView.ts'
import type { ContestReminderConfig } from './types'

/** 已提醒的赛事记录 { 赛事 id: 开始时间 ISO }，开始 24h 后清理 */
const FIRED_KEY = 'contest-reminder.fired'
const TICK_MS = 60_000

type FiredMap = Record<string, string>

/**
 * 赛前提醒器：开启后每分钟读一次「关注的比赛」，
 * 开赛时间进入提醒窗口（默认开考前 30 分钟）且未提醒过时，
 * 发浏览器系统通知 + 应用内通知，点击跳转「我关注的」。
 *
 * 只对**已关注**的场次提醒（2026-11 起）：以前对即将开始的所有比赛弹窗，
 * 一个周末十几场比赛连着弹，用户只能把提醒整个关掉。现在赛事中心点 ☆ 关注才算数。
 * 接口失败静默跳过（下一轮重试）。
 */
export default function ContestReminder() {
  // React 19 下 antd 静态 notification 静默失效，必须用 App 上下文实例
  const { notification } = AntdApp.useApp()
  const nav = useNavigate()

  useEffect(() => {
    let stopped = false

    const fire = (contest: FollowedContestView, minutes: number) => {
      const description = `${contest.name} 将在 ${minutes} 分钟后开始，准备好模板和 IDE 了嘛？`
      const goto = () => {
        window.focus()
        nav('/contests?tab=followed')
      }
      notification.open({
        message: '关注的比赛即将开始',
        description,
        duration: 0,
        onClick: goto,
      })
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const n = new Notification('ICPC Workbench 赛前提醒', {
          body: description,
          tag: `contest-reminder-${contest.contestKey}`,
        })
        n.onclick = () => {
          window.focus()
          nav('/contests?tab=followed')
          n.close()
        }
      }
    }

    const tick = async () => {
      if (stopped) return
      try {
        const { contestReminder } = await get<{ contestReminder: ContestReminderConfig }>('/api/settings')
        if (!contestReminder?.enabled) return
        // 只读关注列表（服务端落库的快照），不再拉全量赛事日历
        const { follows } = await get<{ follows: FollowedContestView[] }>('/api/contests/follows')
        if (stopped || follows.length === 0) return

        const now = Date.now()
        const fired = loadFired()
        const sizeBefore = Object.keys(fired).length
        // 清理已开始超过 24h 的记录，防止无限增长
        for (const [id, startIso] of Object.entries(fired)) {
          if (Date.parse(startIso) < now - 86_400_000) delete fired[id]
        }
        const windowMs = contestReminder.minutesBefore * 60_000
        let changed = false
        for (const c of follows) {
          const minutes = reminderDue(c, fired, now, windowMs)
          if (minutes === null) continue
          fire(c, minutes)
          fired[c.contestKey] = new Date(c.startTimeMs as number).toISOString()
          changed = true
        }
        // 新提醒与过期清理都要落盘，否则清理结果不持久、每次 tick 重复做
        if (changed || Object.keys(fired).length !== sizeBefore) saveFired(fired)
      } catch {
        // 后端未启动 / 接口抖动：静默跳过，下一轮重试
      }
    }

    void tick()
    const timer = setInterval(tick, TICK_MS)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [nav, notification])

  return null
}

function loadFired(): FiredMap {
  return readJson<FiredMap>(FIRED_KEY) ?? {}
}

function saveFired(map: FiredMap): void {
  // 存储不可用时仍可提醒，只是会重复弹
  writeJson(FIRED_KEY, map)
}
