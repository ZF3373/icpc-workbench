import { canonicalTag, expandTag } from '../../shared/src/index.ts'

const names: Record<string, string> = {
  Boruvka: '博鲁夫卡算法（Borůvka）', KMP: '克努特–莫里斯–普拉特匹配（KMP）',
  FFT: '快速傅里叶变换（FFT）', NTT: '数论变换（NTT）', LCA: '最近公共祖先（LCA）',
  '2-SAT': '二元可满足性（2-SAT）', 'meet-in-the-middle': '折半搜索', 'game theory': '博弈论',
  'hashing': '哈希', 'string suffix structures': '后缀结构', 'expression parsing': '表达式解析',
  'matrices': '矩阵', 'probabilities': '概率', 'interactive': '交互题',
};

const codeforcesNames: Record<string, string> = {
  '2-sat': '2-SAT 可满足性', 'binary search': '二分查找', 'bitmasks': '位运算',
  'brute force': '枚举与剪枝', 'chinese remainder theorem': '中国剩余定理', 'combinatorics': '组合数学',
  'constructive algorithms': '构造算法', 'data structures': '数据结构', 'dfs and similar': 'DFS 与回溯',
  'divide and conquer': '分治', 'dp': '动态规划', 'dsu': '并查集', 'fft': '快速傅里叶变换',
  'flows': '网络流', 'games': '博弈', 'geometry': '计算几何', 'graph matchings': '图匹配',
  'graphs': '图论', 'greedy': '贪心', 'hashing': '哈希', 'implementation': '模拟与实现',
  'interactive': '交互题', 'math': '数学', 'matrices': '矩阵', 'meet-in-the-middle': '折半搜索',
  'number theory': '数论', 'probabilities': '概率', 'shortest paths': '最短路', 'sortings': '排序',
  'string suffix structures': '后缀结构', 'strings': '字符串', 'ternary search': '三分查找',
  'trees': '树论', 'two pointers': '双指针', 'expression parsing': '表达式解析',
  'schedules': '调度', 'communication': '通信', '*special': '特殊题型（Codeforces 标记）',
};

export function topicLabel(tag: string): string {
  if (!tag) return '';
  if (Object.hasOwn(names, tag)) return names[tag];
  const translated = codeforcesNames[tag.toLocaleLowerCase()];
  if (translated) return translated;
  const canonical = canonicalTag(tag);
  return canonical !== tag || /[\u3400-\u9fff]/u.test(tag) ? canonical : '待归类 · ' + tag;
}

export function topicMatches(tag: string, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  return [topicLabel(tag), ...expandTag(tag)].some(value => value.toLocaleLowerCase().includes(needle));
}
