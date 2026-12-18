# Technical analysis roadmap

See [Technical indicators](README.md#technical-indicators) for tool fields, conventions and a screening example.

## P0

- [x] Donchian channels over the previous 20 and 60 bars, with strict closing breakouts and breakdowns.
- [x] Bollinger BandWidth percentile against the previous 120 widths.
- [x] Chaikin Money Flow (20) with explicit zero-range and missing-volume rules.
- [x] Annualized historical volatility over 20 and 60 returns.

## P1

- [x] Money Flow Index (14).
- [x] Kaufman efficiency ratio (10).
- [x] Maximum close-to-close drawdown over 20, 60 and 240 bars.
- [x] Relative strength percentile ranks across eligible TWSE and TPEx stocks before screening filters.

## P2

- [x] Ichimoku (9, 26, 52) with explicit displacement and no future data.
- [x] Supertrend (10, 3) with Wilder ATR.

## Integration and verification

- [x] Extend stock and index history, including warm-up and data requirements.
- [x] Add the latest daily readings to single-stock analysis.
- [x] Support numeric screening, sorting and technical conditions.
- [x] Report breakout and breakdown participation in market breadth.
- [x] Document definitions, examples, adjustment basis and limitations.
- [x] Verify calculations, edge cases, schemas and integration tests. Run typecheck, tests and build.
