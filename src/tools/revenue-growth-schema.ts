const reported = { type: ['string', 'null'] } as const
const recomputed = { type: ['number', 'null'] } as const

export const revenueGrowthSchema = {
  type: 'object',
  description: 'Use growth.recomputed when comparing rates across sources. The original percentage fields retain the rounded published rates.',
  properties: {
    dataset: { type: 'string' },
    original_unit: { type: 'string', enum: ['thousand_twd'] },
    reported: {
      type: 'object',
      description: 'Original published percentage text, preserving source precision.',
      properties: { mom_percent: reported, yoy_percent: reported, ytd_yoy_percent: reported },
    },
    recomputed: {
      type: 'object',
      description: '100 × (current − prior) / prior from full reported amounts, null for missing inputs or zero denominator.',
      properties: { mom_percent: recomputed, yoy_percent: recomputed, ytd_yoy_percent: recomputed },
    },
    rounding: { type: 'string', enum: ['nearest_0.01_percent'], description: 'Applied once to the recomputed percentage' },
  },
} as const
