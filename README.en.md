# ICPC Workbench · ICPC Contest Prep Workbench

[中文](./README.md) | **English**

A **local web app** that analyzes your competitive programming weaknesses from submission history (Codeforces / AtCoder / Luogu / Nowcoder / Daimayuan / LeetCode / Jisuanke), generates personalized training plans via AI, and provides calendar-based check-ins.

Review scheduling: an optional **FSRS** scheduler is now available (Settings → "Review scheduling"), computing intervals from memory stability and target retention; the fixed ladder remains the default. See the [release note](./docs/updates/2026-12-06-review-fsrs.md).

## Features

- **Multi-Platform Submission Import**: Codeforces / AtCoder auto-sync (official/community public API, incremental dedup); Luogu / Daimayuan / LeetCode / Jisuanke auto-sync after configuring cookies; all platforms support manual import (JSON / CSV / form)
- **Sync Observability**: every platform sync (success or failure) is recorded into task history—pull counts, dedup counts, rate-limit waits, duration, and explainable failure taxonomy (invalid credentials / rate limiting / page structure changes / manual import required); `GET /api/sync/diagnostics` exports a plain-text diagnostic report (no secrets); `POST /api/sync/:platform` accepts a `days` param to sync only the recent N days; pull speed is user-adjustable with safe per-host floors (risk-control protection), oversized submission sets auto-batch with duplicate-free resume on the next sync; the dashboard keeps a permanent sync status card (per-platform progress while running, last-sync results drawer when idle)
- **Data Protection**: automatic SQLite recovery points (`VACUUM INTO` consistent snapshots, tiered retention by type) on first launch of each day, before app upgrades, before bulk imports, and before account resets; manual backup, one-click restore (applies on restart) and per-point download for off-host storage under "Settings → Backup & Recovery Points"; restoring is "register, then restart" — the list marks the currently pending point and asks for confirmation before switching to another one (no silent overwrite); manual JSON/CSV imports show a change preview (added / skipped / invalid rows) for confirmation before writing
- **Multi-Account Binding**: bind multiple accounts on the same platform (e.g., a main account plus a practice alt) and delete accounts you no longer use; unneeded backups / recovery points can also be deleted manually to free disk space
- **WebDAV data sync** is available under Settings → Data Management. Enter a directory URL and credentials to test the connection, sync on demand, or schedule automatic checks. Devices using the same directory transfer only the data blocks they need. When the initial datasets differ or both sides have changed, choose which version to keep. The app creates a local recovery point before applying remote data. Sync includes submissions, training plans, check-ins, reviews, problem lists, templates, notes with uploaded images, and knowledge annotations. Credentials, application keys, and device settings stay local. The server must support strong ETags and conditional writes.
- **Account Scope for Statistics**: once a platform has more than one bound account, the Dashboard and Mastery pages grow a "All accounts / this account" picker (hidden for single-account users). Picking an account scopes AC rate, difficulty and tag distributions, the weakness profile, the 12-week trend, the activity heatmap and the mastery map to that account's submissions — and the **weakness baseline (relative to your own average AC rate) narrows with it**, otherwise a knowledge point the main account keeps failing gets diluted into "mastered" by the alt account's water problems. The choice is stored locally and survives navigation and restarts. Ability estimation deliberately stays across all accounts: it estimates *your* level and carries a slow calibration trajectory that would corrupt itself if it followed the scope.
- **Local Security Boundary**: the server binds to 127.0.0.1 by default, never exposed to the LAN (the Docker image sets `HOST=0.0.0.0` for port mapping; external deployments should add their own reverse proxy + authentication — see Docker Deployment); settings endpoints only return "configured or not", never raw API keys / search keys / cookies; AI web fetching has built-in SSRF protection—blocks localhost / private / link-local targets (with DNS resolution and per-hop redirect checks), and redirects never leak platform cookies
- **Built-in Problem Bank**: Ships with ~13,000 offline problems (full Codeforces + Luogu popularizer/advanced- and above, with difficulty and algorithm tags); auto-loaded on first launch for immediate use in training plans and problem lists; expandable per-platform via "Problem Management → Fetch Problem Bank" (CF in seconds, Luogu/Nowcoder/Jisuanke paginated)
- **Difficulty System**: each problem can carry a dual scale—native platform difficulty plus a unified CF-rating scale—shown side by side in the bank, with tabs rendered per platform capability; "One-click Backfill" batch-fills difficulties and tags from the platforms—gap-ordered, platforms run cheapest-first, **interruptible anytime** (persisted rows survive; safe to re-run), and it also repairs outdated difficulty values left by old mappings; problems the upstream confirms as "no difficulty available" get a 30-day negative cache, and the list distinguishes "No official difficulty" from "Unknown"—values are never fabricated (CF gym / officially unrated problems are honestly labeled with their source limits); difficulties that can't be looked up support **manual entry** as a fallback
- **Self-built Knowledge Pipeline**: At import time, L1 rules (title patterns + source-tag mapping) produce structured knowledge annotations (knowledge point, confidence, method, evidence, pipeline version); stats and recommendations prefer annotations, falling back to source tags for uncovered problems; manual corrections always take precedence
- **Problem Management**: duplicate problems are auto-deduped (platform + title + normalized key, merged during tag cleanup); duplicate or obsolete problems can be deleted into a trash bin (tombstones matched by normalized key, so old submissions coming back from sync won't "resurrect" them; accidental deletes are restorable); the page-top overview strip shows bank statistics and can be collapsed
- **Weakness Analysis**: AC rate statistics by tag / difficulty range / platform, outputting a weakness profile relative to your own average; 12-week trend
- **Mastery Map**: Five-level mastery assessment per knowledge point (Not Started → Touched → Intro → Grasped → Proficient), linking submission data, weakness profile, and template curriculum; each knowledge point links directly to relevant practice problems (including unsolved ones from the bank, sorted by difficulty) and courses; English tags from CF etc. auto-merge with Chinese knowledge points (binary search ↔ 二分), keeping the same topic unified; Grasped/Proficient levels show ⭐/🏆 badges, promotion progress bars, and new-achievement 🎉 markers
- **Practice Heatmap**: GitHub-contribution-style yearly calendar on the dashboard; cell shading = the day's deduplicated AC count (repeated ACs on one problem count once), with level thresholds computed from quartiles of active days—concentrated distributions like "1–3 problems a day" still spread across shades; GitHub-palette greens auto-adapt to dark/light theme, and cell size scales to fill the card width; switch between last 3 / 6 / 12 months, hover for the day's "N AC / M submissions"; shares the same local-day boundary as check-ins and the calendar (late-night solves count for that day, no day-shift), auto-refreshes after sync
- **Draggable Dashboard Modules**: the six dashboard cards (heatmap / platforms / difficulty / weakness / 12-week trend / history) reorder by dragging their title bar—live swap on hover, persisted to localStorage (kept across refresh and restart); drags start only from the title bar, so chart tooltips, the history table, and the heatmap range switch stay interactive; same hand-rolled mouse-event approach as the platform cards—zero drag libraries, works in the WebView2 desktop shell too
- **Practice Data Summary**: One-click generation of a complete personal profile (totals/platform/difficulty/knowledge/weakness/mastery/trends/recent ACs/stuck problems/review bank/course progress/check-ins), downloadable as `.md` for archival and review
- **Estimated Ability**: weighted solve-evidence rating (difficulty, AC evidence volume, new-problem completion), additionally anchored on the rated contest records synced into the Contest Center — every platform (and every account on it) gets its own recency-weighted mean converted to the common scale, and the **highest** one anchors the value (capped at 45% weight), while non-winning platforms only nudge it by their recent rating deltas; slow recalibration damps single-day swings and newly synced contests count as fresh evidence; after AI assessment you can one-click override the value (today's training tiers re-adjust accordingly) and restore the computed value anytime
- **Today's Training**: Smart problem selection based on weaknesses + planned tasks—one actionable daily goal; each problem supports one-click sync of the platform's latest submissions (instant AC status refresh after solving); a recommendation cooldown puts recently recommended/solved problems on hold so the daily set genuinely rotates instead of repeating
- **AI Training Plans (Dual Channel)**:
  - Built-in generator: Configure an OpenAI-compatible API Key for one-click generation (DeepSeek / OpenAI / Zhipu / Ollama, etc.)
  - Export channel: Without a Key, download a data package + prompt `.md`, feed it to any AI, and paste/upload the returned JSON via Settings → "Import AI Plan" (auto-cleans fences and explanatory text)
  - Prompts include the complete practice data summary: the AI sees weak knowledge points, curriculum gaps, recent problems, stuck problems, review bank due items, and check-in cadence, then schedules redo/template-fill/review tasks accordingly
  - **Review-bank scheduling lands on real due dates**: the prompt lists every due review item with its **problem key, due date, interval stage and link** (30-day horizon by default, with a total count when truncated), so the AI schedules each problem onto the day it actually comes due as a `kind=review` task (copying the key and link verbatim so tasks stay clickable); **overdue items go on the plan's first day**, and items due outside the plan window are left out. The no-API-key template fallback schedules concrete review problems the same way (overdue first day, same-day title clashes get a problem-key suffix to avoid the unique constraint, capped at 60 items so a large review bank cannot overwhelm the calendar)
  - **Custom training requirements**: When generating a plan, you can write additional requirements (e.g., "focus on DP and graph theory," "no more than 3 problems per day," "skip weekends"), injected into the AI prompt and prioritized—balanced with data profile conflicts when possible
  - All tasks include clickable problem links: practice tasks jump to the problem page; review/contest tasks jump to CF submission records or problem set entries; auto-fallback to problem bank links when AI output is missing them
- **AI Assistant (Global)**: A standalone AI chat window in the left sidebar "AI Assistant"—answers algorithm questions, debugs pasted code (markdown code blocks + math formula rendering), interprets practice data and problem distribution statistics (auto-injects practice data summary + weakness profile + upcoming contest calendar); can link to a training plan for AI to directly modify it (plan-modify block → applied in-place after frontend confirmation; tasks with matching "date + title" retain check-in records); also supports generating entirely new training plans from scratch (plan-create block → confirmed and saved as a new plan; differs from plan-modify in that no existing plan linkage is needed); after AI assessment, you can one-click update the estimated ability level (ability-update block; today's training tiers re-adjust accordingly, with restore-to-computed option); during AI discussions, ideas can be distilled into templates and written to the template library (template-add block, saved after user confirmation); contest scheduling auto-aligns with real contest times in the next 14 days
  - **Web Search**: Configure a search engine (Tavily / Brave, both with free tiers) + API Key in "Settings → AI Config"; the AI will automatically search the web when needed (recent contests, latest docs, etc.), with source links appended to replies; leave blank to disable
  - **Tool Calling (function calling)**: The AI can fetch URL content (fetch-url) and parse PDF files (pdf-parse), enabling scenarios like "import the problems from this problem set link into Problem Lists"; requires a model that supports function calling (DeepSeek / GPT / Zhipu, etc.)
  - **Multi-Format Document Attachments**: In addition to images, messages can include PDF / Word / Excel / PPT / HTML / CSV / JSON / XML / EPub documents (PDF ≤10 MiB, others ≤20 MiB); the server extracts text locally and injects it into the conversation (no Files API dependency, compatible with all models); attachment content is cached per-session, so the AI can reference uploaded files in any subsequent turn (won't "forget")
  - **Post-Contest Review**: In the left "Conversation Context" panel, link a contest you participated in—the list combines local submission derivation with authoritative platform participation records: Codeforces/AtCoder official APIs (user.rating / history) fill in rated contests with rank and rating changes; Luogu fetches your joined contests (including team contests and replays, attributing T-prefixed contest-problem submissions by official time window); Nowcoder fetches the joined history (with rank/AC counts; in-contest submissions are already captured by the practice sync and attributed to each contest by its official window); local derivation as fallback (CF participation signals and ≥3-problem gym sittings, AtCoder calendar time windows, Jisuanke/QOJ contest-keyed problem IDs); Daimayuan/LeetCode unsupported. Participation records are **persisted to the DB and fetched incrementally**: first run does a full pass (30-page-per-run cap, truncated runs resume next time), afterwards they expire every 30 minutes and the background silently fetches only what's new (usually 1 page) while the tab opens instantly from the DB; Nowcoder ratings still being computed (or unrated) no longer show the platform's placeholder value. Selecting a contest prefills a review request; sending then injects the contest link, every submission (timeline relative to contest start, in-contest/upsolving labels, difficulty and tags), the list of **problems never submitted during the contest** (problem sets from the Nowcoder problem-list / CF contest.standings / AtCoder `/contests/{slug}/tasks` endpoints, fetched on demand at review time and persistently cached), and the **problem statements themselves**: statements for *every* problem of the contest — including problems you solved and problems you never opened — are fetched in the background per contest and cached permanently, then injected into the system prompt to anchor the analysis (AtCoder, together with its authoritative problem titles, which also repairs titles garbled by community data; and Luogu, anonymously via its C3VK anti-bot challenge). Problems whose statements could not be retrieved are **listed by name with an explicit instruction forbidding the AI from guessing the statement from the title** (AtCoder / Luogu / Nowcoder contest problem pages are readable — a few Nowcoder pages require login; Codeforces HTML pages are blocked by Cloudflare and Jisuanke/QOJ have no public source — paste those statements into the chat instead). Structured AI review follows: overall performance → per-problem sticking points and unattempted-problem attribution → weakness-profile cross-check → upsolving advice
  - **Parallel Multi-Session**: Each session has independent generation status; switch from session A (replying) to session B and type/send normally—both sessions stream output in parallel without blocking; the send button turns red "Stop" during generation (partial output is retained and marked "Generation stopped")
  - Multi-session management: sidebar session list with create / switch / delete / pin / double-click-rename / drag-to-reorder; sessions are saved in browser localStorage
  - Switching modules and coming back won't lose sessions; if you switch away mid-generation, the reply appears automatically when you return
  - **Message Copy / Re-edit**: Assistant messages can be copied in full; user messages support "re-edit" to resend (failed turns are auto-excluded from model context)
  - **Enhanced Math Formula Rendering**: Bare math expressions in AI output (subscripts/superscripts/LaTeX commands without `$` delimiters) are auto-detected and wrapped for rendering; `\(...\)` / `\[...\]` delimiters are normalized to `$` / `$$`; Unicode math symbols (≤ ≥ ≠ ⊕ ⊗ ℓ, etc.) are auto-converted to LaTeX commands; parse failures fall back to plain text rather than jarring red errors
  - **Configurable Output Limits**: "Settings → AI Config" lets you adjust max output tokens (default 384K, increase for long-output scenarios) and model context length (default 1000K, auto-trims oldest messages with a notice when exceeded); replies truncated due to the limit show a notice at the end
  - Image attachments: messages can include problem statements / judge screenshots (JPEG/PNG/GIF/WebP, ≤64 MiB), uploaded via OpenAI-compatible Files API and referenced as file content blocks
- **Problem Lists**: Paste platform problem set entries (Luogu / Codeforces / AtCoder / Daimayuan / Nowcoder / LeetCode / Jisuanke problem IDs or links, one per line) for auto-recognition and list creation; classify by knowledge point (synced problem bank tag rules + AI classification + manual adjustment); look up difficulty and AC status from the bank; CF/AtCoder mirrored problems in Luogu lists auto-fallback to native platform for tags; rule-based classification only updates problems with bank tags—those without tags retain their existing category (won't be wiped to "Other"); existing lists accept **appended problems**; AI reads list content and gives practice suggestions based on your weakness profile
- **Review Bank**: Problem re-evaluation with forgetting-curve scheduling. The interval ladder is 1/3/7/14/30/60/**120/240** days — a correct recall moves one step up, "easy" jumps two, and a lapse now **steps back only two stages** instead of slamming a 60-day item back to "tomorrow" (which only taught users to stop reporting lapses honestly). Climbing to 240 days is what makes the queue **converge**: capped at 60 days, a long-solved problem came back every 60 days forever and the workload only grew. Within a stage the interval is then multiplied by a **retention factor** (0.5–1.6): how many times this item has lapsed before, whether its knowledge concept reads as "touched" or "proficient" on the mastery map, and whether the problem was originally solved only after reading an editorial — all pull the next review closer or push it further, so two items at the same stage no longer land on the same day. The factor only rewrites the day count, never the stage, so "stage N" stays explainable in the UI. Every feedback answer appends a **review event** (`review_events`: stage before/after, the due date it was reviewed against, the actual interval, the factor applied), which is what makes "how many times have I slipped on this one, and why was it scheduled so far out" answerable — and what any future true adaptive scheduler will need as training data. Newly added items are **staggered over the next 4 days** by problem id, so bulk-adding dozens from a list or submission history no longer dumps them all on one day, and the success toast reads out the date it will come due. Due counts also surface in Today's training and the widget.
  - **Due problems flow straight into Today's Training and the Calendar**: both now list the **concrete problems** (key, difficulty, due/overdue state, interval stage) instead of only showing an "N due" count — click through to solve, and give hard/ok/easy feedback in place to advance the schedule. The three tiers deliberately exclude review-queue problems, so due reviews are shown in their own section and never get confused with "the new problems to practise today"
  - **Reviews never count as check-ins**: a calendar cell shows a "复习 N" (review N) badge when reviews come due (turning red when overdue), and the day panel lists reviews below the plan tasks. A review item is not a plan task, so it **does not feed check-in progress or the streak** — otherwise reviews would pollute "how much did I get done today"; the cell's `done/total` still counts plan tasks only
- **Optional FSRS scheduling (issue #76)**: Settings → "Review scheduling" lets you pick either the **fixed ladder** or **FSRS**. FSRS ignores "stage N" entirely and tracks two numbers — memory stability S (the interval at which recall decays to 90%) and difficulty D (1-10). Each feedback answer updates those two from the rating, and the next interval is solved from your target retention (at 0.90 it is roughly S; at 0.95 the workload visibly grows). Two items at the same stage therefore stop landing on the same day: a well-rehearsed problem stretches itself out and a repeatedly-lapsed one comes back early. The three buttons map to FSRS Again/Good/Easy (**hard = recorded as a lapse**, matching the existing lapse semantics; FSRS Hard — "barely recalled" as a *pass* — is deliberately left unused), and hovering a button on the Review Bank page shows how many days each choice would schedule. **Switching never rewrites existing due dates** — it only affects later feedback, otherwise flipping the switch would shake the whole calendar; the first feedback under FSRS seeds the memory state from that rating, and earlier review events still count as lapses. Every feedback writes scheduler / stability / retrievability to the review_events table, so "why did this land 37 days out" stays answerable. The algorithm is inlined (shared/src/fsrs.ts, weights bit-for-bit equal to ts-fsrs v5 FSRS-6 defaults) and shared by client and server, so no extra build dependency is required
- **Template Library**: 200 built-in algorithm template lessons (11 major categories, ordered along the learning dependency chain from "Introductory Basics" to "STL & Misc"; each lesson covers exactly one classic algorithm or classic problem, and the lesson title is the thing you would search for — "Merge Sort", "Quick Sort", "Closest Pair of Points", "Interval Scheduling", "Sliding Window: longest subarray with sum ≤ k" — while OJ problem titles only appear as examples; no generic cross-algorithm idea like "divide and conquer / doubling / greedy" as a lesson; difficulty shown as five contest tiers — Entry / Bronze / Silver / Gold / Championship), with study status/notes/progress tracking; create custom categories for your own organization (custom tags are deletable), and export the whole library to Markdown / PDF for archival or sharing (grouped by course category — your own templates sit inside the category they belong to instead of forming a separate section); templates distilled from AI discussions can be written to a tag of your choice; custom templates support Tab-indent code editors (Tab indent, Shift+Tab outdent, Enter auto-indent, undo stack preserved); idea notes get a full Markdown editor (formatting toolbar, image paste, live preview) with complete rendering (GFM tables/strikethrough/code blocks + math formulas, inline `$...$` and block `$$...$$`, Obsidian-compatible syntax); entries inside a category are written-first by default (templates you have already filled in — including your own — are pinned to the top, the rest follow in course order after a divider, and you can switch back to course order at any time; the choice is persisted locally); header toggles indent width (2/4 spaces, locally persisted)
- **Solving History**: query "which problems have I attempted on which platform" right from the dashboard—grouped by problem (submission/AC counts) or per-submission views, with platform filter and all-AC / not-AC filter, linking to the original problems
- **Contest Center**: Aggregates contests from Codeforces / AtCoder / Luogu / Nowcoder / Jisuanke (upcoming / running / finished, auto-degrades on single-source failure); pre-contest selection, post-contest upsolving; a "My Contests" tab aggregates your participation records across platforms (local submission derivation + CF/AtCoder/Luogu/Nowcoder participation history, with rank and rating changes) with one-click jump to the AI assistant for a review of that contest. Participation is now fetched **per account**: every bound account on a platform has its own incremental cursor and its own status, so one account failing (an expired cookie on the alt) no longer masks the data another account just pulled. When several accounts entered the same contest, the list still shows one card — the score comes from the account with more local submissions and the card is labelled "multiple accounts", while the AI review timeline annotates each submission with its account (so the alt's warm-up attempts are not read as the main account's in-contest performance)
- **Calendar Check-ins**: Monthly calendar with daily training tasks, problem links, per-task check-ins; check-in data syncs with the Plans page; consecutive check-in streak tracking. The day's **due reviews** are merged into the view too (a "复习 N" cell badge and a separate review section in the day panel, with clickable problems and in-place feedback), but reviews **never count toward check-ins or the streak** — a cell's completion still reflects plan tasks only
- **Check-in Reminders**: Configure a daily reminder time in Settings; while the app is open, if there are unchecked tasks for the day at the reminder time, a browser system notification + in-page notification appears—click to jump to the calendar; pre-contest reminders configurable N minutes before start (once per contest, click to jump to Contest Center)
- **Software Update**: Dual-channel detection (stable release + GitHub latest commit build) + in-app one-click self-update (update driver is on a global Provider; switching modules after initiating an update won't interrupt download/replacement; refreshing the page auto-resumes update progress)
- **Web Widget**: `http://localhost:3001/widget` is a zero-dependency single page (served directly by Express) for a always-on mini-window showing today's tasks, streak badge, with direct check-in/problem-jump
- **MCP Interface (Generic, External Agent Access)**: A built-in MCP server (`http://127.0.0.1:3001/mcp`, stateless Streamable HTTP) lets **any** MCP-capable client — desktop LLM apps, IDE / editor plugins, command-line agents, or your own scripts — operate the workbench directly: query stats profiles, search problems, read and write problem and contest notes, manage training plans and problem lists, check in, fetch submission source code, trigger syncs, export summaries. 45 tools mapped onto the REST API (endpoint, transport, client setup and troubleshooting are covered in the "MCP Interface" section)

## Tech Stack

```
icpc-workbench/
├── server/          # Node.js + Express + node:sqlite (built-in SQLite, zero native deps)
│   ├── adapters/    # Platform adapters (CF/AtCoder auto; Luogu/Nowcoder/Daimayuan/LeetCode/Jisuanke limited) + incremental sync
│   ├── analysis/    # Aggregate stats / weakness profile / weekly trends
│   ├── ai/          # OpenAI-compatible provider + plan-prompt.md / assistant-prompt.md templates + function calling tools (fetch-url / pdf-parse / web search) + document converters (Word/Excel/PPT/HTML/CSV/JSON/XML/EPub → Markdown)
│   ├── contests/    # Five-platform contest aggregation (CF/AtCoder/Luogu/Nowcoder/Jisuanke, auto-degrade on source failure)
│   ├── plans/       # Plan generation (AI-first, fallback to template on failure/no config) + persistence
│   ├── import/      # Manual import (JSON/CSV/form) + transactional persistence
│   ├── knowledge/   # Self-built knowledge pipeline (L1 title rules + source-tag mapping + JSONL source of truth / SQLite index)
│   ├── updater.ts   # One-click self-update (download/SHA256 verify/in-place replace)
│   └── routes/      # REST API (stats/problems/plans/ai/lists/reviews/today/templates/contests/checkins/settings/export/sync/import/update/knowledge/backups)
├── client/          # React + Vite + Ant Design (dashboard/today/AI assistant/templates/problem lists/plans/reviews/problem management/mastery map/calendar/contests/settings)
├── desktop/         # Tauri desktop shell (app: main native window + Node service sidecar)
└── shared/          # Cross-platform shared types and platform metadata
```

## Quick Start

Requirements: Node.js ≥ 22.16 (uses built-in `node:sqlite`; the knowledge pipeline relies on `DatabaseSync.isTransaction`, available since 22.16), npm.

```bash
npm install     # Install all workspace dependencies
npm run dev     # Start both server (:3001) and client (:5173)
```

Open http://localhost:5173 to use. Data is stored in `server/data/icpc.db` (auto-created on first launch).

Common scripts:

```bash
npm run dev          # Dev mode (both server + client)
npm run build        # Build frontend (dist/)
npm run typecheck    # Type check (server + client)
npm test             # Server unit tests (node:test)
npm run dev:server   # Backend only
npm run dev:client   # Frontend only
```

## Desktop App (Native Window, No Browser Required)

```bash
node server/scripts/build-desktop.mjs   # Desktop app (shell + core + NSIS installer)
```

Requires a local Rust toolchain (`cargo`); first build downloads Tauri/NSIS components. Artifacts in `server/release/`:

- `icpc-workbench_<version>_x64-setup.exe`: NSIS installer (Chinese wizard, no admin required, auto-creates Start Menu/desktop shortcuts; backs up practice data to `%APPDATA%\icpc-workbench` before uninstall)
- `icpc-workbench.exe` + `icpc-core.exe`: Portable edition (two exes in the same folder, extract and run—no installation)
- Optional code signing: set env var `CODESIGN_PFX_PASSWORD` and place the pfx certificate in `server/certs/`; the build auto-signs all three exes

The shell auto-launches the core and probes for an available port (3001–3020); the window loads the app page directly; if the core crashes, it auto-restarts and recovers; closing the window exits everything (services cleaned up). External links (problem links, download pages, etc.) open in the system default browser.

End-user experience for non-technical users:

- Its own native window, no browser dependency; first-launch initialization takes a few seconds
- Data is stored next to the exe in `data/icpc.db`; the exe and data folder can be moved together
- Upgrades: in-app "one-click update" handles everything; or download the new installer and overwrite; or replace the old files with the two portable exes—data is untouched

### macOS (Apple Silicon, available in nightly)

```bash
node server/scripts/build-desktop-mac.mjs   # Run on macOS only
```

The CI nightly pre-release publishes a `.dmg` alongside the Windows set (Apple Silicon M-series; Node SEA core is architecture-specific, no Intel Mac build for now):

- `icpc-workbench_<version>_aarch64.dmg`: drag to "Applications" to install
- **The build ad-hoc signs and verifies the bundle** (`codesign --force --deep --sign -` plus `codesign --verify --deep --strict`): Apple Silicon requires a valid signature on every executable in the bundle, and an unsigned or invalidated bundle shows up as "is damaged and can't be opened" (issue #14). A failed verification fails CI instead of publishing a broken package. Hardened runtime is deliberately off (without allow-jit the Node core's JIT cannot start)
- Still not notarized (no paid Apple Developer certificate), so the first launch may warn that the developer cannot be verified. Any of these clears it: right-click → "Open"; System Settings → "Privacy & Security" → "Open Anyway"; or `xattr -cr /Applications/icpc-workbench.app` in Terminal
- User data lives in `~/Library/Application Support/icpc-workbench/data`, **outside the app bundle** (writing inside the bundle invalidates the signature, and reinstalling would discard the data). Data written inside the bundle by older nightlies is migrated out automatically on first launch
- macOS does not support in-app one-click update (Windows only); to update, manually download from the Releases page and overwrite

## Docker Deployment (Web Server / NAS)

Run the workbench as a containerized service on a Linux server or NAS. Single container, single process: the API, the static frontend, and the widget page are all served on one port.

**Option A: build locally (a `Dockerfile` and `docker-compose.yml` ship with the repo)**

```bash
git clone <this-repo> && cd icpc-workbench
docker compose up -d      # build the image and start
```

**Option B: prebuilt image (published by CI, amd64 + arm64)**

```bash
docker run -d --name icpc-workbench \
  -p 127.0.0.1:3080:3001 \
  -v icpc-data:/app/server/data \
  ghcr.io/ZF3373/icpc-workbench:latest
```

Either way, open `http://127.0.0.1:3080` afterwards.

- **Data persistence**: the database (WAL), uploaded images, knowledge data, and daily backups all live under `/app/server/data` — the `icpc-data` volume in compose. Upgrading the image keeps the data (schema migrations are idempotent; the same volume works across versions)
- **Recovery points & disaster recovery**: Settings → "Backups & Recovery Points" lets you download each recovery point (the raw `.db` file) for off-host storage — by default they only live inside the `icpc-data` volume and are lost with a failed host disk. Restoring is "register, then restart": after clicking Restore, restart the container (compose already sets `restart: unless-stopped`; the "Restart container now" button exits the process and lets it come back). In Docker the UI shows the `docker restart icpc-workbench` hint directly, and picking a different recovery point before restarting asks for confirmation so the pending one is never silently overwritten
- **Configuration**: `PORT`/`TZ` have sensible defaults; `AI_API_KEY` and `SEARCH_API_KEY` can be injected as environment variables or configured in the Settings page (stored in the DB, persisted with the volume); optionally mount a custom `server/config.json`
- **Upgrades**: `docker compose pull && docker compose up -d` (or pull a new image and recreate the container). The in-app "Software Update" does not apply to containers — the container build reports version `dev` and never prompts for updates; upgrade by switching images
- **Health check**: the image ships with a `HEALTHCHECK` probing `/api/health`; `docker ps` shows a healthy status
- **Runtime shape**: the image contains no TS sources, no tsx, and no `node_modules` — the build stage bundles the server into a single `server/dist/sea.cjs` with esbuild, and the container runs `node dist/sea.cjs` directly. Logs rotate at `10 MB × 3` (compose ships a `logging` block so a long-running container cannot fill the host disk)
- **Graceful shutdown**: `docker stop` (SIGTERM) stops accepting connections, lets in-flight requests finish, then closes SQLite (WAL checkpoint) and exits with code 0; compose's `stop_grace_period: 10s` matches the app's 5-second shutdown budget
- **Security (read this)**: the app has no authentication at all, and `-p 127.0.0.1:3080:3001` binds the host loopback only. For LAN/public access, switch to `-p 3080:3001` and put your own reverse proxy with authentication and TLS in front — exposing it directly is equivalent to publishing your practice data and AI API key

## Browser-Mode Single-File EXE Packaging (Legacy, Retained)

```bash
node server/scripts/build-exe.mjs
```

Artifacts in `server/release/`: `icpc-workbench.exe` (~90MB, Node SEA single file) + `使用说明.txt` (usage instructions). Copy the entire folder to the user. End-user experience:

- Double-click exe → automatically opens the default browser to the app page (listens on 127.0.0.1 only, no firewall popup)
- Auto-increments port if occupied (default 3001 → 3002…); double-clicking again reuses the running instance and opens the page
- On startup failure, the window stays open showing the error—no flash-exit
- Database stored next to the exe in `data/icpc.db`; exe and data folder can be moved together

### Software Update (Dual Channel + One-Click Self-Update)

Version number and build commit are injected by the packaging script (shown in `/api/health` and the About page). The app auto-checks silently on launch (once per 24 hours); a dismissable banner appears at the top when a **stable** release is available (preview builds never nag — automated builds may be incomplete, so they are not pushed to all users); the About page "Check for updates" card supports manual checking, with stable/preview listed one per row — click "One-click update" to start downloading and replacing right away.

- **Stable channel**: GitHub Releases stable versions, compared by semantic version
- **Commit channel**: The pre-release tagged `nightly`—CI (`.github/workflows/nightly-desktop.yml`) auto-builds the Windows set and macOS (Apple Silicon) dmg on every push to master and publishes; the app compares the build commit with the nightly's commit, so new untagged commits are also detected
- **One-click self-update** (Windows desktop): downloads both exes to `data/update-staging` → SHA256 verification against the Release's `checksums.sha256` (aborts on mismatch) → in-place replacement (running exe renamed `.old`, new file copied in); `data` is unaffected; close and reopen the app to apply
- **Network fallback**: checking and downloading use native fetch first, falling back to PowerShell on Windows (system certificate store) on failure—works in enterprise network/security software TLS interception environments; silent degradation on network failure
- Browser mode or non-Windows environments auto-fallback to "go to download page" for manual updates

## Configuration

- `server/config.json` (optional, see `server/config.example.json`): port, database path, AI defaults
- Runtime AI config can be modified in the "Settings" page and persisted to the database; API Key can also be provided via the `AI_API_KEY` environment variable

## AI Configuration (Built-in Generator)

1. "Settings" → Enable AI generation, fill in Base URL / API Key / Model
2. Common setups:
   - DeepSeek: `https://api.deepseek.com/v1` + `deepseek-flash` (the legacy aliases `deepseek-chat` / `deepseek-reasoner` were retired on 2026-07-24)
   - OpenAI: `https://api.openai.com/v1` + `gpt-6.1-sol`
   - Ollama (local): `http://localhost:11434/v1` + a pulled model name
3. "Training Plans" → Generate a new plan (auto-falls back to template plan if AI fails or is unconfigured)

Advanced settings (all in "Settings → AI Config"):

- **Conversation timeout**: Max wait time for AI assistant responses; increase for slower models (default 120 seconds)
- **Max output tokens**: Token limit per response; increase for long-output scenarios like batch template compilation; truncated replies show a notice at the end
- **Model context length**: When conversation history exceeds this, the oldest messages are auto-trimmed with a notice, preventing API limit errors. Both fields are filled automatically from the built-in model table (numbers verified against vendor docs as of **2026-10** — current models are mostly 1M context), and real values returned by the gateway (`/models`) take precedence; use **重填档位 / Refill caps** to re-apply the current table to an older saved provider, or leave the fields empty to follow the global default
- **Web search**: Select a search engine (Tavily / Brave, both with free tiers) and enter an API Key to enable; the AI auto-calls search when needed with source links; requires a model that supports function calling

> The AI assistant uses a user-configured OpenAI-compatible interface; response speed and token costs depend on the chosen model and API. If a model is slow or frequently times out, switch to a faster model in "Settings → AI Config."

## No-AI-Key Usage (Export Channel)

1. "Settings" → Download the prompt `.md` (or `GET /api/export/plan-package` for the full data package)
2. Paste the content to any AI and have it output a JSON plan per the template
3. Import the returned JSON via "Problem Management → Manual Entry / Upload File" as a plan

## Platform Integration Status

| Platform | Auto-Sync | Method | Difficulty Scale (mapped to CF rating, 800–3500) | Notes |
|----------|-----------|--------|------|-------|
| Codeforces | ✅ | Official public API `user.status` | `rating` 800–3500 (the reference scale, used as-is; Gym/Unrated have no value) | No login required; paginated newest-first, stops early when an entire page of submission IDs is already known (incremental) |
| AtCoder | ✅ | Community API `kenkoooo.com` v3 | kenkoooo IRT `difficulty` (−10000…4383, a community model, not official) → piecewise-linear mapping over measured anchors | Supports incremental (from_second); problem resources cached on disk for 24h; official requirement: ≥1s between page requests; an "enrich tags from Luogu mirrors" switch in the Fetch-bank tab (off by default, limited coverage, match counts returned with the result) |
| Luogu | ✅ (Cookie required) | `record/list` unofficial API | `difficulty` **0–8, 9 tiers** (0 = not rated → unknown) → 800/1000/1500/1800/2200/2400/2600/3400 | Configure `_uid` / `__client_id` cookies in Settings to auto-sync; tags fetched via `x-lentille-request` header + `/_lfe/tags` dictionary |
| Nowcoder | ✅ | Public HTML `acm/contest/profile/{uid}/practice-coding` | "Difficulty score" **any integer in 200–4000** (same units as CF; clamped into 800–3500 and used directly; **not always a multiple of 100**—older problems measure 1049/623/726/972; ~20% of problems have none → unknown) | No login/cookie required (Nowcoder deprecated its JSON API); parses submission table, supports incremental and pagination; algorithm tags parsed from the bank page |
| Daimayuan | ✅ (Cookie required) | Hydro JSON API `/record?uidOrName=` (`Accept: application/json`) | Site's 1–10 tiers (admin-set, otherwise recomputed with Hydro's `round(10 − 13·s·acRate)`) → 800/900/1000/1200/1400/1600/1800/2000/2200/2400 | Configure `sid` session cookie in Settings to auto-sync (100 per page, incremental early termination); uses Hydro native JSON content negotiation to directly fetch rdocs array—no HTML template parsing, so Hydro frontend template changes won't break the adapter; status mapped to unified Verdict via Hydro STATUS enum; non-contest submissions only; problem bank page `/p/{id}` is public |
| LeetCode | ✅ (Cookie required) | leetcode.cn GraphQL `submissionList` | easy/medium/hard, 3 tiers → 1000/1500/2100 (interview-oriented, heuristic) | Configure cookies in Settings to auto-sync (40 per page, up to 250 pages); LeetCode China (leetcode.cn) only—international edition has a different API structure; problem bank is anonymously accessible and fetched with Chinese tags (`nameTranslated`) |
| Jisuanke | ✅ (Cookie required) | `/api/contests?hasParticipated=true` + per-contest `/api/contest/submissions`; plus practice (problem bank) submissions | `difficultyType` = level1…level8, 8 tiers (入门/普及−/普及/普及+/提高−/提高/提高+/省选/国赛) → same table as Luogu: 800/1000/1500/1800/2200/2400/2600/3400 | Paste the entire logged-in Cookie header in Settings to auto-sync (the site issues a guest `s` session even to logged-out visitors—confirm login first, then copy from a Network request header); no unified record page—submissions are fetched contest by contest from participated contests (up to 2 requests per contest, 30 contests per sync batch); contest index is used as the backfill cursor; **practice (free-practice / problem bank) submissions sync by default** (prescan `/api/problems` filtering with `status=passed` and `status=attempted`, then per-problem `/api/problem/submissions`), can be disabled in Settings, and is skipped in the "last N days only" window mode |
| QOJ | ✅ (Cookie required) | UOJ-family endpoints (behind Cloudflare challenge; requires full cookies and a browser UA) | **The platform itself has no difficulty field** (UOJ data model); difficulty is derived by the one-click backfill from **ICPC/CCPC public scoreboards** as gold/silver/bronze/iron (`icpc-tier`, see below) → approximate CF 1000/1500/2000/2600 | Submissions sync; **problem bank fetching is not supported** (the problem list sits behind the Cloudflare challenge); three mapping sources (the `xcpcrating` rating catalog, that dataset's problem-type keys — 1100 QOJ ids — and the **QOJ contest page**, whose problem labels are read over HTTP/1.1 with the stored credentials), boards matched by contest-name facets; unmatched problems stay unknown and **do not enter the training-plan candidate pool** |

> **Unified difficulty scale**: every platform's native difficulty above is mapped to the Codeforces rating scale (800–3500). There is exactly **one** mapping table, in `shared/src/difficulty.ts`; the native value is stored alongside it (`problems.native_difficulty` + `problems.difficulty_scale`), so a platform re-tiering only requires editing that single file. The mappings are **approximations (±100–200)** intended for training recommendations and weakness bucketing—not precise ratings.

> **Difficulty backfill is processed in ascending order of measured cost** (QOJ ≈18s → AtCoder ≈3s → Daimayuan ≈8s → CF ≈10s → LeetCode ≈53s → Jisuanke ≈276s → Luogu per-problem ≥4s each → Nowcoder whole-table up to 200 pages ≈400s). With the earlier alphabetical order QOJ came last: a click took over ten minutes to reach it, and **if you gave up or the service restarted (during development `tsx watch` restarts on every file change) the platforms later in the queue wrote nothing at all** — which showed up as "I ran the backfill and QOJ still has no difficulty". With cost-ascending order, an interrupted run still leaves you with qoj/atcoder/CF and most other platforms filled.
>
> **Request pacing has two layers**: (1) the global per-domain throttle (`net/hostThrottle.ts`: Luogu 4s, Nowcoder 2s, AtCoder 2.5s, CF 2s, LeetCode/Jisuanke/Daimayuan 1.5s) is the effective online cadence and can be slowed further via Settings → fetch speed (1×–5×, where 1× is already the safety floor); (2) each adapter's own page/per-problem sleep has also been raised to that **same safety floor** (it used to be 0.3s per Luogu problem / 0.5s per Nowcoder page). The two take the larger value, so nothing gets slower online — but **no path that bypasses the throttle (local scripts, unit tests, a future refactor that forgets to wire it) can hammer upstream at a risk-control-triggering rate**.

> Luogu uses a community-maintained unofficial API whose structure may change with platform updates. If sync fails, update your cookies and retry. Cookies are stored only in the local database—do not leak them.

## Known Limitations

- **Luogu's difficulty definition is officially temporary**: Luogu's own difficulty documentation marks it as a temporary definition, the tier system was already adjusted once in 2026-06 (a new cyan "提高" tier), and splitting the black tier (NOI / NOI+/CTS) is planned — the Luogu mapping here was measured at the time of writing and needs re-verification once the definition is final (table-driven code plus `difficulty_scale` keeps that cheap).
- **Nowcoder difficulty has two shapes, and a batch of real values used to be discarded by our own validator**: the site's difficulty column is **not guaranteed to be a multiple of 100** (older problems measure NC16640 = 1049, NC22014 = 623, NC22158 = 726, NC24739 = 972); the old validator demanded multiples of 100 and turned those real values into "unknown" (fixed 2026-09-27 with a range check plus column-structure validation, and that batch has been restored). Some problems still have a genuinely **empty difficulty cell** (mostly "pass-the-level / language" problems—30 of the 41 unknown-difficulty problems measured) → they show as "no official difficulty" and are recorded in the negative cache, so they are not re-queried for a month (see below).
- **QOJ difficulty comes from public scoreboards (three sources as of 2026-09-28; coverage now works end to end)**: QOJ has no difficulty field of its own (UOJ data model), so difficulty can only be derived from the **accepted-team ratio on ICPC/CCPC public scoreboards** (gold/silver/bronze/iron → CF 2600/2000/1500/1000). The chain is "problem id → contest + problem label → that problem's ratio on the board → tier", and its first link now has three sources: ① `xcpcrating`'s `problem-catalog.json` (a *rating* dataset; measured coverage: 987 QOJ ids); ② **the keys of that dataset's `problem-types/*.json`** (`contest-key:label`; measured 1100 ids) — the old implementation read only their `detailTags` and discarded the keys, so local problems `2513-14301/2/3` (2025 ICPC Asia East Continent Online Contest I, A/B/C) were judged "not in the catalog" although the mapping was right there (the symptom was exactly "tags but no difficulty"); ③ the **QOJ contest page** (`https://qoj.ac/contest/{contestId}`, and the contest id is part of the stored key, e.g. `2513-14301`), which yields the contest name plus the full label↔problem-id table for anything the two datasets miss (the same approach as OJ_Insight's `parse_category`). For the second link, source ① matches boards by contest key while source ③ matches by **contest-name facets** (year / series / stage / site / round; `analysis/xcpcFacets.ts`; a nationwide online round I scores 5+8+4+4 = 21, the threshold is ≥10 with a unique best, and the sibling rounds "I"/"II" are told apart by round). QOJ sits behind Cloudflare: contest pages are requested over HTTP/1.1 with the stored `cookie.qoj`/`ua.qoj` (the same credentials and the same per-host throttle bucket as submission sync) and degrade honestly to "unknown" when unavailable; contest pages are cached on disk per contest id for 7 days and at most 6 are read per run. The datasets are fetched through a jsDelivr CDN mirror (direct GitHub access is blackholed on some networks) with ghproxy as fallback; if unavailable the whole derivation degrades to "unknown" without blocking the backfill. Problems still unmatched stay unknown and **do not enter the training-plan candidate pool**.
- **Codeforces gym and officially unrated contests have no public difficulty** (measured 492 problems → 466 left after a backfill run): `problemset.problems` contains **no gym problems at all** (0 of 11,425 have contestId ≥ 100000), the gym standings API requires authentication, the problem HTML is behind a Cloudflare 403, and Luogu does not mirror gym problems (`CF100153A`) — so the 115 local gym problems genuinely have no source. The other 351 are **officially unrated** regular-contest problems (e.g. the Q# quantum problems of contest 1116) which the API does list but without a `rating` field → the backfill reports them honestly as "official difficulty missing" rather than inventing one.
- **A third-party fallback (clist.by, issue #57) covers problems whose platform supplies no difficulty**: for CF gym / officially unrated contests, AtCoder problems missing from kenkoooo, empty Nowcoder difficulty cells and Luogu "not rated", the backfill asks [clist.by](https://clist.by/api/v4/doc/)'s `/api/v4/problem/` **only after the primary source really produced no difficulty** — scoped with `resource__regex` to a supported platform (codeforces / atcoder / luogu / nowcoder / leetcode; platforms clist does not index are skipped) plus an exact problem-name match (`name=` is exact in practice). **Identity is established by the problem URL only**: a returned row is considered only when its URL, after normalization (http/https, `www.`, trailing slash and query ignored), equals the local row's URL — same-name collisions are the norm on clist (measured: 5 rows for `Spy Detected!`, 16 for `Treasure Hunt`), and trusting "unique rating among same-named rows" writes someone else's difficulty (measured: gym `100153E`, whose own clist record is unrated, would have received `2132` from contest `59E`); with no local URL, or no URL-matching row, the row stays unknown and **nothing is written**. **Measured quality (2026-10-29, 25 real queries)**: URL identity matched 15/15 (contest and gym URL shapes both line up with the local rows); among the 12 rated ones, clist runs **~113 points higher at the median**, |Δ| median 114 / p90 250 / max 408, and **about a quarter change difficulty bucket**; coverage is 5/5 for officially-unrated regular contests but **0/5 for gyms** (clist has no rating for those either). Treat it strictly as an **estimate for otherwise-unknown rows**, never as an official rating. The API **requires a key** (a free account is enough; enter it under "Settings → third-party difficulty fallback (clist.by)"): without credentials it answers 401 and its web pages sit behind Cloudflare, so no HTML scraping is done. Its quota is **10 requests/minute**, hence `clist.by` is registered in the global throttle table at 6s per request, a run makes at most `MAX_CLIST_LOOKUPS_PER_RUN` (40) lookups, and a 401/429 disables the fallback **for the rest of the run** (no point burning quota on requests that must fail); a miss still lands on the usual `missing` / negative-cache paths. Stored values carry `difficulty_scale = clist-rating` and `difficulty_source = clist` (lowest priority — official data overwrites it later) and render as "number · clist.by third-party"; results report `clistQueried` / `clistFilled` per platform, and the checkbox next to the backfill button turns the fallback off. Problem names are sent to a third party, so turn it off if that matters.
- **The mappings are approximations**: native difficulties are not strictly isomorphic to CF rating (AtCoder's kenkoooo difficulty is a community IRT model; LeetCode and Daimayuan are heuristics; QOJ's ICPC tier has only 4 buckets), with roughly ±100–200 error (±300–400 for QOJ tiers); they serve training recommendations and weakness bucketing, and may need re-measuring when a platform re-tiers or changes its definition.
- **AtCoder's "enrich tags from Luogu mirrors" has limited coverage**: the tags come from a third party (Luogu mirror attribution) and the option is off by default (the switch lives in the "Fetch bank" tab and appears when AtCoder is selected); in a measured sample of 250 rows, 139 matched a problem id and only 68 of those actually carried tags—so it is not a complete tag source.
- **Difficulty backfill batches per platform**: one click walks every platform, but the **per-problem cap of 400 Luogu problems** truncates it; the skipped count comes back in the response (`capped`) and clicking again continues. Whole-table platforms (CF / AtCoder / LeetCode / Jisuanke / **Nowcoder / Daimayuan**) use a cap of 20000 so historical rows converge in one run. Luogu rows that only lack the native text are skipped by default and counted as `deferred` (no upstream request); tick the **force re-check** checkbox in the Fetch-bank tab (`includeNativeOnly: true`, which also bypasses the negative cache) to force a per-problem re-query. Problems that genuinely have no upstream difficulty (empty Nowcoder cells, Luogu "not rated", CF gym) are no longer re-queried every run: they are counted in `cached` and covered by the negative cache below; problems the upstream explicitly refuses (401/403) are counted separately as `denied`.
- **Missing-difficulty negative cache** (`problems.gap_state` + `gap_checked_at`, 30-day TTL): dimensions the backfill asked about and the upstream explicitly could not provide (`difficulty` / `tags`) are recorded on the row, so within the TTL those rows **stop being backfill targets**; the count is reported as `cached`, and the problem list shows "no official difficulty" instead of a dash (a dash means "not looked up yet"). Three boundaries: ① only platforms whose single response *is* the complete bank (CF / AtCoder) may treat "this row wasn't there" as a verdict — paginated scans (Nowcoder / Daimayuan / LeetCode / Jisuanke) reaching their page cap is not evidence of absence; ② request failures, risk-control pages and Luogu per-problem 404s are never recorded (one rate-limit would lock the problems for 30 days); ③ QOJ records nothing (its null cannot distinguish "absent from the catalog" from "board source unavailable"). A dimension leaves the cache as soon as the upstream later supplies a rating or tags, without waiting for the TTL; `includeNativeOnly: true` (the "force re-check" checkbox in the Fetch-bank tab) also bypasses the cache and re-asks (verdicts wrongly locked before the key-shape fix are invalidated once by the startup migration described below; the checkbox remains for other cases, e.g. wanting a rating the platform just added without waiting for the TTL). **Two extra rules apply to the `tags` dimension**: what gets cached is "the upstream really has no *usable algorithm* tags" — when Luogu only supplies contest/source/year tags (e.g. `2013`, `USACO`, `洛谷原创`, `O2优化`), purification empties them and that is a genuine verdict, so it is cached as usual (a fair share of Luogu's tag-less problems are of this kind: locking them is intentional, re-asking yields no algorithm tags); whereas when the **upstream supplied tag ids that we could not resolve to names** (`/_lfe/tags` silently degrades to an empty dictionary on failure) **nothing** is recorded, so "I failed to fetch the dictionary" is never mistaken for a 30-day verdict.
- **Problem-key shape check + AtCoder key normalization** (a real bug found on 2026-09-28): rows carried the display form `abc300a` while the kenkoooo whole table uses `abc300_a`, so the lookup missed; because AtCoder is a "single response *is* the complete bank" platform, that miss was recorded as a verdict and locked 30 days (in the local demo DB all 100 AtCoder gap rows were locked; 64 of them differed from the table key by one underscore). Two defences now: ① **normalize before querying** — AtCoder is looked up by "the stored key first, then the underscore-inserted form" (`atcoderProblemIdCandidates`; kenkoooo really does contain 20 ids with no underscore at all, e.g. `joi2011ho1`, so the candidate list must stay ordered and start with the stored key), and writes still use the stored key with no data migration; ② **a shape check before recording a verdict** (`absenceIsDefinitive`) — the row's contest prefix must actually exist in the whole table (`abc308i`'s prefix `abc308` does → the problem really is unindexed and the verdict stands; a typo like `abcc300a` has no such prefix → no cache is written, the row is reported as `failed` with a "suspicious key shape, no verdict recorded" note). Measured against the real kenkoooo snapshot × the 100 demo rows: 10 already canonical, 64 fixed by the underscore (`nativeFilled: 64`), 25 with a real contest but an unindexed problem (verdict as before), 1 (`abc316g`, whose entire contest is absent from the snapshot) left undecided and re-checked next run; ③ **old verdicts are invalidated once** (`invalidateUnreliableGapVerdicts` in `db/index.ts`): normalization and the shape check only affect verdicts written *after* this fix, so rows already locked would stay outside the backfill target set forever — the startup migration therefore clears AtCoder verdicts written before the fix whose key shape is unreliable (idempotent: a re-checked verdict carries a new timestamp and is no longer touched), so users do not have to know about the force re-check; the only cost is one extra kenkoooo table request on the next run, and per-problem platforms (Luogu/Nowcoder) are not touched at all. The same class of bug already existed on Nowcoder (historical key `NC20000` vs the site id `20000`) and was solved earlier by query-side normalization.
- **Upstream refusal (401/403) is recorded separately from "not found"**: for deleted / private / non-public problems Luogu answers 401 anonymously and 403 even with the configured cookie (measured: `T822401` and two others). That is a definite answer about *that row*, so it is now counted as `denied` (reported as "N problems with no public source (removed/private upstream)"), written to the negative cache and not requested again; HTTP 500 / 302 challenge pages / 504 still only mean "not obtained" (`failed`) and are retried next run with no cache. The only way out for such problems is to **fill the difficulty in by hand** (`PATCH /api/problems/:platform/:key/difficulty`): `difficulty_source` becomes `manual` (highest priority — backfill/sync/bank never overwrite it), the native value and scale are written from the same source (the CF number itself, so the row cannot end up as "manual 2400 + platform native 'Advanced' (≈2200)"), and the negative cache is cleared; passing `null` clears it and returns the row to "unknown" so backfill picks it up again.
- **Stored difficulty values can go stale, and the backfill corrects them**: when the mapping table is revised, values written by an older table are not migrated automatically. Whole-table platforms (CF / AtCoder / LeetCode / Jisuanke / Nowcoder / Daimayuan) rewrite them from the upstream's current value on every run (counted in `repaired`, with per-problem notes like "difficulty 700→800"); **Luogu is the exception**—it only has a per-problem source whose native-only rows are skipped by default, so stale Luogu values are not corrected unless you explicitly enable `includeNativeOnly`.
- **One backfill run can take over ten minutes, and it works synchronously while persisting as it goes**: the Nowcoder whole-table scan (up to 200 pages ≈400s) and the per-problem Luogu pass (≥4s each, hundreds of problems) come last. Every platform's writes are **committed in batches**, so if you close the page—or the **service restarts (in development `tsx watch` restarts on file changes)**—the platforms already completed are safely in the database and you only need to click once more to continue; the cheap platforms (qoj/atcoder/CF) come first and report within seconds.
- **You can stop a run at any time and click again to continue from where it left off**: "Stop backfill" (`POST /api/problems/backfill-difficulty/stop`) aborts the run **on the server**—in-flight upstream requests fail immediately and the current write batch is **committed rather than rolled back**, so **problems already in the database are unaffected** and the interrupted ones remain targets for the next run (the interrupted platform is reported with `stopped: true`; an abort is not counted as `failed` and writes no negative cache). Stopping has to be a server-side action: aborting the browser request alone would not help, because the server loop would keep writing. Refreshing or reopening the page does not lose progress either: `GET /api/problems/backfill-difficulty/run` reports "processing <platform> N/M (N problems this round)" plus the run state, which the UI uses to keep showing progress and the stop button. Only one run is allowed at a time (a second POST while running returns 409, which avoids two runs fighting over the same rows and upstream rate limits); run state is **not persisted across processes** (a service restart interrupts the run, and batched commits preserve the results).
- **Background continuation is an in-process plan**: when a sync is truncated by the per-run cap, it continues automatically in the background at a per-platform pace (20–90 seconds), up to 6 rounds by default (configurable in Settings, 0 disables, cancellable at any time); the plan is lost when the service restarts—clicking sync once resumes from the saved cursor.

## Cookie Configuration (Required for Luogu / Daimayuan / LeetCode / Jisuanke)

1. After logging into Luogu in your browser: F12 → Application → Cookies → `https://www.luogu.com.cn`
2. Copy the values of `_uid` and `__client_id`, paste them into the two input fields under "Settings → Luogu" and save (the app assembles the Cookie header; C3VK and other cookies auto-renew—no need to enter them)
3. Daimayuan: after logging into bs.daimayuan.top: F12 → Application → Cookies, copy the `sid` entry (session cookie), paste into "Settings → Daimayuan" and save (supports pasting the entire Cookie header—auto-extracts fields; re-copy when expired)
4. LeetCode: after logging into leetcode.cn: F12 → Application → Cookies, copy `LEETCODE_SESSION` and `csrftoken`, paste into "Settings → LeetCode" and save
5. Jisuanke: first make sure you are logged into www.jisuanke.com (avatar shown at top right), then F12 → Network → refresh → click any api request → Request Headers, copy the entire Cookie header, paste into "Settings → Jisuanke" and save (the handle field can be your nickname for reference only). Note: the site issues a guest `s` session even to logged-out visitors—copying `s` from the Application tab is usually a guest session and will be rejected
6. Go to "Problem Management" → Platform Sync → enter username/uid → Sync
7. When rebinding accounts, the new sync automatically clears the old account's submission data for that platform

## API Overview

```
GET  /api/health
POST /api/sync/all               # One-click sync all bound accounts (incremental per platform; single-platform failure doesn't affect others)
POST /api/sync/:platform          # Sync a single platform account (body: handle)
POST /api/import/manual           # Manual import (body: platform, rows[])
POST /api/import/csv              # CSV import (body: platform, csv)
GET  /api/stats                   # Overall stats (from/to/platform filter; account = per-account scope, must pair with platform, default = all accounts)
GET  /api/stats/weakness          # Weakness profile (minAttempts/topN; platform+account as above — the average AC-rate baseline narrows with the scope)
GET  /api/stats/trend             # Weekly trend (weeks; platform+account as above)
GET  /api/stats/heatmap           # Activity heatmap (days; platform+account as above)
GET  /api/stats/mastery           # Knowledge mastery map (submission data × template curriculum; platform+account as above)
GET  /api/stats/accounts          # Accounts that actually have submissions (platform/account/attempts/AC/solved/last submitted) — feeds the account-scope picker; manual imports (no account) are not listed
GET  /api/stats/summary           # Complete practice data summary (JSON: totals/platform/difficulty/tags/weakness/mastery/trends/recent ACs/stuck problems/review bank/course progress/check-ins)
GET  /api/problems                # Problem list (platform/difficulty/tag/q filter; tag includes synonymous English aliases)
GET  /api/today                   # Today's training recommendation (problems selected by weakness + planned tasks; also returns dueReviewItems — reviews due today or earlier, for direct display and feedback in the UI)
GET  /api/templates               # Full built-in template curriculum + personal progress (total/mastered/learning/next)
GET  /api/templates/next          # "Next lesson" recommendation (learning-first, then first unlearned in outline)
POST /api/templates/custom        # Create custom template | PATCH/DELETE /api/templates/custom/:id
PUT  /api/templates/:id/content   # "Write my template" for a lesson (idea/code/complexity/reference link)
POST /api/templates/:id/status    # Study status (body: { status: todo|learning|mastered })
PATCH /api/templates/:id/note     # Study note (body: { note })
GET  /api/reviews                 # Review queue (each item carries reviewCount/lapseCount; ?due=1 = due + overdue only; ?date=YYYY-MM-DD = what is due on that date, including overdue when the date is today)
GET  /api/reviews/calendar        # Calendar badges (?month=YYYY-MM): [{ date, due, overdue }]; overdue is attached to today's cell only
GET  /api/reviews/due-count       # Review load breakdown: count = today's workload (overdue + due), plus overdue/dueToday/next7/total
GET  /api/reviews/scheduler       # Current scheduling algorithm: { scheduler: ladder|fsrs, retention, maxInterval } (issue #76)
POST /api/reviews/scheduler       # Switch algorithm / target retention / max interval (body may carry any of scheduler, retention, maxInterval)
POST /api/reviews/:id/feedback    # Review feedback (hard steps back two stages / ok one / easy two) → scheduled with the retention factor and logged to review_events
                                   # Under FSRS the interval is solved from stability + target retention (logged as Again/Good/Easy)
                                   # Returns { scheduler, stage, nextDueOn, intervalDays, factor, stability, difficulty, retrievability }
                                   # POST /api/reviews staggers new items 0–3 days by problem id
GET  /api/contests                # Five-platform contest aggregation (CF/AtCoder/Luogu/Nowcoder/Jisuanke; ?type=upcoming|finished&platform=&limit=)
GET  /api/contests/participated   # Post-contest review "My Contests": served from local DB (persisted), stale platforms refresh incrementally in the background
POST /api/contests/participated/refresh  # Force a synchronous participation fetch (incremental cursors apply, 30-page-per-run cap)
GET  /api/plans | POST /api/plans/generate | POST /api/plans/import | GET /api/plans/:id | DELETE /api/plans/:id
                                   # generate body: { days?, startDate?, dailyTasks?, requirements? } ← requirements = user-written training requirements, injected into AI prompt and prioritized
                                   # import body: { raw, startDate?, days? } ← any AI-returned plan JSON text
PATCH /api/plans/tasks/:taskId    # Edit single task (taskDate/title/kind/url/note, only updates submitted fields)
DELETE /api/plans/tasks/:taskId   # Delete single task (check-in records cascade-deleted)
POST /api/plans/:id/apply         # Apply AI plan modification (body: { raw }; preserves check-ins by matching "date + title")
POST /api/ai/chat                # Global AI assistant chat (body: { messages, planId?, listId?, contestKey? }; injects practice summary/weakness profile/ability level/contest calendar/current date; planId enables plan modification and plan creation when absent, listId links a problem list, contestKey links a participated contest for post-contest review; user messages can include attachments: [{ fileId, filename? }], ≤8, supporting images/PDF/multi-format documents/text and code; supports function calling tools: web search / fetch-url / pdf-parse)
POST /api/ai/extract-text         # Local document text extraction (raw byte stream, header: content-type + x-file-name; PDF via unpdf ≤10MiB, Word/Excel/PPT/HTML/CSV/JSON/XML/EPub via docConverter ≤20MiB; returns { text, pages?, warning? })
POST /api/ai/files               # Upload file to AI Files API (raw byte stream, header: x-file-name / x-expires-seconds?; server forwards as multipart to upstream, purpose=user_data, ≤64MiB)
GET  /api/ai/files               # List files (?after=&limit=1-1000&order=asc|desc, cursor pagination)
GET  /api/ai/files/:fileId       # Query file metadata
DELETE /api/ai/files/:fileId     # Delete file
GET  /api/ai/ability             # Estimated ability level (computed/detail (breakdown incl. contest-center rating anchor & weight)/override/effective)
POST /api/ai/ability             # Apply AI ability adjustment (body: { level, reason } or { reset: true })
GET  /api/lists                  # Problem list index (ordered by position; cards are drag-sortable) | POST /api/lists import (body: { title, raw, sourceUrl? })
GET  /api/lists/:id              # List details (items include difficulty/AC status)
POST /api/lists/reorder          # Reorder list cards (body: { orderedIds }: full permutation of the user's list ids, rewrites position)
PATCH /api/lists/:id             # Rename list (body: { title }, trimmed, 1-60 chars)
DELETE /api/lists/:id/items      # Clear all problems in a list (list itself kept; invalidates its cached AI suggestion in the same transaction)
POST /api/lists/:id/classify     # Classify by problem bank tag rules | POST /:id/ai-classify AI classification
POST /api/lists/:id/ai-suggest   # AI reads list content for practice suggestions (returns markdown)
PATCH /api/lists/items/:itemId   # Manually change category (body: { category }) | DELETE same path removes item
POST /api/knowledge/build         # Run L1 rules + source-tag mapping (body: { rerun?: boolean })
GET  /api/knowledge/coverage      # Coverage report (total / annotated / uncovered / bySource / threshold)
GET  /api/knowledge/gaps          # Vocabulary gap report (unmapped source tags → affected problem count)
POST /api/knowledge/recompute-stats # Recompute concept stats (coverage & information content)
POST /api/knowledge/threshold     # Set statistical confidence threshold (body: { value: 0..1 }; affects mastery map, list stats, coverage annotated count, and compare uncovered bucket)
GET  /api/knowledge/taxonomy      # Full knowledge taxonomy
GET  /api/knowledge/problem/:platform/:key # Current annotations for a problem
PUT  /api/knowledge/:platform/:key # L3 manual correction (body: { codes: string[] })
GET  /api/knowledge/compare        # Tag-caliber vs knowledge-caliber weakness comparison
GET  /api/knowledge/sample         # Post-build random sample list (?rate=0.01)
GET  /api/knowledge/meta           # Pipeline/rules/knowledge-point metadata
POST /api/problems/:platform/:key/intent  # Record user-reported stuck point (body: { outcome, code? })
GET  /api/problems/:platform/:key/intents # Stuck-point records for a problem
PATCH /api/problems/:platform/:key/difficulty # Set/clear a problem's difficulty by hand (body: { difficulty: integer 800-3500 | null })
                                    # For problems the upstream genuinely cannot rate (deleted/private, Luogu "not rated",
                                    # CF gym/Unrated): sets difficulty_source='manual' (backfill/sync never overwrite it),
                                    # writes the native value/scale from the same source, clears the negative cache;
                                    # null clears it and returns the row to "unknown" (backfill targets it again)
GET  /api/checkins?month=YYYY-MM  # Monthly check-in view
GET  /api/checkins/date/:date     # Tasks for a given date (reused by Web widget)
GET  /api/checkins/streak         # Consecutive check-in stats (current/longest/totalDays)
POST /api/checkins { taskId }     # Check in | DELETE /api/checkins/:taskId cancel
GET  /api/settings                # Settings (AI/accounts/adapter toggles/check-in reminders)
POST /api/settings/reminder       # Check-in reminder config (body: enabled?, time? "HH:MM")
POST /api/settings/cookies/check  # Verify cookie login state (same data page as sync: Luogu record/list self-check, Daimayuan by bound account)
POST /api/settings/clist          # Third-party difficulty fallback credentials (body: username?, apiKey?, clear?; blank apiKey keeps the stored one, clear removes)
POST /api/settings/clist/test     # clist.by connectivity self-test (body: username?, apiKey?; falls back to stored credentials)
GET  /api/export/plan-package     # Data package (weakness + trends + problems + prompt)
GET  /api/export/plan-prompt.md   # Rendered prompt download (with embedded practice data summary)
GET  /api/export/summary.md       # Complete practice data summary .md download (for review / feeding to any AI)
GET  /api/update/check            # Update check (stable + nightly commit build dual channel)
GET  /api/update/progress         # One-click update download progress (phase/received/total)
POST /api/update/download         # Start download and SHA256 verify | POST /api/update/apply in-place replace
GET  /widget                      # Web widget single page (today's tasks + check-in)
POST /mcp                         # MCP endpoint (stateless Streamable HTTP, generic external agent access, see next section; GET/DELETE return 405)
```

## MCP Interface (External Agent Access)

The workbench embeds an MCP (Model Context Protocol) server that exposes its capabilities as standard tools to **any MCP-capable client** — desktop LLM apps, editor / IDE plugins, command-line agents, or your own scripts: query practice profiles, search problems, read and write problem and contest notes, manage training plans and problem lists, check in, fetch submission source code, trigger syncs, export summaries. No manual clicking required.

MCP is a general protocol, and nothing here is tailored to one particular client: the endpoint, transport and tool definitions all follow the spec, so any client that can speak the **HTTP (Streamable HTTP) transport** works. Clients that only launch subprocesses over stdio can be used through a local stdio↔HTTP bridge.

### Endpoint

- **Address**: `http://127.0.0.1:3001/mcp` (same process and port as the server)
- **Whether the port drifts depends on how it runs** (this is the easiest thing to misconfigure)

  | Form | Port behaviour | Endpoint |
  |---|---|---|
  | Desktop build / single-file exe (real SEA) | When 3001 is taken it tries the next ports — 20 in total (3001–3020). The actual port is written to `runtime.json` in the data directory (`{"port": 3002, "pid": …, "startedAt": …, "dataDir": …}`) and removed on exit | Use the port from `runtime.json` or the startup banner |
  | Docker (`node dist/sea.cjs`) | **No drift**: a port conflict is a hard error and the deployer decides between changing `PORT` and freeing the port (drift would leave `-p 3080:3001` pointing at nothing, which is harder to diagnose than a failed start) | Follow the mapped port: `-p 127.0.0.1:3080:3001` → `http://127.0.0.1:3080/mcp` |
  | Source dev (`npm run dev`, `tsx src/index.ts`) | **No drift** — a port conflict fails fast, and no `runtime.json` is written | `http://127.0.0.1:3001/mcp` (or whatever `PORT` says) |

  So a `runtime.json` saying 3002 can only come from the desktop build or the exe; Docker and dev mode are single fixed ports, and pinning the config is enough
- **Prerequisite**: the workbench must be running (the MCP endpoint and the REST API are the same process, so when the server stops the endpoint is gone too)
- **Prerequisite**: the workbench must be running (the MCP endpoint and the REST API are the same process, so when the server stops the endpoint is gone too)

### Transport and Protocol Behaviour

Stateless Streamable HTTP — every POST is handled independently and the server keeps no session, so client reconnects, concurrent clients and server restarts need no keep-alive or cleanup.

| Item | Behaviour |
|---|---|
| Methods | Only `POST /mcp`. `GET` → `405` (no SSE stream per spec), `DELETE` → `405` (no session to terminate) |
| Headers | `Content-Type: application/json` required, and `Accept` must contain **both** `application/json` and `text/event-stream`; otherwise `406` |
| Response | Plain JSON (`application/json`), not an SSE stream — just `JSON.parse` it in a script |
| Session | No `Mcp-Session-Id` is returned. `initialize` → `notifications/initialized` (202) still works, but because the endpoint is stateless you can also **skip the handshake and call `tools/call` directly** |
| Protocol version | The server **echoes** the version the client requests; for a version it does not know (e.g. `9999-99-99`) it answers with its own. `2024-11-05` / `2025-03-26` / `2025-06-18` were all verified working |
| Capabilities | Only `tools` is declared. `resources/list` and `prompts/list` return `-32601 Method not found` — this server has no resources or prompts, so clients need not probe for them |
| Handshake validation | `clientInfo` is required by `initialize`; omitting it returns `-32603` with the missing path in the message (the text is the raw English zod JSON) |
| Other methods | JSON-RPC version `1.0` → `400` + `-32700 Parse error`; an array body (the older batching semantics) is handled as a single message and answered with a single object |

Shape of a tool result:

- **Success**: `result.content[0].text` is compact JSON (token-efficient). Results over 80,000 characters are truncated from the tail with a hint telling the agent to narrow the query with paging / filter parameters
- **Failure**: `result.isError === true`, with text starting with “工具执行失败：”. Missing required arguments, unknown tools and upstream non-2xx responses all land here — this is an **in-protocol tool error**, not a JSON-RPC error, so the model can read the reason and retry with corrected arguments
- **Concurrency limit 2**: more than 2 in-flight `tools/call` requests get `503` + `Retry-After: 2`. The reason is `node:sqlite` being fully synchronous on Node's single event loop: two or three “fetch problem bank / export summary” queries stacked up can saturate the loop for a dozen seconds and even time out the desktop shell's health probe, which then reports a healthy-but-busy core as offline. Protocol handshakes (`initialize` / `tools/list`) are exempt — blocking those would just make clients think the server is gone, which is worse
- **Timeouts**: loopback calls default to 30 s; sync, problem-bank fetch, submission-source fetch and bulk import get 10 min, backup creation 5 min, and the full profile / participation records / summary export 60 s. A timeout returns “回环请求失败” (with method and path), not “tool not found”

### Client Setup

Clients differ in config key names and transport spelling (some use `mcpServers`, some `servers`; some require an explicit transport type), but **only two things matter**: give the server a name, and point the address at the `/mcp` URL above. The most common JSON shape:

```json
{
  "mcpServers": {
    "icpc-workbench": {
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

Adjust per client:

- Some clients want an extra `"type": "http"` (or `"streamable-http"`) to pin the transport — add it per their docs
- If the outer key differs (VS Code-family `mcp.json` uses `servers`), just rename the outer key
- CLI clients usually offer a subcommand shaped like `… mcp add --transport http <name> <url>`; use the same URL

You can also verify without any MCP client at all — anything that can send HTTP (curl, a script, Postman) is a valid MCP client:

```bash
# Liveness: list all tools (note both headers — a missing accept yields 406)
curl -s -X POST http://127.0.0.1:3001/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Call a tool (the response sample below is this command's output)
curl -s -X POST http://127.0.0.1:3001/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_app_status","arguments":{}}}'
```

The reply is a plain JSON-RPC response. **It takes two parses**: the HTTP body is a JSON-RPC object, and the tool result sits in `result.content[0].text`, which is itself a JSON **string**. The real output of that second command — verbatim, with only `dataDir` replaced by a placeholder (note the envelope's field order is `result` / `jsonrpc` / `id`; the inner object is the tool's own result):

```json
{
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"ok\":true,\"time\":\"2026-11-25T05:08:30.797Z\",\"platforms\":[\"codeforces\",\"atcoder\",\"luogu\",\"nowcoder\",\"daimayuan\",\"leetcode\",\"jisuanke\",\"qoj\",\"dashoj\",\"pta\",\"vjudge\"],\"dataDir\":\"<data dir>\",\"version\":\"v0.6.2\",\"sea\":true}"
      }
    ]
  },
  "jsonrpc": "2.0",
  "id": 2
}
```

So read it as `JSON.parse(body).result.content[0].text` and then parse again; with `jq` that is `.result.content[0].text | fromjson`. Field notes: `sea` is `true` only when the process really runs as a Node SEA single-file binary (desktop build / single-file exe); it is `false` for ordinary JS entries — **including the Docker image**, which executes an esbuild-produced `dist/sea.cjs` despite the file name. So the field tells desktop apart from Docker/dev mode, which helps when several instances might be running on one machine.

### Tool Overview

**45** tools in total, each a loopback call to an existing `/api/*` endpoint — business validation, backup triggering and rate limiting all run in the route layer, so a capability behaves identically on the page, over REST and over MCP, and the MCP channel never bypasses a check. Argument names mostly match the REST query parameters (a few tools narrow or merge them: `sync_platform` takes `platform` + `handle` + `days`, and `get_checkin_calendar` merges the calendar and the streak into one result). The table follows `server/src/mcp/tools.ts`; **the live `tools/list` response is the single authority for names, fields and required arguments** — this table is a quick reference only.

**25 tools are read-only and 20 mutate data.** The write tools are concentrated in the groups below; if you let an agent run unattended, gate these 20 behind confirmation or call `create_backup` first:

- Sync and problem banks: `sync_platform` · `fetch_problem_bank`
- Notes: `save_problem_notes` · `save_contest_notes`
- Plans: `import_ai_plan` · `shift_plan` · `update_plan_task` · `delete_plan_task` · `delete_plan`
- Problem lists: `import_problem_list` · `add_problems_to_list` · `classify_problem_list`
- Check-ins and reviews: `checkin_task` · `cancel_checkin` · `auto_checkin_today` · `add_to_review_queue` · `review_feedback` · `remove_from_review_queue`
- Backup and import: `create_backup` · `import_submissions`

(One caveat: `get_today_training` is a GET but still writes recommendation cooldowns — read-only by classification, state-changing in effect.)

#### System and status

| Tool | Purpose | Main arguments |
|---|---|---|
| `get_app_status` | Version, data directory, supported platforms. First liveness call after connecting | — |
| `get_sync_status` | Bound accounts per platform, credential status, last sync result and summary, background continuation state | — |
| `sync_platform` | Trigger a submission sync | `platform` (platform id or `all`), `handle`, `days` (1–365) |
| `get_settings_overview` | Config overview (secrets masked, never raw) | — |

#### Stats and profiles

| Tool | Purpose | Main arguments |
|---|---|---|
| `get_stats_overview` | Total submissions / AC, deduplicated solved count, platform and difficulty distribution | `from` `to` `platform` `account` |
| `get_weakness_analysis` | Real AC rate by topic / tag with reinforcement priorities | `minAttempts` (default 5), `topN` (default 10) + the filters above |
| `get_mastery_map` | Five-tier topic mastery (not started → proficient) | `minSolved` |
| `get_practice_heatmap` | Daily deduplicated AC count (same local-day basis as check-ins) | `days` (default 365) |
| `get_practice_summary` | Full personal profile in one call (large) | — |

#### Problems and submissions

| Tool | Purpose | Main arguments |
|---|---|---|
| `search_problems` | Search problems (offline bundled bank + imported problems); the main entry for finding problems | `q` `platform` `difficulty` `diffMin` `diffMax` `tag` `status` `page` `pageSize` `sort` `order` |
| `list_submission_history` | Submission history: deduplicated-by-problem view or raw submission stream | `view` `result` `q` `from` `to` `contestKey` `phase` `account` `page` `pageSize` |
| `get_submission_source` | Fetch the source of one submission (first call scrapes the OJ detail page and caches it) | `submissionId` `refresh` |
| `fetch_problem_bank` | Pull a public problem bank into the local database (existing rows deduplicated) | `platform` `max` `luoguMinDifficulty` `full` |

Two arguments exist specifically for post-contest review: `list_submission_history` with `contestKey` (e.g. `codeforces:1877`) filters by contest, and `phase` selects `during` (in-contest, virtual participation included) or `after` (post-contest practice), so a contest-time WA and a later AC on the same problem can be pulled separately and each fetched with `get_submission_source` for comparison.

#### Problem and contest notes

Notes are independent of the review queue: removing an item from the queue keeps its notes. Problems are located by problem identity, so a Luogu mirror of a CF / AtCoder problem is the same problem as the original.

| Tool | Purpose | Main arguments |
|---|---|---|
| `get_problem_notes` | Read a problem's note; `text` is an empty string when nothing was written (not an error) | `platform` `problemKey` |
| `save_problem_notes` | Create or overwrite a problem note (Markdown, ≤20000 chars; empty `text` deletes) | `platform` `problemKey` `text` |
| `get_contest_notes` | Read a contest-wide note | `contestKey` |
| `save_contest_notes` | Create or overwrite a contest note (empty string deletes) | `contestKey` `text` |

#### Today's training and plans

| Tool | Purpose | Main arguments |
|---|---|---|
| `get_today_training` | Three-tier recommendations (consolidate / core / challenge), due reviews, today's tasks and progress. **Has a write side effect**: recommendations are recorded in the cooldown list for tomorrow's rotation | `consolidation` `core` `challenge` `rotate` |
| `list_plans` | Plan list with task counts and check-in progress | — |
| `get_plan` | Plan detail: every task (date / title / kind / link / check-in state) | `id` |
| `import_ai_plan` | Import plan JSON (strips code fences and prose; missing links are backfilled from the problem bank) | `raw` `startDate` `days` |
| `export_plan_package` | Export the plan data package: full profile + prompt | `days` `startDate` `dailyTasks` |
| `shift_plan` | Shift unfinished practice / topic tasks (completed tasks, contests and reviews keep their dates) | `id` `days` `skipWeekends` `dailyLimit` |
| `update_plan_task` | Edit one task (date / title / kind / link / note; give at least one field) | `taskId` + fields to change |
| `delete_plan_task` | Delete one task (irreversible) | `taskId` |
| `delete_plan` | Delete a whole plan including all tasks (cascading, irreversible) | `id` |

`export_plan_package` → external composition → `import_ai_plan` forms a closed loop: the package carries the full profile and prompt, and the composed result can be fed straight back without the external agent guessing any schema.

#### Problem lists

| Tool | Purpose | Main arguments |
|---|---|---|
| `list_problem_lists` | List with problem / category / completed counts | — |
| `get_problem_list` | Detail: items, categories, completion state, cached AI advice | `id` |
| `import_problem_list` | Create a list by pasting raw text (one problem per line; unrecognized lines are reported) | `title` `raw` `sourceUrl` |
| `add_problems_to_list` | Append problems to an existing list (duplicates and unrecognized lines reported separately) | `id` `raw` |
| `classify_problem_list` | Classify by local rules (no AI call, idempotent) | `id` |

#### Check-ins

| Tool | Purpose | Main arguments |
|---|---|---|
| `get_checkin_calendar` | One month of daily task / check-in counts plus current, longest and total streaks (two loopback calls merged) | `month` (default current) |
| `checkin_task` | Check in one of today's plan tasks | `taskId` |
| `cancel_checkin` | Cancel a check-in (idempotent) | `taskId` |
| `auto_checkin_today` | Auto check-in today's already-AC practice tasks. Omit `taskIds` = preview only; pass the previewed ids = confirm | `taskIds` |

`auto_checkin_today` is deliberately two-phase (preview, then confirm): old ACs, reviews and mock contests are never auto-checked-in, and the agent can read the list back to the user before writing.

#### Review queue

| Tool | Purpose | Main arguments |
|---|---|---|
| `list_review_queue` | Whole queue; `due=true` for due items only, `date` for one day | `due` `date` |
| `add_to_review_queue` | Add a problem (idempotent — returns the current due date if already queued) | `platform` `problemKey` |
| `review_feedback` | Submit review feedback and reschedule (`hard` back two tiers / `ok` up one / `easy` up two) | `id` `feedback` |
| `remove_from_review_queue` | Remove an item including its review events | `id` |

#### Contests

| Tool | Purpose | Main arguments |
|---|---|---|
| `list_contests` | Contest calendar (multi-platform aggregation, single-source failure degrades gracefully) | `type` (`upcoming` default / `running` / `finished`), `platform` `q` `limit` `offset` |
| `list_participated_contests` | Contests I took part in (local submission inference + platform participation records, with rank and rating change; the first call triggers a background incremental refresh) | — |

#### Template courses

| Tool | Purpose | Main arguments |
|---|---|---|
| `list_templates` | Whole template course library: built-in and custom, learning state, example completion and progress | — |

#### Backup and import / export

| Tool | Purpose | Main arguments |
|---|---|---|
| `create_backup` | Create a database restore point (`VACUUM INTO` consistent snapshot) | — |
| `export_summary_markdown` | Export the full practice summary as Markdown | — |
| `import_submissions` | Import submission rows manually (no platform credentials needed); a backup is taken automatically at ≥20 rows | `platform` `rows` |

### Practical Advice

**The most common “cannot connect” is a client pinned to 3001 while the core drifted to 3002**: the two are independent — the MCP config holds one fixed URL, and the port may drift. Three fixes, easiest first:

1. Start the workbench before the agent — most clients read their config once at startup, so a running server is enough
2. Pin the port: set `port` in `server/config.json` to a value nothing else takes (and fix `PORT` plus the port mapping in Docker) — no drift, no mismatch
3. On the desktop build, if it already drifted, edit the client config using the `port` in `data/runtime.json` (Docker and dev mode never drift — see the table above)

**Desktop build deserves a note**: the shell first looks for an already-running core before spawning one (`runtime.json` + liveness probe + same-install check), so normally you never end up with two instances. But if you also start a `tsx` process by hand, 3001 may be held by the **dev instance** and the MCP config will talk to the dev database — the `sea` field from `get_app_status` (`false` = tsx) tells you instantly.

**Prompting an agent**: tell it to probe with `get_app_status` first, to call tools one at a time (concurrency limit 2), to call `create_backup` before writes, and to restate plan/list changes before executing them — that last one stops it from treating `delete_plan` as a preview endpoint.

### Typical Workflows

1. **Connect and probe**: `get_app_status` for version and platform list, `get_sync_status` to see which accounts are still healthy
2. **Fill in data**: `sync_platform` (pass `days` to sync only the last N days for a faster first run); pull problem banks with `fetch_problem_bank`
3. **Read the profile**: `get_practice_summary` for everything at once, or `get_weakness_analysis` / `get_mastery_map` / `get_practice_heatmap` piecemeal
4. **Pick problems**: `search_problems` filtered by topic / difficulty range / status; `status=none` for unsolved ones
5. **Plan the day**: `get_today_training` for the three tiers and due reviews → `checkin_task` or `auto_checkin_today`
6. **Review a contest**: `list_participated_contests` → `list_submission_history` with `contestKey` + `phase` for in-contest / post-contest submissions → `get_submission_source` to compare source code → write conclusions back with `save_problem_notes` / `save_contest_notes`
7. **Compose a plan**: `export_plan_package` → external composition → `import_ai_plan` → `shift_plan` to adjust the rhythm

### Security Boundary

- **Capabilities are a subset of the REST API**: every tool is one loopback call, and sensitive operations are deliberately excluded — saving or reading back Cookies / AI keys, backup file download, restore-point restore and process restart, account bind / rename / delete, adapter toggles. AI chat (SSE streaming) is not proxied either: MCP tools are a request/response model, so streaming does not fit
- **Secrets only ever appear masked**: `get_settings_overview`, the one tool that does read settings, returns values masked pair by pair — `_uid=••••••••; __client_id=ykpm••••••y3qk` (values under 12 chars are masked entirely), so an agent can confirm what is configured without ever seeing the original
- **Same listening surface as the rest of the app**: bound to `127.0.0.1` by default; with Docker `HOST=0.0.0.0` the MCP endpoint is exposed exactly like the REST API (the app itself has no authentication), so put a reverse proxy with auth and TLS in front
- **The global Host header guard applies** (anti DNS-rebinding), and no CORS headers are added — cross-site POSTs from malicious web pages are stopped by the content-type preflight, and the transport additionally enforces `Content-Type: application/json`
- **Treat tools with side effects as writes**: `get_today_training` records recommendation cooldowns, `sync_platform` / `fetch_problem_bank` hit upstream and are rate-limited (possibly for minutes), and `delete_plan` / `delete_plan_task` are irreversible — call `create_backup` before bulk changes

### Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `406 Not Acceptable: Client must accept both application/json and text/event-stream` | `Accept` lists only one type | Send `application/json, text/event-stream` (the easiest thing to miss in your own scripts) |
| `GET` or `DELETE` returns `405` | The stateless endpoint only accepts POST | Use POST; this endpoint offers no SSE stream and has no session to terminate |
| `503` + `Retry-After: 2` | More than 2 in-flight tool calls | Call them one at a time, or wait and retry |
| Connection refused / `ECONNREFUSED` | The workbench is not running, or the port drifted | Confirm the server runs; use the real port from `runtime.json` |
| `工具执行失败：未知工具 …` | The client cached an old tool list | Re-fetch `tools/list` (reconnecting or restarting the client session usually does it) |
| `-32601 Method not found` (e.g. `resources/list`, `prompts/list`) | This server implements tools only — no resources or prompts | Do not probe those capabilities; use `tools/list` and `tools/call` |
| `-32603` plus a chunk of English zod JSON | `initialize` is missing `clientInfo` (or another required handshake field) | Supply `clientInfo: { name, version }` as the message says; this is a client-side issue, not a server rejection |
| `工具执行失败：上游接口返回 HTTP 404` | The argument points at something that does not exist (problem not in the bank, plan deleted) | Confirm the id with `search_problems` / `list_plans` first |
| `工具执行失败：上游接口返回 HTTP 429` | `get_submission_source` has a per-platform minimum interval; rapid calls on one platform hit it | Fetch one at a time and wait for the `Retry-After` (0.8–2 s per platform; 2 s for CF / QOJ) |
| Tool calls are slow or time out | Sync / bank fetch is rate-limited upstream, or the query is heavy on a large database | Narrow with `days` / `page` / `pageSize`; allow long timeouts for long tasks |

## Testing

```bash
npm test            # Server unit tests (schema/config/adapters/import/sync/analysis/plans)
npm run typecheck   # Type check (server + client)
```

Test coverage: database schema and constraints, config validation, CF/AtCoder/Nowcoder contest adapter normalization (mock + real network verification), CSV parsing, import dedup, incremental sync, stats/weakness/trends consistency with manual calculation, AI generation three paths (success/failure/unconfigured), review scheduling (interval ladder / retention factor / per-date and monthly due queries including the overdue convention / review items surfaced by Today's Training / review-bank scheduling inside generated plans), post-contest review participation derivation (per-platform signals/calendar-window matching/review context rendering), update dual-channel logic and SHA256 verification parsing, document converters (Word/Excel/PPT/HTML/CSV/JSON/XML/EPub), Markdown math formula preprocessing pipeline, session-level attachment content caching, the MCP endpoint (a real client handshake initialize → tools/list → tools/call over HTTP, tool list matching the registry one-to-one, write tools landing in SQLite through the loopback REST call, unknown tools / missing args / upstream 4xx mapped to isError, and the stateless endpoint returning 405 for GET/DELETE).

## Sponsor

If this project helps your contest prep, buying the author a coffee is much appreciated ❤

[![Sponsor](https://img.shields.io/badge/Sponsor-❤-EA4AAA?style=for-the-badge&logo=githubsponsors)](https://github.com/sponsors/ZF3373)

You can also use the "Sponsor this project" button on the repository homepage (sponsor channels are configured in [.github/FUNDING.yml](./.github/FUNDING.yml)).

## License

This project's code is released under the [GPL-3.0 License](./LICENSE) (GNU General Public License v3.0): redistribution and modified versions of the project must likewise be licensed under GPL-3.0 with copyright notices retained.
Third-party dependencies and their licenses are listed in [CREDITS.md](./CREDITS.md); please report security issues through the private channel described in [SECURITY.md](./SECURITY.md)—do not file public Issues.
