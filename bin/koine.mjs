#!/usr/bin/env node
/**
 * Koine 独立命令行工具（零外部依赖）。
 *
 * 将纯引擎能力暴露给终端开发与 CI/CD 门禁：
 *   koine discover | extract | generate | check | validate | sync
 *
 * 退出码：0 成功，1 校验/门禁/同步检查未通过，2 参数错误或运行异常。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { TARGETS, compare, discover, extract, generate, resolveContract, validateContract } from '../lib/engine.js'
import { IR_VERSION, severityOf } from '../lib/ir.js'
import { assertWritableTarget, writeContractFile, writeFiles, writeManifest } from '../lib/io.js'
import { renderDriftMarkdown } from '../lib/check.js'
import { syncWorkspace } from '../lib/sync.js'

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const HELP = `Koine v${VERSION} — one contract, many languages.

Usage:
  koine discover [--dir <dir> | --url <url>] [--keywords a,b] [--header "K: V"] [--json]
  koine extract  [--dir <dir> | --url <url>] [--framework auto|openapi|fastapi|flask|spring|postman]
                 [--out <file>] [--name <name>] [--header "K: V"]
  koine generate --contract <file|dir|url> --target <target> --out <dir>
                 [--service <name>] [--package <pkg>] [--module <mod>] [--base-url <url>] [--overwrite]
  koine check    <contractA> <contractB> [--fail-on none|breaking|additive] [--out <dir>] [--json]
  koine validate <contract>
  koine sync     [--config koine.config.json] [--service <name>] [--check] [--force] [--json]

Targets:
  ${TARGETS.map(entry => entry.id).join(', ')}

Exit codes:
  0  ok
  1  validation / gate / sync --check failed
  2  usage or runtime error`

/** 极简参数解析器：支持 `--flag value`、`--flag=value`、布尔开关与位置参数。 */
function parseArgs(argv) {
  const positionals = []
  const flags = {}
  const multi = {}
  const boolFlags = new Set(['help', 'h', 'version', 'v', 'json', 'overwrite', 'check', 'force'])

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq >= 0) {
        const key = token.slice(2, eq)
        const val = token.slice(eq + 1)
        flags[key] = val
        ;(multi[key] ??= []).push(val)
      } else {
        const key = token.slice(2)
        if (boolFlags.has(key)) {
          flags[key] = true
        } else {
          const next = argv[i + 1]
          if (next === undefined || next.startsWith('--')) {
            throw new Error(`option --${key} requires a value`)
          }
          flags[key] = next
          ;(multi[key] ??= []).push(next)
          i++
        }
      }
      continue
    }
    if (token === '-h' || token === '-v') {
      flags[token.slice(1)] = true
      continue
    }
    positionals.push(token)
  }
  return { positionals, flags, multi }
}

/** 将多个 `--header "Key: Value"` 解析为对象。 */
function parseHeaders(values) {
  if (!Array.isArray(values) || values.length === 0) return undefined
  const headers = {}
  for (const item of values) {
    const idx = item.indexOf(':')
    if (idx <= 0) throw new Error(`invalid --header "${item}", expected "Name: Value"`)
    headers[item.slice(0, idx).trim()] = item.slice(idx + 1).trim()
  }
  return headers
}

async function run() {
  const { positionals, flags, multi } = parseArgs(process.argv.slice(2))
  if (flags.version || flags.v) {
    console.log(VERSION)
    return 0
  }
  const command = positionals[0]
  if (command === undefined || flags.help || flags.h || command === 'help') {
    console.log(HELP)
    return 0
  }

  switch (command) {
    case 'discover': {
      const url = flags.url
      const projectDir = flags.dir ?? positionals[1]
      const headers = parseHeaders(multi.header)
      const keywords = typeof flags.keywords === 'string'
        ? flags.keywords.split(',').map(s => s.trim()).filter(Boolean)
        : []
      const candidates = await discover(url !== undefined
        ? { url, headers }
        : { projectDir: resolve(projectDir ?? '.'), keywords })
      if (flags.json) {
        console.log(JSON.stringify(candidates, null, 2))
        return 0
      }
      if (candidates.length === 0) {
        console.log('No API document found.')
        return 0
      }
      for (const entry of candidates) {
        console.log(`${entry.trust}\t${entry.path}\t${entry.title}\t${entry.routes} routes\t${entry.match || '-'}`)
      }
      return 0
    }

    case 'extract': {
      const url = flags.url
      const projectDir = flags.dir ?? positionals[1]
      const headers = parseHeaders(multi.header)
      const { contract, framework } = await extract(url !== undefined
        ? { url, name: flags.name, headers }
        : { projectDir: resolve(projectDir ?? '.'), framework: flags.framework ?? 'auto', name: flags.name })
      let outFile = flags.out
      if (outFile === undefined) {
        if (url !== undefined) throw new Error('--out is required when extracting from --url')
        const resolvedDir = resolve(projectDir ?? '.')
        const defaultDir = existsSync(resolvedDir) && statSync(resolvedDir).isDirectory()
          ? resolvedDir
          : resolvedDir.replace(/[\\/][^\\/]+$/, '')
        outFile = join(defaultDir, 'bridge-contract.json')
      } else {
        outFile = resolve(outFile)
      }
      writeContractFile(outFile, contract)
      console.log(`${framework} contract: ${contract.operations.length} route(s), ${contract.models.length} model(s) -> ${outFile}`)
      return 0
    }

    case 'generate': {
      const contractArg = flags.contract ?? positionals[1]
      const target = flags.target
      const outDirArg = flags.out
      if (!contractArg || !target || !outDirArg) {
        throw new Error('generate requires --contract, --target, and --out')
      }
      const isUrl = /^https?:\/\//i.test(contractArg)
      const resolvedInput = isUrl ? contractArg : resolve(contractArg)
      const isLocalFile = !isUrl && existsSync(resolvedInput) && statSync(resolvedInput).isFile()
      const contractText = isLocalFile ? readFileSync(resolvedInput, 'utf8') : undefined
      const { contract } = await resolveContract(resolvedInput, { label: 'contract' })
      if (contract.version !== IR_VERSION) {
        throw new Error(`contract IR version ${contract.version} does not match CLI IR version ${IR_VERSION}`)
      }
      const outDir = resolve(outDirArg)
      assertWritableTarget(outDir, flags.overwrite === true)
      const generated = generate(contract, target, {
        serviceName: flags.service ?? contract.name,
        packageName: flags.package,
        moduleName: flags.module,
        baseUrl: flags['base-url'] ?? contract.baseUrl,
      })
      const files = writeFiles(outDir, generated.files)
      writeManifest(outDir, { contract, contractText, target })
      console.log(`${target}: ${files.length} file(s) in ${outDir}`)
      if (generated.notes?.length) console.log(`notes: ${generated.notes.join('; ')}`)
      return 0
    }

    case 'check': {
      const rawA = positionals[1] ?? flags.a
      const rawB = positionals[2] ?? flags.b
      if (!rawA || !rawB) throw new Error('check requires <contractA> <contractB>')
      const failOn = flags['fail-on'] ?? 'none'
      if (!['none', 'breaking', 'additive'].includes(failOn)) {
        throw new Error('--fail-on must be none, breaking, or additive')
      }
      const left = await resolveContract(/^https?:\/\//i.test(rawA) ? rawA : resolve(rawA), { label: 'contractA' })
      const right = await resolveContract(/^https?:\/\//i.test(rawB) ? rawB : resolve(rawB), { label: 'contractB' })
      const comparison = compare(left.contract, right.contract, { failOn })
      const { result, counts, removed, tripped } = comparison

      if (flags.out !== undefined) {
        const outDir = resolve(flags.out)
        writeFiles(outDir, [
          { path: 'bridge-drift.md', content: renderDriftMarkdown(result, left.contract, right.contract) },
          { path: 'bridge-drift.json', content: `${JSON.stringify({ status: result.status, summary: result.summary, counts, removed, ...result }, null, 2)}\n` },
        ])
      }

      if (flags.json) {
        console.log(JSON.stringify({ status: result.status, failOn, tripped, counts, removed, summary: result.summary }, null, 2))
        return tripped ? 1 : 0
      }

      console.log(`${result.status}: ${result.onlyInA.length} only in A, ${result.onlyInB.length} only in B, ${result.changed.length} changed`)
      console.log(`breaking=${counts.breaking} additive=${counts.additive} cosmetic=${counts.cosmetic} removedRoutes=${removed.routes} removedModels=${removed.models}`)
      for (const entry of result.onlyInA.slice(0, 10)) console.log(`- only in A: ${entry.key}`)
      for (const entry of result.onlyInB.slice(0, 10)) console.log(`- only in B: ${entry.key}`)
      for (const entry of result.changed.slice(0, 10)) {
        const tagged = entry.details.slice(0, 3).map(detail => `[${severityOf(detail)}] ${detail}`)
        console.log(`- changed ${entry.key}: ${tagged.join('; ')}`)
      }
      if (tripped) {
        console.error(`GATE FAILED (failOn=${failOn})`)
        return 1
      }
      return 0
    }

    case 'validate': {
      const raw = positionals[1] ?? flags.contract
      if (!raw) throw new Error('validate requires <contract>')
      const isUrl = /^https?:\/\//i.test(raw)
      const resolved = isUrl ? raw : resolve(raw)
      const isFile = !isUrl && existsSync(resolved) && statSync(resolved).isFile()
      const contract = isFile
        ? JSON.parse(readFileSync(resolved, 'utf8'))
        : (await resolveContract(resolved, { label: 'contract' })).contract
      const { ok, errors } = validateContract(contract)
      if (ok) {
        console.log(`contract ok: ${contract.operations.length} route(s), ${contract.models.length} model(s)`)
        return 0
      }
      console.error(`contract invalid (${errors.length} problem(s)):`)
      for (const err of errors) console.error(`- ${err}`)
      return 1
    }

    case 'sync': {
      const configPath = resolve(flags.config ?? 'koine.config.json')
      const report = await syncWorkspace(configPath, {
        check: flags.check === true,
        force: flags.force === true,
        service: flags.service,
      })
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2))
        return report.ok ? 0 : 1
      }
      for (const item of report.items) {
        const suffix = item.status === 'generated' ? ` (${item.files} file(s))` : ''
        console.log(`${item.status.padEnd(10)} ${item.service} -> ${item.target} (${item.outDir})${suffix}`)
      }
      if (!report.ok) {
        console.error('SYNC CHECK FAILED: generated outputs are stale; run `koine sync` to update.')
        return 1
      }
      return 0
    }

    default:
      throw new Error(`unknown command "${command}". Run "koine --help" for usage.`)
  }
}

run().then(
  code => process.exit(code),
  error => {
    console.error(`koine error: ${error.message}`)
    process.exit(2)
  },
)
