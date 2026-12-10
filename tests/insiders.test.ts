import {
  HOLDERS_LISTED,
  type InsiderHolder,
  isDirector,
  listedHolders,
  parseInsiderHoldings,
  parseMajorHolders,
  rocMonth,
  sumHolders,
} from '../src/core/insiders.js'
import { tpexInsiders, tpexMajorHolders, twseInsiders, twseMajorHolders } from './data/insiders.js'

describe('insider holdings', () => {
  it('reads ROC year-months', () => {
    expect([rocMonth('11510'), rocMonth('9912'), rocMonth('11513'), rocMonth('2026-10')]).toEqual(['2026-10', '2010-12', null, null])
  })

  it('merges one person\'s roles, keeping the holding at election from the director row', () => {
    const tsmc = parseInsiderHoldings(twseInsiders).get('2330')!
    expect(tsmc.month).toBe('2026-10')
    expect(tsmc.holders).toHaveLength(6)
    expect(tsmc.holders[0]).toEqual({
      name: '魏哲家', roles: ['總經理本人', '董事長本人'], shares_at_election: 6392834, shares: 7656724,
      pledged_shares: 1600000, pledged_percent: 20.89, related_shares: 700261, related_pledged_shares: 0,
    })
    // A legal-person director holding two seats is one holder.
    const gw = parseInsiderHoldings(tpexInsiders).get('6488')!
    expect(gw.holders.map((holder) => [holder.name, holder.roles])).toEqual([
      ['徐秀蘭', ['董事長本人', '總經理本人']],
      ['中美矽晶製品股份有限公司', ['董事本人', '大股東本人']],
    ])
  })

  it('counts directors filing for themselves, not their representatives or officers', () => {
    const holders = parseInsiderHoldings(twseInsiders).get('2330')!.holders
    expect(holders.filter(isDirector).map((holder) => holder.name)).toEqual(['魏哲家', '行政院國家發展基金管理會', '曾繁城'])
    expect(sumHolders(holders.filter(isDirector))).toEqual({
      people: 3,
      shares: 7656724 + 1653709980 + 24472675,
      pledged_shares: 1600000,
      pledge_percent: Math.round((1600000 / (7656724 + 1653709980 + 24472675)) * 10_000) / 100,
      related_shares: 700261 + 10132855,
    })
    expect(sumHolders([])).toEqual({ people: 0, shares: 0, pledged_shares: 0, pledge_percent: null, related_shares: 0 })
  })

  it('lists the largest holders, then anyone else with pledges', () => {
    const holder = (name: string, shares: number, pledged = 0): InsiderHolder => ({
      name, roles: ['經理本人'], shares_at_election: null, shares, pledged_shares: pledged, pledged_percent: null, related_shares: 0, related_pledged_shares: 0,
    })
    const many = Array.from({ length: HOLDERS_LISTED + 5 }, (_, index) => holder(`p${index}`, 1000 - index, index === HOLDERS_LISTED + 3 ? 10 : 0))
    const listed = listedHolders(many)
    expect(listed).toHaveLength(HOLDERS_LISTED + 1)
    expect(listed.at(-1)?.name).toBe(`p${HOLDERS_LISTED + 3}`)
  })

  it('reads holders of over 10% from both exchanges', () => {
    expect(parseMajorHolders(twseMajorHolders).get('2317')).toEqual({ date: '2026-12-09', names: ['郭台銘'] })
    expect(parseMajorHolders(tpexMajorHolders).get('6488')).toEqual({ date: '2026-12-10', names: ['中美矽晶製品股份有限公司'] })
  })
})
