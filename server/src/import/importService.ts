import type { NormalizedSubmission, PlatformId } from '../../../shared/src/index.ts';
import type { Db } from '../db/index.ts';
import { annotateProblemsL1 } from '../knowledge/pipeline.ts';
import { problemUpsertSql, purifyTags } from './problemWritePolicy.ts';
import { mergeProblemRow } from './problemMerge.ts';
import { createTombstoneMatcher } from './tombstones.ts';
import { resolveSubmissionUrl } from '../adapters/submissionUrl.ts';
import { validRemoteId } from '../adapters/vjudgeRemoteId.ts';
import { prepareVjudgeLink, reconcileVjudgeForwards } from '../db/vjudgeRemoteFix.ts';

export interface InsertResult {
  imported: number;
  skipped: number;
}

/**
 * 转发站平台（本地 runId 与原站提交号分属两套编号）。
 *
 * 目前只有 VJudge：它在已绑定的原 OJ 账号上提交时，只是把请求转发出去，原站会留下真正的
 * 提交记录。这些平台的行**本身**就是「转发记录」，不能反过来参与「谁是被转发的那条」的
 * 匹配 —— 否则同一批 VJudge 记录之间会互相吞掉（同一道题的两次不同提交被并成一次）。
 */
const FORWARDING_PLATFORMS: ReadonlySet<PlatformId> = new Set<PlatformId>(['vjudge']);

interface SubmittedProblem {
  id: number;
  platform: string;
  problemKey: string;
  submissionId: number;
  remote_external_id: string | null;
}

interface LinkedOrigin {
  id: number;
  problemKey: string;
  external_id: string;
}

/**
 * language 列兜底守卫（同步与导入共用此写入路径）：
 * 平台把语言下发成数字（洛谷的 langId）或 CSV/Excel 单元格带 ".0" 尾巴时，原样绑进
 * TEXT 列会被 SQLite 按 REAL 渲染成 "34.0"——既不是语言名，又会被界面当成名字展示。
 * 纯数字统一收成整数字符串；真实语言名（含 "C++23 (GCC 15.2.0)" 这类带点号的）原样保留。
 * 注：非整数数字（如 "34.5"）按截断取整——平台 langId 恒为整数，此处不为不可能的形态加分支。
 */
export function normalizeLanguageCell(v: string | number | null | undefined): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s === '') return null;
  return /^\d+(\.\d+)?$/.test(s) ? String(Math.trunc(Number(s))) : s;
}

/**
 * 将统一 Submission 结构写入数据库（单事务）：
 * - problems 按 (platform, problem_key) upsert（标题/难度/链接/tags 更新）
 * - submissions 按 (user_id, platform, account, external_id) INSERT OR IGNORE 去重；
 *   去重命中时检测平台侧改题号（洛谷比赛 T 号 → 赛后 P 号），变了则把旧题行并入新键行
 *   并重定向既有提交（见 import/problemMerge.ts），与改判刷新同属「既有行不冻结」口径
 * - opts.account：归属账号 handle（多账号隔离）；省略 = 手动导入等无账号来源（空串）
 * - opts.clearPlatform：先删除该平台旧提交再插入（保留给显式重置场景；多账号同步不再清库）
 * 供平台同步与手动导入共用。
 *
 * 删除墓碑（deleted_problems，见 schema.sql）：同步来源命中墓碑 → 题目与提交一起跳过，
 * 被用户删掉的题不会被下次同步原样复活；手动导入（externalId manual:）视为显式找回，
 * 清墓碑后照常入库；clearPlatform 重置连同该平台墓碑一起清空。
 * 「命中」的口径（精确同键 / 等价类是否还剩活行）见 tombstones.ts，与题库入库共用一份。
 *
 * 难度与标签的统一策略见 problemWritePolicy.ts：
 * - 难度按来源优先级（manual > backfill > sync > bank）覆盖，手动导入(manual:)标记为 manual 来源
 * - 标签**写入即净化**（噪声过滤 + 同义词归并），non-empty 覆盖空值；适配器拿不到标签时保留库内已有
 */
export function insertNormalized(
  db: Db,
  userId: number,
  subs: NormalizedSubmission[],
  opts: {
    account?: string | null;
    clearPlatform?: PlatformId;
    /**
     * 提交来源平台（同步适配器的 platform）。
     *
     * 默认取题目自身平台（手动导入 / 绝大多数适配器两者相同）。VJudge 是**转发站**：
     * 题目已映射回原 OJ（luogu/P1001），但这条提交是用户在 VJudge 上提交的 ——
     * 若 platform 跟随题目，VJudge 账号的提交会全部记在原 OJ 名下，
     * 「VJudge」在平台分布里永远显示 0，按账号筛选也查不到自己的记录。
     * 因此两个维度必须分开：problem.platform = 题目归属，opts.sourcePlatform = 提交来源。
     */
    sourcePlatform?: PlatformId;
    /** 增量同步顺带核对的旧转发。仅补原站号，不重写题目、不占本次新增/跳过计数。 */
    rechecks?: NormalizedSubmission[];
  } = {},
): InsertResult {
  const upsertSync = db.prepare(problemUpsertSql('sync'));
  const upsertManual = db.prepare(problemUpsertSql('manual'));
  // 空串 = 无账号来源（手动导入/本地）；不用 NULL——UNIQUE 约束视 NULL 互异，会破坏按键去重
  const account = opts.account ?? '';
  /** 提交来源平台；缺省与题目平台一致（手动导入与转发型之外的适配器） */
  const sourcePlatform = opts.sourcePlatform;
  const insertSub = db.prepare(
    `INSERT OR IGNORE INTO submissions
       (user_id, platform, account, problem_id, verdict, language, submitted_at, external_id, context,
        submission_url, remote_external_id)
     VALUES (?, ?, ?, (SELECT id FROM problems WHERE platform = ? AND problem_key = ?), ?, ?, ?, ?, ?, ?, ?)`,
  );
  /**
   * 反向认领（原站这时候才同步到）：库里已经有一条「把这次提交转发进来」的 VJudge 记录，
   * 现在原站自己也同步到了同一次提交 —— 原站那行信息更全（有 language / context / 真实
   * 提交页），所以升级它：把来源平台改成原站、提交号换成原站提交号，VJudge 那行随之让位。
   *
   * 为什么必须做这一步（而不只是「插的时候跳过」）：两个账号的同步顺序不确定，原站先同步
   * 时插进去的是原站行，VJudge 后同步靠插入期去重挡住；反过来 VJudge 先同步时，原站那条
   * 提交的插入会**成功**（键不同），于是又变成两行。
   */
  const adoptForwardedRow = db.prepare(
    `UPDATE submissions
        SET platform = ?, account = ?, external_id = ?, submission_url = ?, language = COALESCE(?, language),
            verdict = ?, submitted_at = ?, context = ?
      WHERE id = ?`,
  );
  // 同题、同判定甚至同秒都可能是不同提交。只配对同一用户、同一原站题目上的明确提交号。
  const findForwardedRows = db.prepare(
    `SELECT id, account, external_id FROM submissions
      WHERE user_id = ? AND platform = 'vjudge' AND problem_id = ? AND remote_external_id = ?
      ORDER BY id`,
  );
  const link = prepareVjudgeLink(db);
  const linkedOrigin = db.prepare(
    `SELECT p.id, p.problem_key AS problemKey, o.external_id
       FROM vjudge_submission_links l
       JOIN submissions o ON o.id = l.submission_id AND o.user_id = l.user_id
       JOIN problems p ON p.id = o.problem_id AND p.platform = o.platform
      WHERE l.user_id = ? AND l.account = ? AND l.run_id = ? AND o.platform = ?`,
  );
  const recordConflict = db.prepare(
    `INSERT OR IGNORE INTO vjudge_problem_conflicts (problem_id, user_id, account, run_id)
     VALUES (?, ?, ?, ?)`,
  );
  const hasConflict = db.prepare(
    `SELECT 1 FROM vjudge_problem_conflicts
      WHERE problem_id = ? AND user_id = ? AND account = ? AND run_id = ?`,
  );
  // 首次没拿到原站号，后续补抓成功时只补这一条 VJudge run，不能波及同题的其他提交。
  const backfillRemote = db.prepare(
    `UPDATE submissions SET remote_external_id = ?
      WHERE user_id = ? AND platform = 'vjudge' AND account = ? AND external_id = ?
        AND problem_id = ? AND remote_external_id IS NULL`,
  );
  const removeConfirmedForward = db.prepare(
    `DELETE FROM submissions
      WHERE user_id = ? AND platform = 'vjudge' AND account = ? AND external_id = ?
        AND problem_id = ? AND remote_external_id = ?`,
  );
  // 老行回填语境：INSERT OR IGNORE 会跳过已存在的同账号提交号，而 context 列是后加的
  //（历史行全为 NULL）。同步数据天然重复出现，跳过插入时顺手把语境补上，下次同步即完成回填。
  const backfillContext = db.prepare(
    `UPDATE submissions SET context = ?
       WHERE user_id = ? AND platform = ? AND account = ? AND external_id = ? AND context IS NULL`,
  );
  // 老行回填提交详情链接（issue #69）：加列前的历史行 submission_url 全为 NULL。
  // 与 backfillContext 同款机制——同步时这些行本来就会再次出现，跳过插入时顺手补上，
  // 下一次同步即完成回填，不必写一次性的全表 UPDATE（那种迁移还得重复实现一遍各平台路由）。
  const backfillSubmissionUrl = db.prepare(
    `UPDATE submissions SET submission_url = ?
       WHERE user_id = ? AND platform = ? AND account = ? AND external_id = ? AND submission_url IS NULL`,
  );
  // 平台侧改判刷新：同账号同提交号再次同步时 verdict 若有变化（评测中→终态、平台重判等），
  // 更新既有行——verdict 以平台数据为准。没有这条路径，「评测中曾被落库为 WA/SKIPPED」的提交
  // 会被 INSERT OR IGNORE 永久冻结在旧判定上（该行的真实结果永远进不了库）。
  const refreshVerdict = db.prepare(
    `UPDATE submissions SET verdict = ?
       WHERE user_id = ? AND platform = ? AND account = ? AND external_id = ? AND verdict IS NOT ?`,
  );
  const findProblem = db.prepare('SELECT id, title, tags FROM problems WHERE platform = ? AND problem_key = ?');
  // 平台侧改题号检测：同提交号既有行当前指向的题目键（洛谷比赛 T 号 → 赛后正式 P 号等）
  const findSubmittedProblem = db.prepare(
    `SELECT p.id, p.platform, p.problem_key AS problemKey, s.id AS submissionId, s.remote_external_id
       FROM submissions s JOIN problems p ON p.id = s.problem_id
      WHERE s.user_id = ? AND s.platform = ? AND s.account = ? AND s.external_id = ?`,
  );
  function submittedProblem(platform: PlatformId, externalId: string): SubmittedProblem | undefined {
    return findSubmittedProblem.get(userId, platform, account, externalId) as SubmittedProblem | undefined;
  }

  /** 在写题前排除迟到的 T 号和身份矛盾的转发，避免创建空题或改动已有题下的其他提交。 */
  function checkReplay(
    s: NormalizedSubmission, platform: PlatformId, isForward: boolean, remoteId: string | null,
  ): { previous?: SubmittedProblem; linked?: LinkedOrigin } | null {
    const { problemKey, platform: site } = s.problem;
    const temporary = site === 'luogu' && /^T\d+$/.test(problemKey);
    if (!isForward && !temporary) return {};

    const previous = submittedProblem(platform, s.externalId);
    const linked = isForward
      ? linkedOrigin.get(userId, account, s.externalId, site) as LinkedOrigin | undefined
      : undefined;
    // 首次同步就拿到正式题时还没有 T 号墓碑。另一原站号的转发仍应独立保留。
    if (temporary && previous?.platform === 'luogu' && /^P\d+$/.test(previous.problemKey)) return null;
    if (temporary && !previous && linked && /^P\d+$/.test(linked.problemKey)
      && (!remoteId || remoteId === linked.external_id)) return null;
    if (!isForward) return { previous };

    if (previous && previous.platform !== site) return null;
    const storedRemote = validRemoteId(previous?.remote_external_id);
    if (previous && storedRemote && remoteId && storedRemote !== remoteId) {
      // 未合并的 run 只有一行，不能用矛盾的详情改写原行。重启后的缺号重放也要遵守这条限制。
      recordConflict.run(previous.id, userId, account, s.externalId);
      return null;
    }
    // 原站已认领的行与独立转发行也可能分别保存了互相矛盾的原站号。
    const conflict = linked && storedRemote && storedRemote !== linked.external_id;
    const old = previous ?? linked;
    if (!remoteId && old && old.problemKey !== problemKey
      && (conflict || hasConflict.get(old.id, userId, account, s.externalId))) return null;

    return { previous, linked: conflict ? undefined : linked };
  }

  // 墓碑匹配口径（含「等价类还有活行时只挡精确同键」）见 tombstones.ts：与题库入库共用一份
  const tombstones = createTombstoneMatcher(db);
  const clearDeletedMark = db.prepare(
    "DELETE FROM deleted_problems WHERE platform = ? AND normalized_key = LOWER(REPLACE(?, ' ', ''))",
  );
  // 手动导入（externalId 以 manual: 开头）与平台同步数据协调：
  // 同平台同题同结果已存在（无论来源是同步还是手动）→ 跳过，避免重复计数
  const manualDup = db.prepare(
    `SELECT 1 FROM submissions s JOIN problems p ON s.problem_id = p.id
     WHERE s.user_id = ? AND s.platform = ? AND p.problem_key = ? AND s.verdict = ?
     LIMIT 1`,
  );

  // 原站和转发站账号可以不同。必须同时对上用户、原站、题目和原站提交号。
  const findRemoteSubmission = db.prepare(
    `SELECT id FROM submissions
      WHERE user_id = ? AND platform = ? AND problem_id = ? AND external_id = ?
      ORDER BY id LIMIT 1`,
  );
  function matchOrigin(s: NormalizedSubmission, problemId: number, remoteId: string): boolean {
    const origin = findRemoteSubmission.get(userId, s.problem.platform, problemId, remoteId);
    if (!origin) return false;
    link(userId, account, s.externalId, origin.id);
    removeConfirmedForward.run(userId, account, s.externalId, problemId, remoteId);
    return true;
  }

  function redirectProblem(
    s: NormalizedSubmission,
    previous: { id: number; problemKey: string },
    problemId: number,
    remoteId: string | null,
  ): void {
    mergeProblemRow(db, {
      platform: s.problem.platform,
      fromId: previous.id,
      fromKey: previous.problemKey,
      toId: problemId,
      toKey: s.problem.problemKey,
    });
    // 同批迟到的旧题号也要看到新墓碑。旧题下其他已核实的转发可能刚刚对上原站行。
    tombstones.forget(s.problem.platform);
    if (remoteId) backfillRemote.run(remoteId, userId, account, s.externalId, problemId);
    reconcileVjudgeForwards(db, problemId);
  }

  let imported = 0;
  let skipped = 0;
  const newProblems: Array<{ platform: string; problemKey: string; title: string; tags: string }> = [];
  db.exec('BEGIN');
  try {
    if (opts.clearPlatform) {
      if (opts.clearPlatform === 'vjudge') {
        db.prepare('DELETE FROM vjudge_submission_links WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM vjudge_problem_conflicts WHERE user_id = ?').run(userId);
      }
      db.prepare('DELETE FROM submissions WHERE user_id = ? AND platform = ?').run(
        userId,
        opts.clearPlatform,
      );
      // 全平台重置：旧数据留下的删除墓碑一并清空，否则后续提交会被静默丢弃
      db.prepare('DELETE FROM deleted_problems WHERE platform = ?').run(opts.clearPlatform);
      tombstones.forget(opts.clearPlatform);
    }
    if (sourcePlatform === 'vjudge') {
      for (const s of opts.rechecks ?? []) {
        const remoteId = validRemoteId(s.remoteExternalId);
        if (!remoteId || !validRemoteId(s.externalId) || s.problem.platform === 'vjudge') continue;
        const problem = findProblem.get(s.problem.platform, s.problem.problemKey);
        // 补抓期间可能删题、解绑或已被原站认领。仅核对仍在原题下、此次确实补到号的行。
        if (problem && backfillRemote.run(remoteId, userId, account, s.externalId, problem.id).changes) {
          matchOrigin(s, Number(problem.id), remoteId);
        }
      }
    }
    for (const s of subs) {
      const isManual = String(s.externalId).startsWith('manual:');
      if (tombstones.isDeleted(s.problem.platform, s.problem.problemKey)) {
        if (isManual) {
          // 手动导入 = 用户显式找回这道题：清掉整等价类墓碑后照常入库
          clearDeletedMark.run(s.problem.platform, s.problem.problemKey);
          tombstones.forget(s.problem.platform);
        } else {
          skipped += 1;
          continue;
        }
      }
      const sourcePlatformOfRow = sourcePlatform ?? s.problem.platform;
      const isForward = sourcePlatformOfRow === 'vjudge' && s.problem.platform !== 'vjudge'
        && validRemoteId(s.externalId) !== null;
      const remoteId = isForward ? validRemoteId(s.remoteExternalId) : null;
      const replay = checkReplay(s, sourcePlatformOfRow, isForward, remoteId);
      if (!replay) {
        skipped += 1;
        continue;
      }
      const { previous, linked } = replay;
      const source = isManual ? 'manual' : 'sync';
      (isManual ? upsertManual : upsertSync).run(
        s.problem.platform,
        s.problem.problemKey,
        s.problem.title,
        s.problem.difficulty ?? null,
        s.problem.url ?? null,
        JSON.stringify(purifyTags(s.problem.tags)),
        source,
        s.problem.nativeDifficulty ?? null,
        s.problem.difficultyScale ?? null,
      );
      const problem = findProblem.get(s.problem.platform, s.problem.problemKey) as {
        id: number;
        title: string;
        tags: string;
      };
      // tags 取**库内落定值**（写入即净化，且非空才覆盖 → 可能与本次入参不同）：
      // tag 来源标注必须按实际落库的标签做映射
      newProblems.push({
        platform: s.problem.platform,
        problemKey: s.problem.problemKey,
        title: problem.title,
        tags: problem.tags,
      });
      // 手动导入协调：同题同结果已存在 → 跳过（不再重复计入）
      if (isManual) {
        const dup = manualDup.get(
          userId,
          s.problem.platform,
          s.problem.problemKey,
          s.verdict,
        );
        if (dup) {
          skipped += 1;
          continue;
        }
      }
      if (linked) {
        if (!remoteId && linked.id === problem.id) {
          skipped += 1;
          continue;
        }
        // 已合并的 run 没有独立的 VJudge 行。它先改发正式题号时，沿已核实的关联
        // 迁移临时题，不能把 VJudge 的判定、时间或账号写回原站提交。
        if (s.problem.platform === 'luogu' && /^P\d+$/.test(s.problem.problemKey) && /^T\d+$/.test(linked.problemKey)
          && (!remoteId || linked.external_id === remoteId)) {
          redirectProblem(s, linked, problem.id, remoteId);
          imported += 1;
          continue;
        }
      }
      if (remoteId !== null) {
        // 同一 run 原先落在临时题下时，先走下方改号流程，再按正式题核对。
        if (!previous || previous.id === problem.id) {
          if (previous?.remote_external_id === null) backfillRemote.run(remoteId, userId, account, s.externalId, problem.id);
          if (matchOrigin(s, problem.id, remoteId)) {
            skipped += 1;
            continue;
          }
        }
      } else if (sourcePlatformOfRow === s.problem.platform && !FORWARDING_PLATFORMS.has(sourcePlatformOfRow)
        && !isManual && validRemoteId(s.externalId) !== null) {
        const matches = findForwardedRows.all(userId, problem.id, s.externalId)
          .filter((row) => validRemoteId(row.external_id) !== null);
        if (matches.length > 0) {
          const existing = previous ?? submittedProblem(sourcePlatformOfRow, s.externalId);
          const originId = existing?.submissionId ?? matches[0].id;
          if (!existing) {
            adoptForwardedRow.run(
              s.problem.platform, account, s.externalId,
              resolveSubmissionUrl(s.problem.platform, s.externalId, s.submissionUrl),
              normalizeLanguageCell(s.language), s.verdict, s.submittedAt, s.context ?? null, originId,
            );
          }
          if (!existing || existing.id === problem.id) {
            for (const row of matches) {
              link(userId, row.account, row.external_id, originId);
              if (row.id !== originId) {
                removeConfirmedForward.run(userId, row.account, row.external_id, problem.id, s.externalId);
              }
            }
          }
          if (!existing) {
            imported += 1;
            continue;
          }
        }
      }
      const r = insertSub.run(
        userId,
        sourcePlatformOfRow, // 提交来源（VJudge 转发时与原 OJ 题目平台不同）
        account,
        s.problem.platform, // 题目归属
        s.problem.problemKey,
        s.verdict,
        normalizeLanguageCell(s.language),
        s.submittedAt,
        s.externalId,
        s.context ?? null,
        resolveSubmissionUrl(sourcePlatformOfRow, s.externalId, s.submissionUrl),
        remoteId,
      );
      if (r.changes > 0) imported += 1;
      else {
        // 已存在的同账号提交号：本行先按「跳过」记账，下面两条修复路径任一命中就改判为
        // 「一次有效写入」。用 effective 累积、在末尾**统一结账** —— 原实现在两处各自
        // `skipped -= 1`，一行同时命中「平台改题号」与「平台改判定」时 skipped 被扣两次，
        // 实测返回 {"imported":2,"skipped":-1}（一次逻辑提交被算成两条新增、跳过数为负）。
        let effective = false;
        // 补语境列（见 backfillContext 注释）
        if (s.context) backfillContext.run(s.context, userId, sourcePlatform ?? s.problem.platform, account, s.externalId);
        // 补提交详情链接（见 backfillSubmissionUrl 注释）：算不出来就跳过，不留空串
        const url = resolveSubmissionUrl(sourcePlatform ?? s.problem.platform, s.externalId, s.submissionUrl);
        if (url) backfillSubmissionUrl.run(url, userId, sourcePlatform ?? s.problem.platform, account, s.externalId);
        // 平台侧改题号（洛谷比赛题赛后 T 号转正式 P 号等）：既有行被 INSERT OR IGNORE
        // 冻结在失效的旧题行上（链接打不开、标题退化为题号），把旧题行并入新键行、
        // 提交重定向过去——旧键行从此不再下发，记墓碑防止迟到的旧键提交拽回死链
        const submitted = previous ?? submittedProblem(sourcePlatformOfRow, s.externalId);
        if (submitted && submitted.platform === s.problem.platform && submitted.problemKey !== s.problem.problemKey) {
          redirectProblem(s, submitted, problem.id, remoteId);
          effective = true;
        }
        // verdict 实际变化（评测中→终态、平台重判）同样是有效写入
        if (
          refreshVerdict
            .run(s.verdict, userId, sourcePlatform ?? s.problem.platform, account, s.externalId, s.verdict)
            .changes > 0
        ) {
          effective = true;
        }
        if (effective) imported += 1;
        else skipped += 1;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  // 知识点管线增量：新题跑 L1 规则标注（未命中入 L2 队列）；标注失败不影响导入结果
  try {
    annotateProblemsL1(db, newProblems);
  } catch (e) {
    console.error(`[knowledge] 导入后 L1 标注失败（不影响导入）: ${(e as Error).message}`);
  }
  return { imported, skipped };
}
