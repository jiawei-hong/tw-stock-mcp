const amount = (description: string) => ({ type: ['number', 'null'], description }) as const

const incomeAttribution = {
  report_scope: { type: ['string', 'null'], enum: ['individual', 'consolidated', null], description: 'Scope of the income statement when verified.' },
  net_income_method: {
    type: 'string', enum: ['reported_parent', 'total_less_noncontrolling', 'total_less_noncontrolling_and_predecessor', 'individual', 'unresolved'],
    description: 'How parent income was identified. Individual reports use the verified company net income.',
  },
} as const

export const balanceSourceSchema = {
  type: 'object',
  properties: {
    dataset: { type: 'string', description: 'OpenAPI balance sheet path, including the accounting template' },
    statement_date: { type: ['string', 'null'], description: 'Dataset issue date when supplied by the exchange' },
    original_unit: { type: 'string', enum: ['thousand_twd'] },
  },
} as const

export const incomeSourceSchema = {
  type: 'object',
  properties: {
    dataset: { type: 'string', description: 'Exchange OpenAPI path, including the accounting template' },
    ...incomeAttribution,
    revenue_dataset: { type: ['string', 'null'], description: 'OpenAPI path or MOPS company income statement t164sb04 when verified.' },
    operating_income_dataset: { type: ['string', 'null'], description: 'Source of cumulative operating income.' },
    eps_dataset: { type: ['string', 'null'], description: 'Source of cumulative basic EPS.' },
    net_income_dataset: { type: ['string', 'null'], description: 'Source of cumulative attributable or individual net income.' },
    statement_date: { type: ['string', 'null'], description: 'Dataset issue date when supplied by the exchange' },
    original_unit: { type: 'string', enum: ['thousand_twd'] },
    revenue_fields: { type: 'array', items: { type: 'string' }, description: 'Original field names used to identify revenue' },
    revenue_method: { type: 'string', enum: ['reported', 'sum', 'reconciled', 'unresolved'] },
  },
} as const

/** Output schema of core/statement-history.ts, as get_fundamentals returns it. */
export const statementHistorySchema = {
  type: ['array', 'null'],
  description:
    'Only present with history. Newest quarter first. Income and cash flows use MOPS year-to-date t163sb04 and t163sb20 differences. Balances use quarter-end t163sb05. Amounts in thousands are converted to TWD. EPS is TWD per share. Null for ETFs.',
  items: {
    type: 'object',
    properties: {
      period: { type: 'string', description: 'e.g. "2026 Q3"' },
      ...incomeAttribution,
      revenue_source: { type: ['string', 'null'], enum: ['t163sb04', 't164sb04', null], description: 'MOPS summary or separate company statement' },
      operating_income_source: { type: ['string', 'null'], enum: ['t163sb04', 't164sb04', null], description: 'MOPS source for quarterly operating income.' },
      net_income_source: { type: ['string', 'null'], enum: ['t163sb04', 't164sb04', null], description: 'MOPS summary or separate company statement' },
      revenue: amount('The quarter alone. Insurer margins from 2026 use insurance revenue (保險收入).'),
      insurance_service_result: amount('Quarterly insurance service result (保險服務結果), TWD. Excluded from the margin denominator.'),
      gross_profit: amount('The quarter alone; null for financial companies'),
      operating_income: amount('The quarter alone'),
      net_income: amount('The quarter alone, attributable to owners of the parent or verified individual net income'),
      eps: amount('Basic EPS for the quarter. The reported figure takes precedence over an estimate. See eps_method.'),
      eps_basic_reported: amount('Reported single-quarter basic EPS, TWD per share. Q1 also equals the reported year-to-date figure.'),
      eps_diluted_reported: amount('Reported single-quarter diluted EPS from the MOPS company statement.'),
      eps_estimated: amount('Current less prior year-to-date basic EPS, approximate due to rounding and weighted share counts. Suppressed across known changes of basis.'),
      eps_method: { type: 'string', enum: ['reported', 'ytd_difference', 'unavailable'] },
      eps_source: { type: ['string', 'null'], enum: ['t163sb04', 't164sb04', null], description: 'MOPS summary or company statement used for eps' },
      eps_year_to_date: amount('Basic EPS as filed, year to date'),
      gross_margin_percent: amount('The quarter alone'),
      operating_margin_percent: amount('The quarter alone'),
      operating_margin_ytd_percent: amount('Year-to-date operating income over year-to-date revenue, percent'),
      net_margin_percent: amount('The quarter alone'),
      total_assets: amount('Quarter end'),
      total_liabilities: amount('Quarter end'),
      equity_attributable_to_parent: amount('Quarter end'),
      book_value_per_share: amount('Quarter end, as published'),
      debt_ratio_percent: amount('total_liabilities / total_assets'),
      current_ratio: amount('Times; null for banks, holding companies and insurers'),
      roe_annualised_percent: amount('Year-to-date net income to the parent x 4 / quarters elapsed, over quarter-end parent equity'),
      operating_cash_flow: amount('The quarter alone'),
      investing_cash_flow: amount('The quarter alone. The summary has no capital expenditure line, so free cash flow is not available.'),
      financing_cash_flow: amount('The quarter alone'),
      cash_and_equivalents: amount('Quarter end'),
    },
  },
} as const
