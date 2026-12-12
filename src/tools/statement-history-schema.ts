const amount = (description: string) => ({ type: ['number', 'null'], description }) as const

/** Output schema of core/statement-history.ts, as get_fundamentals returns it. */
export const statementHistorySchema = {
  type: ['array', 'null'],
  description:
    'Only present when include has "history". Newest quarter first. Income and cash flow figures are for that quarter alone (derived from the year-to-date filings); balances are at its end. All amounts TWD. Null for ETFs.',
  items: {
    type: 'object',
    properties: {
      period: { type: 'string', description: 'e.g. "2026 Q3"' },
      revenue: amount('The quarter alone'),
      gross_profit: amount('The quarter alone; null for financial companies'),
      operating_income: amount('The quarter alone'),
      net_income: amount('The quarter alone, attributable to owners of the parent'),
      eps: amount('The quarter alone: the difference of two year-to-date EPS figures, so approximate if the share count changed. Null across a split, par value change or capital reduction.'),
      eps_year_to_date: amount('Basic EPS as filed, year to date'),
      gross_margin_percent: amount('The quarter alone'),
      operating_margin_percent: amount('The quarter alone'),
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
