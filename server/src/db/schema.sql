-- ICPC Workbench schema
-- 时间统一存 UTC；submitted_at / completed_at 由应用层写入 ISO8601 字符串，
-- created_at 等默认值用 SQLite datetime('now')。

CREATE TABLE IF NOT EXISTS platforms (
  id              TEXT PRIMARY KEY,            -- codeforces / atcoder / luogu / nowcoder
  name            TEXT NOT NULL,
  has_official_api INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  username   TEXT NOT NULL UNIQUE,             -- 本地昵称，默认 'me'
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS platform_accounts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  platform        TEXT NOT NULL REFERENCES platforms(id),
  handle          TEXT NOT NULL,                  -- CF handle / AtCoder 用户名 / 洛谷 uid / 牛客 uid
  last_sync_at    TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1,
  -- 上次同步因触及单次上限而提前停止（分批拉取防封号）；1=仍有更早历史待补全，下次同步进入补全模式
  sync_truncated  INTEGER NOT NULL DEFAULT 0,
  -- 补全模式续拉游标（页码型平台用）：记录已拉到的最深页，下次从此处续拉更早历史，避免从头重扫已知页
  backfill_page   INTEGER,
  -- 多账号（v0.8）：同一平台可绑定多个账号，各账号的提交按 submissions.account 隔离共存，
  -- 新增/删除账号不再清空任何提交数据
  UNIQUE (user_id, platform, handle)
);

-- 同步任务历史：每次平台同步一行（成功与失败都记录），供同步中心展示与诊断导出。
-- status: ok=全部成功 / partial=部分成功（预留）/ failed=失败；error_code 为可解释分类
-- （auth_expired / rate_limited / schema_changed / manual_required / network / unknown）。
-- mode: full=账号首次全量 / incremental=增量 / backfill=补全 / days=仅最近 N 天窗口。
CREATE TABLE IF NOT EXISTS sync_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  platform      TEXT NOT NULL REFERENCES platforms(id),
  handle        TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  imported      INTEGER NOT NULL DEFAULT 0,
  skipped       INTEGER NOT NULL DEFAULT 0,
  truncated     INTEGER NOT NULL DEFAULT 0,
  waited_ms     INTEGER NOT NULL DEFAULT 0,   -- 限速等待总耗时（分页 sleep + Retry-After）
  mode          TEXT NOT NULL DEFAULT 'incremental',
  status        TEXT NOT NULL DEFAULT 'ok',
  error_code    TEXT,
  error_message TEXT,
  triggered_by  TEXT NOT NULL DEFAULT 'manual', -- manual | retry | days | all
  next_suggested_sync_at TEXT                   -- 按平台节奏推荐的下次同步时间
);
CREATE INDEX IF NOT EXISTS idx_sync_runs_platform ON sync_runs(user_id, platform, started_at);


CREATE TABLE IF NOT EXISTS problems (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform    TEXT NOT NULL REFERENCES platforms(id),
  problem_key TEXT NOT NULL,                   -- 平台内唯一标识，如 1919C / abc321_a
  title       TEXT NOT NULL,
  difficulty  INTEGER,                         -- CF rating 统一标尺（洛谷分级 0-8 已映射为 rating；AtCoder 为映射分值）
  url         TEXT,
  tags        TEXT NOT NULL DEFAULT '[]',      -- JSON 数组字符串（写入即净化：噪声标签已过滤 + 同义词已归并）
  -- 难度来源（优先级 manual > backfill > sync > bank）：决定新值能否覆盖已有值，见 import/problemWritePolicy.ts
  difficulty_source TEXT,
  -- 平台原生难度原文与所属标度（如 '4' + 'luogu-2026-06'）：平台改档后可按标度重算，UI 可显示双标度
  native_difficulty TEXT,
  difficulty_scale TEXT,
  -- 「上游确认没有」的负缓存：本轮查过且确认缺失的缺口维度（CSV，取值 difficulty|tags）与查证时刻。
  -- 作用：这些行若在 TTL 内就不再进回填目标（否则每轮都被重新查询，还会让整表扫描的
  -- wantKeys 早停永远无法触发）。见 analysis/difficultyBackfill.ts 的 GAP_TTL_MS。
  gap_state TEXT,
  gap_checked_at TEXT,
  UNIQUE (platform, problem_key)
);
-- 原题身份生成列 problems.identity（洛谷 CF / AtCoder 镜像归一到同一个 identity）与它的索引
-- 都由 db/index.ts 的 v0.11 迁移创建：表达式唯一来源是 problems/identity.ts 的
-- IDENTITY_COLUMN_EXPR，写进 schema.sql 就等于复制一份口径，必然有一天两边不一致。
-- 必须用 VIRTUAL（SQLite 不允许 ALTER TABLE 追加 STORED 列）。
-- ⚠️ 注意 PRAGMA table_info 看不到生成列（要用 table_xinfo），迁移判存在性时别用错。
-- 难度过滤/排序（题库页 ORDER BY difficulty、stats 难度分布）在 2 万题规模上依赖此索引
CREATE INDEX IF NOT EXISTS idx_problems_difficulty ON problems(difficulty);

-- 题目删除墓碑（issue #27 审查反馈）：DELETE /api/problems/:id 与 clean-tags 去重删掉的题号记录在此，
-- 题库拉取（upsertBankProblems，含每次启动的内置题库播种）与提交同步（insertNormalized 的 sync 来源）
-- 一律跳过——否则下次同步会把刚删的题目连提交一起重建，删除入口对题库来源的重复行永远清理不掉。
-- 两个放行口：账号换绑全量重置（clearPlatform）连同该平台墓碑一起清掉，避免新账号提交被静默丢弃；
-- 手动 CSV 导入（manual 来源）视为用户显式找回，清墓碑后照常入库。
-- 同时保存删除时刻的题目快照：回收站（POST /api/problems/deleted/restore）据此原样重建题目行；
-- 快照列之前的旧墓碑行为 NULL（当时无回收站），恢复时退化为「题号即标题」的最小重建。
-- normalized_key = 去空格、忽略大小写的题号，与 clean-tags 判重（NORMALIZED_KEY_SQL）同一口径：
-- 墓碑匹配按归一化键而非原始键，否则删掉 '1a' 后题库下发 '1A' 会绕过墓碑再造第三行重复。
-- 放行例外：写入题号在 problems 里已有完全相同的行时不挡（那是更新既有行，不是复活）。
-- clean-tags 去重给被删重复行记的墓碑与保留行同属一个等价类，少了这条例外会连保留行的
-- 后续同步与题库更新一起永久挡掉。判定实现见 server/src/import/tombstones.ts。
CREATE TABLE IF NOT EXISTS deleted_problems (
  platform    TEXT NOT NULL,
  problem_key TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  deleted_at  TEXT NOT NULL DEFAULT (datetime('now')),
  title            TEXT,
  difficulty       INTEGER,
  url              TEXT,
  tags             TEXT,
  difficulty_source TEXT,
  native_difficulty TEXT,
  difficulty_scale  TEXT,
  PRIMARY KEY (platform, problem_key)
);
-- (platform, normalized_key) 索引由 db/index.ts migrate 创建：老库补 normalized_key 列之前，
-- 在 schema 里建索引会因列不存在而启动报错。

-- 自建知识点管线（v2）：结构化知识点标注。JSONL（dataDir/knowledge/annotations.jsonl）
-- 为源真相，本表是启动时幂等重建的查询索引。code 锚定 taxonomy.json（稳定不可改）；
-- name 为展示名（重载时按当前 taxonomy 刷新）。source: tag / rule / ai / manual，
-- manual 为人工校正，永不被管线重跑覆盖。confidence < 统计阈值（默认 0.5）的
-- 标注入库但统计端默认过滤。无 FK：表可由 JSONL 独立重建，不随 problems 重播种失效。
-- annotated_title 记录标注当时的题目标题：标题被修复（如牛客标题污染清洗）后
-- 与库内 title 不一致即视为陈旧标注，差量重跑会重新标注。
CREATE TABLE IF NOT EXISTS problem_keypoints (
  platform    TEXT NOT NULL,
  problem_key TEXT NOT NULL,
  code        TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  confidence  REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
  source      TEXT NOT NULL,             -- tag / rule / ai / manual
  method      TEXT NOT NULL,             -- tag / rule#rNNN / ai:<model> / manual
  taxonomy_version INTEGER NOT NULL,
  pipeline_version INTEGER NOT NULL,
  annotated_title TEXT,
  annotated_at TEXT NOT NULL,
  PRIMARY KEY (platform, problem_key, code)
);
CREATE INDEX IF NOT EXISTS idx_problem_keypoints_code ON problem_keypoints(code, confidence);

-- 历史遗留：AI 知识点标注队列。AI 已退出清洗模块，标注方与读取方均随之删除，
-- 本表现在**没有任何写入方、也没有任何读取方**（gapReport 缺口报告读的是 problems，与本表无关）。
-- 有意不 DROP：老库中原样保留这张冻结的空转表，行为不变；新库照建同构空表。
-- status 列的历史取值（仅遗留，现行代码既不写也不读）：pending / done / uncertain / failed。
CREATE TABLE IF NOT EXISTS knowledge_queue (
  platform    TEXT NOT NULL,
  problem_key TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  enqueued_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (platform, problem_key)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_queue_status ON knowledge_queue(status, enqueued_at);

-- 知识点概念的统计特征（物化缓存）：按难度桶记录每个 code 的覆盖率与信息量。
-- 用途：题源标签存在「低难度题 40% 标贪心」式的膨胀（见清洗重构 spec §2.2），
-- 直接用于弱项判断会稀释信号；本表把「覆盖」与「信息量」分开：
-- 粗概念提供覆盖，informativeness 决定它在下游的权重。
-- bucket 取值与 routes/problems.ts 的 DIFFICULTY_BUCKETS 同口径（含 '未知'）。
-- informativeness 列存原始 1 - H_b(share)，下限 FLOOR 由消费端在取用时施加，
-- 这样表内可保留低于 FLOOR 的实测值，也便于复现 spec §2.2 的表格。
CREATE TABLE IF NOT EXISTS knowledge_concept_stats (
  code            TEXT NOT NULL,
  bucket          TEXT NOT NULL,
  problem_count   INTEGER NOT NULL,
  share           REAL NOT NULL,      -- 该桶内含此 code 的题数 / 该桶总题数
  informativeness REAL NOT NULL,      -- 原始 1 - H_b(share)，由消费端夹到 FLOOR
  computed_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (code, bucket)
);
CREATE INDEX IF NOT EXISTS idx_concept_stats_bucket ON knowledge_concept_stats(bucket);

-- 用户声明的卡点（意图信号）。本表是「用户弱项」判断的主证据来源：
-- 题目属性（problem_keypoints）只能说明「这题涉及什么」，且一题多标签是常态
-- （实测 75.7% 的题有 ≥2 个标签），无法归因用户到底哪个知识点不熟。
-- 本表记录用户自己的声明，因此无歧义。
-- code 允许为 NULL：表示非知识点摩擦（读题/实现/看错题），这是有效信号，不应被迫选一个知识点。
CREATE TABLE IF NOT EXISTS submission_intents (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  problem_id INTEGER NOT NULL REFERENCES problems(id),
  code       TEXT,                                  -- taxonomy code；NULL = 非知识点摩擦
  outcome    TEXT NOT NULL,                          -- cant_start / wrong_approach / implementation / slight_bug
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_intents_user_problem ON submission_intents(user_id, problem_id);

CREATE TABLE IF NOT EXISTS submissions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  platform     TEXT NOT NULL REFERENCES platforms(id),
  account      TEXT NOT NULL DEFAULT '',       -- 归属账号 handle（v0.8 多账号）；'' = 手动导入等无账号来源。
                                               -- 不用 NULL：UNIQUE 约束把 NULL 视为互异值，会破坏按键去重
  problem_id   INTEGER NOT NULL REFERENCES problems(id),
  verdict      TEXT NOT NULL,                  -- AC / WA / TLE / RE / MLE / CE / SKIPPED
  language     TEXT,
  submitted_at TEXT NOT NULL,                  -- ISO8601 UTC
  external_id  TEXT,                           -- 平台侧提交号（去重用）
  context      TEXT,                           -- 提交语境：contest / virtual / practice；NULL = 平台不下发（能力值据此区分赛场 AC 与补题）
  -- 提交详情页地址（issue #69）：同步时由适配器按平台路由拼出/直接取回，不额外请求提交详情页。
  -- 老行（加列前的历史数据）为 NULL，可由 /api/history 在返回时按 (platform, external_id) 现算补齐；
  -- 现算不出来的平台（路由未知）保持 NULL，前端据此不渲染链接。
  submission_url TEXT,
  -- VJudge 详情返回的原站提交号。无法确认时为 NULL，同题同判定也保留独立提交。
  -- 原站认领已有的 VJudge 记录时保留该值。
  remote_external_id TEXT,
  UNIQUE (user_id, platform, account, external_id)
);
-- 冗余索引：旧的 idx_submissions_user_platform(user_id, platform) 是下方 migrate 创建的
-- idx_submissions_user_account(user_id, platform, account) 的严格前缀，SQLite 用复合索引前缀即可
-- 服务 (user_id, platform) 过滤，故此处不再建；老库残留由 db/index.ts migrate 里 DROP。
CREATE INDEX IF NOT EXISTS idx_submissions_problem ON submissions(problem_id);
CREATE INDEX IF NOT EXISTS idx_submissions_user_time ON submissions(user_id, submitted_at);
-- (user_id, platform, account) 索引由 db/index.ts migrate 创建：老库补 account 列之前，
-- 在 schema 里建索引会因列不存在而启动报错（同 deleted_problems.normalized_key 的处理）。
-- 同理，remote_external_id 的反查索引 idx_submissions_remote 也在 migrate 里建：
-- 它是 v0.17 才补的列，老库执行到 schema.sql 时还根本没有这一列。

-- 确认同一次提交后仅保留原站行。记住 VJudge 的账号和 runId，供增量早停和缺号重放使用。
-- 删除原站提交（包括删题、解绑原站账号）时同步失效，避免挡住下一次独立导入。
CREATE TABLE IF NOT EXISTS vjudge_submission_links (
  user_id       INTEGER NOT NULL REFERENCES users(id),
  account       TEXT NOT NULL,
  run_id        TEXT NOT NULL,
  submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, account, run_id)
);
CREATE INDEX IF NOT EXISTS idx_vjudge_links_submission ON vjudge_submission_links(submission_id);

-- 同一 VJudge run 改题号时如果给出了互相矛盾的原站号，缺号重放不能当作改题凭据。
-- 只记出现过冲突的旧题。原站确认改题、合并或删除旧题时标记随之清除。
CREATE TABLE IF NOT EXISTS vjudge_problem_conflicts (
  problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  account    TEXT NOT NULL,
  run_id     TEXT NOT NULL,
  PRIMARY KEY (problem_id, user_id, account, run_id)
);

-- 今日训练推荐冷却记录：每个题目一行，存最近一次被推荐进题单的日期与档位。
-- 选题时排除「冷却窗口内往日推荐过」的题，否则排序是完全确定性的 ——
-- 只要推荐的题没被 AC（还等同步拉回 AC 记录），每天打开「今日训练」都是同一批题。
-- 只存最近一次（PK 为 user+problem）：判重只需要「距上次多少天」，历史无需保留。
-- 当天的记录不参与排除：否则「换一批」刚写的记录会立刻把自己平移出的窗口吃掉。
CREATE TABLE IF NOT EXISTS today_recommendations (
  user_id        INTEGER NOT NULL REFERENCES users(id),
  problem_id     INTEGER NOT NULL REFERENCES problems(id),
  recommended_on TEXT NOT NULL,                 -- YYYY-MM-DD（本地日，与 review_items.next_due_on 同口径）
  band           TEXT NOT NULL,                 -- consolidation / core / challenge
  PRIMARY KEY (user_id, problem_id)
);
CREATE INDEX IF NOT EXISTS idx_today_reco_on ON today_recommendations(user_id, recommended_on);

CREATE TABLE IF NOT EXISTS plans (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  title       TEXT NOT NULL,
  goal        TEXT NOT NULL DEFAULT '',
  start_date  TEXT NOT NULL,                   -- YYYY-MM-DD
  end_date    TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'ai',      -- ai / template / manual
  raw_prompt  TEXT,                            -- AI 原始输出（可回溯）
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS plan_tasks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id    INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  task_date  TEXT NOT NULL,                    -- YYYY-MM-DD（挂件按日查询预留）
  title      TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'practice', -- practice / review / topic / contest
  problem_id INTEGER REFERENCES problems(id),
  url        TEXT,                             -- 跳转链接（桌面挂件预留）
  note       TEXT,
  pinned     INTEGER NOT NULL DEFAULT 0,        -- 用户锁定的日期；自动顺延不得移动
  UNIQUE (plan_id, task_date, title)
);
CREATE INDEX IF NOT EXISTS idx_plan_tasks_date ON plan_tasks(task_date);

CREATE TABLE IF NOT EXISTS checkins (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  task_id      INTEGER NOT NULL REFERENCES plan_tasks(id) ON DELETE CASCADE,
  task_date    TEXT NOT NULL,                  -- 冗余存日期，便于按日/月查询（挂件预留）
  completed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (task_id)
);
CREATE INDEX IF NOT EXISTS idx_checkins_date ON checkins(task_date);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS training_days_off (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, day)
);

-- 用户主动要求不再推荐的题目。与题库删除墓碑分开，保留笔记、提交与历史。
CREATE TABLE IF NOT EXISTS training_exclusions (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, identity)
);

CREATE TABLE IF NOT EXISTS review_items (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  problem_id       INTEGER NOT NULL REFERENCES problems(id),
  stage            INTEGER NOT NULL DEFAULT 0,     -- 间隔阶梯档位 0..7（3/7/14/30/60/120/240/480 天）
  note             TEXT,
  added_at         TEXT NOT NULL DEFAULT (datetime('now')),
  last_reviewed_at TEXT,
  next_due_on      TEXT NOT NULL,                  -- YYYY-MM-DD 下次到期日
  -- FSRS 记忆状态（issue #76）：NULL = 该条目还没在 FSRS 模式下复习过。
  -- 与 stage 并存而不是替换：stage 是「第 N 档」的展示口径，也是切回阶梯算法时的接手点。
  stability        REAL,                           -- 记忆稳定度（天）：可提取概率掉到 90% 的时间
  difficulty       REAL,                           -- 难度 1–10：越大越难记
  UNIQUE (user_id, problem_id)
);
CREATE INDEX IF NOT EXISTS idx_review_items_due ON review_items(user_id, next_due_on);

-- 复习日志：每次反馈一行（不做「当前状态」能替代的事——档位会被下一次覆盖，
-- 而「这题忘过几次、上次实际排了几天、当时逾期几天」必须留痕，
-- 否则留存系数只能凭当前档位猜，后续任何自适应也没有训练数据）。
-- 外键不级联（与本库其它表一致）：删条目/删题时由调用方显式清理。
CREATE TABLE IF NOT EXISTS review_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id),
  review_item_id INTEGER NOT NULL REFERENCES review_items(id),
  problem_id     INTEGER NOT NULL REFERENCES problems(id),
  reviewed_at    TEXT NOT NULL,                    -- ISO8601 时刻
  feedback       TEXT NOT NULL,                    -- hard / ok / easy
  stage_before   INTEGER NOT NULL,
  stage_after    INTEGER NOT NULL,
  due_on         TEXT NOT NULL,                    -- 复习时原本的到期日（reviewed_at 晚于它即逾期）
  interval_days  INTEGER NOT NULL,                 -- 本次落定的实际间隔（已含留存系数）
  factor         REAL NOT NULL DEFAULT 1,          -- 生效的留存系数，便于审计排期为何变长/变短
  -- FSRS 排期审计（issue #76）：只有 FSRS 模式下的反馈才写这三列，阶梯模式保持 NULL。
  -- 没有它们，用户问「这次为什么排到 37 天后」就只剩一个间隔天数，无法解释是稳定度还是保留率的变化。
  scheduler      TEXT,                             -- ladder / fsrs（当时实际生效的算法）
  stability_after REAL,                            -- 本次反馈后的记忆稳定度（天）
  retrievability REAL                              -- 复习当时的可提取概率（0–1）
);
CREATE INDEX IF NOT EXISTS idx_review_events_item ON review_events(review_item_id, reviewed_at);
CREATE INDEX IF NOT EXISTS idx_review_events_user ON review_events(user_id, problem_id);

CREATE TABLE IF NOT EXISTS template_progress (
  template_id TEXT NOT NULL,                        -- 内置课程模板 id
  user_id     INTEGER NOT NULL REFERENCES users(id),
  status      TEXT NOT NULL DEFAULT 'todo',         -- todo / learning / mastered
  note        TEXT,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  mastered_at TEXT,
  -- 用户自己写入的模板内容（内置条目只给大纲，内容由用户填写）
  code        TEXT,
  idea        TEXT,
  complexity  TEXT,
  url         TEXT,
  PRIMARY KEY (user_id, template_id)
);

CREATE TABLE IF NOT EXISTS custom_templates (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  category_key TEXT NOT NULL,                     -- 归入的课程分类 key
  name         TEXT NOT NULL,
  difficulty   INTEGER NOT NULL DEFAULT 3,        -- 1-5
  tags         TEXT NOT NULL DEFAULT '[]',        -- JSON 数组字符串
  code         TEXT NOT NULL DEFAULT '',
  idea         TEXT,
  complexity   TEXT,
  url          TEXT,                              -- 可选：模板出处 / 讲解链接
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT
);

-- 用户对模板例题的完整个人版本（内置例题可删改，自建模板可追加）；模板 id 为内置 id 或 c-<id>
CREATE TABLE IF NOT EXISTS template_example_overrides (
  user_id     INTEGER NOT NULL REFERENCES users(id),
  template_id TEXT NOT NULL,
  examples    TEXT NOT NULL DEFAULT '[]',
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, template_id)
);

-- 用户自建模板分类（模板库左侧标签）；key 由服务端生成，name 在同一用户内唯一。
CREATE TABLE IF NOT EXISTS template_categories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  key         TEXT NOT NULL,
  name        TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, key),
  UNIQUE (user_id, name)
);

-- 用户删除（隐藏）的内置模板分类：内置课程由代码下发，不能真的从大纲里删掉，
-- 所以「删除」= 按用户记一条隐藏记录，模板库不再下发该分类；可恢复（用户反馈：系统分类也要能删）。
CREATE TABLE IF NOT EXISTS template_hidden_categories (
  user_id      INTEGER NOT NULL REFERENCES users(id),
  category_key TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, category_key)
);


-- 题单整理（issue #4）：导入平台题单并按知识点分类
CREATE TABLE IF NOT EXISTS problem_lists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  title      TEXT NOT NULL,
  source_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  ai_suggestion  TEXT,
  ai_suggestion_at TEXT,
  ai_suggestion_order TEXT,                        -- AI 建议的练习顺序：problem_list_items.id 的 JSON 数组（null = 未生成/不可用）
  -- 题单卡片的自定义排序（0 起，越小越靠前）：GET /api/lists 按它升序返回，POST /api/lists/reorder 全量重写
  position   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS problem_list_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id     INTEGER NOT NULL REFERENCES problem_lists(id) ON DELETE CASCADE,
  platform    TEXT NOT NULL,
  problem_key TEXT NOT NULL,
  title       TEXT,
  url         TEXT,
  category    TEXT NOT NULL DEFAULT '未分类',
  position    INTEGER NOT NULL DEFAULT 0,
  UNIQUE (list_id, platform, problem_key)
);
CREATE INDEX IF NOT EXISTS idx_problem_list_items_list ON problem_list_items(list_id, category, position);


-- 赛后复盘·平台参赛记录（contests/participationSources.ts 增量拉取入库；
-- 账号换绑后旧账号的记录保留，复盘列表合并展示各账号的参赛历史）
CREATE TABLE IF NOT EXISTS participated_contests (
  user_id     INTEGER NOT NULL,
  platform    TEXT NOT NULL,
  account     TEXT NOT NULL,
  contest_id  TEXT NOT NULL,
  name        TEXT,
  url         TEXT,
  start_ms    INTEGER,
  end_ms      INTEGER,
  -- 1=来自官方赛程；0=旧版可能由 Rating 结算时间推算，不可据此判定赛时提交。
  official_window INTEGER NOT NULL DEFAULT 0,
  contest_rank INTEGER,
  rating      INTEGER,
  rating_change INTEGER,
  problem_count INTEGER,
  accepted_count INTEGER,
  problem_ids  TEXT,
  -- 题目集拉取状态（三态）：NULL/'unknown'=未拉取；'ok'=已拉取有题；'empty'=已拉取确认无题；
  -- 'unavailable'=拉取失败（暂不持久化，靠退避时间戳控制重试）。区分「空」与「未拉取」
  -- 避免空题目集场次被每条消息无限重复拉取（parseProblems 把空数组也视作未拉取）。
  problem_set_state TEXT,
  fetched_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, platform, account, contest_id)
);
CREATE INDEX IF NOT EXISTS idx_participated_platform ON participated_contests(user_id, platform);

-- 赛时分析用户标签：只作用于一场比赛中的一道平台题目，不写回题库全局标签。
CREATE TABLE IF NOT EXISTS contest_analysis_tags (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contest_key TEXT NOT NULL,
  platform    TEXT NOT NULL REFERENCES platforms(id),
  problem_key TEXT NOT NULL,
  tag         TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, contest_key, platform, problem_key, tag)
);
CREATE INDEX IF NOT EXISTS idx_contest_analysis_tags_contest
  ON contest_analysis_tags(user_id, contest_key);

-- 参赛记录拉取状态（增量游标）：
-- backlog_done=已完整翻到列表末尾（此后才允许「整页无新内容即提前终止」）；
-- oldest_ms=已覆盖到的最旧比赛时间；truncated=上次触及单次上限仍有更早历史
CREATE TABLE IF NOT EXISTS participation_sync (
  user_id     INTEGER NOT NULL,
  platform    TEXT NOT NULL,
  account     TEXT NOT NULL,
  last_sync_at TEXT,
  backlog_done INTEGER NOT NULL DEFAULT 0,
  oldest_ms   INTEGER,
  truncated   INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  PRIMARY KEY (user_id, platform, account)
);

-- 赛事日历聚合缓存（单行；contests/calendarCache.ts 读写）：
-- 日历的进程内缓存重启后清空，而「我参加的」列表要靠日历给本地推导的比赛
-- 补赛名/时间窗 —— 不落库的话每次重开软件首屏都要等 5 个平台源的网络请求。
-- 日历是公开慢变数据，落库后重启即恢复：新鲜直用，过期先回旧值再后台刷新。
CREATE TABLE IF NOT EXISTS calendar_cache (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  fetched_at TEXT NOT NULL,
  contests   TEXT NOT NULL
);

-- CF 题目集官方标签缓存（单行；contests/cfProblemset.ts 读写）：
-- problemset.problems 一次返回全量题目的官方 tags/rating/solvedCount，
-- 复盘「未提交的题」据此补官方知识点（standings 只有题号/题名/难度）。
-- 落库后复盘零请求；新题未入缓存时查缺强刷（1h 退避）。
CREATE TABLE IF NOT EXISTS cf_problemset_cache (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  fetched_at TEXT NOT NULL,
  payload    TEXT NOT NULL
);

-- 官方比赛题单独立于账号成绩保存，虚拟赛/训练赛同样能复用总题数与未提交题。
CREATE TABLE IF NOT EXISTS contest_problem_sets (
  platform   TEXT NOT NULL,
  contest_id TEXT NOT NULL,
  refs       TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (platform, contest_id)
);

-- 题面缓存（单题一行；contests/problemStatements.ts 读写）：
-- 复盘时 AI 需要题面锚定题意，避免凭题名猜错。题面是公开 SSR 静态页面，
-- 抓取一次落库后全对话复用（题面几乎不变，缓存永久有效，仅 404/改版时失效重取）。
-- 只对「未通过 + 未提交」的题注入（已 1A 的简单题按需追问时再抓），受预算约束（每场 ≤20K 字符）。
CREATE TABLE IF NOT EXISTS problem_statements (
  platform    TEXT NOT NULL,
  problem_key TEXT NOT NULL,
  text        TEXT NOT NULL,      -- 抽取后的题面正文（含题意/输入输出格式/关键样例）
  source_url  TEXT,
  fetched_at  TEXT NOT NULL,
  PRIMARY KEY (platform, problem_key)
);

-- 提交源码缓存（单次提交一行；routes/submissions.ts 首次「查看代码」时拉取，之后直接读库）。
-- 存在的理由（issue #69）：复盘时想对比同一道题的赛时 WA 与赛后 AC 源码，逐次去 OJ 翻提交页
-- 既慢又给平台添流量。源码对某次提交是**不变**的（不像 verdict 会被重判），所以缓存永久有效；
-- 只缓存成功取到的源码（失败不留行，下次可重试），并把抓取时刻留给「拉取速度限制」判断。
-- 与 submissions 的关联用 (platform, account, external_id) 而不是 submissions.id：
-- 与同步去重同键，重同步生成的新行也能命中同一份缓存。
CREATE TABLE IF NOT EXISTS submission_sources (
  platform    TEXT NOT NULL,
  account     TEXT NOT NULL DEFAULT '',
  external_id TEXT NOT NULL,
  source      TEXT NOT NULL,
  language    TEXT,
  source_url  TEXT,
  fetched_at  TEXT NOT NULL,
  PRIMARY KEY (platform, account, external_id)
);

-- 题目 / 比赛 的独立笔记（issue #71）：
-- 「复习笔记」挂在 review_items 上，意味着移出复习队列笔记就跟着没了；而用户想记的是
-- 「这道题 / 这场比赛」本身（没 AC 的题、暂不复习的题、整场比赛的选题换题决策都值得记）。
-- 因此这里按**题目身份**（problems/identity.ts 的口径，镜像归一到同一道题）与
-- **比赛 key**（participated_contests 拼出的 platform:contestId，与赛事中心一致）各建一张表，
-- 与复习队列彻底解耦：移出队列不影响笔记，加入队列也不抢占。
CREATE TABLE IF NOT EXISTS problem_notes (
  user_id     INTEGER NOT NULL REFERENCES users(id),
  identity    TEXT NOT NULL,                   -- 题目身份（如 codeforces:1919c / luogu:p1001）
  text        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, identity)
);

CREATE TABLE IF NOT EXISTS contest_notes (
  user_id     INTEGER NOT NULL REFERENCES users(id),
  contest_key TEXT NOT NULL,                   -- 形如 codeforces:1877（与赛事中心的 contest.key 一致）
  text        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, contest_key)
);

-- 题目学习状态：题目笔记仍统一保存在 problem_notes；此表只保存收藏、目标队列和笔记修订号。
-- identity 使用 problems.identity 的归一规则，使原题、洛谷镜像和 AtCoder 镜像共用同一状态。
CREATE TABLE IF NOT EXISTS problem_study (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity      TEXT NOT NULL,
  note_revision INTEGER NOT NULL DEFAULT 0,
  favorite      INTEGER NOT NULL DEFAULT 0,
  queued_at     TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (user_id, identity)
);

-- 关注的比赛（赛事中心 ★ 关注；contests/follows.ts 读写）：
-- 赛前提醒只对这里面的场次触发，不再对所有邻近比赛弹窗。
-- 关注时把赛事快照（名称/平台/开赛时间/时长/链接）一起落库：提醒器只需读这张表，
-- 不必每分钟拉全量赛事日历；赛程在日历源里被改期时，日历刷新后同步更新快照。
-- contest_key 用赛事中心的 ContestInfo.id（如 cf-2259 / at-abc380 / dmy-<docId>），跨平台唯一。
CREATE TABLE IF NOT EXISTS contest_follows (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contest_key   TEXT NOT NULL,
  platform      TEXT NOT NULL,
  name          TEXT NOT NULL,
  start_time_ms INTEGER,
  duration_min  INTEGER NOT NULL DEFAULT 0,
  url           TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, contest_key)
);
CREATE INDEX IF NOT EXISTS idx_contest_follows_start ON contest_follows(user_id, start_time_ms);
