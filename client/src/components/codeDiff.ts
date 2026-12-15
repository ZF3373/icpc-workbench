export interface DiffLine { kind: 'same' | 'add' | 'remove'; text: string }

/** Bounded local line comparison. Text never leaves the browser. */
export function compareCode(before: string, after: string): DiffLine[] {
  if (before.length > 120_000 || after.length > 120_000) throw new Error('每份代码最多 120,000 个字符');
  const a = before.replace(/\r\n?/g, '\n').split('\n');
  const b = after.replace(/\r\n?/g, '\n').split('\n');
  if (a.length > 500 || b.length > 500) throw new Error('每份代码最多比较 500 行，请截取相关函数');
  const width = b.length + 1;
  const lcs = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j]
        ? lcs[(i + 1) * width + j + 1] + 1
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const result: DiffLine[] = [];
  let i = 0; let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { result.push({ kind: 'same', text: a[i++] }); j++; }
    else if (i < a.length && (j === b.length || lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) result.push({ kind: 'remove', text: a[i++] });
    else result.push({ kind: 'add', text: b[j++] });
  }
  return result;
}
