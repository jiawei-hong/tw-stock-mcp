# tw-stock-mcp

Query Taiwan stocks and ETFs from an [MCP](https://modelcontextprotocol.io) client. Ask about a company by code or Traditional Chinese name, compare returns across TWSE (上市) and TPEx (上櫃), or screen the market after the close.

The server exposes **22 read-only tools**. It reads public market data without an API key, runs locally on Node.js, and has no runtime dependencies.

[Install](#install) · [Examples](#examples) · [Tools](#tools) · [Reading results](#reading-results) · [Upgrading](#upgrading-from-080) · [Technical indicators](#technical-indicators) · [Options](#options) · [Development](#development)

## Install

Use **Node.js 22 or later** for the `npx` commands. Choose one client and run its command once. The client starts the server over stdio when needed.

The commands pin the version documented here. If `npm view tw-stock-mcp version` shows an earlier release, use a [local build](#development) to try the new features.

**Codex CLI**

```bash
codex mcp add tw-stock -- npx -y npm:tw-stock-mcp@0.9.0
```

**Claude Code**

```bash
claude mcp add tw-stock -- npx -y npm:tw-stock-mcp@0.9.0
```

**Claude Desktop** users can download [tw-stock-mcp.mcpb](https://github.com/jiawei-hong/tw-stock-mcp/releases/latest/download/tw-stock-mcp.mcpb) and open it to install the latest release.

<details>
<summary>VS Code, Cursor and other MCP clients</summary>

For VS Code, run this command in a POSIX shell.

```bash
code --add-mcp '{"name":"tw-stock","command":"npx","args":["-y","npm:tw-stock-mcp@0.9.0"]}'
```

For clients that use `mcpServers`, merge the `tw-stock` entry into your configuration, such as `~/.cursor/mcp.json` or `claude_desktop_config.json`.

```json
{
  "mcpServers": {
    "tw-stock": {
      "command": "npx",
      "args": ["-y", "npm:tw-stock-mcp@0.9.0"]
    }
  }
}
```

</details>

**Try it in a new chat**

> 用 tw-stock 查台積電（2330）最近的股價、月營收年增率和三大法人買賣超。每個數字都列出資料日期。

If startup stalls, run `node --version` and `npm ping` in the same environment as the client to check Node.js and access to the npm registry.

## Examples

Each JSON block below contains the arguments for the named tool. Keep codes as strings to preserve leading zeros such as `"0050"`. Use `search_security` for a partial name like `台積`.

### Check one stock

Call `get_stock_overview` with an exact name or code.

```json
{
  "symbol": "台積電",
  "include_quality": true
}
```

Compare `quote.trade_date` with `institutional.date` and `margin.date`. A new quote can arrive before the next margin report. Read `warnings` if a section is missing.

### Compare two ETFs

Call `compare_stocks` to see how distributions affect returns.

```json
{
  "symbols": ["0050", "006208"]
}
```

Compare `return_1y_percent` and `total_return_1y_percent` for each ETF. Total return assumes reinvestment on the ex-date. For the underlying cash distributions, request `get_fundamentals` and read the fund's `etf` section.

### Check quarterly earnings

Call `get_fundamentals` for four quarters of EPS, margins and cash flow.

```json
{
  "symbols": ["2330", "2454"],
  "include": ["history"],
  "quarters": 4,
  "reported_eps": "all"
}
```

The latest income statement is cumulative for the year. Each history row covers one quarter. Check `eps_method` to distinguish reported basic EPS (`reported`), an estimate from cumulative EPS (`ytd_difference`) and a missing value (`unavailable`).

### Verify TPEx volume for one session

Call `get_history` with both dates set to the same trading day.

```json
{
  "symbol": "8299",
  "start": "2026-12-18",
  "end": "2026-12-18",
  "precision": "daily",
  "include_quality": true
}
```

Standard TPEx history rounds volume and turnover and excludes block trades. Daily precision includes block trades and fetches one extra report per TPEx session. Request at most 31 calendar dates at a time, inclusive. The returned `precision` describes the data used (`daily`, `rounded` or `statistics`).

## Tools

Use `tools/list` to see the available parameters and result fields. TWSE uses `market: "tse"` and TPEx uses `market: "otc"`. Omit `market` for automatic symbol resolution.

### Securities and companies

| Tool | Use it for |
| --- | --- |
| `search_security` | Find codes by name or prefix. Warrants and convertible bonds require an explicit type filter. |
| `get_stock_overview` | One stock or ETF, including a quote, one-month price summary, financials or fund details, flows and recent disclosures. |
| `compare_stocks` | Compare 2–10 securities over 1, 3 and 12 months, with valuation, margins and ownership where available. |
| `get_quote` | Near-real-time quotes for up to 50 securities, five bid and ask levels, ETF estimated NAV and ETN indicative value. |
| `get_history` | Price and volume bars, returns, moving averages and optional indicators. Daily and weekly bars cover up to 366 days. Monthly and yearly statistics extend to 10 years. |
| `get_technical_analysis` | Daily and weekly indicators, trend changes and strength against the TAIEX at the latest close or a past date. |
| `get_fundamentals` | Valuation, revenue and earnings for up to 20 securities. Add balance sheets, dividends, profiles or up to 12 quarters of history. |
| `get_revenue_history` | Up to 36 months of 月營收 for 20 companies per call, including growth, trailing totals and streaks. |
| `get_announcements` | Search the latest published day of 重大訊息 by company or keyword. Set `include_body: true` for the full text. |
| `get_market_events` | Dividends, trading restrictions, halts, shareholder meetings, listings, insider transfers, governance records and holidays. |

### Ownership and trading

| Tool | Use it for |
| --- | --- |
| `get_ownership` | Latest weekly shareholder distribution (集保), foreign ownership and limits. Set `insiders: true` for insider holdings and pledges. |
| `get_institutional_trading` | 三大法人 net buying by group over 1–23 trading days, market rankings and optional buy or sell streaks. |
| `get_margin_trading` | 融資融券 balances and changes. Add `include: ["sbl"]` for securities borrowing and lending. |
| `get_day_trading` | 當沖 volume, amounts and share of trading volume by security or exchange. |
| `get_futures_positioning` | TAIFEX futures and options positions, put/call ratios, front-month basis and large traders' open interest. |

### Indices and market screens

| Tool | Use it for |
| --- | --- |
| `get_market_index` | Current TAIEX, TPEX and FRMSA values, with optional intraday samples for TAIEX and TPEX. |
| `get_index_history` | Up to 366 days of index history. Choose `TAIEX_TR` for a total return benchmark with reinvested dividends. |
| `get_market_overview` | TWSE closing summary with indices, breadth, turnover, institutional flows and USD/TWD. |
| `get_market_breadth` | Advances, declines, moving-average participation, highs, lows and breakouts over up to 60 trading days. |
| `get_market_movers` | Rank gainers, losers, volume or turnover across both exchanges. |
| `get_sector_performance` | Industry returns, breadth and turnover over 1–10 trading days. Institutional flows in TWD are estimates based on daily net shares and closing prices. |
| `screen_stocks` | Filter and rank securities by price, liquidity, valuation, reported results, investor flows and [technical indicators](#technical-indicators). |

### Prompts and resources

Clients with prompt support can start with `stock_brief`, `market_close_brief` or `compare_stocks`. The comparison prompt accepts a single string such as `"2330, 2454"`. The tool takes an array.

Attach `tw-stock://stock/2330` for a stock overview, `tw-stock://calendar/holidays` for the holiday calendar, or `tw-stock://securities` for the directory. Append `/tse` or `/otc` to the directory URI to select one market. The stock template and symbol prompts support code and name completion.

## Reading results

**Check the date before comparing numbers.** Trading dates and times use Asia/Taipei. End-of-day tools generally use the latest published trading day. A market date can differ from the date of a company's last filing, trade or margin balance.

Every tool accepts `include_quality: true`. The extra `quality` object helps you trace the result.

| Field | How to read it |
| --- | --- |
| `query_date` | Taipei date when the client made the call. |
| `data_date` and `date_scope` | A market date (`market`), the end of a series (`series`), or `null` when you need to check individual records (`per_record`). |
| `method` | Datasets and calculations used by the tool. |
| `sources` | Successful reads observed during this call. Network retrieval times use UTC. Disk reads have a null retrieval time. Memory hits and shared requests can leave this list empty. |

**Preserve missing values.** A `null` price, amount or ratio means the number is unavailable or could not be verified. Keep it distinct from zero. Check `warnings`, `notes`, `coverage` and `unresolved` where present, even when quality metadata is off.

### Prices, volume and returns

- Read `currency` for prices and turnover. Company financial amounts use TWD. Mixed-currency turnover rankings default to TWD.
- For `get_quote`, read `volume_unit` and `lot_size` before converting regular lots into shares or fund units. Odd-lot quotes already report shares. End-of-day totals also include other trading sessions.
- For ETFs, compare the NAV timestamp with the quote timestamp. Trailing yield divides the last 12 months of split-adjusted cash distributions by the latest close. A recently listed fund may have less than a year of distributions.
- Price history accounts for splits, reverse splits, par value changes and capital reductions. Volume stays as traded. For dividend-adjusted history, request `adjusted: true` and check the returned `adjusted` flag and `notes`.
- Beyond 366 days, `get_history` uses single-exchange statistics. These omit opening prices, indicators and dividend adjustments. Monthly statistics also omit the close.

### Financial statements and screens

- `reported_eps` controls dedicated EPS lookups for the latest quarter (`latest`, the default), every quarter (`all`) or no quarters (`none`). Annual filings lack a separate Q4 column. Other checks can still require company filings.
- For monthly growth, compare `growth.recomputed` across tools. Use `growth.reported` to reproduce the published percentages.
- Check `income_statement.period` for the reporting period and `income_statement.source` for the scope and revenue basis. From 2026, insurer margins use verified insurance revenue (保險收入). The insurance service result is a separate field.
- Fundamental screens use the latest published figures and cannot be combined with a historical `date`. For income filters, check `statement_coverage`. Each exchange has a limit of 10 new individual filers and 10 insurers per screen. `excluded_unverified` counts potential matches that could not be verified. Use `get_fundamentals` to check one company directly.

### Upgrading from 0.8.0

When moving to 0.9.0, refresh `tools/list` and update strict clients to accept additional fields, nullable values and the `tdr` security type. Review these cases before relying on stored results.

| Area | What to check |
| --- | --- |
| Lookups | Exact codes take priority. `.TW` and `.TWO` request a code lookup. Only `market` restricts the exchange. `get_quote` can return partial results in `quotes` alongside `unresolved`. A single-symbol lookup can fail outright. |
| Quotes | `unknown_trade` means the last trade could not be confirmed. Keep it distinct from `no_trade`. Use `quotes[].inputs` to map aliases. |
| Listing transfers | Omit `market` to follow known transfers in daily history. Inspect `partial_history`, `available_range` and `recovered_sessions`. A gap can leave the summary or indicators unavailable. |
| Market coverage | Common-stock screens and breadth exclude depositary receipts. Pass `types: ["stock", "tdr"]` to screen both. Sector returns can be missing when weights or endpoint closes are unavailable. |
| Flows | Check `unresolved[].missing_dates` for incomplete margin windows. Dealer totals already include foreign dealers. |
| Events | Check `coverage[].availability` before treating an empty list as confirmation. For holidays, `trading_status` distinguishes settlement-only days and `market_open` may be null. |
| Futures | The default date can move back up to 14 calendar days. An explicit unavailable date fails. Inspect `requested_date`, `date`, `source_dates` and `position_gaps` before comparing positions. |

## Technical indicators

Use `get_technical_analysis` for a snapshot and `get_history` for a series. History calculates indicators from daily bars even when it returns weekly bars. Stock analysis and breadth adjust for dividends by default. For the price basis used by `screen_stocks`, pass `adjusted: false` to `get_technical_analysis`.

This `screen_stocks` query finds stocks that closed above the highest high of the previous 20 sessions. It requires at least twice the previous five sessions' average volume and nonnegative Chaikin Money Flow, then ranks matches by 60-session relative strength.

```json
{
  "signals": ["breakout_20d"],
  "min_volume_ratio": 2,
  "min_cmf20": 0,
  "sort_by": "rs_rank_60d",
  "limit": 10
}
```

<details>
<summary>Indicator names, screen filters and calculation windows</summary>

Use `min_` or `max_` with numeric screen fields. Every entry in `signals` must hold. The tools also support moving averages, RSI, KD and MACD. Stock history and analysis include Bollinger Bands, ATR, DMI/ADX and OBV.

| History or daily field | Screen field or signal | Interpretation |
| --- | --- | --- |
| `donchian20`, `donchian60` | `breakout_20d`, `breakdown_20d` and 60-day variants | The close must exceed the prior high or fall below the prior low. Today's range is excluded. |
| `bandwidth_percentile` | `bandwidth_percentile` | Bollinger BandWidth ranked against the preceding 120 widths. |
| `cmf`, `mfi` | `cmf20`, `mfi14` | Chaikin Money Flow and Money Flow Index require complete volume data on a consistent share basis. |
| `historical_volatility20`, `historical_volatility60` | `historical_volatility_20d`, `historical_volatility_60d` | Annualized standard deviation of daily log returns, in percent. |
| `efficiency_ratio` | `efficiency_ratio_10d` | Absolute net change divided by total absolute movement over 10 sessions. |
| `max_drawdown20`, `max_drawdown60`, `max_drawdown240` | `max_drawdown_20d`, `max_drawdown_60d`, `max_drawdown_240d` | Largest decline from an earlier closing peak. A 15% drop reads −15. |
| `ichimoku` | `above_cloud`, `below_cloud` | Close relative to both current cloud spans (9, 26, 52). |
| `supertrend` | `supertrend_up`, `supertrend_down` | Direction from Wilder ATR(10) with a multiplier of 3. |
| Screen only | `rs_rank_20d`, `rs_rank_60d` | Return percentile among eligible common stocks across both exchanges before filters. |

Stock and index history target 274 prior sessions for recursive indicators. Check `warmup` for the actual sample. Screens use shorter windows, including 55 closes for RSI and 90 for MACD crosses, so readings can differ. Index history omits volume indicators. The close-only `TAIEX_TR` also omits indicators that require highs and lows.

</details>

## Options

### Streamable HTTP

To use a local HTTP endpoint instead of stdio, keep this process running.

```bash
npx -y npm:tw-stock-mcp@0.9.0 --http
```

Connect your client to `http://127.0.0.1:8886/mcp`. For example, run the following in another terminal.

```bash
codex mcp add tw-stock-http --url http://127.0.0.1:8886/mcp
```

Pass a port after `--http` to change it. Binding to a non-loopback address with `--host` requires `TW_STOCK_MCP_TOKEN`. When set, clients must send `Authorization: Bearer <token>`. Use `--allow-origin` to allow additional browser origins.

Both transports support MCP initialization (`2024-11-05` through `2025-11-25`) and stateless discovery (`2026-07-28`).

### Cache and schema settings

Set these environment variables on the server process.

| Variable | Effect |
| --- | --- |
| `TW_STOCK_MCP_CACHE_DIR` | Reuse eligible historical reports and the security directory across sessions. By default the cache stays in memory. |
| `TW_STOCK_MCP_CACHE_MAX_MB` | Limit the disk cache to this many MB (default 512). The server evicts the least recently used files first. |
| `TW_STOCK_MCP_OUTPUT_SCHEMAS` | Set to `off` to omit output schemas from `tools/list`. Tool results stay the same. |

Long screens can load hundreds of daily reports on the first call. If a tool reports how many days it has loaded and asks you to retry, repeat the request in the same session. Clients can request progress notifications for long operations.

## Data sources

| Provider | Data |
| --- | --- |
| TWSE MIS | Quotes, live indices, estimated ETF net asset values and ETN indicative values |
| TWSE and TPEx | Closing prices, history, trading activity, valuations, company profiles, disclosures and corporate actions |
| MOPS (公開資訊觀測站) | Monthly revenue, quarterly summaries and company filings |
| TDCC (集保) | Security directory and shareholder distribution |
| TAIFEX (期交所) | Futures and options positions, prices and USD/TWD reference rates |

When TAIFEX's website refuses automated requests, `get_futures_positioning` uses the TAIFEX OpenAPI instead. That source only has the latest trading day, and a warning in the result says which dates are missing.

The data is for research only and does not constitute investment advice. The server cannot place orders.

## Development

Use the Node.js version in `.nvmrc` and the pnpm version pinned in `package.json`. From the repository root, build and verify the server.

```bash
nvm use
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
node build/index.js --version
```

To try the checkout in Codex, register it under a separate name.

```bash
codex mcp add tw-stock-dev -- node "$PWD/build/index.js"
```

`pnpm test` runs offline. `pnpm test:live` checks the public data endpoints and requires network access. Run `pnpm bundle` with `zip` installed to create `bundle/tw-stock-mcp.mcpb` for Claude Desktop.

The npm package ships the compiled server, README, license and package metadata. Development dependencies are pinned in the lockfile. `pnpm-workspace.yaml` restricts install scripts, enforces a seven-day minimum release age and blocks trust downgrades.

<details>
<summary>Release process</summary>

Keep `package.json`, both version fields in `server.json` and the pinned install examples in sync. Commit the changes before tagging. Pushing a matching `vX.Y.Z` tag triggers the [release workflow](https://github.com/jiawei-hong/tw-stock-mcp/blob/main/.github/workflows/release.yml). It checks the version, runs the tests, publishes to npm with provenance, attaches the desktop bundle to the GitHub release and updates the [MCP Registry](https://registry.modelcontextprotocol.io).

</details>

## License

[MIT](https://github.com/jiawei-hong/tw-stock-mcp/blob/main/LICENSE) · Related project [tw-stock-cli](https://github.com/jiawei-hong/tw-stock-cli)
