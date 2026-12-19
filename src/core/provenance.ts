import { AsyncLocalStorage } from 'node:async_hooks'

export type Source = {
  provider: string
  dataset: string
  access: 'network' | 'disk'
  retrieved_at: string | null
  requests: number
}

const sources = new AsyncLocalStorage<Map<string, Source>>()

export async function observeSources<T>(run: () => Promise<T>) {
  const observed = new Map<string, Source>()
  const result = await sources.run(observed, run)
  return { result, sources: [...observed.values()] }
}

export function recordSource(url: string, access: Source['access']) {
  const observed = sources.getStore()
  if (!observed) return
  const { hostname: provider, pathname, searchParams } = new URL(url)
  const selector = searchParams.get('type')
  const dataset = selector ? `${pathname}?type=${selector}` : pathname
  const key = [provider, dataset, access].join('|')
  const requests = (observed.get(key)?.requests ?? 0) + 1
  const retrieved_at = access === 'network' ? new Date().toISOString() : null
  observed.set(key, { provider, dataset, access, retrieved_at, requests })
}
