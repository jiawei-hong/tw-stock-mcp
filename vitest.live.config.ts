import { configDefaults, defineConfig } from 'vitest/config'
import { reportUnavailableContracts } from './tests/live/report-unavailable.js'

const scheduledContract = process.env.SCHEDULED_CONTRACT === 'true'

/**
 * Live contract tests: `pnpm test:live`. Every tests/live/**\/*.live.test.ts
 * file calls the real exchange endpoints with global fetch. No setup file or
 * shared helper is needed. Files run one at a time and the tests in a file in
 * order, so the exchanges never see a burst. tests/live/support.ts retries a
 * connection failure or a 429/5xx answer within the request deadline.
 */
export default defineConfig({
  test: {
    include: ['tests/live/**/*.live.test.ts'],
    exclude: [...configDefaults.exclude],
    globals: true,
    fileParallelism: false,
    maxConcurrency: 1,
    // Some datasets are 10-30 MB (TDCC) or slow to build (TWSE OpenAPI).
    testTimeout: 180_000,
    hookTimeout: 180_000,
    retry: scheduledContract ? 0 : 1,
    // One line per endpoint in the CI log.
    reporters: scheduledContract ? ['verbose', reportUnavailableContracts] : ['verbose'],
  },
})
