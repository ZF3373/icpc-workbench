/**
 * 平台品牌色 / 平台名 / 训练任务类型语义（原 ui.ts 第三节+三·五节）。
 * 聚合入口仍是 ui.ts。
 */
import type { PlatformId } from '../../shared/src/index.ts'
import { platformDisplayOf } from './platformCatalog'

export type { PlatformId } from '../../shared/src/index.ts'

/**
 * 平台展示名。
 *
 * 主程序与前端都不再内置任何 OJ：名称只来自服务端下发的平台目录（插件提供），
 * 目录里没有这个平台时回退 id 本身。
 */
export function platformName(id: PlatformId | string): string {
  return platformDisplayOf(String(id)).name
}

/** 平台品牌色（目录里没有这个平台时用中性灰） */
export function platformColor(id: PlatformId | string): string {
  return platformDisplayOf(String(id)).color
}

/* ============================================================
   三·五、训练任务类型（kind）单一真源
   ============================================================ */

/** 训练任务的四种类型（与 shared 的 TodayPlanTask.kind / types.ts 的 PlanTask.kind 同口径） */
export type TaskKind = 'practice' | 'review' | 'topic' | 'contest'

/** kind → 中文标签（Plans 的 kindTag 与 Calendar 的 KIND_LABEL 原为两份独立实现） */
export const KIND_LABEL: Record<TaskKind, string> = {
  practice: '练习',
  review: '回顾',
  topic: '专题',
  contest: '模拟赛',
}

/** kind → antd Tag 配色（同上，两份实现已漂移风险高）。回顾用 gold：全站去紫（见 UI 优化方案），四类型蓝/金/青/橙红色环分布均匀 */
export const KIND_COLOR: Record<TaskKind, string> = {
  practice: 'geekblue',
  review: 'gold',
  topic: 'cyan',
  contest: 'volcano',
}

/** 新建计划时的类型下拉选项 */
export const KIND_OPTIONS: Array<{ value: TaskKind; label: string }> = [
  { value: 'practice', label: KIND_LABEL.practice },
  { value: 'review', label: KIND_LABEL.review },
  { value: 'topic', label: KIND_LABEL.topic },
  { value: 'contest', label: KIND_LABEL.contest },
]
