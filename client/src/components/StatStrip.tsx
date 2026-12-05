import type { ReactNode } from 'react'

export type StatTone = 'blue' | 'green' | 'amber' | 'violet' | 'cyan'

/**
 * 数值的语义色调（亮色极简版新增）：颜色只给"关键数据"用，不是装饰。
 * - core    核心强调（总提交等最重要的那个数）→ 品牌蓝
 * - positive正向（AC 率、已解题目、健康度）   → 低饱和绿
 * - warn    警示（补强缺口、待处理）           → 柔和橙
 * - neutral 普通统计（活跃平台数等）           → 深黑
 */
export type StatValueTone = 'core' | 'positive' | 'warn' | 'neutral'

export interface StatStripItem {
  label: string
  value: ReactNode
  icon: ReactNode
  tone: StatTone
  /** 数值配色，省略 = neutral（深黑） */
  valueTone?: StatValueTone
  /** 数值旁的语义徽章（如「+2.1%」「-3.4」），只在真的需要解读时给 */
  badge?: ReactNode
  /** 口径说明（原生 title）：数值是估算/换算出来的时，把怎么算的挂在这张卡上 */
  tip?: string
}

/**
 * 统计带：仪表盘 / 日历 / 模板库 / 今日训练共用。
 * 亮色极简版把它渲染成一组独立白卡（见 index.css 的 .stats-strip 覆盖），
 * 数值按 valueTone 着色 —— 这是全页唯一的"用颜色读数据"的地方。
 *
 * 列数由 index.css 的容器查询按**卡片张数**定（data-count），
 * 2–4 张有固定列数与断点；其它张数退回 auto-fit，可能出现末行孤卡。
 */
export default function StatStrip({ items }: { items: StatStripItem[] }) {
  return (
    // 外层 host 只负责当容器查询的锚点：列数按指标带自身的可用宽度定，
    // 而不是按视口（侧栏展开/收起、整页缩放都会改变可用宽度）。
    <div className="stats-strip-host">
      <div className="stats-strip" data-count={items.length}>
        {items.map((it) => (
          <div className="stat-item" key={it.label} data-value-tone={it.valueTone ?? 'neutral'} title={it.tip}>
            <span className={`stat-strip-icon stat-icon-${it.tone}`}>{it.icon}</span>
            <div className="stat-text">
              <span className="stat-label">{it.label}</span>
              <span className="stat-value-row">
                <strong>{it.value}</strong>
                {it.badge && <span className="stat-badge">{it.badge}</span>}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
