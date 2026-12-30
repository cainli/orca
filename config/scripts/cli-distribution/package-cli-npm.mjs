#!/usr/bin/env node
// build:cli → esbuild bundle → assemble package dir → smoke → npm pack dry-run.
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'

const here = import.meta.dirname
const repoRoot = join(here, '../../..')
const pkgDir = join(repoRoot, 'dist', 'npm-package')

// Canonical chain already includes build:packages + build-cli.mjs + prepare:cli-output.
execSync('pnpm run build:cli', { cwd: repoRoot, stdio: 'inherit' })
execSync('node config/scripts/cli-distribution/build-cli-npm-bundle.mjs', {
  cwd: repoRoot,
  stdio: 'inherit'
})

rmSync(pkgDir, { recursive: true, force: true })
mkdirSync(pkgDir, { recursive: true })
cpSync(join(here, 'npm-package'), pkgDir, { recursive: true })
const bin = join(pkgDir, 'cli.js')
cpSync(join(repoRoot, 'dist', 'npm', 'cli.js'), bin)
chmodSync(bin, 0o755)

const version = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version
const pkgJsonPath = join(pkgDir, 'package.json')
const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
pkgJson.version = version
writeFileSync(pkgJsonPath, `${JSON.stringify(pkgJson, null, 2)}\n`)

// verify-cli-bin resolves projectDir from its own file location and requires out/package.json, so neither flag nor cwd points it at this standalone package dir.
if (!readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node\n')) {
  throw new Error('packaged cli.js is missing the node shebang')
}
execSync('./cli.js --version', { cwd: pkgDir, stdio: 'inherit' })
execSync('./cli.js --help', { cwd: pkgDir, stdio: 'inherit' })

execSync('npm pack --dry-run', { cwd: pkgDir, stdio: 'inherit' })
console.log(`assembled dist/npm-package (orca v${version})`)
