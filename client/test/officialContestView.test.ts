import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { latestOfficialNotices, officialUpcoming } from '../src/pages/contestsView.ts'

function board(overrides = {}) {
  return {
    fetchedAt: '2026-12-17T00:00:00.000Z',
    seasonName: 'The 2026-2027 ICPC Asia East Contests',
    icpcYear: 2027,
    contests: [
      { id: 'icpc-1', name: 'Past', date: '2026-10-24', registrationStart: null, registrationEnd: null, regActive: false, capacity: null, registered: null, abbreviation: 'Chengdu', url: 'https://icpc.global/regionals/finder/Chengdu-2027' },
      { id: 'icpc-2', name: 'Hong Kong', date: '2027-01-09', registrationStart: '2026-10-12', registrationEnd: '2026-11-14', regActive: false, capacity: 120, registered: 115, abbreviation: 'HongKong', url: 'https://icpc.global/regionals/finder/HongKong-2027' },
      { id: 'icpc-3', name: 'Final', date: '2027-01-26', registrationStart: '2026-12-21', registrationEnd: '2027-01-13', regActive: true, capacity: 300, registered: 0, abbreviation: 'Final', url: 'https://icpc.global/regionals/finder/Final-2027' },
      { id: 'icpc-4', name: 'Undated', date: null, registrationStart: null, registrationEnd: null, regActive: false, capacity: null, registered: null, abbreviation: 'X', url: 'https://icpc.global/regionals/regionals' },
    ],
    notices: [
      { id: 'n1', title: '最新', date: '2026-12-09', url: 'https://icpc.pku.edu.cn/tzgg/a.htm', kind: 'notice' },
      { id: 'n2', title: '旧', date: '2026-10-01', url: 'https://icpc.pku.edu.cn/tzgg/b.htm', kind: 'notice' },
    ],
    links: [],
    failures: [],
    ...overrides,
  }
}

describe('officialUpcoming', () => {
  it('只保留今天及以后、按日期升序，排除 null 日期', () => {
    const out = officialUpcoming(board() as never, new Date(2026, 11, 17))
    assert.deepEqual(out.map((c) => c.id), ['icpc-2', 'icpc-3'])
  })

  it('今天当天算 upcoming，昨天不算', () => {
    assert.deepEqual(officialUpcoming(board() as never, new Date(2026, 11, 17)).some((c) => c.id === 'icpc-1'), false)
    assert.deepEqual(officialUpcoming(board() as never, new Date(2026, 9, 24)).map((c) => c.id)[0], 'icpc-1')
  })

  it('空 board / null 安全返回空数组', () => {
    assert.deepEqual(officialUpcoming(null), [])
    assert.deepEqual(officialUpcoming(undefined), [])
  })
})

describe('latestOfficialNotices', () => {
  it('按服务端顺序取前 n 条', () => {
    assert.deepEqual(latestOfficialNotices(board() as never, 1).map((n) => n.id), ['n1'])
    assert.equal(latestOfficialNotices(null).length, 0)
  })
})
