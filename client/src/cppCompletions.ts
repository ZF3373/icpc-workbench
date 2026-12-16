import type { Completion } from '@codemirror/autocomplete'

/**
 * C++ 关键字与常用标准库名称。
 *
 * 只用于编辑体验（自动提示 / Tab 补全），不参与语法解析；按字母排序方便维护。
 */
export const CPP_COMPLETIONS: readonly Completion[] = [
  { label: '#include <bits/stdc++.h>', type: 'keyword', detail: '万能头文件' },
  { label: 'abs', type: 'function' },
  { label: 'auto', type: 'keyword' },
  { label: 'begin', type: 'function' },
  { label: 'bool', type: 'type' },
  { label: 'break', type: 'keyword' },
  { label: 'case', type: 'keyword' },
  { label: 'cerr', type: 'variable' },
  { label: 'char', type: 'type' },
  { label: 'cin', type: 'variable' },
  { label: 'class', type: 'keyword' },
  { label: 'const', type: 'keyword' },
  { label: 'constexpr', type: 'keyword' },
  { label: 'continue', type: 'keyword' },
  { label: 'cout', type: 'variable' },
  { label: 'deque', type: 'class' },
  { label: 'do', type: 'keyword' },
  { label: 'double', type: 'type' },
  { label: 'else', type: 'keyword' },
  { label: 'end', type: 'function' },
  { label: 'endl', type: 'variable' },
  { label: 'false', type: 'constant' },
  { label: 'first', type: 'property' },
  { label: 'float', type: 'type' },
  { label: 'for', type: 'keyword' },
  { label: 'if', type: 'keyword' },
  { label: 'int', type: 'type' },
  { label: 'long long', type: 'type' },
  { label: 'main', type: 'function' },
  { label: 'map', type: 'class' },
  { label: 'max', type: 'function' },
  { label: 'min', type: 'function' },
  { label: 'namespace', type: 'keyword' },
  { label: 'pair', type: 'class' },
  { label: 'priority_queue', type: 'class' },
  { label: 'queue', type: 'class' },
  { label: 'return', type: 'keyword' },
  { label: 'reverse', type: 'function' },
  { label: 'second', type: 'property' },
  { label: 'set', type: 'class' },
  { label: 'short', type: 'type' },
  { label: 'size', type: 'function' },
  { label: 'sort', type: 'function' },
  { label: 'stack', type: 'class' },
  { label: 'static', type: 'keyword' },
  { label: 'std', type: 'namespace' },
  { label: 'string', type: 'class' },
  { label: 'struct', type: 'keyword' },
  { label: 'swap', type: 'function' },
  { label: 'switch', type: 'keyword' },
  { label: 'template', type: 'keyword' },
  { label: 'true', type: 'constant' },
  { label: 'typename', type: 'keyword' },
  { label: 'unsigned', type: 'keyword' },
  { label: 'unordered_map', type: 'class' },
  { label: 'unordered_set', type: 'class' },
  { label: 'using namespace std;', type: 'keyword', detail: '常用命名空间' },
  { label: 'vector', type: 'class' },
  { label: 'void', type: 'type' },
  { label: 'while', type: 'keyword' },
]

const TRAILING_WORD = /#?[A-Za-z_][A-Za-z0-9_:]*$/

/** 把光标前文本结尾的 C++ 标识符拆出来（支持 `#include` 开头的预处理指令）。 */
export function cppWordBefore(text: string): { from: number; word: string } | null {
  const match = TRAILING_WORD.exec(text)
  if (!match) return null
  return { from: text.length - match[0].length, word: match[0] }
}

/** 当前前缀能匹配到的候选（大小写不敏感，仅供 Tab 行为判断与测试）。 */
export function cppCompletionCandidates(textBefore: string): string[] {
  const token = cppWordBefore(textBefore)
  if (!token || token.word === '') return []
  const prefix = token.word.toLowerCase()
  return CPP_COMPLETIONS
    .filter((option) => option.label.toLowerCase().startsWith(prefix))
    .map((option) => option.label)
}

/**
 * Tab 补全候选：完整关键字本身不算候选（例如 `for` / `do` 继续走正常缩进），
 * 前缀至少 2 个字符才触发，避免单字母频繁误补。
 */
export function cppTabCandidates(textBefore: string): string[] {
  const token = cppWordBefore(textBefore)
  if (!token || token.word.length < 2) return []
  const prefix = token.word.toLowerCase()
  if (CPP_COMPLETIONS.some((option) => option.label.toLowerCase() === prefix)) return []
  return cppCompletionCandidates(textBefore)
}

/**
 * Tab 直接补全的唯一候选。
 *
 * - 多个候选时返回 null，由编辑器打开候选列表让用户选择。
 */
export function cppTabSuggestion(textBefore: string): string | null {
  const candidates = cppTabCandidates(textBefore)
  return candidates.length === 1 ? candidates[0]! : null
}
