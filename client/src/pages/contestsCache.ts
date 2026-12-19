/**
 * 赛事中心的内存缓存：按请求键保存页面快照，限制条目数并按最近使用淘汰。
 * 新鲜期内直接命中；过期条目仍可先展示，再由调用方在后台静默刷新。
 */

export const CONTESTS_CACHE_TTL = 5 * 60_000

export interface ContestsCacheEntry<T> {
  at: number
  data: T
}

export interface ContestsCache<K, T> {
  get(key: K): ContestsCacheEntry<T> | undefined
  set(key: K, data: T, at?: number): void
  updateData(key: K, update: (data: T) => T): void
  updateAll(update: (data: T, key: K) => T): void
  delete(key: K): void
}

export interface InFlightRequest<T> {
  controller: AbortController
  promise: Promise<T>
}

export function createContestsCache<K, T>(limit: number): ContestsCache<K, T> {
  const maxEntries = Math.max(1, limit)
  const entries = new Map<K, ContestsCacheEntry<T>>()

  return {
    get(key) {
      const hit = entries.get(key)
      if (!hit) return undefined
      entries.delete(key)
      entries.set(key, hit)
      return hit
    },
    set(key, data, at = Date.now()) {
      entries.delete(key)
      entries.set(key, { at, data })
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next()
        if (oldest.done) break
        entries.delete(oldest.value)
      }
    },
    updateData(key, update) {
      const hit = entries.get(key)
      if (!hit) return
      entries.delete(key)
      entries.set(key, { at: hit.at, data: update(hit.data) })
    },
    updateAll(update) {
      for (const [key, entry] of entries) {
        entries.set(key, { at: entry.at, data: update(entry.data, key) })
      }
    },
    delete(key) {
      entries.delete(key)
    },
  }
}

export function isContestsCacheFresh<T>(
  entry: ContestsCacheEntry<T> | null | undefined,
  ttlMs = CONTESTS_CACHE_TTL,
  now = Date.now(),
): boolean {
  return entry !== null && entry !== undefined && now - entry.at < ttlMs
}

/**
 * 同键在途请求复用：切回尚未返回的页签时不会重复发请求；
 * force 时中止同键旧请求并发起新请求。请求完成由缓存层保存，切走页签也不丢结果。
 */
export function coalesceRequest<K, T>(
  inFlight: Map<K, InFlightRequest<T>>,
  key: K,
  force: boolean,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const existing = inFlight.get(key)
  if (existing && !force) return existing.promise
  existing?.controller.abort()

  const controller = new AbortController()
  const promise = run(controller.signal)
  const record: InFlightRequest<T> = { controller, promise }
  inFlight.set(key, record)
  const cleanup = () => {
    if (inFlight.get(key) === record) inFlight.delete(key)
  }
  promise.then(cleanup, cleanup)
  return promise
}
