/** 详情响应和历史库共用的原站提交号校验。部分 OJ 使用字符串，不能统一转成数字。 */
export function validRemoteId(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || /^(?:0+|-\d+|null|undefined|unknown|n\/a|-|manual:.*|true|false|nan)$/i.test(id)) return null;
  return id;
}
