import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterNoiseTags, isNoiseTag } from '../src/analysis/tags.ts';
import { canonicalTag, codeOfTag } from '../../shared/src/index.ts';

// 标签全集以真实库存活 tag 全集校准（2026-09-30 快照：dev 库 ∪ 内置题库，631 个存活 tag）

test('isNoiseTag catches source/contest/year/region tags', () => {
  // 年份
  for (const t of ['1998', '2026', '2013']) assert.equal(isNoiseTag(t), true, t);
  // 赛事/来源
  for (const t of ['蓝桥杯省赛', 'NOIP 普及组', 'NOIP 提高组', '各省省选', '洛谷原创', '洛谷月赛', '洛谷比赛', 'NOI 导刊', '福建省历届夏令营', '蓝桥杯青少年组']) {
    assert.equal(isNoiseTag(t), true, t);
  }
  // 2026-09 校准补漏：梦熊比赛曾以 unmapped tag 身份冲进弱项 top（用户反馈）
  for (const t of [
    '梦熊比赛', '语言月赛', '省赛/邀请赛', '高校校赛', '传智杯', '科大国创杯',
    '入门赛', '初中活动', '科创活动', '集训队互测',
    'Google Kick Start', 'Google Code Jam', 'CSP-J 入门级', 'CSP-S 提高级',
    'CCPC', 'THUPC', 'THUSC', 'THUWC', 'EC Final', 'CSPro', 'Moscow Olympiad',
    'NAC', 'AGM', 'WF', 'NWRRC', 'SEERC', 'SWERC',
    'JOI（日本）', 'JOISC/JOIST（日本）', 'PA（波兰）', 'KOI（韩国）',
    'ROIR（俄罗斯）', 'ROI（俄罗斯）', 'UOI（乌克兰）', 'BalticOI（波罗的海）',
    'NordicOI（北欧）', 'EGOI（欧洲/女生）', 'CEOI（中欧）', 'COI（克罗地亚）',
    'CCO（加拿大）', 'CCC（加拿大）', 'MCC/MCO（马来西亚）', 'PO（瑞典）', 'KTSC（韩国）',
    '语言题', '过关题目',
  ]) {
    assert.equal(isNoiseTag(t), true, t);
  }
  // 地区/国际赛事
  for (const t of ['北京', '天津', '安徽', 'COCI（克罗地亚）', 'POI（波兰）', 'NERC/NEERC', 'USACO', 'eJOI（欧洲）', 'CERC', 'Code+', 'GESP', '信息与未来']) {
    assert.equal(isNoiseTag(t), true, t);
  }
  // 地区/承办城市（2026-09 校准补齐）
  for (const t of ['台湾', '香港', '澳门', '吉林', '辽宁', '云南', '江西', '南京', '西安', '成都', '杭州', '哈尔滨', '济南', '昆明', '青岛', '横浜', '首尔']) {
    assert.equal(isNoiseTag(t), true, t);
  }
  // CF 特殊题型标记 / 事务性标签
  for (const t of ['*special', '*2200', 'Special Judge', '提交答案', 'O2优化', '模板题', '入门']) {
    assert.equal(isNoiseTag(t), true, t);
  }
});

test('isNoiseTag keeps real algorithm tags', () => {
  for (const t of [
    '动态规划 DP', '线性 DP', '状压 DP', '背包 DP', '记忆化搜索',
    '图论', '最短路', '分治', '二分', '贪心', '构造', '枚举', '模拟',
    '离散化', '哈希 hashing', '线段树', '树状数组', '单调栈', '单调队列',
    '并查集', 'dsu', 'dp', 'greedy', 'graphs', 'math', 'interactive',
    '交互题', '组合数学', '素数判断', '高精度', '递推', '递归', '前缀和',
    '深度优先搜索 DFS', '广度优先搜索 BFS', '双指针 two-pointer', '倍增',
    'Fibonacci 数列', 'Catalan 数', 'KMP 算法', 'Floyd 算法', 'ST 表', 'STL',
    '期望', '逆元', '进制', '位运算', '排序', '剪枝', '搜索', '排列组合',
    '优先队列', '堆', '栈', '队列', '链表', '树形数据结构', '线性数据结构',
    '笛卡尔树', '最大公约数 gcd', '差分', '图遍历', '连通块', 'Ad-hoc',
    '字符串', '数学', '循环结构', '顺序结构',
    // 2026-09 校准回归：高频真实算法 tag 不得被新增来源关键词误杀
    '数学（综合）', '图论（综合）', '数据结构（综合）', '位运算技巧', '树论', '其它技巧',
    '深度优先搜索(DFS)', '广度优先搜索(BFS)', '莫队', '启发式合并',
  ]) {
    assert.equal(isNoiseTag(t), false, `误杀算法标签: ${t}`);
  }
});

test('filterNoiseTags removes noise and keeps order', () => {
  const tags = ['贪心', '2026', '蓝桥杯省赛', 'dp', '*special', '提交答案'];
  assert.deepEqual(filterNoiseTags(tags), ['贪心', 'dp']);
});

// ---------- 曙梦 OJ 题源标签（2026-11-30 全量 450 题校准） ----------

test('isNoiseTag: 曙梦题源/题单/章节标签不得混入算法画像', () => {
  for (const t of [
    'CSP', 'CCSP', '清华推研机试', '考研', '考研调剂', '校内推免', '校外推免',
    'DSA 补充练习', '机试精选练习', '环境测试', '系统测试',
    '其他', '算法基础', '客观题', '特殊题目', '工程应用',
    '第 01 章 绪论', '第 05 章 二叉树', '第 06 章 二叉搜索树',
    '第 11 章 图应用', '第 10 章 图',
  ]) {
    assert.equal(isNoiseTag(t), true, t);
  }
  // 算法标签不能被新增规则误杀
  for (const t of ['图结构', '树结构', '组合数学', '位图/bitset', 'Hashing']) {
    assert.equal(isNoiseTag(t), false, t);
  }
});

test('canonicalTag: 曙梦高频算法标签归并到现有知识点', () => {
  const cases: Array<[string, string, string]> = [
    ['图结构', '图论（综合）', 'graph.general'],
    ['树结构', '树上算法（综合）', 'tree.general'],
    ['组合数学', '组合计数', 'math.combinatorics'],
    ['位图/bitset', 'bitset 压位优化', 'misc.bitset'],
    ['Hashing', '字符串哈希', 'string.hash'],
    ['Dijkstra', '堆优化 Dijkstra', 'graph.dijkstra'],
    ['双指针扫描', '双指针', 'basic.two-pointers'],
    ['搜索与剪枝', 'DFS 与回溯', 'search.dfs-backtrack'],
    ['最小割', 'Dinic 最大流', 'graph.dinic'],
    ['Trie树', 'Trie', 'string.trie'],
    ['DFS序列', 'DFS 序与子树统计', 'tree.dfs-order'],
    ['快速数论变换 NTT', 'FFT / NTT', 'math.fft'],
    ['动态DP', '动态 DP', 'dp.dynamic'],
    ['wqs二分', 'WQS 二分', 'dp.wqs'],
    ['CDQ 分治', 'CDQ 分治与整体二分', 'misc.cdq-whole'],
    ['概率论', '期望 DP', 'dp.probability'],
    ['颜色段均摊/区间推平', '线段树', 'ds.segtree'],
    ['树的分治', '点分治', 'tree.centroid-decomp'],
    ['树的合并', '线段树合并', 'ds.segtree-merge'],
    ['优化建图', '分层图与拆点建模', 'graph.layered'],
    ['全排列', '枚举', 'basic.enumeration'],
    ['树上倍增', '倍增', 'basic.doubling'],
  ];
  for (const [raw, canonical, code] of cases) {
    assert.equal(canonicalTag(raw), canonical, raw);
    assert.equal(codeOfTag(raw), code, raw);
  }
});

test('purifyTags: 曙梦一条真实标签串只留下算法知识点', async () => {
  const { purifyTags } = await import('../src/import/problemWritePolicy.ts');
  assert.deepEqual(
    purifyTags([
      'CSP', '清华推研机试', '夏令营', '第 05 章 二叉树', '其他',
      '图结构', '树结构', '组合数学', '位图/bitset', 'Hashing',
    ]),
    ['图论（综合）', '树上算法（综合）', '组合计数', 'bitset 压位优化', '字符串哈希'],
  );
});
