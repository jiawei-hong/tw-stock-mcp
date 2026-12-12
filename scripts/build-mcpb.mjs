// Builds bundle/tw-stock-mcp.mcpb, the one-click install for Claude Desktop
// (manifest spec 0.3, https://github.com/modelcontextprotocol/mcpb).
// Run after `pnpm build`. Needs the `zip` command, which macOS and Linux have.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const { tools } = await import(new URL('build/tools/index.js', root))

const output = new URL('bundle/', root)
const stage = new URL('stage/', output)
rmSync(output, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

// The server reads its version from package.json and has no runtime dependencies.
for (const path of ['build', 'package.json', 'LICENSE', 'README.md']) {
  cpSync(new URL(path, root), new URL(path, stage), { recursive: true })
}

const repository = 'https://github.com/jiawei-hong/tw-stock-mcp'
const manifest = {
  manifest_version: '0.3',
  name: pkg.name,
  display_name: 'Taiwan Stock',
  version: pkg.version,
  description: pkg.description,
  author: { name: pkg.author },
  repository: { type: 'git', url: `${repository}.git` },
  homepage: `${repository}#readme`,
  support: `${repository}/issues`,
  license: pkg.license,
  keywords: pkg.keywords,
  server: {
    type: 'node',
    entry_point: pkg.bin,
    mcp_config: { command: 'node', args: [`\${__dirname}/${pkg.bin}`] },
  },
  tools: tools.map(({ name, title }) => ({ name, description: title })),
  compatibility: { runtimes: { node: pkg.engines.node } },
}
writeFileSync(new URL('manifest.json', stage), `${JSON.stringify(manifest, null, 2)}\n`)

const bundle = fileURLToPath(new URL(`${pkg.name}.mcpb`, output))
execFileSync('zip', ['-q', '-r', '-X', bundle, '.'], { cwd: fileURLToPath(stage), stdio: 'inherit' })
rmSync(stage, { recursive: true })
console.log(bundle)
