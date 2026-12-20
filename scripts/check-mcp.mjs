#!/usr/bin/env node
/**
 * Smoke-test the MCP server over stdio.
 *
 * Covers MCP 2025 handshake, tool annotations, structuredContent, prompts,
 * resource templates, list_changed notifications, logging/setLevel, write-path
 * sandboxing, SSRF (IPv4/IPv6), JSON-RPC -32700 parse errors, and bridge_sync.
 *
 *   node scripts/check-mcp.mjs
 *
 * Exit codes: 0 pass, 1 a check failed, 2 the harness could not run.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const root = fileURLToPath(new URL('..', import.meta.url))
const server = join(root, 'mcp', 'server.mjs')

const work = mkdtempSync(join(tmpdir(), 'bridge-mcp-'))
mkdirSync(join(work, 'demo'), { recursive: true })
writeFileSync(join(work, 'demo', 'openapi.json'), JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'mcp demo' },
  paths: { '/health': { get: { responses: { 200: { description: 'ok' } } } } },
}), 'utf8')

// A contract for the resources assertions, in the root the server is told to scan.
writeFileSync(join(work, 'orders.bridge.json'), JSON.stringify({
  version: 1, kind: 'openapi', name: 'orders', baseUrl: '', operations: [], models: [], warnings: [],
}), 'utf8')

const child = spawn(process.execPath, [server], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, BRIDGE_MCP_ROOT: work, BRIDGE_MCP_SANDBOX: '1' },
})
// Diagnostics must land on stderr; anything on stdout that is not JSON-RPC breaks a session.
let stderrText = ''
child.stderr.on('data', chunk => { stderrText += chunk })
const lines = createInterface({ input: child.stdout })
const pending = new Map()
const notifications = []
const nullIdQueue = []

lines.on('line', line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method !== undefined && message.id === undefined) {
    notifications.push(message)
    return
  }
  if (message.id === null && nullIdQueue.length > 0) {
    nullIdQueue.shift()(message)
    return
  }
  const resolve = pending.get(message.id)
  if (resolve) {
    pending.delete(message.id)
    resolve(message)
  }
})

const send = message => new Promise(resolve => {
  pending.set(message.id, resolve)
  child.stdin.write(`${JSON.stringify(message)}\n`)
})

const sendRaw = raw => new Promise(resolve => {
  nullIdQueue.push(resolve)
  child.stdin.write(`${raw}\n`)
})

let failed = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name} - ${detail}`)
  }
}

try {
  const init = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '0' } } })
  check('handshake names the server', init.result?.serverInfo?.name === 'koine', JSON.stringify(init))
  check('handshake negotiates the version the client asked for', init.result?.protocolVersion === '2025-06-18', JSON.stringify(init.result))
  check('handshake advertises prompts, logging, and listChanged',
    init.result?.capabilities?.prompts !== undefined
    && init.result?.capabilities?.logging !== undefined
    && init.result?.capabilities?.resources?.listChanged === true,
    JSON.stringify(init.result?.capabilities))

  const list = await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const tools = list.result?.tools ?? []
  const names = tools.map(tool => tool.name).sort().join(',')
  check('six tools are exposed', names === 'bridge_check,bridge_discover,bridge_extract,bridge_generate,bridge_sync,bridge_validate', names)
  const discoverTool = tools.find(t => t.name === 'bridge_discover')
  const generateTool = tools.find(t => t.name === 'bridge_generate')
  check('tool annotations mark readOnly vs write tools',
    discoverTool?.annotations?.readOnlyHint === true && generateTool?.annotations?.readOnlyHint === false,
    JSON.stringify({ discover: discoverTool?.annotations, generate: generateTool?.annotations }))

  const logRes = await send({ jsonrpc: '2.0', id: 20, method: 'logging/setLevel', params: { level: 'warning' } })
  check('logging/setLevel succeeds', logRes.error === undefined, JSON.stringify(logRes))

  const promptsList = await send({ jsonrpc: '2.0', id: 21, method: 'prompts/list' })
  const promptNames = (promptsList.result?.prompts ?? []).map(p => p.name).sort().join(',')
  check('built-in prompts are listed', promptNames === 'api-drift-review,bootstrap-bridge,compose-contract', promptNames)

  const promptMsg = await send({ jsonrpc: '2.0', id: 22, method: 'prompts/get', params: { name: 'compose-contract', arguments: { serviceName: 'billing', sourceDir: './billing' } } })
  check('prompts/get renders workflow instructions',
    (promptMsg.result?.messages?.[0]?.content?.text ?? '').includes('bridge://schema/contract'),
    JSON.stringify(promptMsg))

  const templates = await send({ jsonrpc: '2.0', id: 23, method: 'resources/templates/list' })
  check('resource templates expose bridge://contracts/{path}',
    (templates.result?.resourceTemplates ?? []).some(t => t.uriTemplate === 'bridge://contracts/{path}'),
    JSON.stringify(templates.result))

  const validated = await send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'bridge_validate', arguments: { contract: join(work, 'orders.bridge.json') } } })
  check('validate accepts a good contract with structuredContent',
    (validated.result?.content?.[0]?.text ?? '').includes('contract ok') && validated.result?.structuredContent?.ok === true,
    JSON.stringify(validated.result ?? validated.error))

  const discover = await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bridge_discover', arguments: { projectDir: join(work, 'demo') } } })
  const text = discover.result?.content?.[0]?.text ?? ''
  check('discover returns the document and structuredContent',
    text.includes('openapi.json') && text.includes('1 routes') && Array.isArray(discover.result?.structuredContent?.candidates),
    JSON.stringify(discover.result))

  const extract = await send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bridge_extract', arguments: { projectDir: join(work, 'demo') } } })
  check('extract writes a contract inside projectDir and notifies list_changed',
    (extract.result?.content?.[0]?.text ?? '').includes('1 route')
    && existsSync(join(work, 'demo', 'bridge-contract.json'))
    && notifications.some(n => n.method === 'notifications/resources/list_changed'),
    JSON.stringify({ extract: extract.result ?? extract.error, notifications }))

  // Write-path sandbox: writing outside BRIDGE_MCP_ROOT when BRIDGE_MCP_SANDBOX=1 must be refused.
  const escapeWrite = await send({ jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'bridge_generate', arguments: { contract: join(work, 'demo', 'bridge-contract.json'), target: 'typescript-client', outDir: join(work, '..', 'outside-sandbox') } } })
  check('sandbox refuses writes outside active workspace root',
    escapeWrite.error?.code === -32602 && /escapes allowed write directories/.test(escapeWrite.error?.message ?? ''),
    JSON.stringify(escapeWrite))

  // bridge_generate: non-empty unrelated directory is refused unless overwrite: true, and manifest is written.
  const dirtyDir = join(work, 'dirty-out')
  mkdirSync(dirtyDir, { recursive: true })
  writeFileSync(join(dirtyDir, 'user-file.txt'), 'keep me', 'utf8')
  const refusedGen = await send({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'bridge_generate', arguments: { contract: join(work, 'demo', 'bridge-contract.json'), target: 'typescript-client', outDir: dirtyDir } } })
  check('generate refuses non-empty unrelated directory', typeof refusedGen.error?.message === 'string' && /not empty/.test(refusedGen.error.message), JSON.stringify(refusedGen))

  const okGen = await send({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'bridge_generate', arguments: { contract: join(work, 'demo', 'bridge-contract.json'), target: 'typescript-client', outDir: dirtyDir, overwrite: true } } })
  const genText = okGen.result?.content?.[0]?.text ?? ''
  check('generate reports file count, manifest, and structuredContent',
    /typescript-client: \d+ file\(s\)/.test(genText)
    && existsSync(join(dirtyDir, '.bridge-manifest.json'))
    && Array.isArray(okGen.result?.structuredContent?.files),
    JSON.stringify(okGen.result ?? okGen.error))

  // bridge_check: tripping failOn returns MCP isError: true with drift details.
  const checkTripped = await send({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'bridge_check', arguments: { contractA: join(work, 'demo', 'bridge-contract.json'), contractB: join(work, 'orders.bridge.json'), failOn: 'breaking' } } })
  const checkText = checkTripped.result?.content?.[0]?.text ?? ''
  check('check gate failure sets isError and lists details',
    checkTripped.result?.isError === true
    && checkText.includes('only in A: GET /health')
    && checkText.includes('GATE FAILED')
    && checkTripped.result?.structuredContent?.tripped === true,
    JSON.stringify(checkTripped))

  // bridge_sync: generates then skips unchanged outputs.
  const cfgPath = join(work, 'koine.config.json')
  writeFileSync(cfgPath, JSON.stringify({
    services: [{
      name: 'demo',
      source: './demo',
      contract: './demo/synced.bridge.json',
      targets: [{ target: 'go-client', outDir: './sync-go', serviceName: 'demo' }],
    }],
  }, null, 2), 'utf8')
  const sync1 = await send({ jsonrpc: '2.0', id: 25, method: 'tools/call', params: { name: 'bridge_sync', arguments: { config: cfgPath } } })
  const sync2 = await send({ jsonrpc: '2.0', id: 26, method: 'tools/call', params: { name: 'bridge_sync', arguments: { config: cfgPath } } })
  check('bridge_sync generates then skips up-to-date targets',
    sync1.result?.structuredContent?.items?.[0]?.status === 'generated'
    && sync2.result?.structuredContent?.items?.[0]?.status === 'up-to-date',
    JSON.stringify({ sync1: sync1.result, sync2: sync2.result }))

  const unknown = await send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } })
  check('unknown tool is a caller error (-32602)', unknown.error?.code === -32602, JSON.stringify(unknown))

  const metadata = await send({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'bridge_extract', arguments: { url: 'http://169.254.169.254/latest/meta-data' } } })
  check('an IPv4 link-local url is refused', metadata.error?.code === -32602 && /link-local/.test(metadata.error?.message ?? ''), JSON.stringify(metadata))

  const ipv6Meta = await send({ jsonrpc: '2.0', id: 27, method: 'tools/call', params: { name: 'bridge_extract', arguments: { url: 'http://[fe80::1]/openapi.json' } } })
  check('an IPv6 link-local url is refused', ipv6Meta.error?.code === -32602 && /link-local/.test(ipv6Meta.error?.message ?? ''), JSON.stringify(ipv6Meta))

  const badJson = await sendRaw('{not valid json')
  check('malformed JSON returns -32700 parse error', badJson.error?.code === -32700, JSON.stringify(badJson))

  const resources = await send({ jsonrpc: '2.0', id: 6, method: 'resources/list' })
  const listed = resources.result?.resources ?? []
  check('resources list the contract', listed.some(entry => entry.uri === 'bridge://contracts/orders.bridge.json'), JSON.stringify(listed))

  const read = await send({ jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'bridge://contracts/orders.bridge.json' } })
  const content = read.result?.contents?.[0]?.text ?? ''
  check('resource read returns the contract', content.includes('"name":"orders"'), content.slice(0, 120) || JSON.stringify(read))

  const schemaListed = listed.some(entry => entry.uri === 'bridge://schema/contract')
  check('the schema resource is listed', schemaListed, listed.map(entry => entry.uri).join(','))
  const schema = await send({ jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'bridge://schema/contract' } })
  const schemaText = schema.result?.contents?.[0]?.text ?? ''
  check('the schema resource explains the type kinds', schemaText.includes('"kind": "union"') && schemaText.includes('Rules:'), schemaText.slice(0, 120) || JSON.stringify(schema))

  // A contract URI must not be able to read outside the root.
  writeFileSync(join(work, '..', 'escape-probe.json'), '{"secret":true}', 'utf8')
  const escape = await send({ jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'bridge://contracts/../escape-probe.json' } })
  check('a traversal uri is refused', typeof escape.error?.message === 'string', JSON.stringify(escape.result ?? escape.error))

  // A file over the limit is refused instead of being loaded into memory.
  writeFileSync(join(work, 'huge.bridge.json'), 'x'.repeat(9 * 1024 * 1024), 'utf8')
  const huge = await send({ jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: 'bridge://contracts/huge.bridge.json' } })
  check('an oversized contract is refused', (huge.error?.message ?? '').includes('too large'), JSON.stringify(huge.result ?? huge.error))

  // Diagnostics: written to stderr, naming what ran.
  check('diagnostics go to stderr', /initialize: agreed=/.test(stderrText) && /tools\/call bridge_discover ok/.test(stderrText), stderrText.slice(0, 200) || '(stderr empty)')

  console.log('')
  console.log(failed === 0 ? 'MCP OK' : `MCP FAILED (${failed})`)
  child.kill()
  process.exit(failed === 0 ? 0 : 1)
} catch (error) {
  console.error(`harness error: ${error.message}`)
  child.kill()
  process.exit(2)
}
