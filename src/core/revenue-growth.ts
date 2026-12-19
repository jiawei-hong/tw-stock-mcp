import { strictNumber } from './market.js'

type Amounts = {
  revenue: number | null
  previous_month_revenue: number | null
  last_year_revenue: number | null
  ytd_revenue: number | null
  last_year_ytd_revenue: number | null
}

type Rates<T> = { mom_percent: T; yoy_percent: T; ytd_yoy_percent: T }

export type RevenueGrowth = {
  dataset: string
  original_unit: 'thousand_twd'
  reported: Rates<string | null>
  recomputed: Rates<number | null>
  rounding: 'nearest_0.01_percent'
}

const round = (value: number) => Math.round(value * 100) / 100
const change = (current: number | null, prior: number | null) =>
  current === null || !prior ? null : round(((current - prior) / prior) * 100)

export function monthlyGrowth(amounts: Amounts, dataset: string, reported: RevenueGrowth['reported']) {
  const { revenue, previous_month_revenue, last_year_revenue, ytd_revenue, last_year_ytd_revenue } = amounts
  const growth: RevenueGrowth = {
    dataset, original_unit: 'thousand_twd', reported, rounding: 'nearest_0.01_percent',
    recomputed: {
      mom_percent: change(revenue, previous_month_revenue),
      yoy_percent: change(revenue, last_year_revenue),
      ytd_yoy_percent: change(ytd_revenue, last_year_ytd_revenue),
    },
  }
  const published = (text: string | null, prior: number | null) => {
    const value = strictNumber(text)
    return value === null || prior === 0 ? null : round(value)
  }
  return {
    ...amounts,
    mom_percent: published(reported.mom_percent, previous_month_revenue),
    yoy_percent: published(reported.yoy_percent, last_year_revenue),
    ytd_yoy_percent: published(reported.ytd_yoy_percent, last_year_ytd_revenue),
    growth,
  }
}
