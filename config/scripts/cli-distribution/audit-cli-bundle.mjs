#!/usr/bin/env node
// Probe-bundle the compiled CLI tree and audit which bare deps must stay external vs get bundled.
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { ORCAD_EXTERNAL_MODULES } from '../orcad-distribution/server-bundle/orcad-entry-build.mjs'

const ROOT = join(import.meta.dirname, '../../..')
// Keep host-bound externals in lockstep with the bun-aot build (ORCAD_EXTERNAL_MODULES + cpu-features).
const EXTERNAL = [...ORCAD_EXTERNAL_MODULES, 'cpu-features']

const probeDir = mkdtempSync(join(tmpdir(), 'orca-cli-audit-'))
try {
  const result = await build({
    entryPoints: [join(ROOT, 'out/cli/index.js')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    metafile: true,
    outfile: join(probeDir, 'probe.js'),
    external: EXTERNAL,
    logLevel: 'silent'
  })
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const sizeMb = (statSync(join(probeDir, 'probe.js')).size / 1048576).toFixed(1)
  console.log(`probe: v${version} bundle ${sizeMb}MB, esbuild warnings: ${result.warnings.length}`)
  for (const w of result.warnings) {
    console.log(`warning: ${w.text}`)
  }

  // pnpm store paths need package-name recovery from the last /node_modules/ segment.
  const bare = new Map()
  for (const key of Object.keys(result.metafile.inputs)) {
    const marker = key.lastIndexOf('/node_modules/')
    if (marker === -1) {
      continue
    }
    const segs = key.slice(marker + '/node_modules/'.length).split('/')
    const name = segs[0].startsWith('@') ? segs.slice(0, 2).join('/') : segs[0]
    if (!bare.has(name)) {
      bare.set(name, resolve(ROOT, key.slice(0, marker + '/node_modules/'.length + name.length)))
    }
  }

  const native = []
  console.log(`\nbare deps bundled (${bare.size}):`)
  for (const name of [...bare.keys()].sort()) {
    const dir = bare.get(name)
    let pkgJson = {}
    try {
      pkgJson = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    } catch {
      // No package.json inside the bundled dep; the audit row just omits its metadata.
    }
    const flags = []
    if (pkgJson.gypfile) {
      flags.push('gypfile')
    }
    if (/node-gyp/.test(pkgJson.scripts?.install ?? '')) {
      flags.push('node-gyp-install')
    }
    if (pkgJson.binary) {
      flags.push('binary-field')
    }
    if (pkgJson.os) {
      flags.push(`os=${pkgJson.os.join(',')}`)
    }
    if (pkgJson.cpu) {
      flags.push(`cpu=${pkgJson.cpu.join(',')}`)
    }
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (entry.name.endsWith('.node')) {
        flags.push(`.node:${join(entry.parentPath ?? dir, entry.name).slice(dir.length + 1)}`)
        break
      }
    }
    if (
      flags.some(
        (f) =>
          f.startsWith('gypfile') ||
          f.startsWith('node-gyp') ||
          f.startsWith('binary-field') ||
          f.startsWith('.node')
      )
    ) {
      native.push(name)
    }
    console.log(`  ${name}${flags.length ? `  [${flags.join(', ')}]` : ''}`)
  }

  const outText = readFileSync(join(probeDir, 'probe.js'), 'utf8')
  console.log(`\nexternals requested (${EXTERNAL.length}):`)
  for (const name of EXTERNAL) {
    const referenced =
      outText.includes(`require("${name}")`) || outText.includes(`require('${name}')`)
    console.log(
      `  ${name}: ${referenced ? 'referenced' : 'NOT referenced by client graph (kept external defensively)'}`
    )
  }

  const dynamic = [...outText.matchAll(/require\((?!"|'|node:)([a-zA-Z][^)]*)\)/g)].map((m) => m[0])
  if (dynamic.length) {
    console.log(
      `\ndynamic require expressions (${dynamic.length}) — confirm each is lazy/templated:`
    )
    for (const d of new Set(dynamic)) {
      console.log(`  ${d.slice(0, 120)}`)
    }
  }

  if (native.length) {
    console.error(`\nFAIL: native bare deps bundled, add to EXTERNAL: ${native.join(', ')}`)
    process.exitCode = 1
  } else {
    console.log('\nOK: all bundled bare deps are pure JS; externals only need host-bound modules.')
  }
} finally {
  rmSync(probeDir, { recursive: true, force: true })
}
