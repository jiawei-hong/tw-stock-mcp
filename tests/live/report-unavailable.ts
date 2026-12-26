import { appendFile } from 'node:fs/promises'
import type { Reporter } from 'vitest/node'
import { EXCHANGE_UNAVAILABLE } from './support.js'

export const reportUnavailableContracts: Reporter = {
  async onTestRunEnd(modules, unhandledErrors, reason) {
    if (reason !== 'failed') return

    const failed = modules.flatMap((module) => Array.from(module.children.allTests('failed')))
    const unavailable = failed.filter((test) => {
      const { errors } = test.result()
      return errors?.length && errors.every((error) => error.code === EXCHANGE_UNAVAILABLE)
    })
    if (unavailable.length === 0) return

    const message = `${unavailable.length} live contract check(s) inconclusive because the exchange did not respond successfully.`
    const details = unavailable.map((test) => `- ${test.module.relativeModuleId} > ${test.fullName}: ${test.result().errors?.[0]?.message}`).join('\n')
    console.warn(`${message}\n${details}`)
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Inconclusive live contract checks\n\n${message}\n\n${details}\n`)
    }

    const suiteFailed = modules.some((module) =>
      module.errors().length > 0 || Array.from(module.children.allSuites()).some((suite) => suite.errors().length > 0)
    )
    if (unavailable.length === failed.length && !suiteFailed && unhandledErrors.length === 0 && process.exitCode === 1) {
      process.exitCode = 0
    }
  },
}
