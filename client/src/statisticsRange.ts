/** Dashboard date ranges are local calendar days; API bounds are absolute instants. */
export type StatisticsPeriod = 'all' | 'year' | 'halfyear' | 'quarter' | 'month' | 'fortnight' | 'custom'
export interface StatisticsRange { period: StatisticsPeriod; from?: string; to?: string }
export interface StatisticsBounds { from?: string; to?: string }
export const STATISTICS_PERIODS = [
  { value: 'all', label: '生涯' }, { value: 'year', label: '近一年' },
  { value: 'halfyear', label: '近半年' },
  { value: 'quarter', label: '近三个月' }, { value: 'month', label: '近一个月' },
  { value: 'fortnight', label: '近两周' }, { value: 'custom', label: '自定义' },
] as const
const KEY = 'icpc-statistics-range-v1'

export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
function parseDay(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null
  const [y, m, d] = raw.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  return localDateKey(date) === raw ? date : null
}
export function normalizeStatisticsRange(raw: unknown): StatisticsRange {
  if (!raw || typeof raw !== 'object') return { period: 'all' }
  const value = raw as StatisticsRange
  if (!STATISTICS_PERIODS.some(p => p.value === value.period)) return { period: 'all' }
  if (value.period !== 'custom') return { period: value.period }
  if (!parseDay(value.from) || !parseDay(value.to) || value.from! > value.to!) return { period: 'all' }
  return { period: 'custom', from: value.from, to: value.to }
}
export function loadStatisticsRange(): StatisticsRange {
  try { return normalizeStatisticsRange(JSON.parse(localStorage.getItem(KEY) ?? 'null')) }
  catch { return { period: 'all' } }
}
export function saveStatisticsRange(range: StatisticsRange): void {
  try { localStorage.setItem(KEY, JSON.stringify(normalizeStatisticsRange(range))) } catch { /* storage is optional */ }
}
export function statisticsBounds(range: StatisticsRange, now = new Date()): StatisticsBounds {
  if (range.period === 'all') return {}
  let from: Date
  let to: Date
  if (range.period === 'custom') {
    from = parseDay(range.from)!
    to = parseDay(range.to)!
    if (!from || !to || from > to) return {}
  } else {
    const days = { year: 365, halfyear: 183, quarter: 90, month: 30, fortnight: 14 }[range.period]
    to = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - days + 1)
  }
  const until = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1)
  return { from: from.toISOString(), to: new Date(until.getTime() - 1).toISOString() }
}
export function withStatisticsRange(url: string, bounds: StatisticsBounds): string {
  const p = new URLSearchParams()
  if (bounds.from) p.set('from', bounds.from)
  if (bounds.to) p.set('to', bounds.to)
  return p.size ? `${url}${url.includes('?') ? '&' : '?'}${p}` : url
}
