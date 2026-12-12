/**
 * 导出文档的分节序号：一、二、三……
 *
 * 模板导出按课程分类分块，分块标题沿用中文序号（与「一、基础算法」这类
 * 文档习惯一致）。分类数是个位数到十几，超出两位数的极端情况直接退化为
 * 阿拉伯数字，不为了凑齐中文数字去写一套复杂的读法。
 */
const DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'] as const;

export function chineseOrdinal(value: number): string {
  if (!Number.isInteger(value) || value <= 0) return String(value);
  if (value < 10) return DIGITS[value]!;
  if (value === 10) return '十';
  if (value < 20) return `十${DIGITS[value - 10]!}`;
  if (value < 100) {
    const tens = Math.floor(value / 10);
    const ones = value % 10;
    return `${DIGITS[tens]!}十${ones === 0 ? '' : DIGITS[ones]!}`;
  }
  return String(value);
}
