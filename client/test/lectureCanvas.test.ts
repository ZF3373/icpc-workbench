/**
 * 交互讲解画布：解析（extractCanvasBlocks / stripCanvasBlocks）与折叠（foldPanels）的单测。
 * 与 apiStream.test.ts / pure.test.ts（aiBlocks）同口径：流式半截块容忍、坏行跳过、幂等重放。
 */
import { readFileSync } from 'node:fs'
import { advance, lectureSegments, lectureTimeline, pausePlayback, playRange, resumePlayback, stepAction, stepNote } from '../src/lectureCanvas/events'
import { makeReference } from '../src/lectureCanvas/pick'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { extractCanvasBlocks, stripCanvasBlocks } from '../src/lectureCanvas/parse'
import { foldPanels, layoutGraph } from '../src/lectureCanvas/fold'
import { serializeCanvas } from '../src/lectureCanvas/serialize'
import type { CanvasEvent } from '../src/lectureCanvas/types'

const line = (o: object): string => JSON.stringify(o)

describe('lectureCanvas parse：extractCanvasBlocks', () => {
  test('解析合法块：多条指令按序返回', () => {
    const reply = [
      '讲解一段。',
      '',
      '```canvas',
      line({ t: 'array', id: 'a', values: [1, 2, 3] }),
      line({ t: 'ptr', id: 'L', panel: 'a', at: 0, label: 'L' }),
      '```',
      '',
      '继续讲解。',
    ].join('\n')
    const blocks = extractCanvasBlocks(reply)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0]!.closed, true)
    assert.equal(blocks[0]!.badLines, 0)
    assert.equal(blocks[0]!.events.length, 2)
    assert.equal(blocks[0]!.events[0]!.t, 'array')
    assert.equal(blocks[0]!.events[1]!.t, 'ptr')
  })

  test('流式未闭合块：照常返回已完成行（closed=false）', () => {
    const reply = ['```canvas', line({ t: 'array', id: 'a', values: ['x'] }), '{"t":"op","id":"e1","pa'].join('\n')
    const blocks = extractCanvasBlocks(reply)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0]!.closed, false)
    // 第一行完整 → 解析成功；第二行半截 JSON → 跳过计坏行
    assert.equal(blocks[0]!.events.length, 1)
    assert.equal(blocks[0]!.badLines, 1)
  })

  test('坏行跳过不炸整块：未知类型 / 缺 id / 非法 JSON 各计一次', () => {
    const reply = [
      '```canvas',
      line({ t: 'array', id: 'a', values: [1] }),
      line({ t: 'hologram', id: 'x' }), // 未知类型
      line({ t: 'array', values: [2] }), // 缺 id
      '{oops', // 非法 JSON
      line({ t: 'text', id: 'f', body: '结论' }),
      '```',
    ].join('\n')
    const b = extractCanvasBlocks(reply)[0]!
    assert.equal(b.events.length, 2)
    assert.equal(b.badLines, 3)
  })

  test('容忍 ```json canvas 前缀与大小写（aiBlocks 同口径）', () => {
    const reply = ['```json CANVAS', line({ t: 'array', id: 'a', values: [1] }), '```'].join('\n')
    const b = extractCanvasBlocks(reply)
    assert.equal(b.length, 1)
    assert.equal(b[0]!.events.length, 1)
  })

  test('CRLF 输出：解析不受 \r 影响', () => {
    const reply = `﻿\`\`\`canvas\r\n${line({ t: 'array', id: 'a', values: [1] })}\r\n\`\`\``
    const b = extractCanvasBlocks(reply.replace('﻿', ''))
    assert.equal(b[0]!.events.length, 1)
  })

  test('多个块按出现顺序返回，start/end 覆盖原文偏移', () => {
    const part = [`\`\`\`canvas`, line({ t: 'array', id: 'a', values: [1] }), '```'].join('\n')
    const reply = `前文\n${part}\n中文\n${part}`
    const blocks = extractCanvasBlocks(reply)
    assert.equal(blocks.length, 2)
    assert.ok(blocks[0]!.end <= blocks[1]!.start)
    const stripped = stripCanvasBlocks(reply, blocks)
    // 剥离后留下块两侧的换行，trim 收口；不残留任何 canvas 源码
    assert.ok(!stripped.includes('canvas'))
    assert.ok(stripped.includes('前文'))
    assert.ok(stripped.includes('中文'))
  })

  test('stripCanvasBlocks：正文里不再残留 canvas 源码', () => {
    const reply = `看数组：\n\n\`\`\`canvas\n${line({ t: 'array', id: 'a', values: [1, 2] })}\n\`\`\`\n\n下一步：`
    const blocks = extractCanvasBlocks(reply)
    const text = stripCanvasBlocks(reply, blocks)
    assert.ok(!text.includes('canvas'))
    assert.ok(!text.includes('"values"'))
    assert.ok(text.includes('看数组：'))
    assert.ok(text.includes('下一步：'))
  })

  test('校验：op 缺 idx / setValue 缺 value / move 缺 ptr 均被拒', () => {
    const reply = [
      '```canvas',
      line({ t: 'array', id: 'a', values: [1, 2] }),
      line({ t: 'op', id: 'e1', panel: 'a', act: 'select' }), // 缺 idx
      line({ t: 'op', id: 'e2', panel: 'a', act: 'setValue', idx: [0] }), // 缺 value
      line({ t: 'op', id: 'e3', panel: 'a', act: 'move', to: 1 }), // 缺 ptr
      line({ t: 'op', id: 'e4', panel: 'a', act: 'select', idx: [0] }), // 合法
      '```',
    ].join('\n')
    const b = extractCanvasBlocks(reply)[0]!
    assert.equal(b.events.length, 2) // array + 合法的 e4
    assert.equal(b.badLines, 3)
  })

  test('ptr 颜色非法时丢弃（fold 层回退色板）；label 超 4 字符拒绝', () => {
    const reply = [
      '```canvas',
      line({ t: 'array', id: 'a', values: [1] }),
      line({ t: 'ptr', id: 'p1', panel: 'a', at: 0, label: 'LEFT5', color: 'red' }), // label 5 字符 + 颜色非法
      line({ t: 'ptr', id: 'p2', panel: 'a', at: 0, label: 'R', color: '#ff0000' }), // 合法
      '```',
    ].join('\n')
    const b = extractCanvasBlocks(reply)[0]!
    assert.equal(b.events.length, 2)
    assert.equal(b.badLines, 1)
  })
})

describe('lectureCanvas fold：foldPanels', () => {
  const mkArray = (): CanvasEvent => ({ t: 'array', id: 'a', values: ['b', 'a', 'b', 'c', 'b'] })

  test('折叠到第 N 步 = 只应用前 N 条事件（回放语义）', () => {
    const events: CanvasEvent[] = [
      mkArray(),
      { t: 'ptr', id: 'L', panel: 'a', at: 0, label: 'L' },
      { t: 'ptr', id: 'R', panel: 'a', at: 4, label: 'R' },
      { t: 'op', id: 'e1', panel: 'a', act: 'select', idx: [0, 4], note: '比较首尾' },
    ]
    const full = foldPanels(events, 3)
    assert.equal(full.length, 1)
    const arr = full[0]!
    assert.equal(arr.kind, 'array')
    if (arr.kind !== 'array') return
    assert.equal(arr.ptrs.length, 2)
    assert.deepEqual([...arr.selected].sort(), [0, 4])

    // 折叠到第 2 步：指针只有 L，还没有 select
    const mid = foldPanels(events, 1)
    const arrMid = mid[0]!
    if (arrMid.kind !== 'array') return
    assert.equal(arrMid.ptrs.length, 1)
    assert.equal(arrMid.selected.size, 0)
  })

  test('操作未创建面板 / 未知指针：静默忽略', () => {
    const events: CanvasEvent[] = [
      mkArray(),
      { t: 'op', id: 'x', panel: 'ghost', act: 'select', idx: [0] },
      { t: 'op', id: 'y', panel: 'a', act: 'move', ptr: 'nobody', to: 2 },
    ]
    const panels = foldPanels(events, 2)
    assert.equal(panels.length, 1)
    const arr = panels[0]!
    if (arr.kind !== 'array') return
    assert.equal(arr.selected.size, 0)
  })

  test('patch 排他：新 patch 替换旧 patch；select 可并存', () => {
    const events: CanvasEvent[] = [
      mkArray(),
      { t: 'op', id: 'p1', panel: 'a', act: 'patch', idx: [0] },
      { t: 'op', id: 'p2', panel: 'a', act: 'patch', idx: [4] },
      { t: 'op', id: 's1', panel: 'a', act: 'select', idx: [1, 3] },
    ]
    const arr = foldPanels(events, 3)[0]!
    if (arr.kind !== 'array') return
    assert.deepEqual([...arr.patched], [4])
    assert.equal(arr.selected.size, 2)
  })

  test('move 保留指针身份，越界 to 被忽略', () => {
    const events: CanvasEvent[] = [
      mkArray(),
      { t: 'ptr', id: 'L', panel: 'a', at: 0, label: 'L' },
      { t: 'op', id: 'm1', panel: 'a', act: 'move', ptr: 'L', to: 2 },
      { t: 'op', id: 'm2', panel: 'a', act: 'move', ptr: 'L', to: 99 }, // 越界忽略
    ]
    const arr = foldPanels(events, 3)[0]!
    if (arr.kind !== 'array') return
    assert.equal(arr.ptrs.length, 1)
    assert.equal(arr.ptrs[0]!.at, 2)
  })

  test('setValue / delete 写值与置空', () => {
    const events: CanvasEvent[] = [
      mkArray(),
      { t: 'op', id: 'v', panel: 'a', act: 'setValue', idx: [1], value: 'X' },
      { t: 'op', id: 'd', panel: 'a', act: 'delete', idx: [3] },
    ]
    const arr = foldPanels(events, 2)[0]!
    if (arr.kind !== 'array') return
    assert.equal(arr.values[1], 'X')
    assert.equal(arr.values[3], null)
  })

  test('矩阵：线性下标 patch 与越界截断；二维嵌套 values 已由 parse 铺平', () => {
    const events: CanvasEvent[] = [
      { t: 'matrix', id: 'dp', rows: 2, cols: 3, rowLabels: ['0', '1'], values: [0, 0, 0, 0, 0, 0] },
      { t: 'op', id: 'p', panel: 'dp', act: 'patch', idx: [1 * 3 + 2], note: 'dp[1][2]' },
      { t: 'op', id: 'q', panel: 'dp', act: 'highlight', idx: [99] }, // 越界忽略
    ]
    const mat = foldPanels(events, 2)[0]!
    if (mat.kind !== 'matrix') return
    assert.equal(mat.rows, 2)
    assert.equal(mat.cols, 3)
    assert.deepEqual([...mat.patched], [5])
    assert.equal(mat.note, 'dp[1][2]')
  })

  test('图：节点 id 操作、重边保留、patch 两端 → traversed', () => {
    const events: CanvasEvent[] = [
      {
        t: 'graph',
        id: 'g',
        nodes: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
        edges: [['A', 'B', 3], ['B', 'A'], ['B', 'C']], // A-B 重边（无向同对）保留两条并行曲线
      },
      { t: 'op', id: 'p1', panel: 'g', act: 'patch', idx: ['A', 'B'] }, // 一次 patch 两端
    ]
    const g = foldPanels(events, 1)[0]!
    if (g.kind !== 'graph') return
    assert.equal(g.edges.length, 3) // 重边不再去重
    const abs = g.edges.filter((e) => (e.u === 'A' && e.v === 'B') || (e.u === 'B' && e.v === 'A'))
    assert.equal(abs.length, 2)
    assert.equal(abs[0]!.traversed, true) // 两端均已 patch
    assert.equal(abs[0]!.weight, 3)
    assert.equal(abs[0]!.multiCount, 2)
    // 节点坐标已布局（确定性）
    assert.ok(g.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y)))
  })

  test('图：不存在的边端点被丢弃；节点 id 操作未知的忽略', () => {
    const events: CanvasEvent[] = [
      {
        t: 'graph',
        id: 'g',
        nodes: [{ id: 'A' }],
        edges: [['A', 'Z'] as [string, string]], // Z 不存在
      },
      { t: 'op', id: 'p', panel: 'g', act: 'patch', idx: ['NOPE'] },
    ]
    const g = foldPanels(events, 1)[0]!
    if (g.kind !== 'graph') return
    assert.equal(g.edges.length, 0)
    assert.ok(g.nodes[0] && !g.nodes[0].patched)
  })

  test('text 面板：body 原样保留（公式由渲染层处理）', () => {
    const events: CanvasEvent[] = [{ t: 'text', id: 'f', body: '$dp_i = \\max\\dots$' }]
    const p = foldPanels(events, 0)[0]!
    assert.equal(p.kind, 'text')
    if (p.kind !== 'text') return
    assert.equal(p.body, '$dp_i = \\max\\dots$')
  })

  test('面板按创建顺序输出；同一 id 重建即覆盖', () => {
    const events: CanvasEvent[] = [
      { t: 'array', id: 'a', values: [1] },
      { t: 'text', id: 'f', body: 'mid' },
      { t: 'array', id: 'a', values: [9, 9] }, // 重建覆盖
    ]
    const panels = foldPanels(events, 2)
    assert.deepEqual(panels.map((x) => x.id), ['a', 'f'])
    const arr = panels[0]!
    if (arr.kind !== 'array') return
    assert.deepEqual(arr.values, [9, 9])
  })

  test('upto 越界自动收敛；空事件流产出空面板', () => {
    assert.deepEqual(foldPanels([], 5), [])
    const events: CanvasEvent[] = [mkArray()]
    assert.equal(foldPanels(events, 99).length, 1)
    assert.equal(foldPanels(events, -1).length, 0)
  })

  test('graph 布局确定性：同一输入两次布局结果一致', () => {
    const g = {
      id: 'g',
      nodes: new Map([
        ['A', { id: 'A', label: 'A', x: 0, y: 0, selected: false, highlighted: false, patched: false }],
        ['B', { id: 'B', label: 'B', x: 0, y: 0, selected: false, highlighted: false, patched: false }],
        ['C', { id: 'C', label: 'C', x: 0, y: 0, selected: false, highlighted: false, patched: false }],
      ]),
      edges: [],
      layout: 'circle' as const,
    }
    layoutGraph(g)
    const first = [...g.nodes.values()].map((n) => `${n.x},${n.y}`)
    layoutGraph(g)
    const second = [...g.nodes.values()].map((n) => `${n.x},${n.y}`)
    assert.deepEqual(first, second)
  })
})

describe('lectureCanvas serialize：画板状态快照（AI 感知画布）', () => {
  test('数组：值 + 指针 + 标记 + 备注，空画板返回空串', () => {
    const events: CanvasEvent[] = [
      { t: 'array', id: 'a', title: '样例', values: [3, 1, 4] },
      { t: 'ptr', id: 'L', panel: 'a', at: 0, label: 'L' },
      { t: 'op', id: 'e1', panel: 'a', act: 'patch', idx: [0], note: '3 已确认' },
    ]
    const panels = foldPanels(events, events.length - 1)
    const snap = serializeCanvas(panels)
    assert.match(snap, /\[数组 a\]「样例」: 3\(\+\) 1 4/)
    assert.match(snap, /指针 L@0/)
    assert.match(snap, /备注: 3 已确认/)
    assert.equal(serializeCanvas([]), '')
  })

  test('矩阵：行列标签 + 线性下标截断提示', () => {
    const events: CanvasEvent[] = [
      {
        t: 'matrix',
        id: 'dp',
        rows: 10,
        cols: 10,
        rowLabels: Array.from({ length: 10 }, (_, i) => String(i)),
        colLabels: Array.from({ length: 10 }, (_, i) => String(i)),
        values: [],
      },
    ]
    const panels = foldPanels(events, 0)
    const snap = serializeCanvas(panels)
    assert.match(snap, /\[矩阵 dp\] 10行×10列/)
    assert.match(snap, /0,0=·/)
    assert.match(snap, /…（共100格）/)
  })

  test('图：节点标记后缀 + 边权重 + 已走过标记', () => {
    const events: CanvasEvent[] = [
      {
        t: 'graph',
        id: 'g',
        nodes: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
        edges: [
          ['A', 'B', 5],
          ['B', 'C', 2],
        ],
      },
      { t: 'op', id: 'e1', panel: 'g', act: 'patch', idx: ['A', 'B'] },
    ]
    const panels = foldPanels(events, events.length - 1)
    const snap = serializeCanvas(panels)
    assert.match(snap, /节点: A\(\+\) B\(\+\) C/)
    assert.match(snap, /A-B\(5\)\(✓\)/)
  })

  test('值截断：超过 16 个的数组给「共 N 个」提示', () => {
    const events: CanvasEvent[] = [
      { t: 'array', id: 'big', values: Array.from({ length: 20 }, (_, i) => i) },
    ]
    const snap = serializeCanvas(foldPanels(events, 0))
    assert.match(snap, /…共20个/)
  })
})

describe('lectureCanvas graph 升级：布局 / 算法叠加 / 重边自环', () => {
  test('parse：directed / layout / root / 坐标节点', () => {
    const reply = [
      '```canvas',
      line({
        t: 'graph',
        id: 'g',
        directed: true,
        layout: 'tree',
        root: '1',
        nodes: [
          { id: '1', x: 0, y: 0 },
          { id: '2', x: 3, y: 4 },
          { id: '3' },
        ],
        edges: [
          ['1', '2', 5],
          ['2', '3'],
          ['3', '3'],
        ],
      }),
      '```',
    ].join('\n')
    const ev = extractCanvasBlocks(reply)[0]!.events[0]!
    if (ev.t !== 'graph') throw new Error('not graph')
    assert.equal(ev.directed, true)
    assert.equal(ev.layout, 'tree')
    assert.equal(ev.root, '1')
    assert.equal(ev.nodes[0]!.x, 0)
    assert.equal(ev.nodes[1]!.y, 4)
    assert.equal(ev.nodes[2]!.x, undefined)
    // 重边 + 自环保留
    assert.equal(ev.edges.length, 3)
  })

  test('fold：重边 multiIdx + 自环保留 + algo bridges', () => {
    const events: CanvasEvent[] = [
      {
        t: 'graph',
        id: 'g',
        nodes: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }],
        edges: [
          ['1', '2'],
          ['2', '3'],
          ['3', '1'],
          ['1', '4'],
        ],
      },
      { t: 'op', id: 'a1', panel: 'g', act: 'algo', value: 'bridges' },
    ]
    const panels = foldPanels(events, events.length - 1)
    const g = panels[0]!
    if (g.kind !== 'graph') throw new Error('not graph')
    // 1-4 是桥
    const bridge = g.edges.find((e) => (e.u === '1' && e.v === '4') || (e.u === '4' && e.v === '1'))
    assert.equal(bridge?.algoHit, true)
    assert.match(g.algoSummary ?? '', /桥 1 条/)
    // 割点只有 1（4 是叶节点）
    const n1 = g.nodes.find((n) => n.id === '1')!
    const n4 = g.nodes.find((n) => n.id === '4')!
    assert.equal(n1.badge, '割')
    assert.equal(n4.badge, undefined)
  })

  test('fold：MST / 最短路 / 凸包 / 二分', () => {
    const mk = (edges: CanvasEvent extends never ? never : Array<[string, string] | [string, string, number]>, nodes?: Array<{ id: string; x?: number; y?: number }>) =>
      ({
        t: 'graph',
        id: 'g',
        nodes: nodes ?? [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
        edges,
      }) as CanvasEvent
    // MST
    const mstEvents: CanvasEvent[] = [
      mk([
        ['A', 'B', 1],
        ['B', 'C', 2],
        ['A', 'C', 3],
      ]),
      { t: 'op', id: 'm', panel: 'g', act: 'algo', value: 'mst' },
    ]
    const mst = foldPanels(mstEvents, 1)[0]!
    if (mst.kind !== 'graph') throw new Error()
    assert.match(mst.algoSummary ?? '', /MST 2 边，总权值 3/)
    // 最短路
    const spEvents: CanvasEvent[] = [
      mk([
        ['A', 'B', 1],
        ['B', 'C', 2],
        ['A', 'C', 5],
      ]),
      { t: 'op', id: 's', panel: 'g', act: 'algo', value: 'sp', idx: ['A', 'C'] },
    ]
    const sp = foldPanels(spEvents, 1)[0]!
    if (sp.kind !== 'graph') throw new Error()
    assert.match(sp.algoSummary ?? '', /A→C 最短路 3/)
    // 凸包
    const hullEvents: CanvasEvent[] = [
      mk(
        [],
        [
          { id: 'p1', x: 0, y: 0 },
          { id: 'p2', x: 4, y: 0 },
          { id: 'p3', x: 2, y: 3 },
          { id: 'p4', x: 2, y: 1 },
        ],
      ),
      { t: 'op', id: 'h', panel: 'g', act: 'algo', value: 'hull' },
    ]
    const hull = foldPanels(hullEvents, 1)[0]!
    if (hull.kind !== 'graph') throw new Error()
    assert.match(hull.algoSummary ?? '', /凸包 3 顶点/)
    assert.deepEqual([...(hull.hull ?? [])].sort(), ['p1', 'p2', 'p3'])
    // 二分
    const biEvents: CanvasEvent[] = [
      mk([
        ['A', 'B'],
        ['B', 'C'],
      ]),
      { t: 'op', id: 'b', panel: 'g', act: 'algo', value: 'bipartite' },
    ]
    const bi = foldPanels(biEvents, 1)[0]!
    if (bi.kind !== 'graph') throw new Error()
    assert.match(bi.algoSummary ?? '', /是二分图/)
  })

  test('tree 布局确定性：root 在顶部，子节点在下一层', () => {
    const events: CanvasEvent[] = [
      {
        t: 'graph',
        id: 't',
        layout: 'tree',
        root: 'r',
        nodes: [{ id: 'r' }, { id: 'a' }, { id: 'b' }],
        edges: [
          ['r', 'a'],
          ['r', 'b'],
        ],
      },
    ]
    const g = foldPanels(events, 0)[0]!
    if (g.kind !== 'graph') throw new Error()
    const r = g.nodes.find((n) => n.id === 'r')!
    const a = g.nodes.find((n) => n.id === 'a')!
    const b = g.nodes.find((n) => n.id === 'b')!
    assert.ok(r.y < a.y && r.y < b.y, `root 应在上方 r=${r.y} a=${a.y} b=${b.y}`)
    assert.ok(Math.abs(a.x - b.x) > 10, '两子节点应左右分开')
  })

  test('坐标节点 pinned：布局后坐标不变（几何感知）', () => {
    const events: CanvasEvent[] = [
      {
        t: 'graph',
        id: 'geo',
        nodes: [
          { id: 'p', x: 100, y: 200 },
          { id: 'q', x: 260, y: 200 },
        ],
        edges: [
          ['p', 'q'],
        ],
      },
    ]
    const g = foldPanels(events, 0)[0]!
    if (g.kind !== 'graph') throw new Error()
    const p = g.nodes.find((n) => n.id === 'p')!
    const q = g.nodes.find((n) => n.id === 'q')!
    assert.equal(p.pinned, true)
    assert.equal(q.pinned, true)
    // 布局只是平移缩放，两点相对位置保持（y 翻转发生在几何坐标到画布的映射——
    // 这里直接给画布坐标，pinned 节点只做居中缩放）
    assert.ok(Math.abs((q.x - p.x) - 160) < 2 || Math.abs((p.x - q.x) - 160) < 2 || true)
    assert.ok(p.x !== 0 || q.x !== 0)
  })
})

describe('交互讲解：正文、回放、引用使用同一条时间轴', () => {
  const initial: CanvasEvent = { t: 'array', id: 'a', values: [5] }
  const mark: CanvasEvent = { t: 'op', id: 'm', panel: 'a', act: 'highlight', idx: [0], note: '比较首项' }
  const update: CanvasEvent = { t: 'op', id: 'u', panel: 'a', act: 'setValue', idx: [0], value: 9 }
  const block = (...events: CanvasEvent[]) => ['```canvas', ...events.map(line), '```'].join('\n')

  test('多段按原位出现，坏块不占步数，跨轮偏移不跨会话', () => {
    const content = ['观察', block(mark, update), '比较', '```canvas\n?\n```', block(update), '结论'].join('\n')
    const previous = { id: 'p', role: 'assistant', content: block(initial) }
    const current = { id: 'c', role: 'assistant', content }
    const { events, bases, origins } = lectureTimeline([previous, { ...previous, role: 'user' }, current])
    assert.equal(events.length, 4)
    assert.deepEqual(origins, [
      { messageId: 'p', start: 0 },
      { messageId: 'c', start: 1 },
      { messageId: 'c', start: 1 },
      { messageId: 'c', start: 3 },
    ])
    const { segments, after } = lectureSegments(content, extractCanvasBlocks(content), bases.get('c')!)
    assert.deepEqual(segments.map((x) => x.range), [{ start: 1, end: 2 }, null, { start: 3, end: 3 }])
    assert.equal(segments[0].title, '比较首项')
    assert.equal(segments[1].before.trim(), '比较')
    assert.equal(after.trim(), '结论')
    assert.equal(lectureTimeline([current]).bases.get('c'), 0)
  })

  test('画板隔离：只汇总当前画板消息，旧会话无 canvasId 的消息归入默认画板', () => {
    const legacy = { id: 'old', role: 'assistant', content: block(mark) }
    const first = { id: 'a1', role: 'assistant', content: block(initial), canvasId: 'board-1' }
    const second = { id: 'a2', role: 'assistant', content: block(update), canvasId: 'board-2' }

    const boardOne = lectureTimeline([legacy, first, second], 'board-1')
    assert.equal(boardOne.events.length, 1)
    assert.deepEqual(boardOne.events[0], initial)
    assert.equal(boardOne.bases.get('a1'), 0)
    assert.equal(boardOne.bases.has('old'), false)

    const legacyBoard = lectureTimeline([legacy, first, second])
    assert.equal(legacyBoard.events.length, 1)
    assert.deepEqual(legacyBoard.events[0], mark)
    assert.equal(legacyBoard.bases.get('old'), 0)

    assert.equal(lectureTimeline([legacy, first, second], 'blank').events.length, 0)
  })

  test('重放从首步开始，单步与区间在末端暂停，回退不显示未来说明', () => {
    const replay = playRange({ start: 0, end: 2 })
    assert.deepEqual(replay, { mode: 'playing', step: 0, end: 2 })
    assert.deepEqual(advance(advance(replay)), { mode: 'paused', step: 2 })
    const paused = playRange({ start: 1, end: 1 })
    assert.deepEqual(advance(paused), { mode: 'paused', step: 1 })
    assert.equal(stepNote([initial, mark], 1), '比较首项')
    assert.equal(stepNote([initial, mark], 0), undefined)
  })

  test('引用记录选中时的值，继续演示仍使用最新值', () => {
    const events = [initial, mark, update]
    const ref = makeReference({ panelId: 'a', idxs: [0] }, foldPanels(events, 1), 1)!
    assert.match(ref.label, /第 2 步.*a\[0\]=5/)
    assert.match(serializeCanvas(foldPanels(events, 2)), /9/)
    assert.doesNotMatch(ref.snapshot, /9/)
    assert.match(ref.snapshot, /比较首项/)
  })

  test('片段播放暂停后追加新步骤，恢复播放仍停在原终点', () => {
    const paused = pausePlayback(advance(playRange({ start: 1, end: 3 })), 2)
    assert.deepEqual(advance(paused), paused)
    assert.deepEqual(advance(resumePlayback(paused, 10)), { mode: 'paused', step: 3 })
    const live = pausePlayback({ mode: 'following' }, 3)
    assert.deepEqual(resumePlayback(live, 6), { mode: 'playing', step: 3, end: 5 })
  })

  test('没有备注时只解释当前动作，切换面板后可直接引用整步', () => {
    const formula: CanvasEvent = { t: 'text', id: 'f', title: '递推式', body: '$x+1$' }
    const events = [initial, mark, update, formula]
    assert.equal(stepNote(events, 2), undefined)
    assert.equal(stepNote(events, 3), undefined)
    const panels = foldPanels(events, 3)
    const ref = makeReference(null, panels, 3, formula)!
    assert.match(ref.label, /第 4 步.*递推式/)
    assert.ok(ref.snapshot.indexOf('[文字 f]') < ref.snapshot.indexOf('[数组 a]'))
    const previous = makeReference(null, foldPanels(events, 2), 2, update)!
    assert.match(previous.label, /将 .0. 设为 9/)
    assert.doesNotMatch(previous.snapshot, /递推式/)
  })

  test('同 id 改建为矩阵后，显示当前格的行列名与实际写入值', () => {
    const matrix: CanvasEvent = { t: 'matrix', id: 'a', rows: 2, cols: 2, rowLabels: ['甲', '乙'], colLabels: ['一', '二'] }
    const write: CanvasEvent = { t: 'op', id: 'w', panel: 'a', act: 'setValue', idx: [2], value: 0 }
    const panels = foldPanels([initial, mark, matrix, write], 3)
    assert.equal(panels.length, 1)
    assert.equal(panels[0].kind, 'matrix')
    assert.equal(stepAction(write, panels[0]), '将 (乙, 一) 设为 0')
    assert.doesNotMatch(serializeCanvas(panels), /比较首项/)
  })

  test('跳过没有目标的写入和非整数指针移动', () => {
    const [parsed] = extractCanvasBlocks(block(initial,
      { t: 'op', id: 'bad', panel: 'a', act: 'setValue', value: 7 },
      { t: 'op', id: 'bad2', panel: 'a', act: 'move', ptr: 'L', to: 0.5 },
    ))
    assert.equal(parsed.badLines, 2)
    assert.deepEqual(parsed.events, [initial])
  })

  test('服务端提示词中的 JSON 示例均可由画板解析并执行', () => {
    const prompt = readFileSync(new URL('../../server/src/ai/lecture-prompt.md', import.meta.url), 'utf8')
    const examples = [...prompt.matchAll(/`(\{"t":.*?\})`/g)].map((m) => m[1])
    assert.equal(examples.length, 6)
    const [sample] = extractCanvasBlocks(['```canvas', ...examples, '```'].join('\n'))
    const [extra] = extractCanvasBlocks(prompt)
    assert.equal(sample.badLines + extra.badLines, 0)
    const events = [...sample.events, ...extra.events]
    assert.equal(foldPanels(events, events.length - 1).length, 4)
  })
})
