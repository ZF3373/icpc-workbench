import type { ContestInfo, PlatformId } from '../../../shared/src/index.ts';
import type { Db } from '../db/index.ts';

/**
 * 关注的比赛（赛事中心 ★ 关注）。
 *
 * 设计要点：
 * - 关注即落库一份**赛事快照**（名称 / 平台 / 开赛时间 / 时长 / 链接）。提醒器每分钟读这张表即可
 *   判定「是否进入提醒窗口」，不必反复拉全量赛事日历（7 个平台源、每次都打外网）。
 * - 快照的 start_time_ms 可能为空（赛事「时间待定」）。这类场次在提醒器里**跳过**（没有开赛时间
 *   就没有提醒窗口），但关注关系保留 —— 日历刷新后拿到时间会补上（见 syncFromCalendar）。
 * - 已结束很久的关注项按「开赛 30 天后自动清理」处理（见 pruneFollows），避免表无限增长；
 *   关注列表页面也只展示「未结束 + 近 30 天内结束」的场次。
 */

export interface FollowedContest {
  contestKey: string;
  platform: PlatformId;
  name: string;
  /** 开赛时间（毫秒）；null = 时间待定 */
  startTimeMs: number | null;
  durationMinutes: number;
  url: string | null;
  createdAt: string;
}

const ROW_SQL = `SELECT contest_key, platform, name, start_time_ms, duration_min, url, created_at
                   FROM contest_follows WHERE user_id = ?`;

function toFollowed(row: {
  contest_key: string;
  platform: string;
  name: string;
  start_time_ms: number | null;
  duration_min: number;
  url: string | null;
  created_at: string;
}): FollowedContest {
  return {
    contestKey: row.contest_key,
    platform: row.platform as PlatformId,
    name: row.name,
    startTimeMs: row.start_time_ms,
    durationMinutes: row.duration_min,
    url: row.url,
    createdAt: row.created_at,
  };
}

/** 关注列表（按开赛时间升序；时间待定的排最后） */
export function listFollows(db: Db, userId: number): FollowedContest[] {
  return (db
    .prepare(`${ROW_SQL} ORDER BY start_time_ms IS NULL, start_time_ms ASC, created_at ASC`)
    .all(userId) as Array<Parameters<typeof toFollowed>[0]>).map(toFollowed);
}

/** ContestInfo.url 是 string（空串 = 无链接）→ 关注表的 nullable url */
const urlOrNull = (url: string | null | undefined): string | null => (url ? url : null);

/** 关注某场（已关注则更新快照：改期 / 改名时日历刷新会把新值同步过来） */
export function followContest(db: Db, userId: number, c: ContestInfo): void {
  db.prepare(
    `INSERT INTO contest_follows (user_id, contest_key, platform, name, start_time_ms, duration_min, url)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, contest_key) DO UPDATE SET
       platform = excluded.platform,
       name = excluded.name,
       start_time_ms = excluded.start_time_ms,
       duration_min = excluded.duration_min,
       url = excluded.url`,
  ).run(
    userId,
    c.id,
    c.platform,
    c.name,
    c.startTimeIso ? Date.parse(c.startTimeIso) : null,
    Math.max(0, Math.round(c.durationMinutes)),
    urlOrNull(c.url),
  );
}

/** 取消关注；返回是否真的删了一行 */
export function unfollowContest(db: Db, userId: number, contestKey: string): boolean {
  return db.prepare('DELETE FROM contest_follows WHERE user_id = ? AND contest_key = ?').run(userId, contestKey).changes > 0;
}

export function isFollowed(db: Db, userId: number, contestKey: string): boolean {
  return (
    db
      .prepare('SELECT 1 FROM contest_follows WHERE user_id = ? AND contest_key = ?')
      .get(userId, contestKey) !== undefined
  );
}

/** 关注集合（赛事中心列表给卡片标 ★ 用） */
export function followedKeySet(db: Db, userId: number): Set<string> {
  return new Set(
    (db.prepare('SELECT contest_key FROM contest_follows WHERE user_id = ?').all(userId) as Array<{ contest_key: string }>).map(
      (r) => r.contest_key,
    ),
  );
}

/**
 * 用最新日历刷新关注项的快照（改期 / 改名 / 时间待定→已定）。
 * 返回被更新的行数。只改快照字段，不动 created_at。
 */
export function syncFromCalendar(db: Db, contests: readonly ContestInfo[]): number {
  if (contests.length === 0) return 0;
  const byId = new Map(contests.map((c) => [c.id, c] as const));
  const rows = db
    .prepare('SELECT user_id, contest_key, platform, name, start_time_ms, duration_min, url FROM contest_follows')
    .all() as Array<{
    user_id: number;
    contest_key: string;
    platform: string;
    name: string;
    start_time_ms: number | null;
    duration_min: number;
    url: string | null;
  }>;
  const update = db.prepare(
    `UPDATE contest_follows SET platform = ?, name = ?, start_time_ms = ?, duration_min = ?, url = ?
      WHERE user_id = ? AND contest_key = ?`,
  );
  let changed = 0;
  for (const r of rows) {
    const c = byId.get(r.contest_key);
    if (!c) continue;
    const startMs = c.startTimeIso ? Date.parse(c.startTimeIso) : null;
    const duration = Math.max(0, Math.round(c.durationMinutes));
    const url = urlOrNull(c.url);
    if (r.platform === c.platform && r.name === c.name && r.start_time_ms === startMs && r.duration_min === duration && r.url === url) {
      continue;
    }
    update.run(c.platform, c.name, startMs, duration, url, r.user_id, r.contest_key);
    changed += 1;
  }
  return changed;
}

/**
 * 清理已结束超过 `keepDays` 天的关注项（默认 30 天）。
 * 只删「有开赛时间且开赛 + 时长 + keepDays < now」的行；时间待定的保留（没法判断是否结束）。
 */
export function pruneFollows(db: Db, now = Date.now(), keepDays = 30): number {
  const rows = db
    .prepare('SELECT user_id, contest_key, start_time_ms, duration_min FROM contest_follows WHERE start_time_ms IS NOT NULL')
    .all() as Array<{ user_id: number; contest_key: string; start_time_ms: number; duration_min: number }>;
  const del = db.prepare('DELETE FROM contest_follows WHERE user_id = ? AND contest_key = ?');
  let removed = 0;
  const horizon = now - keepDays * 86_400_000;
  for (const r of rows) {
    const endMs = r.start_time_ms + r.duration_min * 60_000;
    if (endMs < horizon) {
      del.run(r.user_id, r.contest_key);
      removed += 1;
    }
  }
  return removed;
}
