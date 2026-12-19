import { type Dividends, loadDividends } from '../core/dividends.js'
import { type EtfSummary, loadEtfSummaries } from '../core/etf-funds.js'
import { type Fundamentals, loadFundamentals } from '../core/fundamentals.js'
import type { Market } from '../core/market.js'
import { type CompanyProfile, loadProfiles } from '../core/profile.js'
import { resolveSecurity } from '../core/resolve.js'
import { classifySecurity } from '../core/securities.js'
import { loadStatementHistory, type QuarterFigures, type StatementHistoryOptions } from '../core/statement-history.js'
import { type Tool } from '../mcp/server.js'
import { etfSchema } from './etf-schema.js'
import { revenueGrowthSchema } from './revenue-growth-schema.js'
import { describeUnresolved } from './shared.js'
import { balanceSourceSchema, incomeSourceSchema, statementHistorySchema } from './statement-history-schema.js'

const SECTIONS = ['balance_sheet', 'dividends', 'profile', 'history'] as const
type Section = (typeof SECTIONS)[number]
const DEFAULT_QUARTERS = 8
const MAX_QUARTERS = 12
type Input = { symbols: string[]; market?: Market; include?: Section[]; quarters?: number; reported_eps?: StatementHistoryOptions['reportedEps'] }
type Company = Fundamentals & {
  dividends?: Dividends | null
  profile?: CompanyProfile | null
  etf?: EtfSummary
  history?: QuarterFigures[] | null
}

const nullableNumber = { type: ['number', 'null'] } as const
const nullableDate = { type: ['string', 'null'], description: 'YYYY-MM-DD' } as const

export const getFundamentalsTool: Tool<Input> = {
  name: 'get_fundamentals',
  title: 'Get company fundamentals',
  description: [
    'Latest fundamentals for Taiwan-listed companies (TWSE and TPEx): valuation (P/E, dividend yield, P/B), the latest monthly revenue with MoM/YoY growth, and the latest quarterly income statement with EPS and margins.',
    'All amounts are TWD (converted from the exchanges\' thousands). The income statement is year-to-date (cumulative from January through the reported quarter), as filed in Taiwan.',
    'P/E uses the latest four quarters of EPS, which can lag the income statement (see earnings_period); dividend yield uses the latest annual dividend (see dividend_year and dividend_per_share). Yields above 20% are flagged in warnings because they usually reflect a one-off distribution.',
    'Optional sections via `include`: "balance_sheet" (latest quarter\'s assets, liabilities, equity, debt ratio, current ratio, ROE and ROA, both year-to-date and annualised), "dividends" (recent dividend resolutions with cash and stock per share, and ex-dividend days since January of last year) and "profile" (company profile: industry, listing and founding dates, paid-in capital in TWD, chairman, general manager, website, full and English names; no business description is published). They are left out unless asked for.',
    `Add "history" to \`include\` for a quarterly trend (EPS, margins, ROE, debt ratio, operating / investing / financing cash flow) over the last \`quarters\` quarters (default ${DEFAULT_QUARTERS}, at most ${MAX_QUARTERS}), each quarter on its own rather than year to date. It reads about three full-market pages per quarter and exchange, so the first call takes about 40 seconds per exchange; later ones are faster.`,
    'Insurers, and holding companies that own one, file under IFRS 17 from 2026, so their quarters before and after are not comparable.',
    'Quarter EPS uses the reported basic figure when available. Check eps_method for estimates based on YTD differences. Reported diluted EPS is separate. From 2026 insurance margins use verified insurance revenue (保險收入). Company statements may be fetched to verify insurance revenue or individual net income independently of reported_eps.',
    'Only the latest month of revenue is included. For monthly revenue history use get_revenue_history. Compare growth.recomputed across sources to avoid differences in published precision.',
    'ETFs have no statements: their company has an `etf` section instead, with fund type, tracked index (TWSE funds), listing date, the cash distributions of the last 12 months and the trailing yield computed from them (the exchanges publish no ETF yield). ETNs and some other securities have neither; such inputs are listed in `unresolved`.',
    'TWSE and TPEx publish OpenAPI valuations and profiles daily, revenue monthly and financial statements quarterly. History uses MOPS summary and company statements. Ex-dividend days and ETF lists come from the exchanges.',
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
      include: {
        type: 'array',
        maxItems: SECTIONS.length,
        items: { type: 'string', enum: SECTIONS },
        description:
          'Extra sections to add, e.g. ["balance_sheet", "dividends", "profile"] or ["history"]. Omit for the default response. Each one downloads more full-market data ("history" by far the most), so ask only for what you need.',
      },
      quarters: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_QUARTERS,
        default: DEFAULT_QUARTERS,
        description: 'With include "history": how many quarters back from the latest filed one.',
      },
      reported_eps: {
        type: 'string',
        enum: ['latest', 'all', 'none'],
        description: 'With history, look up individual or consolidated quarterly EPS for the latest quarter (default), all quarters or none. One MOPS request per company and Q1–Q3 period. Q4 annual reports have no separate quarter column.',
      },
    },
    required: ['symbols'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      companies: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            name: { type: ['string', 'null'] },
            market: { type: 'string', enum: ['tse', 'otc'] },
            industry: { type: ['string', 'null'] },
            valuation: {
              type: ['object', 'null'],
              properties: {
                date: { type: ['string', 'null'] },
                pe_ratio: { ...nullableNumber, description: 'Price / EPS of the four quarters ending at earnings_period' },
                dividend_yield_percent: { ...nullableNumber, description: 'dividend_per_share / close' },
                pb_ratio: nullableNumber,
                dividend_per_share: {
                  ...nullableNumber,
                  description: 'TWD for the latest annual dividend, which can combine several payments, so it can differ from the next ex-dividend amount in get_market_events. Derived as close x yield for TWSE.',
                },
                dividend_year: { type: ['integer', 'null'], description: 'Year of the dividend used (TWSE only)' },
                earnings_period: { type: ['string', 'null'], description: 'e.g. "2026 Q3": last quarter in the P/E (TWSE only)' },
              },
            },
            monthly_revenue: {
              type: ['object', 'null'],
              properties: {
                month: { type: ['string', 'null'], description: 'YYYY-MM' },
                revenue: { ...nullableNumber, description: 'TWD' },
                previous_month_revenue: nullableNumber,
                last_year_revenue: nullableNumber,
                last_year_ytd_revenue: nullableNumber,
                growth: revenueGrowthSchema,
                mom_percent: nullableNumber,
                yoy_percent: nullableNumber,
                ytd_revenue: { ...nullableNumber, description: 'TWD, year to date' },
                ytd_yoy_percent: nullableNumber,
                note: { type: ['string', 'null'], description: 'Company explanation of the change' },
              },
            },
            income_statement: {
              type: ['object', 'null'],
              properties: {
                period: { type: 'string', description: 'e.g. "2026 Q3"' },
                basis: { type: 'string', enum: ['year_to_date'] },
                source: incomeSourceSchema,
                revenue: { ...nullableNumber, description: 'Year-to-date TWD. Insurer margins use insurance revenue (保險收入) from 2026.' },
                insurance_service_result: { ...nullableNumber, description: 'Year-to-date insurance service result (保險服務結果), TWD, separate from insurance revenue.' },
                gross_profit: nullableNumber,
                operating_income: nullableNumber,
                net_income: { ...nullableNumber, description: 'Attributable to owners of the parent or verified individual net income. See source.report_scope.' },
                eps: { ...nullableNumber, description: 'Basic EPS, TWD, year to date' },
                gross_margin_percent: nullableNumber,
                operating_margin_percent: nullableNumber,
                net_margin_percent: nullableNumber,
              },
            },
            balance_sheet: {
              type: ['object', 'null'],
              description:
                'Only present when include has "balance_sheet". Latest quarter-end balances; null when the exchange publishes none for this company (see warnings).',
              properties: {
                period: { type: 'string', description: 'e.g. "2026 Q3": balances at the end of this quarter' },
                source: balanceSourceSchema,
                total_assets: { ...nullableNumber, description: 'TWD' },
                total_liabilities: { ...nullableNumber, description: 'TWD' },
                equity: { ...nullableNumber, description: 'TWD, total equity including non-controlling interests' },
                equity_attributable_to_parent: { ...nullableNumber, description: 'TWD, the ROE denominator' },
                current_assets: {
                  ...nullableNumber,
                  description: 'TWD; null for banks, financial holdings and insurers, which do not split current and non-current items',
                },
                current_liabilities: { ...nullableNumber, description: 'TWD; null for banks, financial holdings and insurers' },
                book_value_per_share: { ...nullableNumber, description: 'TWD, as published by the exchange' },
                debt_ratio_percent: {
                  ...nullableNumber,
                  description: 'total_liabilities / total_assets. Banks and insurers normally run around 90%, so compare within an industry.',
                },
                current_ratio: { ...nullableNumber, description: 'current_assets / current_liabilities, in times (not percent)' },
                roe_ytd_percent: {
                  ...nullableNumber,
                  description:
                    'Year-to-date, NOT annualised: income_statement.net_income / period-end equity_attributable_to_parent. Null when the income statement is for another quarter or equity is not positive.',
                },
                roe_annualised_percent: {
                  ...nullableNumber,
                  description: 'roe_ytd_percent x 4 / quarters elapsed (x 4/3 for Q3); use this to compare with annual ROE',
                },
                roa_ytd_percent: {
                  ...nullableNumber,
                  description: 'Year-to-date, NOT annualised: income_statement.net_income / period-end total_assets',
                },
                roa_annualised_percent: { ...nullableNumber, description: 'roa_ytd_percent x 4 / quarters elapsed' },
              },
            },
            dividends: {
              type: ['object', 'null'],
              description: 'Only present when include has "dividends".',
              properties: {
                distributions: {
                  type: ['array', 'null'],
                  description:
                    'Dividends resolved by the board or shareholders in roughly the last year, newest earnings period first. TWSE only: null for ETFs (see etf.distributions), for TPEx companies (TPEx publishes no current dataset; use ex_dividends) and when the dataset failed (see warnings). Empty when nothing was resolved.',
                  items: {
                    type: 'object',
                    properties: {
                      fiscal_year: { type: 'integer', description: 'Year of the earnings being distributed' },
                      period: {
                        type: 'string',
                        description: '"2025" (full year), "2026 H1" / "2026 H2" (half-year) or "2026 Q3" (quarter)',
                      },
                      cash_dividend: {
                        ...nullableNumber,
                        description: 'TWD per share, from earnings plus legal reserve and capital surplus',
                      },
                      stock_dividend: {
                        ...nullableNumber,
                        description: 'TWD of par value per share; at the usual 10 TWD par, 1.0 = 100 new shares per 1,000 held',
                      },
                      status: {
                        type: ['string', 'null'],
                        description:
                          'As published: 董事會擬議 (board proposal, may change), 董事會決議 (board resolution), 股東會確認 (approved by shareholders), or a combination',
                      },
                      board_date: nullableDate,
                      shareholders_meeting_date: nullableDate,
                    },
                  },
                },
                ex_dividends: {
                  type: ['array', 'null'],
                  description:
                    'Ex-dividend / ex-rights days within ex_dividends_window, newest first, for both exchanges. The amount can differ slightly from the resolved one because it is adjusted for the final share count. For upcoming ex-dates use get_market_events. Null when the exchange\'s table failed (see warnings).',
                  items: {
                    type: 'object',
                    properties: {
                      date: { type: 'string', description: 'Ex-date, YYYY-MM-DD' },
                      type: {
                        type: 'string',
                        enum: ['ex_dividend', 'ex_rights', 'ex_rights_and_dividend'],
                        description: 'ex_dividend = cash only; ex_rights = stock dividend or rights issue; ex_rights_and_dividend = both',
                      },
                      cash_dividend: {
                        ...nullableNumber,
                        description: 'TWD per share. TWSE does not split ex_rights_and_dividend days, so it is null there.',
                      },
                      stock_dividend_per_thousand_shares: {
                        ...nullableNumber,
                        description: 'Free shares per 1,000 held. Null on TWSE ex_rights days, which do not say whether the rights are a stock dividend or a rights issue.',
                      },
                      price_adjustment: {
                        ...nullableNumber,
                        description: 'TWD per share, close_before - reference_price: the cash dividend plus the value of any rights',
                      },
                      close_before: nullableNumber,
                      reference_price: nullableNumber,
                    },
                  },
                },
                ex_dividends_window: {
                  type: 'object',
                  description: 'January 1 of last year to today',
                  properties: { start: { type: 'string' }, end: { type: 'string' } },
                },
              },
            },
            etf: etfSchema,
            history: statementHistorySchema,
            profile: {
              type: ['object', 'null'],
              description:
                'Only present when include has "profile". Company profile (上市/上櫃公司基本資料) as filed; null when the exchange publishes none for this company or the dataset failed (see warnings).',
              properties: {
                full_name: { type: ['string', 'null'], description: 'Registered company name' },
                english_short_name: { type: ['string', 'null'] },
                industry: {
                  type: ['string', 'null'],
                  description: 'Exchange industry (產業別), e.g. 半導體業; the same names screen_stocks accepts in its industry filter',
                },
                industry_code: { type: ['string', 'null'], description: 'Two-digit 產業別 code as published, e.g. "24"' },
                listing_date: { ...nullableDate, description: 'YYYY-MM-DD listing on the current exchange (上市 for TWSE, 上櫃 for TPEx)' },
                founded_date: { ...nullableDate, description: 'YYYY-MM-DD of incorporation' },
                paid_in_capital: {
                  ...nullableNumber,
                  description: '實收資本額, TWD, including preferred shares. For depositary receipts it is the foreign issuer\'s capital as reported.',
                },
                chairman: { type: ['string', 'null'] },
                general_manager: { type: ['string', 'null'], description: 'As filed, sometimes with a title such as "總裁: 魏哲家"' },
                website: { type: ['string', 'null'], description: 'As filed, often without http(s)://' },
                as_of: { ...nullableDate, description: 'YYYY-MM-DD the exchange compiled the dataset' },
              },
            },
          },
          required: ['code', 'market', 'valuation', 'monthly_revenue', 'income_statement'],
        },
      },
      unresolved: {
        type: 'array',
        items: { type: 'object', properties: { input: { type: 'string' }, reason: { type: 'string' } } },
      },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['companies', 'unresolved', 'warnings'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run({ symbols, market, include = [], quarters = DEFAULT_QUARTERS, reported_eps }, { signal, progress }) {
    const sections = new Set(include)
    const unresolved: { input: string; reason: string }[] = []
    const wanted: { input: string; code: string; name: string | null; markets: Market[] }[] = []

    for (const raw of symbols) {
      const input = raw.trim()
      const resolution = await resolveSecurity(input, market)
      if (!resolution.ok) {
        unresolved.push({ input, reason: describeUnresolved(input, resolution) })
        continue
      }
      if (wanted.some((entry) => entry.code === resolution.code)) continue
      // Directory unavailable: try both exchanges' datasets.
      const markets: Market[] = resolution.market ? [resolution.market] : ['tse', 'otc']
      wanted.push({ input, code: resolution.code, name: resolution.name, markets })
    }

    const warnings: string[] = []
    const found = new Map<string, Company>()
    // ETFs file no statements: they get a profile and their distributions instead.
    for (const target of ['tse', 'otc'] as const) {
      const funds = wanted.filter((entry) => entry.markets.includes(target) && !found.has(entry.code) && classifySecurity(entry.code) === 'etf')
      if (!funds.length) continue
      const codes = funds.map((entry) => entry.code)
      const [etfs, dividends] = await Promise.all([
        loadEtfSummaries(codes, target, signal),
        sections.has('dividends') ? loadDividends(codes, target, signal) : null,
      ])
      warnings.push(...etfs.warnings, ...(dividends?.warnings ?? []))
      for (const { code, name } of funds) {
        const etf = etfs.results.get(code)
        if (!etf) continue
        const company: Company = {
          code, name: name ?? etf.fund_name, market: target, industry: null,
          valuation: null, monthly_revenue: null, income_statement: null, etf,
        }
        const paid = dividends?.results.get(code)
        if (dividends) company.dividends = paid ? { ...paid, distributions: null } : null
        found.set(code, company)
      }
    }

    for (const target of ['tse', 'otc'] as const) {
      const codes = wanted
        .filter((entry) => entry.markets.includes(target) && !found.has(entry.code) && classifySecurity(entry.code) !== 'etf')
        .map((entry) => entry.code)
      if (!codes.length) continue
      const [result, dividends, profiles] = await Promise.all([
        loadFundamentals(codes, target, signal, { balanceSheet: sections.has('balance_sheet') }),
        sections.has('dividends') ? loadDividends(codes, target, signal) : null,
        sections.has('profile')
          ? loadProfiles(target, signal).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
          : null,
      ])
      warnings.push(...result.warnings)
      if (dividends && result.results.size) warnings.push(...dividends.warnings)
      if (profiles instanceof Error && result.results.size) warnings.push(`Company profile unavailable: ${profiles.message}`)
      for (const [code, value] of result.results) {
        const company: Company = { ...value }
        if (dividends) company.dividends = dividends.results.get(code) ?? null
        if (profiles) {
          company.profile = profiles instanceof Error ? null : (profiles.get(code) ?? null)
          if (!(profiles instanceof Error) && !company.profile) {
            warnings.push(`${code}: the exchange OpenAPI currently publishes no company profile for this company.`)
          }
        }
        found.set(code, company)
      }
    }

    // Quarterly history, one market after the other: both read the same host.
    if (sections.has('history')) {
      const targets = (['tse', 'otc'] as const).filter((target) => [...found.values()].some((company) => company.market === target && !company.etf))
      for (const [index, target] of targets.entries()) {
        const companies = [...found.values()].filter((company) => company.market === target && !company.etf)
        const history = await loadStatementHistory(companies.map((company) => company.code), target, quarters, {
          signal,
          reportedEps: reported_eps,
          onStep: (done, total) => progress?.(index * total + done, targets.length * total, `Loaded ${done} of about ${total} quarterly statement pages`),
        })
        warnings.push(...history.warnings)
        for (const company of companies) company.history = history.results.get(company.code) ?? []
      }
      for (const company of found.values()) if (company.etf) company.history = null
    }

    const companies: Company[] = []
    for (const entry of wanted) {
      const value = found.get(entry.code)
      if (value) companies.push(value)
      else {
        const reason = classifySecurity(entry.code) === 'etf'
          ? 'This ETF is in no exchange ETF list and has no latest close: not listed yet, delisted, or a source failed (see warnings).'
          : 'No fundamentals published for this security (ETNs, warrants and new listings have none).'
        unresolved.push({ input: entry.input, reason })
      }
    }
    return { companies, unresolved, warnings }
  },
}
