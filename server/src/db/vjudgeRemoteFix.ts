import type { Db } from './index.ts';

/**
 * v0.17 数据修复：把「VJudge 转发出去的同一次提交」在库里的两行并成一行。
 *
 * 为什么需要（这是本 bug 的存量部分）：在 VJudge 上用**已绑定的原 OJ 账号**提交时，
 * VJudge 把请求转发给原站，于是同一次提交在两站各有一条记录：
 *
 *   原站  luogu 313691726  AC 2026-12-04T15:05:40Z  （luogu 账号同步来的）
 *   VJudge vjudge 74612051  AC 2026-12-04T15:05:12Z  （VJudge 账号同步来的）
 *
 * 唯一键 `(user_id, platform, account, external_id)` 在两行之间毫无交集 —— platform 不同、
 * 提交号也不同，于是同一次提交变成两条：提交数翻倍、AC 率被腰斩、热力图同一天两个点。
 * 适配器侧已改为把「原站提交号」一起带进来（VJudge 的 `/solution/data/{runId}` 下发
 * `remoteRunId`），新数据不会再重复；**已落库的旧行不会自己变**，这里补一次迁移。
 *
 * 归并方向有意「原站优先」：原站记录带 language / context / 真实提交页地址与完整的旁证，
 * VJudge 的转发记录只有判定和时刻。因此删掉 VJudge 那行、保留原站行，统计数据立刻回到
 * 正确值。配对依据是「同一题目行 + 同一定判 + 提交时刻相近」——迁移期不联网（见下方
 * PAIR_WINDOW_MS 注释），所以这一次不写 `remote_external_id`（那需要真实 remoteRunId）；
 * 留下来的行仍会在下次同步时被插入期去重接住。
 *
 * 幂等：处理完就没有可并的行了，下次启动是空操作。
 */
export interface VjudgeRemoteFixResult {
  /** 找到的「同一次提交存了两行」的组数 */
  groups: number;
  /** 删掉的 VJudge 转发行数（保留原站行） */
  removed: number;
  /** 原站行与 VJudge 行都找不到对应关系、只能原样留下的组数 */
  skipped: number;
}

/**
 * 配对的时间容差（毫秒）。
 *
 * VJudge 把提交转发给原站时，两边记录的提交时刻会差几秒到几分钟（实测 0–30s；比赛
 * 高峰期因为排队转发更久）。15 分钟足以覆盖真实抖动，又窄到不会把「同一道题上先后两次
 * 不同的提交」错配成一次。
 *
 * 迁移期**不联网**：修复跑在 `createDb` 的启动路径上，那里既没有壳的 WebView 代理
 * （无壳环境必然拿不到），也不该让应用启动依赖网络。所以这里只做纯本地推断；配不上的
 * VJudge 行原样留下，之后由同步路径用真实的 remoteRunId 走插入期去重。
 */
const PAIR_WINDOW_MS = 15 * 60 * 1000;

export function fixVjudgeRemoteDuplicates(db: Db): VjudgeRemoteFixResult {
  const result: VjudgeRemoteFixResult = { groups: 0, removed: 0, skipped: 0 };
  // 只有「VJudge 把提交转发给了本应用已接入的原 OJ」的行才可能撞车：
  // 本应用没有的 OJ（SPOJ / HDU…）落 vjudge/{OJ}-{题号} 身份，原站记录根本不存在。
  const rows = db
    .prepare(
      `SELECT s.id, s.user_id, s.external_id, s.submitted_at, s.verdict, s.problem_id,
              s.submission_url, p.platform AS problem_platform, p.problem_key
         FROM submissions s JOIN problems p ON p.id = s.problem_id
        WHERE s.platform = 'vjudge' AND p.platform <> 'vjudge' AND s.remote_external_id IS NULL
        ORDER BY s.submitted_at`,
    )
    .all() as Array<{
    id: number;
    user_id: number;
    external_id: string | null;
    submitted_at: string;
    verdict: string;
    problem_id: number;
    submission_url: string | null;
    problem_platform: string;
    problem_key: string;
  }>;
  if (rows.length === 0) return result;

  // 候选原站行：同一用户、同一题目行、同一定判、来自原站平台。
  // 按题目行（problem_id）匹配而不是按 (platform, problem_key)：两条路径落库的题目
  // 身份口径已经统一（vjudgeIdentity 映射回原 OJ），但历史数据里可能还有镜像行。
  const findOrigin = db.prepare(
    `SELECT id, submitted_at, external_id, submission_url FROM submissions
      WHERE user_id = ? AND problem_id = ? AND platform = ? AND verdict = ?
        AND submitted_at >= ? AND submitted_at <= ?
      ORDER BY ABS(julianday(submitted_at) - julianday(?)), id
      LIMIT 1`,
  );

  const dropRow = db.prepare('DELETE FROM submissions WHERE id = ?');

  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const at = Date.parse(row.submitted_at);
      if (!Number.isFinite(at)) {
        result.skipped += 1;
        continue;
      }
      const origin = findOrigin.get(
        row.user_id,
        row.problem_id,
        row.problem_platform,
        row.verdict,
        new Date(at - PAIR_WINDOW_MS).toISOString(),
        new Date(at + PAIR_WINDOW_MS).toISOString(),
        row.submitted_at,
      ) as { id: number; submitted_at: string; external_id: string | null; submission_url: string | null } | undefined;
      if (!origin || !origin.external_id) {
        // 没有可配对的原始记录：留一行（不能因为配不上就删掉用户的提交）。
        // 它的 remote_external_id 仍是 NULL，下次同步时 VJudge 适配器会从
        // /solution/data/{runId} 拿到真实原站提交号，届时由插入期去重接住。
        result.skipped += 1;
        continue;
      }
      result.groups += 1;
      // 原站缺详情页链接时，VJudge 行上那份转发链接比空着有用（转发链接在多数 OJ 上
      // 会 302 到原站，实测洛谷/CF 均可用）；原站已有链接则保留原站的。
      if (!origin.submission_url && row.submission_url) {
        db.prepare('UPDATE submissions SET submission_url = ? WHERE id = ? AND submission_url IS NULL')
          .run(row.submission_url, origin.id);
      }
      dropRow.run(row.id);
      result.removed += 1;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return result;
}
