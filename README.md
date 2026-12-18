# tw-stock-mcp

An [MCP](https://modelcontextprotocol.io) server for Taiwan stock market data (TWSE 上市 / TPEx 上櫃), built for AI agents.

- **Zero runtime dependencies.** The MCP protocol layer is hand-written; nothing but this package is installed on your machine.
- **Agent-friendly.** JSON output with schemas, loose symbol input (`2330`, `2330.TW`, `台積電`), automatic market detection, and errors that tell the agent what to do next.
- **Read-only.** Every tool only reads public exchange data.

Companion to [tw-stock-cli](https://github.com/jiawei-hong/tw-stock-cli).

## Install

Requires Node.js 22 or later. Pin a version so an upstream change can never reach you silently.

**Claude Code**

```bash
claude mcp add tw-stock -- npx -y npm:tw-stock-mcp@0.8.0
```

**Codex CLI**

```bash
codex mcp add tw-stock -- npx -y npm:tw-stock-mcp@0.8.0
```

**VS Code**

```bash
code --add-mcp '{"name":"tw-stock","command":"npx","args":["-y","npm:tw-stock-mcp@0.8.0"]}'
```

**Claude Desktop, one click** — download [`tw-stock-mcp.mcpb`](https://github.com/jiawei-hong/tw-stock-mcp/releases/latest/download/tw-stock-mcp.mcpb) from the latest release and open it.

**Claude Desktop, Cursor and other clients** — add to the client's MCP config (`claude_desktop_config.json`, `~/.cursor/mcp.json`, …):

```json
{
  "mcpServers": {
    "tw-stock": {
      "command": "npx",
      "args": ["-y", "npm:tw-stock-mcp@0.8.0"]
    }
  }
}
```

### Troubleshooting: `npx` hangs

If the first start never finishes, npm probably cannot reach `registry.npmjs.org`. Some ISP DNS resolvers (for example HiNet's defaults) return a wrong address for it, so connections time out instead of failing. On macOS, `dscacheutil -q host -a name registry.npmjs.org` should show `104.16.x.x`. If it does not, switch your network's DNS to a public resolver such as `1.1.1.1` or `8.8.8.8`.

## Tools

**One stock**

| Tool | What it does |
| --- | --- |
| `get_stock_overview` | Everything in one call: quote, 1-month price summary, fundamentals, company profile (industry, listing date, capital), latest institutional and margin trading, foreign ownership against its ceiling, upcoming events and the past year's penalties, disclosure violations and changes of control, and the latest material announcements (重大訊息). For an ETF: fund type, tracked index, listing date, the last 12 months of distributions and the trailing yield. |
| `compare_stocks` | 2–10 stocks side by side: close, 1M/3M/1Y price return and total return (dividends reinvested), P/E, P/B, yield (for ETFs, computed from their distributions), revenue YoY, margins and foreign ownership, with the highest, lowest and median per metric. Costs the same however many stocks you compare. |
| `search_security` | Find securities by code or name fragment. Excludes warrants and convertible bonds unless asked. |
| `get_quote` | Near-realtime quotes for up to 50 stocks/ETFs: price, change, OHLC, limits, volume, 5-level bid/ask, status. ETFs add estimated NAV, premium/discount and previous NAV; ETNs add the issuer's estimated indicative value (指標價值) and premium. |
| `get_history` | Daily/weekly bars for up to a year, monthly/yearly bars for up to 10 years (from exchange statistics), with a summary, and moving averages (up to 240 days) and RSI, MACD, KD, Bollinger Bands, ATR, DMI/ADX, OBV and the [additional technical indicators](#technical-indicators) on windows up to a year. Prices before a split, par value change or capital reduction are always rescaled to the new share basis; with `adjusted: true`, they are dividend-adjusted too (還原股價) for total return. |
| `get_technical_analysis` | The technical state of one stock at its latest close or a past date, already worked out: 5 to 240-day averages with 乖離率 and alignment (多頭/空頭排列), RSI, KD and MACD with their last cross, DMI/ADX, Bollinger Bands, ATR, volume and OBV, 20/60/240-day highs and lows, [additional daily indicators](#technical-indicators), weekly RSI, KD and MACD, and strength against the TAIEX. Dividend-adjusted by default. It describes the numbers and gives no buy or sell advice. |
| `get_fundamentals` | P/E, dividend yield, P/B; latest monthly revenue with MoM/YoY; latest income statement with EPS and margins. Optional (`include`): balance sheet with debt ratio, current ratio and ROE/ROA; dividend history with cash/stock dividends and ex-dividend dates; company profile with industry, listing and founding dates, paid-in capital, chairman, general manager and website; up to 12 quarters of history (`include: ["history"]`) with single-quarter revenue, EPS, margins, ROE, debt ratio and operating, investing and financing cash flow. ETFs, which file no statements, get their fund type, tracked index (TWSE funds), listing date, distributions and trailing 12-month yield instead. |
| `get_revenue_history` | Monthly revenue (月營收) for up to 20 companies and 36 months back to 2016: revenue, MoM, YoY and year to date, with trailing-12-month totals, the window's highest and lowest months and the current YoY growth or decline streak. |
| `get_announcements` | Material announcements (重大訊息) from the latest filing day on both exchanges, by company or keyword, with the full text on request. |
| `get_ownership` | Shareholder distribution by holding tier (集保股權分散, latest week) with large and small holder shares; foreign ownership against its ceiling (外資持股). With `insiders: true`, directors' and insiders' holdings and pledges (董監持股, 質押比) and holders of over 10% (大股東). |
| `get_institutional_trading` | 三大法人 net buy/sell per stock, or the market summary with top net buyers and sellers. With `streak: true`, each group's current buy/sell streak (「外資連買 N 天」, up to 20 trading days). |
| `get_margin_trading` | 融資融券 per stock: margin and short buys, sells, balances, limits, 券資比 and 融資使用率; or the market totals (融資金額) with the largest balance changes. Optional (`include: ["sbl"]`): 借券賣出 sold, returned, balance and limit next to 融券, with the total short balance. |
| `get_day_trading` | 當沖 per stock: day-traded shares, buy/sell amounts and share of volume; or each exchange's totals with the most day-traded stocks. |
| `get_market_events` | Ex-dividend dates, disposition stocks (處置), attention notices (注意), stocks one notice from disposition, altered trading (變更交易, 分盤交易), margin and day-trade suspensions, trading halts, shareholder meetings, listing applications, insiders' declared share transfers (申報轉讓), market holidays, and governance records: penalties for breaking securities rules (受處罰), exchange penalties for late or faulty disclosures (違反資訊申報及重大訊息規定) and changes of control (經營權異動), looked back a year. |

**Whole market**

| Tool | What it does |
| --- | --- |
| `get_market_index` | Realtime TAIEX, TPEx index and FRMSA, with an optional intraday series. |
| `get_index_history` | Daily TAIEX, TPEx index or TAIEX total return index (`TAIEX_TR`, 報酬指數, dividends reinvested, closes from 2003) bars for up to a year, with the same summary, moving averages and indicators as `get_history` except OBV, CMF and MFI. The close-only `TAIEX_TR` also omits Donchian, Ichimoku and Supertrend. |
| `get_market_overview` | End-of-day brief: key and sector indices with the TAIEX and Taiwan 50 total return indices, breadth, turnover, institutional net flows, and USD/TWD (TAIFEX reference rate, last ~30 days). |
| `get_market_breadth` | How many stocks take part in a move (市場廣度), for up to 60 trading days next to the index: advancers and decliners with their running total (騰落線, ADL) and 10-day ratio (漲跌比, ADR), the percentage of stocks above their 20/60-day averages, 60-day new highs and lows, and 20/60-day closing breakouts and breakdowns with eligible counts and percentages; optionally the 240-day average and highs and lows, and the latest day per industry. Adjusted for dividends. The 240-day measures load as slowly the first time as those of `screen_stocks`. |
| `get_market_movers` | Top gainers, losers, volume or turnover across both exchanges. |
| `get_sector_performance` | Each industry (類股) over 1–10 trading days: market-cap weighted and median change, breadth, share of turnover, 三大法人 net buying in TWD and the leading stocks, for sector rotation. |
| `get_futures_positioning` | TAIFEX positioning: 三大法人 open interest in TAIEX futures (net TX-equivalent lots, with the day's change) and TXO calls and puts, the put/call ratio, the TX near-month price and basis, and the largest traders' open interest, for up to 60 days. |
| `screen_stocks` | Filter every stock by price, change, volume, turnover, P/E, yield, P/B, revenue growth, EPS, margins, ROE, debt ratio, industry, the day's 三大法人 net buying (foreign, trust, dealer, total) or 融資/融券 balance change, and technicals: 5/20-day return, gap to the 5/20/60/240-day average, RSI, distance from the 20/240-day high and low, volume ratio (量比), moving-average alignment, KD and MACD crosses, and [additional technical filters](#technical-indicators) including relative strength ranks. The 240-day ones load 250 days of both exchanges' quotes, about 3 minutes the first time and spread over a few calls; with a disk cache later sessions take seconds. |

Conventions:

- Prices and amounts in TWD (the exchanges' thousands-of-TWD figures are converted); dates and times in Asia/Taipei.
- `get_quote` reports volume in lots (1 lot = 1,000 shares); every end-of-day tool reports shares. TPEx lots are converted so both exchanges match.
- End-of-day tools default to the latest trading day with published data and say which date they used.
- Splits, reverse splits, par value changes and capital reductions (分割、反分割、變更面額、減資) are not price moves: wherever prices from different days are compared (history, comparisons, overviews, sector windows, technical screens), earlier prices are rescaled by the exchange's resume reference price and the response says so. Volume stays as traded.
- The exchanges publish no ETF yield. The one here is the cash distributions with an ex-date in the last 12 months, restated across splits, divided by the latest close: it is not a forecast, and a fund listed less than a year ago shows less than a full year.
- Unresolvable inputs come back in `unresolved` with suggestions instead of failing the whole call.
- Slow multi-request calls (long history windows, multi-day institutional totals and streaks, revenue history, quarterly statement history, sector windows, technical screens) send progress notifications when the client asks for them.

**Prompts and resources**

- Prompts `stock_brief`, `market_close_brief` and `compare_stocks` are ready-made workflows; clients show them as slash commands.
- Resources `tw-stock://calendar/holidays` (market holidays) and `tw-stock://securities` (security directory, also `/tse` and `/otc`) are read-only JSON to attach as context.
- Resource template `tw-stock://stock/{code}` attaches one stock: the same JSON as `get_stock_overview`.
- Completion: stock codes and names autocomplete in the prompts' `symbol` and `symbols` arguments and in the template's `{code}` (`23` suggests 2330, 2317, ...; `台積` suggests 台積電).

### Technical indicators

Use `get_technical_analysis` for a snapshot at the latest close or a past `date`. Its `daily` fields use the same names as the `indicators` requested from `get_history`. History computes indicators on daily bars even when returning weekly or monthly bars, with each reading as of `end_date`.

| Daily field or history indicator | Meaning | `screen_stocks` filter or signal |
|---|---|---|
| `donchian20`, `donchian60` | Highest high, lowest low and midpoint of the **previous** 20 or 60 sessions. A breakout requires a close strictly above that high. A breakdown requires a close strictly below that low. | Signals `breakout_20d`, `breakdown_20d`, `breakout_60d`, `breakdown_60d` |
| `bandwidth_percentile` | Bollinger (20, 2) width relative to its middle band, ranked against the preceding 120 widths. Ties count half. A low percentile means unusually narrow bands. | `bandwidth_percentile` (0–100) |
| `cmf` | Chaikin Money Flow over 20 sessions weights the close's position in each daily range by volume. A single-price day adds volume with zero directional weight. | `cmf20` (−1 to 1) |
| `historical_volatility20`, `historical_volatility60` | Sample standard deviation of 20 or 60 close-to-close log returns, annualized with √252 and expressed as a percentage. | `historical_volatility_20d`, `historical_volatility_60d` |
| `mfi` | Money Flow Index over 14 changes in typical price (mean of high, low and close). Unchanged prices add no flow. | `mfi14` (0–100) |
| `efficiency_ratio` | Kaufman's absolute net move divided by the sum of the last 10 absolute moves. A flat window returns 0. | `efficiency_ratio_10d` (0–1) |
| `max_drawdown20`, `max_drawdown60`, `max_drawdown240` | Worst percentage decline from an earlier peak within the window of closes. A 15% decline reads −15. | `max_drawdown_20d`, `max_drawdown_60d`, `max_drawdown_240d` |
| `ichimoku` | Ichimoku (9, 26, 52). Today's cloud uses spans computed 26 sessions ago. `projected_a` and `projected_b` plot 26 sessions ahead. `lagging` is today's close plotted 26 sessions back. | Signals `above_cloud`, `below_cloud` compare the close to both current spans |
| `supertrend` | Trailing band and direction, seeded down with Wilder ATR(10) and a multiplier of 3. The screen uses the latest 90 bars, so a longer history can give a different direction. | Signals `supertrend_up`, `supertrend_down` |
| Cross-sectional rank (screen only) | Percentile of the 20- or 60-session return among TWSE and TPEx common stocks with closes on both dates, before any filters. The response flags single-exchange coverage. Ties share the average rank. A sole stock ranks 50. | `rs_rank_20d`, `rs_rank_60d` (0–100) |

Use `min_` or `max_` with numeric fields, or pass the field name to `sort_by`. All requested `signals` must hold. This `screen_stocks` example finds stocks that closed above the previous 20 highs on at least twice their usual volume with nonnegative CMF. It sorts the results by 60-session relative strength.

```json
{
  "signals": ["breakout_20d"],
  "min_volume_ratio": 2,
  "min_cmf20": 0,
  "sort_by": "rs_rank_60d"
}
```

- The existing `from_20d_high` and `from_20d_low` include today's range. For closing breakouts across the market or an industry, `get_market_breadth` reports `donchian_20d` and `donchian_60d` percentages among stocks with complete prior ranges.
- Stock analysis and breadth adjust for dividends by default. Screens and default history use prices before dividend adjustment, so ex-days can appear as declines. Use `adjusted: false` in stock analysis to match the screen's price basis.
- CMF and MFI need 20 and 15 complete bars respectively on one share basis. Missing volume, a share change inside the window or a zero denominator gives `null`. These price and volume measures do not identify actual institutional trades.
- Rank requests load both exchanges even with a market filter. BandWidth percentile needs 140 bars and the screen loads 10 spare sessions for skipped days. Screens loading more than 90 sessions exclude warrants.

## Options

**HTTP mode.** `tw-stock-mcp --http [port]` serves Streamable HTTP at `http://127.0.0.1:8886/mcp`; stdio stays the default. `--host` changes the address, and a non-loopback address requires `TW_STOCK_MCP_TOKEN`, which clients send as `Authorization: Bearer <token>`. Browser origins other than localhost are rejected unless allowed with `--allow-origin`.

```bash
npx -y npm:tw-stock-mcp@0.8.0 --http
claude mcp add --transport http tw-stock http://127.0.0.1:8886/mcp
```

**Protocol versions.** Over both stdio and HTTP the server answers the handshake revisions (`initialize`, 2024-11-05 to 2025-11-25) and the stateless 2026-07-28 revision (`server/discover`, everything a request needs in `_meta`). The client chooses; there is nothing to configure.

**Smaller tool list.** Set `TW_STOCK_MCP_OUTPUT_SCHEMAS=off` to leave output schemas out of `tools/list`, which shrinks it from about 192k to 61k characters. Results are unchanged. This is for clients that send the whole list to the model.

**Disk cache.** Set `TW_STOCK_MCP_CACHE_DIR` to keep past data that cannot change on disk across sessions: months of history that have ended, institutional trading and daily quotes for days before today in Taipei, ex-dividend, split, capital reduction and par value tables for years that have ended, TAIFEX downloads for past days, monthly revenue for months at least two months old (past the filing deadline and late filers), and quarterly statements for quarters that ended more than six months ago. Margin, securities lending and day trading reports can be restated after the day, so they are kept only once they are 14 days old. Today's data, errors and empty answers are never cached. Daily quotes more than a month old that a technical screen loads are kept without warrants and reduced to the prices and volume it reads. The security directory (TDCC's answer is about 50 MB) is kept as its listed rows for up to a day, so a new session resolves names without downloading it; a code or name it lacks makes the server download it again. `TW_STOCK_MCP_CACHE_MAX_MB` caps its size (default 512); the least recently used files go first. Delete the directory to clear it.

## Data sources

- Realtime quotes and indices: TWSE MIS (`mis.twse.com.tw`)
- End-of-day prices, history, index history, multi-year statistics, institutional, margin, day trading and securities lending, foreign ownership, ex-dividend history, splits, capital reductions and par value changes: `www.twse.com.tw`, `www.tpex.org.tw`
- ETF estimated NAV and ETN indicative value: the TWSE MIS ETF and ETN disclosure feeds (TWSE and TPEx)
- Fundamentals (including balance sheets, dividend resolutions and company profiles), material announcements, insider holdings and transfers, and events: TWSE / TPEx OpenAPI (`openapi.twse.com.tw`, `www.tpex.org.tw/openapi`)
- Monthly revenue and quarterly statement history: MOPS summary reports (`mopsov.twse.com.tw`)
- ETF profiles: the TWSE OpenAPI fund dataset and the TPEx ETF list (`www.tpex.org.tw`)
- Futures and options positioning: TAIFEX daily downloads (`www.taifex.com.tw`); USD/TWD: TAIFEX OpenAPI (`openapi.taifex.com.tw`)
- Security directory and shareholder distribution: TDCC open data (`openapi.tdcc.com.tw`)

Responses are cached in memory (5 minutes to a day depending on how often the source changes). Requests to each exchange host are queued (at most 2 at a time, 200 ms apart, 100 a minute), and multi-month history is fetched one page at a time to avoid bursts against the exchanges.

For information only; not investment advice.

## Development

Uses Node.js from `.nvmrc` (`nvm use`) and pnpm 12. pnpm switches to the exact version pinned with a sha512 hash in `packageManager`.

```bash
pnpm install
pnpm test
pnpm build
node build/index.js --help
pnpm bundle   # bundle/tw-stock-mcp.mcpb, the Claude Desktop install (needs zip)
```

Try a local build in Claude Code:

```bash
claude mcp add tw-stock-dev -- node "$PWD/build/index.js"
```

### Contract tests

`pnpm test:live` calls every exchange endpoint once and checks the fields the parsers read (files in `tests/live/`). The scheduled `Contract` workflow runs it on weekdays after the close; `pnpm test` stays offline. After a format change, `node scripts/refresh-fixtures.mjs <name> --grep 2330` prints a trimmed live sample for updating fixtures (`--list` shows the names).

### Supply-chain policy

- No runtime dependencies. Dev tools are pinned to exact versions with a committed `pnpm-lock.yaml`.
- `pnpm-workspace.yaml` blocks dependency install scripts, refuses versions younger than 7 days, fails on trust downgrades (`trustPolicy: no-downgrade`) and blocks git/tarball transitive dependencies.
- GitHub Actions are pinned to commit SHAs, the MCP Registry publisher to a version and sha256, and workflows get read-only permissions by default.
- Releases are published from CI with npm trusted publishing and provenance, so no npm token is stored anywhere.
- The published package contains only `build/` (see `files` in `package.json`).

### Releasing

1. Bump `version` in `package.json` and `server.json` (a test checks they agree) and commit.
2. Tag and push: `git tag v0.1.1 && git push origin v0.1.1`.
3. The `Release` workflow checks the tag matches `package.json`, tests, and publishes to npm with provenance. It then attaches `tw-stock-mcp.mcpb` to the GitHub release and lists the version in the [MCP Registry](https://registry.modelcontextprotocol.io).

The workflow uses npm trusted publishing, configured on npmjs.com under the package's Settings → Trusted Publisher (GitHub Actions, workflow `release.yml`, with `npm publish` allowed). The very first version has to be published manually (`pnpm publish --access public`), because the trusted publisher is configured on an existing package.

## License

MIT
