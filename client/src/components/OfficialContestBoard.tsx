import type { OfficialBoardResponse, OfficialContestItem } from '../../../shared/src/index.ts'
import { latestOfficialNotices, officialUpcoming } from '../pages/contestsView'

function localDayKey(now = new Date()): string {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
}

/** 报名状态按本地日期判断（官方 API 只有日期，没有时刻）：已截止 / 未开始 / 报名窗口。 */
function registrationText(contest: OfficialContestItem): string {
  const today = localDayKey()
  if (!contest.registrationStart && !contest.registrationEnd) return '报名时间待定'
  if (contest.registrationEnd && contest.registrationEnd < today) return '报名已截止'
  if (contest.registrationStart && contest.registrationStart > today) return '报名 ' + contest.registrationStart + ' 开始'
  return '报名 ' + (contest.registrationStart ?? '?') + ' → ' + (contest.registrationEnd ?? '?')
}

/**
 * 赛事中心顶部的「官方赛事」区块：ICPC 官方赛历（icpc.global 公开 API）+ ICPC 北京总部公告
 * + 报名入口。与平台 OJ 日历分开：官方赛历没有平台概念，不参与启用平台筛选。
 */
export default function OfficialContestBoard({
  board, loading, error, onRetry,
}: {
  board: OfficialBoardResponse | null
  loading: boolean
  error: string | null
  onRetry: () => void
}) {
  if (loading && !board) return null
  if (error && !board) {
    return (
      <section className="official-board official-board-error" aria-label="官方赛事">
        <span>官方赛事暂时无法加载：{error}</span>
        <button type="button" className="official-board-retry" onClick={onRetry}>重试</button>
      </section>
    )
  }
  if (!board) return null

  const upcoming = officialUpcoming(board)
  const notices = latestOfficialNotices(board, 4)
  const hasAny = upcoming.length > 0 || notices.length > 0
  if (!hasAny) return null

  return (
    <section className="official-board" aria-label="官方赛事">
      <div className="official-board-head">
        <div>
          <strong className="official-board-title">官方赛事</strong>
          <span className="official-board-sub">{board.seasonName ?? 'ICPC Asia East'}</span>
        </div>
        <button type="button" className="official-board-retry" onClick={onRetry} disabled={loading}>
          {loading ? '刷新中…' : '刷新官方赛事'}
        </button>
      </div>

      {upcoming.length > 0 && (
        <div className="official-board-events">
          {upcoming.slice(0, 6).map((contest) => (
            <a key={contest.id} className="official-event" href={contest.url} target="_blank" rel="noreferrer">
              <span className="official-event-date">{contest.date}</span>
              <span className="official-event-name">{contest.name}</span>
              <span className="official-event-meta">
                {registrationText(contest)}
                {contest.capacity != null ? ' · 已报 ' + (contest.registered ?? 0) + '/' + contest.capacity : ''}
              </span>
            </a>
          ))}
        </div>
      )}

      {notices.length > 0 && (
        <ul className="official-board-notices">
          {notices.map((notice) => (
            <li key={notice.id}>
              <span className="official-notice-date">{notice.date ?? ''}</span>
              <a href={notice.url} target="_blank" rel="noreferrer">{notice.title}</a>
            </li>
          ))}
        </ul>
      )}

      <div className="official-board-links">
        {board.links.map((link) => (
          <a key={link.id} href={link.url} target="_blank" rel="noreferrer" title={link.description}>
            {link.label} ↗
          </a>
        ))}
        {board.failures.length > 0 && (
          <span className="official-board-failures">部分官方源暂不可用：{board.failures.join('；')}</span>
        )}
        {error && (
          <span className="official-board-failures">更新失败，保留上次数据：{error}</span>
        )}
      </div>
    </section>
  )
}
