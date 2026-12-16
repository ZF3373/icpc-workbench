/**
 * 交互讲解画布的事件协议（判别联合 + 折叠后的面板渲染态）。
 *
 * 设计原则（借鉴三个开源项目，均为 MIT）：
 * - whiteboard-ai-tutor：模型不碰画布，只输出「一行一条 JSON 指令」的步骤流；
 * - algorithm-visualizer：指令是**语义级**的（array/matrix/graph + patch/select），
 *   AI 只给数据不给像素坐标，渲染与布局由前端决定——出错率远低于裸坐标；
 * - Pencil：每条指令带稳定 `id`，幂等可重放 → 折叠（fold）到第 N 步即回放。
 *
 * 纯类型文件，无任何依赖：parse / fold / 组件 / 单测共用这一份定义。
 */

/* ============================ 事件（AI 输出的指令） ============================ */

/** 面板类型：一维数组 / 二维矩阵（DP 表）/ 图 / 文字标注 */
export type PanelKind = 'array' | 'matrix' | 'graph' | 'text'

/** op 动作白名单（服务端 prompt 与前端校验共用同一份口径） */
export type OpAction =
  /** 选中若干下标/节点（蓝色描边）：双指针的当前位置、图遍历的当前节点 */
  | 'select'
  /** 高亮（琥珀底）：本轮正在比较/转移的元素 */
  | 'highlight'
  /** 标记为已完成（绿色）：DP 表已算出的格子、已访问节点 */
  | 'patch'
  /** 清除高亮/选中，恢复普通样式 */
  | 'clear'
  /** 写入/覆盖值（数组元素、矩阵格子、图节点标签） */
  | 'setValue'
  /** 从面板中删除（数组下标 / 矩阵格子置空 / 图节点） */
  | 'delete'
  /** 移动一个指针到新下标（等价于「先删后建」的语法糖，保留指针 id） */
  | 'move'
  /** 图算法叠加：value = "bridges"|"mst"|"bipartite"|"sp"|"hull"|"tree"|"clear"
   *  idx = 最短路/其他需要端点的算法的 [起点, 终点?] */
  | 'algo'

/**
 * 一条画布事件。`t` 为判别字段；`id` 在**整条回复**内唯一（幂等重放的关键）。
 *
 * 全部事件都是可选字段尽量宽松：AI 写错一个字段只影响该条指令（fold 时跳过），
 * 不炸整块——这是 parse 层「坏行跳过」策略的类型侧配合。
 */
export type CanvasEvent =
  | ArrayEvent
  | MatrixEvent
  | GraphEvent
  | TextEvent
  | PtrEvent
  | OpEvent

/** 面板创建：一维数组 */
export interface ArrayEvent {
  t: 'array'
  id: string
  /** 面板标题（如「样例 1」「dp 数组」），可省略 */
  title?: string
  /** 初始值；元素允许是字符串或数字，`null` 渲染为空格子 */
  values: Array<string | number | null>
}

/** 面板创建：二维矩阵（DP 表最常用）。rows/cols 由 parse 层从显式值或行列名/铺值推导，恒有值 */
export interface MatrixEvent {
  t: 'matrix'
  id: string
  title?: string
  rows: number
  cols: number
  /** 行/列表头（长度与 rows/cols 一致时生效） */
  rowLabels?: string[]
  colLabels?: string[]
  /** 行优先铺值（二维嵌套形式由 parse 层铺平）；不足的格子补 `null`，超出截断 */
  values?: Array<string | number | null>
}

/** 面板创建：图。AI 只给节点 id 与边表，布局由前端决定（不给坐标也可） */
export interface GraphEvent {
  t: 'graph'
  id: string
  title?: string
  /** 节点：id 必须唯一，label 缺省用 id；weight 可选（显示在节点旁）；
   *  x/y 可选（几何题给坐标，y 轴向上）；fx/fy 可选（钉住不参与力导向） */
  nodes: Array<{
    id: string
    label?: string
    weight?: number
    x?: number
    y?: number
    fx?: number
    fy?: number
  }>
  /** 无向/有向边：`[u, v, w?]`，u/v 为节点 id（不存在的边端点在 fold 时丢弃）；
   *  同一对节点多条边 = 重边（渲染为并行曲线）；`[u,u]` = 自环 */
  edges: Array<[string, string] | [string, string, number]>
  /** 布局：force（力导向，默认）/ circle / tree（需 root）/ bipartite / grid。
   *  任一节点给了 x/y 时默认用坐标（geometry 感知） */
  layout?: 'force' | 'circle' | 'tree' | 'bipartite' | 'grid'
  /** 有向图（边画箭头）；缺省无向 */
  directed?: boolean
  /** 树布局的根节点 id */
  root?: string
}

/** 面板创建：文字标注（支持 KaTeX 行内公式，渲染复用现有 katex 依赖） */
export interface TextEvent {
  t: 'text'
  id: string
  title?: string
  /** 正文；`$…$` 会被 KaTeX 渲染为行内公式 */
  body: string
}

/** 指针：附加在某面板上的箭头标签（双指针 / 快慢指针 / 当前行列） */
export interface PtrEvent {
  t: 'ptr'
  id: string
  /** 目标面板 id（须已创建；未创建的指针在 fold 时丢弃） */
  panel: string
  /** 数组下标或矩阵线性下标（行优先） */
  at: number
  /** 指针名（如 L / R / slow），1-4 字符 */
  label: string
  /** CSS 颜色（缺省用主题色）；AI 常给十六进制，非法值回退主题色 */
  color?: string
}

/** 面板操作：对已有面板执行一个动作 */
export interface OpEvent {
  t: 'op'
  id: string
  /** 目标面板 id */
  panel: string
  act: OpAction
  /** select/highlight/patch/clear/delete 的目标下标（数组）或线性下标（矩阵）或节点 id（图） */
  idx?: Array<number | string>
  /** setValue 的新值 / move 之外的动作备注（显示在面板底部状态行） */
  value?: string | number | null
  /** move：把指针 `ptr` 移到 `to` */
  ptr?: string
  to?: number
  /** 本步的一句话说明（如「a[0]==a[4] ✓」），面板底部灰字展示 */
  note?: string
}

/* ============================ 渲染态（fold 的产物） ============================ */

/** 图节点的渲染态（坐标由前端布局器算出，不在协议里） */
export interface GraphNodeView {
  id: string
  label: string
  weight?: number
  x: number
  y: number
  /** 钉住（不参与力导向重排）；给了 fx/fy 或几何坐标时为 true */
  pinned: boolean
  selected: boolean
  highlighted: boolean
  patched: boolean
  /** 算法叠加的小徽章（如「割」「C」「S」） */
  badge?: string
}

/** 图边的渲染态 */
export interface GraphEdgeView {
  u: string
  v: string
  weight?: number
  /** 两端均 patched 时视为已走过（渲染为实线加粗） */
  traversed: boolean
  /** 算法叠加高亮（桥/MST/最短路/凸包边）：加粗 + 品牌色 */
  algoHit?: boolean
  /** 同一对节点的第几条边（0 基）与该对总边数：渲染并行曲线 */
  multiIdx?: number
  multiCount?: number
}

/** 图面板渲染态 */
export interface GraphPanelState {
  kind: 'graph'
  id: string
  title?: string
  nodes: GraphNodeView[]
  edges: GraphEdgeView[]
  note?: string
  /** 有向图：边画箭头 */
  directed?: boolean
  /** 算法叠加结果的一句总结（显示在面板底部） */
  algoSummary?: string
  /** 凸包顶点 id 序列（几何模式）：渲染为闭合多边形 */
  hull?: string[]
}

/** 数组面板渲染态 */
export interface ArrayPanelState {
  kind: 'array'
  id: string
  title?: string
  /** 与创建时等长；null = 已被 delete */
  values: Array<string | number | null>
  selected: Set<number>
  highlighted: Set<number>
  patched: Set<number>
  /** 附加在本面板的指针（保持创建顺序） */
  ptrs: Array<{ id: string; at: number; label: string; color: string }>
  note?: string
}

/** 矩阵面板渲染态 */
export interface MatrixPanelState {
  kind: 'matrix'
  id: string
  title?: string
  rows: number
  cols: number
  rowLabels: string[]
  colLabels: string[]
  /** 行优先 rows*cols；null = 空/已删 */
  values: Array<string | number | null>
  selected: Set<number>
  highlighted: Set<number>
  patched: Set<number>
  ptrs: Array<{ id: string; at: number; label: string; color: string }>
  note?: string
}

/** 文字面板渲染态 */
export interface TextPanelState {
  kind: 'text'
  id: string
  title?: string
  body: string
}

/** 面板渲染态的统一类型（组件按 kind 分派） */
export type PanelState = ArrayPanelState | MatrixPanelState | GraphPanelState | TextPanelState

/** 指针默认色板：AI 未给 color 时按创建顺序取用（主题色系，暗/亮主题都清晰） */
export const PTR_COLOR_FALLBACK = ['#52c41a', '#fa8c16', '#1677ff', '#eb2f96'] as const
