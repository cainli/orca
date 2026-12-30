#!/usr/bin/env node
// Bundle the compiled CLI tree into one CJS file for the npm package.
import { build } from 'esbuild'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { ORCAD_EXTERNAL_MODULES } from '../orcad-distribution/server-bundle/orcad-entry-build.mjs'

const ROOT = join(import.meta.dirname, '../../..')
const outDir = join(ROOT, 'out')
const distDir = join(ROOT, 'dist', 'npm')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

// Host-bound modules only (parity with bun-aot externals); the audit shows the client graph never requires them.
const EXTERNAL = [...ORCAD_EXTERNAL_MODULES, 'cpu-features']

mkdirSync(distDir, { recursive: true })

const result = await build({
  entryPoints: [join(outDir, 'cli', 'index.js')],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  outfile: join(distDir, 'cli.js'),
  minify: false,
  sourcemap: false,
  external: EXTERNAL,
  // No banner shebang: out/cli/index.js line 1 already carries one and esbuild preserves it.
  define: { __ORCA_CLI_VERSION__: JSON.stringify(pkg.version) },
  logLevel: 'warning'
})

// Templated generated-script requires are fine; a real dynamic require would break the single file.
if (result.warnings.some((w) => /require|dynamic/i.test(w.text ?? ''))) {
  console.error('Dynamic require warnings present; audit before shipping.')
  process.exitCode = 1
}
const sizeMb = (statSync(join(distDir, 'cli.js')).size / 1048576).toFixed(1)
console.log(`bundled dist/npm/cli.js for orca v${pkg.version} (${sizeMb}MB)`)
