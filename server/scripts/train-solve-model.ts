import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { createDb } from '../src/db/index.ts';
import { fitSolveModel, storeSolveModel, type SolveSample } from '../src/training/solveModel.ts';
import { collectCodeforcesSamples } from '../src/training/collectCodeforcesSamples.ts';

const [database, samples, ...contests] = process.argv.slice(2);
if (!database || !samples || !existsSync(database) || (samples !== '--codeforces' && !existsSync(samples))) {
  throw new Error('用法：npm run train:solve -w server -- <已有 SQLite 文件> <样本 JSON 文件> [外部验证 JSON]，或使用 --codeforces 场次编号 ...');
}
const input: unknown = samples === '--codeforces' ? await collectCodeforcesSamples(contests) : JSON.parse(readFileSync(samples, 'utf8'));
if (!Array.isArray(input) || input.length > 100_000) throw new Error('比赛样本须为 JSON 数组，最多 100000 行');
const sampleExport = process.env.ICPC_WORKBENCH_SOLVE_SAMPLE_EXPORT;
if (samples === '--codeforces' && sampleExport) writeFileSync(sampleExport, JSON.stringify(input), { flag: 'wx' });
const holdout: unknown = samples !== '--codeforces' && contests[0] ? JSON.parse(readFileSync(contests[0], 'utf8')) : undefined;
if (holdout !== undefined && (!Array.isArray(holdout) || holdout.length > 100_000)) throw new Error('外部验证文件须为 JSON 数组，最多 100000 行');
const model = fitSolveModel(input as SolveSample[], holdout as SolveSample[] | undefined);
const db = createDb(database);
try { storeSolveModel(db, model); }
finally { db.close(); }
console.log(JSON.stringify({ samples: model.samples, trainContests: model.trainContests, validationContests: model.validationContests,
  metrics: model.metrics, baseline: model.baseline, enabled: model.useful }, null, 2));
