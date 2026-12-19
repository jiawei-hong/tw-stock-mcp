import {
  type CompanyInsiders,
  type InsiderGroup,
  type InsiderHolder,
  isDirector,
  listedHolders,
  loadInsiderHoldings,
  loadMajorHolders,
  type MajorHolders,
  sumHolders,
} from '../core/insiders.js'
import type { Market } from '../core/market.js'
import { type ForeignOwnership, loadOwnership, type OwnershipCoverage, type ShareholderDistribution } from '../core/ownership.js'
import { resolveSecurity } from '../core/resolve.js'
import { type Tool, ToolError } from '../mcp/server.js'
import { describeUnresolved } from './shared.js'

type Input = { symbols: string[]; market?: Market; insiders?: boolean }

type Insiders = {
  month: string
  directors: InsiderGroup & { percent_of_issued: number | null }
  all_insiders: InsiderGroup
  major_holders: string[] | null
  holders: InsiderHolder[]
  holders_total: number
}

type Stock = {
  code: string
  name: string | null
  market: Market | null
  shareholder_distribution: ShareholderDistribution | null
  foreign_ownership: ForeignOwnership | null
  insiders?: Insiders | null
}

const SCOPE = {
  insiders: 'One month of insider holdings (董監事持股餘額), published around the 20th of the following month; date is that month (YYYY-MM).',
  major_holders: 'Current holders of more than 10% (持股10%以上大股東), names only.',
}

/** Loads both insider datasets for the markets; failures become warnings. */
async function loadInsiderData(markets: readonly Market[], signal: AbortSignal | undefined, warnings: string[], coverage: OwnershipCoverage[]) {
  const label = (market: Market) => (market === 'tse' ? 'TWSE' : 'TPEx')
  const holdings: Partial<Record<Market, Map<string, CompanyInsiders>>> = {}
  const major: Partial<Record<Market, Map<string, MajorHolders>>> = {}
  await Promise.all(
    markets.flatMap((market) => [
      loadInsiderHoldings(market, signal).then(
        (data) => {
          holdings[market] = data
          const months = [...data.values()].map((company) => company.month).sort()
          if (months.length) coverage.push({ dataset: 'insiders', market, date: months.at(-1)!, scope: SCOPE.insiders, records: data.size })
        },
        (error: unknown) => warnings.push(`${label(market)} insider holdings unavailable: ${error instanceof Error ? error.message : String(error)}`)
      ),
      loadMajorHolders(market, signal).then(
        (data) => {
          major[market] = data
          const dates = [...data.values()].flatMap((entry) => entry.date ?? []).sort()
          if (dates.length) coverage.push({ dataset: 'major_holders', market, date: dates.at(-1)!, scope: SCOPE.major_holders, records: data.size })
        },
        (error: unknown) => warnings.push(`${label(market)} major holders unavailable: ${error instanceof Error ? error.message : String(error)}`)
      ),
    ])
  )
  coverage.sort((a, b) => a.market === b.market
    ? a.dataset.localeCompare(b.dataset)
    : a.market === 'tse' ? -1 : 1)
  warnings.sort()
  return { holdings, major }
}

function summariseInsiders(company: CompanyInsiders, majorHolders: MajorHolders | null | undefined, issuedShares: number | null): Insiders {
  const directors = sumHolders(company.holders.filter(isDirector))
  return {
    month: company.month,
    directors: {
      ...directors,
      percent_of_issued: issuedShares ? Math.round((directors.shares / issuedShares) * 10_000) / 100 : null,
    },
    all_insiders: sumHolders(company.holders),
    major_holders: majorHolders === null ? null : (majorHolders?.names ?? []),
    holders: listedHolders(company.holders),
    holders_total: company.holders.length,
  }
}

const insiderGroupSchema = (description: string) => ({
  type: 'object',
  description,
  properties: {
    people: { type: 'integer', description: 'Distinct names' },
    shares: { type: 'number' },
    pledged_shares: { type: 'number', description: '設質股數' },
    pledge_percent: { type: ['number', 'null'], description: 'pledged_shares / shares x 100 (質押比)' },
    related_shares: { type: 'number', description: 'Held by their spouses, minor children and nominees' },
  },
})

const nullableNumber = { type: ['number', 'null'] } as const

const groupSchema = (description: string) => ({
  type: 'object',
  description,
  properties: {
    holders: { type: 'integer' },
    shares: { type: 'number' },
    percent: { type: 'number', description: 'shares / total_shares, truncated to two decimals as TDCC does' },
  },
  required: ['holders', 'shares', 'percent'],
})

export const getOwnershipTool: Tool<Input> = {
  name: 'get_ownership',
  title: 'Get ownership structure',
  description: [
    'Ownership structure of Taiwan-listed stocks and ETFs (TWSE and TPEx), up to 20 per call.',
    'shareholder_distribution is the TDCC 集保戶股權分散表: holders, shares and percent of TDCC custody shares in each of 15 holding tiers (1-999 shares up to over 1,000,000 shares), plus over_1000_lots (千張大戶), over_400_lots (400張大戶) and up_to_50_lots (50 lots or fewer, usually read as retail); 1 lot = 1,000 shares.',
    'TDCC publishes only the latest weekly snapshot (see coverage), so week-over-week changes are not available here.',
    'foreign_ownership (外資及陸資持股) is the latest trading day\'s shares held by foreign and mainland investors, as a percent of issued shares, with the legal ceiling and the room left under it. TPEx publishes it for stocks only, not ETFs. For daily foreign buying and selling use get_institutional_trading.',
    'With insiders: true, insiders adds the month\'s insider holdings (董監事持股, MOPS, published around the 20th of the next month): directors\' and supervisors\' combined shares, percent of issued shares and pledge ratio (董監持股比例, 董監質押比), the same for every insider (directors, officers and holders of over 10%), the names of current holders of over 10% (大股東), and the largest holders with their roles and pledges.',
    'For insiders\' declared share transfers (申報轉讓) use get_market_events with kind insider_transfer.',
    'All quantities are shares. If one source is unavailable the other parts are still returned and warnings says why.',
    'Sources: TDCC open data (weekly), TWSE / TPEx foreign ownership reports (daily), MOPS insider open data (monthly; major holders daily).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      symbols: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: { type: 'string', minLength: 1, maxLength: 50 },
        description: 'Codes or exact names, e.g. ["2330", "鴻海"]. Up to 20.',
      },
      market: { type: 'string', enum: ['tse', 'otc'], description: 'Omit to detect automatically.' },
      insiders: { type: 'boolean', default: false, description: 'Add insider holdings and pledges (two more downloads of a few MB per exchange).' },
    },
    required: ['symbols'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      stocks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            name: { type: ['string', 'null'] },
            market: { type: ['string', 'null'], enum: ['tse', 'otc', null] },
            shareholder_distribution: {
              type: ['object', 'null'],
              properties: {
                date: { type: 'string', description: 'YYYY-MM-DD, the last business day of the snapshot week' },
                total_holders: { type: 'integer' },
                total_shares: { type: 'number', description: 'Shares in TDCC custody (集保庫存), the base of every percent' },
                adjustment_shares: {
                  type: 'number',
                  description: '差異數調整: total_shares minus the sum of the tiers (zero or negative, from short sale balances)',
                },
                over_1000_lots: groupSchema('Holders of more than 1,000,000 shares (tier 15)'),
                over_400_lots: groupSchema('Holders of more than 400,000 shares (tiers 12-15)'),
                up_to_50_lots: groupSchema('Holders of 50,000 shares or fewer (tiers 1-8)'),
                tiers: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      level: { type: 'integer', description: 'TDCC 持股分級, 1-15' },
                      min_shares: { type: 'number' },
                      max_shares: { ...nullableNumber, description: 'null for the top tier' },
                      holders: { type: 'integer' },
                      shares: { type: 'number' },
                      percent: { type: 'number', description: 'Percent of total_shares as published (truncated)' },
                    },
                    required: ['level', 'min_shares', 'max_shares', 'holders', 'shares', 'percent'],
                  },
                },
              },
              required: ['date', 'total_holders', 'total_shares', 'tiers'],
            },
            foreign_ownership: {
              type: ['object', 'null'],
              properties: {
                date: { type: 'string', description: 'YYYY-MM-DD trading day' },
                issued_shares: { type: 'number' },
                foreign_shares: { type: 'number', description: 'Held by foreign and mainland investors' },
                foreign_percent: { type: 'number', description: 'Of issued shares' },
                limit_percent: { type: 'number', description: 'Legal ceiling for foreign and mainland investors' },
                remaining_shares: { type: 'number', description: 'Shares they can still buy under the ceiling' },
                remaining_percent: { type: 'number' },
                mainland_limit_percent: { ...nullableNumber, description: 'Separate ceiling for mainland investors (TWSE only)' },
                note: {
                  type: ['string', 'null'],
                  description: 'TPEx remark such as 禁止投資 (foreign investment barred), or why the TWSE figure changed other than by trading',
                },
              },
              required: ['date', 'issued_shares', 'foreign_shares', 'foreign_percent', 'limit_percent', 'remaining_shares'],
            },
            insiders: {
              type: ['object', 'null'],
              description: 'Only with insiders: true; null when the company files no insider holdings (ETFs) or the dataset is unavailable',
              properties: {
                month: { type: 'string', description: 'YYYY-MM the holdings are for' },
                directors: {
                  ...insiderGroupSchema('Directors and supervisors filing for themselves (legal-person directors included, their representatives not)'),
                  properties: {
                    ...insiderGroupSchema('').properties,
                    percent_of_issued: { type: ['number', 'null'], description: 'shares / issued shares x 100 (董監持股比例), when the foreign ownership report gives issued shares' },
                  },
                },
                all_insiders: insiderGroupSchema('Every insider: directors, their representatives, officers and holders of over 10%'),
                major_holders: {
                  type: ['array', 'null'],
                  items: { type: 'string' },
                  description: 'Current holders of more than 10% (大股東); null if that dataset is unavailable',
                },
                holders: {
                  type: 'array',
                  description: 'The 25 largest insiders by shares, then any others with pledged shares',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      roles: { type: 'array', items: { type: 'string' }, description: 'As filed, e.g. 董事長本人, 董事之法人代表人, 總經理本人, 大股東本人' },
                      shares_at_election: { type: ['number', 'null'] },
                      shares: { type: ['number', 'null'] },
                      pledged_shares: { type: ['number', 'null'] },
                      pledged_percent: { type: ['number', 'null'] },
                      related_shares: { type: ['number', 'null'] },
                      related_pledged_shares: { type: ['number', 'null'] },
                    },
                  },
                },
                holders_total: { type: 'integer' },
              },
            },
          },
          required: ['code', 'market', 'shareholder_distribution', 'foreign_ownership'],
        },
      },
      coverage: {
        type: 'array',
        description: 'Per dataset: the date it is for and what it keeps (scope). TDCC holds the latest week only.',
        items: {
          type: 'object',
          properties: {
            dataset: { type: 'string', enum: ['shareholder_distribution', 'foreign_ownership', 'insiders', 'major_holders'] },
            market: { type: ['string', 'null'], enum: ['tse', 'otc', null] },
            date: { type: 'string' },
            scope: { type: 'string' },
            records: { type: 'integer' },
          },
          required: ['dataset', 'market', 'date', 'scope', 'records'],
        },
      },
      unresolved: {
        type: 'array',
        items: { type: 'object', properties: { input: { type: 'string' }, reason: { type: 'string' } } },
      },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['stocks', 'coverage', 'unresolved', 'warnings'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run({ symbols, market, insiders = false }, { signal }) {
    const unresolved: { input: string; reason: string }[] = []
    const wanted: { input: string; code: string; name: string | null; market: Market | null; markets: Market[] }[] = []

    for (const raw of symbols) {
      const input = raw.trim()
      const resolution = await resolveSecurity(input, market)
      if (!resolution.ok) {
        unresolved.push({ input, reason: describeUnresolved(input, resolution) })
        continue
      }
      if (wanted.some((entry) => entry.code === resolution.code)) continue
      // Directory unavailable: look the code up in both exchanges' reports.
      const markets: Market[] = resolution.market ? [resolution.market] : ['tse', 'otc']
      wanted.push({ input, code: resolution.code, name: resolution.name, market: resolution.market, markets })
    }
    if (!wanted.length) return { stocks: [], coverage: [], unresolved, warnings: [] }

    const markets = (['tse', 'otc'] as const).filter((target) => wanted.some((entry) => entry.markets.includes(target)))
    const insiderWarnings: string[] = []
    const insiderCoverage: OwnershipCoverage[] = []
    let loaded
    let insiderData
    try {
      ;[loaded, insiderData] = await Promise.all([
        loadOwnership(markets, signal),
        insiders ? loadInsiderData(markets, signal, insiderWarnings, insiderCoverage) : null,
      ])
    } catch (error) {
      throw new ToolError(`${error instanceof Error ? error.message : String(error)}. Retry later.`)
    }

    const warnings = [...loaded.warnings, ...insiderWarnings]
    const stocks: Stock[] = []
    for (const entry of wanted) {
      const distribution = loaded.distributions?.get(entry.code) ?? null
      const found = entry.markets
        .map((target) => ({ market: target, row: loaded.foreign[target]?.rows.get(entry.code) }))
        .find((hit) => hit.row)
      const foreign = found?.row?.ownership ?? null
      const conflict = entry.markets.map((target) => loaded.foreign[target]?.conflicts.get(entry.code)).find(Boolean)
      if (conflict) warnings.push(conflict)
      const distributionLoaded = loaded.distributions !== null
      const foreignLoaded = !conflict && entry.markets.every((target) => loaded.foreign[target])

      if (!distribution && !foreign) {
        unresolved.push({
          input: entry.input,
          reason:
            distributionLoaded && foreignLoaded
              ? 'No ownership data published for this security: TDCC has no shareholder distribution for it and the exchange foreign ownership report does not list it.'
              : 'Ownership data is unavailable right now (see warnings); retry later.',
        })
        continue
      }
      if (!distribution && distributionLoaded) {
        warnings.push(`${entry.code}: TDCC publishes no shareholder distribution for this security.`)
      }
      if (!foreign && foreignLoaded) {
        const reports = entry.markets.map((target) => (target === 'tse' ? 'TWSE' : 'TPEx')).join(' or ')
        const hint = entry.markets.includes('otc') ? ' (TPEx publishes it for stocks only, not ETFs)' : ''
        warnings.push(`${entry.code}: not in the ${reports} foreign ownership report${hint}.`)
      }
      const stock: Stock = {
        code: entry.code,
        name: entry.name ?? found?.row?.name ?? null,
        market: entry.market ?? found?.market ?? null,
        shareholder_distribution: distribution,
        foreign_ownership: foreign,
      }
      if (insiderData) {
        const hit = entry.markets.map((target) => ({ target, company: insiderData.holdings[target]?.get(entry.code) })).find((candidate) => candidate.company)
        const majorTarget = hit?.target ?? stock.market
        const majorSource = majorTarget ? insiderData.major[majorTarget] : undefined
        stock.insiders = hit?.company
          ? summariseInsiders(hit.company, majorSource ? majorSource.get(entry.code) : null, foreign?.issued_shares ?? null)
          : null
        if (!hit && entry.markets.every((target) => insiderData.holdings[target])) {
          warnings.push(`${entry.code}: no insider holdings filed (ETFs and other funds have none).`)
        }
      }
      stocks.push(stock)
    }
    return { stocks, coverage: [...loaded.coverage, ...insiderCoverage], unresolved, warnings }
  },
}
