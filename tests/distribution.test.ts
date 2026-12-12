import { readFileSync } from 'node:fs'

/** The MCP Registry rejects a release whose files disagree, so catch it here. */

const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'))

describe('server.json', () => {
  const pkg = read('package.json')
  const server = read('server.json')

  it('matches the package it points to', () => {
    expect(server.name).toBe(pkg.mcpName)
    expect(server.version).toBe(pkg.version)
    expect(server.packages).toMatchObject([{ registryType: 'npm', identifier: pkg.name, version: pkg.version }])
  })

  it('keeps within the registry limits', () => {
    expect(server.description.length).toBeLessThanOrEqual(100)
    expect(server.title.length).toBeLessThanOrEqual(100)
  })
})
