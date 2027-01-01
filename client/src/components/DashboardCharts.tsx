/**
 * 数据概览的图表区（懒加载）。
 *
 * recharts 体积较大（构建后约 400 KB / gzip 110 KB），且只被默认路由 Dashboard 使用。
 * 拆成独立 chunk 后，首屏只加载页面骨架与数据卡片，图表区渲染时再拉取。
 * 配色必须取「具体色值」：recharts 把 fill/stroke 写进 SVG 表现属性，var() 在其中不生效。
 */
import { useMemo, type ReactNode } from 'react'
import {
  Area,
  Bar,
  BarChart,
  Brush,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import type { TokenName } from '../ui'

export type ChartTokens = Record<TokenName, string>

export interface DifficultyChartRow {
  bucket: string
  AC: number
  未通过: number
}

export interface WeaknessChartRow {
  tag: string
  gap: number
  acRate: number
  attempts: number
  sampleSize: number
}

export interface TrendChartRow {
  week: string
  attempts: number
  AC: number
  acRate: number
}

/**
 * 图例统一样式：**顶部右对齐**（设计规范：图例移到图表顶部右侧）。
 * recharts 的 Legend 支持 verticalAlign/align，直接交给它排版，
 * 比用 CSS 去挪 absolute 定位的容器可靠得多。
 */
const LEGEND_STYLE = {
  fontSize: 12,
  iconType: 'circle',
  iconSize: 8,
  verticalAlign: 'top',
  align: 'right',
  // 顶部图例与绘图区之间留一点空气，避免贴住柱顶（紧凑版收到 8px）
  wrapperStyle: { paddingBottom: 8 },
} as const

/**
 * 弱项柱的填充色：**语义化的三段色阶**。
 *
 * 这里是"警示"语义的正主：缺口 >15 用柔和红、>5 用柔和橙、否则用低饱和绿。
 * 与 AC 率、同步健康度共用同一套四色，读者不需要重新学配色。
 * 之所以仍然克制：三档都是低饱和版本，柱长本身已经编码了程度，
 * 颜色只是让"哪几个标签最该补"在扫视时跳出来。
 */
function gapShade(gap: number, t: ChartTokens): string {
  if (gap > 15) return t.chartFillDanger
  if (gap > 5) return t.chartFillWarn
  return t.chartFillPositive
}

/** 图表配色与坐标轴/浮层样式：跟着主题 Token 重算（var() 在 SVG 表现属性里不生效） */
function useChartStyles(t: ChartTokens) {
  /**
   * 图表配色：AC 用低饱和绿（唯一保留的彩色），「未通过 / 提交量」用中性灰，
   * 折线（AC 率）用深灰 —— 极简扁平化下图表只保留一个彩色维度，
   * 其余信息靠明度阶梯区分，避免三色混战。
   */
  const chartColors = useMemo(
    () => ({ ac: t.chartFillPositive, failed: t.chartNeutral1, attempts: t.chartNeutral2, rate: t.text2 }),
    [t],
  )
  const axisTick = useMemo(() => ({ fontSize: 11.5, fill: t.text3 }), [t])
  /** 图表网格线：直接是字符串，不需要 useMemo */
  const gridStroke = t.chartGrid
  const chartCursor = useMemo(() => ({ fill: t.chartCursor }), [t])
  const tooltipStyle = useMemo(
    () => ({
      contentStyle: {
        borderRadius: 12,
        border: `1px solid ${t.line}`,
        background: t.surface2,
        // 扁平化：浮层不给投影（亮色下 --shadow 已是 none，暗色保留原有层次）
        boxShadow: 'var(--shadow)',
        fontSize: 12,
      },
      labelStyle: { fontWeight: 600, color: t.text },
      itemStyle: { color: t.text2 },
    }),
    [t],
  )
  return { chartColors, axisTick, gridStroke, chartCursor, tooltipStyle }
}

/** 难度分布：按 AC / 未通过 堆叠 */
export function DifficultyChart({ data, tokens }: { data: DifficultyChartRow[]; tokens: ChartTokens }) {
  const { chartColors, tooltipStyle, chartCursor } = useChartStyles(tokens)
  return (
    <ResponsiveContainer width="100%" height={260}>
      {/* 顶部留 32px 给图例（紧凑版图例与柱顶的间距也压了一档） */}
      <BarChart data={data} margin={{ top: 32, right: 8, left: 0, bottom: 0 }} barCategoryGap="32%">
        {/* 横向虚线网格已移除（规范：移除或淡化 Y 轴数值与横向虚线网格）。
            竖向网格本来就没有，这里整块不渲染 CartesianGrid */}
        <XAxis
          dataKey="bucket"
          tick={{ fontSize: 11, fill: tokens.text3 }}
          interval={0}
          axisLine={false}
          tickLine={false}
          /* 难度标签紧凑横向排列：不换行、不倾斜，靠缩小字号塞下 */
          tickMargin={10}
          height={28}
        />
        {/* Y 轴数值同样移除：柱高本身编码了提交量，刻度只增加噪声 */}
        <Tooltip {...tooltipStyle} cursor={chartCursor} />
        <Legend {...LEGEND_STYLE} />
        {/* isAnimationActive={false}：Recharts 的柱体生长动画用 rAF 驱动 SVG 属性插值，
            每次 load() 刷新都会重播一轮（三张图叠加），期间 GPU 持续重绘。
            数据概览是「看数」不是「看动效」，直接关掉省一整段合成开销 */}
        {/* 统一小圆角：两段都写 6px 顶角。堆叠时上段（未通过）盖住下段（AC）的圆角，
            所以看上去仍是"整根柱子一个圆顶"；当未通过为 0 时 AC 独自成柱，
            圆角正好露出来 —— 两种情况都是圆顶，不会出现半截方头 */}
        <Bar dataKey="AC" stackId="a" fill={chartColors.ac} radius={[6, 6, 0, 0]} maxBarSize={30} isAnimationActive={false} />
        <Bar dataKey="未通过" stackId="a" fill={chartColors.failed} radius={[6, 6, 0, 0]} maxBarSize={30} isAnimationActive={false} />
      </BarChart>
    </ResponsiveContainer>
  )
}

/** 弱项标签：横向柱 + 样本不足标记 */
export function WeaknessChart({ data, tokens }: { data: WeaknessChartRow[]; tokens: ChartTokens }) {
  const { axisTick, gridStroke, tooltipStyle, chartCursor } = useChartStyles(tokens)
  return (
    <>
      <ResponsiveContainer width="100%" height={280}>
        <BarChart data={data} layout="vertical" margin={{ top: 8, right: 24, left: 40, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke={gridStroke} />
          <XAxis type="number" tick={axisTick} axisLine={false} tickLine={false} />
          <YAxis
            type="category"
            dataKey="tag"
            width={116}
            tick={{ fontSize: 12, fill: tokens.text3 }}
            axisLine={false}
            tickLine={false}
            // 样本不足用尾随的中性圆点标记，不用 emoji：极简界面里彩色 emoji
            // 会在灰阶图表中跳出来，且与"低饱和"的配色纪律冲突
            tickFormatter={(tag: string, index: number) => {
              const d = data[index]
              return d && d.sampleSize < 5 ? `${tag} ·` : tag
            }}
          />
          <Tooltip
            {...tooltipStyle}
            formatter={(v, name) =>
              name === 'gap'
                ? [`${Number(v) > 0 ? '+' : ''}${Number(v)}`, '补强缺口（百分点）']
                : [String(v), String(name)]
            }
            labelFormatter={(label: ReactNode) => {
              const d = data.find((x) => x.tag === label)
              return d ? `${String(label)}（去重样本 ${d.sampleSize} 题，AC 率 ${d.acRate}%${d.sampleSize < 5 ? '，样本不足' : ''}）` : label
            }}
            cursor={chartCursor}
          />
          <Bar dataKey="gap" radius={[0, 5, 5, 0]} maxBarSize={16} isAnimationActive={false}>
            {data.map((d) => (
              // 语义色阶：红(>15) / 橙(>5) / 绿(其余)，与全站四色体系一致
              <Cell key={d.tag} fill={gapShade(d.gap, tokens)} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
      {/* 图例说明：把「·」的含义写清楚，替代原先坐标轴上的 emoji 警告 */}
      <p className="chart-caption">· 表示该标签的去重样本不足 5 题，结论仅供参考</p>
    </>
  )
}

/** 训练趋势：提交/AC 柱 + AC 率面积 */
export function TrendChart({ data, tokens, brushKey }: { data: TrendChartRow[]; tokens: ChartTokens; brushKey: string }) {
  const { chartColors, axisTick, gridStroke, tooltipStyle, chartCursor } = useChartStyles(tokens)
  return (
    <ResponsiveContainer width="100%" height={320}>
      <ComposedChart data={data} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
        {/* 扁平化：AC 率面积不再用自上而下的渐变，改为单一低透明度实色 */}
        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={gridStroke} />
        <XAxis
          dataKey="week"
          tick={axisTick}
          tickFormatter={(w: string) => w.slice(5)}
          interval="preserveStartEnd"
          minTickGap={18}
          tickMargin={10}
          axisLine={false}
          tickLine={false}
        />
        <YAxis yAxisId="left" allowDecimals={false} tick={axisTick} axisLine={false} tickLine={false} />
        <YAxis yAxisId="right" orientation="right" domain={[0, 100]} unit="%" tick={axisTick} axisLine={false} tickLine={false} />
        <Tooltip {...tooltipStyle} cursor={chartCursor} />
        <Legend {...LEGEND_STYLE} />
        {data.length > 12 && <Brush key={brushKey} dataKey="week" height={24} stroke={tokens.info} tickFormatter={(week: string) => week.slice(5)} startIndex={Math.max(0, data.length - 12)} endIndex={data.length - 1} />}
        <Bar yAxisId="left" dataKey="attempts" name="提交" fill={chartColors.attempts} radius={[5, 5, 0, 0]} maxBarSize={16} isAnimationActive={false} />
        <Bar yAxisId="left" dataKey="AC" name="AC" fill={chartColors.ac} radius={[5, 5, 0, 0]} maxBarSize={16} isAnimationActive={false} />
        <Area
          yAxisId="right"
          type="monotone"
          dataKey="acRate"
          name="AC 率 %"
          stroke={chartColors.rate}
          strokeWidth={2}
          fill={chartColors.rate}
          // 曲线下面积：0.08 曾淡到与卡片底几乎无差，提到 0.12 让"覆盖范围"可辨
          fillOpacity={0.12}
          isAnimationActive={false}
        />
      </ComposedChart>
    </ResponsiveContainer>
  )
}
