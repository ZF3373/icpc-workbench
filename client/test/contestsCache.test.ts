/**
 * contestsCache.ts 单元测试：缓存新鲜期、LRU 淘汰与保留时间戳的更新。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { coalesceRequest, createContestsCache, isContestsCacheFresh, type InFlightRequest } from '../src/pages/contestsCache.ts'

describe('contestsCache', () => {
  it('新鲜期内命中，到达 TTL 即过期', () => {
    const cache = createContestsCache<string, number>(2)
    cache.set('a', 1, 1_000)
    assert.equal(isContestsCacheFresh(cache.get('a'), 5_000, 5_999), true)
    assert.equal(isContestsCacheFresh(cache.get('a'), 5_000, 6_000), false)
    assert.equal(isContestsCacheFresh(null, 5_000, 0), false)
  })

  it('超过上限时先淘汰最久未使用的键', () => {
    const cache = createContestsCache<string, string>(2)
    cache.set('a', 'A')
    cache.set('b', 'B')
    assert.equal(cache.get('a')?.data, 'A')
    cache.set('c', 'C')
    assert.equal(cache.get('b'), undefined)
    assert.equal(cache.get('a')?.data, 'A')
    assert.equal(cache.get('c')?.data, 'C')
  })

  it('updateData / updateAll 只改数据，保留原抓取时间', () => {
    const cache = createContestsCache<string, { ids: string[] }>(3)
    cache.set('one', { ids: ['a'] }, 100)
    cache.set('two', { ids: ['b'] }, 200)
    cache.updateData('one', data => ({ ids: [...data.ids, 'x'] }))
    cache.updateAll((data, key) => ({ ids: [...data.ids, key] }))
    assert.deepEqual(cache.get('one'), { at: 100, data: { ids: ['a', 'x', 'one'] } })
    assert.deepEqual(cache.get('two'), { at: 200, data: { ids: ['b', 'two'] } })
  })
})

describe('coalesceRequest', () => {
  it('同键在途请求复用同一 Promise，结束后清理', async () => {
    const inFlight = new Map<string, InFlightRequest<number>>()
    let calls = 0
    let resolve!: (value: number) => void
    const run = () => {
      calls += 1
      return new Promise<number>(r => { resolve = r })
    }
    const first = coalesceRequest(inFlight, 'a', false, run)
    const second = coalesceRequest(inFlight, 'a', false, run)
    assert.equal(first, second)
    assert.equal(calls, 1)
    resolve(7)
    assert.equal(await first, 7)
    await Promise.resolve()
    assert.equal(inFlight.size, 0)
  })

  it('force 中止同键旧请求并发起新请求', async () => {
    const inFlight = new Map<string, InFlightRequest<number>>()
    const signals: AbortSignal[] = []
    const first = coalesceRequest(inFlight, 'a', false, signal => {
      signals.push(signal)
      return new Promise<number>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const firstRejected = assert.rejects(first, /aborted/)
    const second = coalesceRequest(inFlight, 'a', true, signal => {
      signals.push(signal)
      return Promise.resolve(9)
    })
    await firstRejected
    assert.equal(await second, 9)
    assert.equal(signals[0].aborted, true)
    assert.equal(signals[1].aborted, false)
    await Promise.resolve()
    assert.equal(inFlight.size, 0)
  })
})
