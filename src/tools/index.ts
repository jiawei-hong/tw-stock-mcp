import { compareStocksTool } from './compare-stocks.js'
import { getAnnouncementsTool } from './get-announcements.js'
import { getDayTradingTool } from './get-day-trading.js'
import { getFundamentalsTool } from './get-fundamentals.js'
import { getFuturesPositioningTool } from './get-futures-positioning.js'
import { getHistoryTool } from './get-history.js'
import { getIndexHistoryTool } from './get-index-history.js'
import { getInstitutionalTool } from './get-institutional.js'
import { getMarginTradingTool } from './get-margin-trading.js'
import { getMarketBreadthTool } from './get-market-breadth.js'
import { getMarketEventsTool } from './get-market-events.js'
import { getMarketIndexTool } from './get-market-index.js'
import { getMarketMoversTool } from './get-market-movers.js'
import { getMarketOverviewTool } from './get-market-overview.js'
import { getOwnershipTool } from './get-ownership.js'
import { getQuoteTool } from './get-quote.js'
import { getRevenueHistoryTool } from './get-revenue-history.js'
import { getSectorPerformanceTool } from './get-sector-performance.js'
import { getStockOverviewTool } from './get-stock-overview.js'
import { getTechnicalAnalysisTool } from './get-technical-analysis.js'
import { screenStocksTool } from './screen-stocks.js'
import { searchSecurityTool } from './search-security.js'
import { withQuality } from './quality.js'

/** Ordered roughly by how often an agent should reach for them. */
export const tools = [
  searchSecurityTool,
  getStockOverviewTool,
  compareStocksTool,
  getQuoteTool,
  getHistoryTool,
  getTechnicalAnalysisTool,
  getFundamentalsTool,
  getRevenueHistoryTool,
  getOwnershipTool,
  getInstitutionalTool,
  getMarginTradingTool,
  getDayTradingTool,
  getAnnouncementsTool,
  getMarketEventsTool,
  getMarketIndexTool,
  getIndexHistoryTool,
  getMarketOverviewTool,
  getMarketBreadthTool,
  getMarketMoversTool,
  getFuturesPositioningTool,
  getSectorPerformanceTool,
  screenStocksTool,
].map(withQuality)
