#!/usr/bin/env node
/**
 * Koine MCP server over stdio (zero external dependencies).
 *
 * Implements MCP 2025-06-18 / 2025-03-26 / 2024-11-05 over newline-delimited JSON-RPC:
 * - Tools (with annotations & structuredContent): bridge_discover, bridge_extract,
 *   bridge_generate, bridge_check, bridge_validate, bridge_sync
 * - Resources & Resource Templates: bridge://schema/contract and bridge://contracts/{path}
 *   plus notifications/resources/list_changed when contracts are written
 * - Prompts: compose-contract, api-drift-review, bootstrap-bridge
 * - Client Roots discovery (roots/list) & structured logging (logging/setLevel)
 * - Defense in depth: SSRF guard (IPv4/IPv6 link-local + host allowlist) and write-path guard
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve as resolvePath, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertWritableTarget, writeContractFile, writeFiles, writeManifest } from '../lib/io.js'
import { TARGETS, compare, discover, extract, generate, resolveContract, validateContract } from '../lib/engine.js'
import { IR_VERSION, severityOf } from '../lib/ir.js'
import { syncWorkspace } from '../lib/sync.js'

const PROTOCOL_VERSION = '2024-11-05'
/** Versions this server speaks; the client's choice wins when it is one of these. */
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
/** A contract is a description, not a database dump; refuse anything larger. */
const MAX_READ_BYTES = 8 * 1024 * 1024
/** A tool call that has not finished by then is reported as a failure, not left hanging. */
const TOOL_TIMEOUT_MS = Number(process.env.BRIDGE_MCP_TOOL_TIMEOUT_MS ?? 120_000)
/** Optional comma-separated host list; when set, only those hosts may be fetched. */
const ALLOWED_HOSTS = (process.env.BRIDGE_MCP_ALLOWED_HOSTS ?? '')
  .split(',')
  .map(entry => entry.trim().toLowerCase())
  .filter(entry => entry.length > 0)
/** Optional comma-separated write-allowed directories; when set, writes outside them are refused. */
const ALLOWED_DIRS = (process.env.BRIDGE_MCP_ALLOWED_DIRS ?? '')
  .split(process.platform === 'win32' ? ';' : ':')
  .map(entry => entry.trim())
  .filter(entry => entry.length > 0)
  .map(entry => resolvePath(entry))
/** When set to "1", all writes are restricted to the active workspace roots. */
const STRICT_SANDBOX = process.env.BRIDGE_MCP_SANDBOX === '1'

const SERVER = {
  name: 'koine',
  version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
}

/** Active workspace root(s); updated automatically when the client supports MCP roots. */
const EXPLICIT_ROOT = process.env.BRIDGE_MCP_ROOT
let activeRoots = [resolvePath(EXPLICIT_ROOT ?? process.cwd())]
let clientSupportsRoots = false
let nextServerRequestId = 1
const pendingServerRequests = new Map()
const activeToolCalls = new Map()

/** Logging levels ordered by severity (RFC 5424 subset used by MCP). */
const LOG_LEVELS = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency']
const LOG_QUIET = process.env.BRIDGE_MCP_LOG === 'quiet'
let mcpLogLevel = 'info'

/** Emit one JSON-RPC message on stdout. */
function sendMessage(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

/** Emit an MCP notification. */
function sendNotification(method, params) {
  sendMessage({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
}

/** Send a server-initiated JSON-RPC request (e.g. roots/list) and await the client response. */
function sendServerRequest(method, params, timeoutMs = 3000) {
  const id = `koine-${nextServerRequestId++}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingServerRequests.delete(id)
      reject(new Error(`client request ${method} timed out`))
    }, timeoutMs)
    pendingServerRequests.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value) },
      reject: err => { clearTimeout(timer); reject(err) },
    })
    sendMessage({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
  })
}

/** Diagnostics go to stderr and, when enabled, as MCP notifications/message. */
function log(message, level = 'info') {
  if (!LOG_QUIET) {
    process.stderr.write(`[koine-mcp] ${new Date().toISOString()} [${level}] ${message}\n`)
  }
  if (LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(mcpLogLevel)) {
    // Only send structured log notifications if client explicitly configured logging via logging/setLevel.
    if (loggingSubscribed) {
      sendNotification('notifications/message', { level, logger: 'koine', data: message })
    }
  }
}
let loggingSubscribed = false

/** An error the client should read as a caller mistake rather than a server failure. */
function invalidParams(message) {
  return Object.assign(new Error(message), { rpcCode: -32602 })
}

/** Check whether `target` sits inside `baseDir`. */
function isWithinDir(baseDir, target) {
  const normBase = resolvePath(baseDir)
  const normTarget = resolvePath(target)
  if (process.platform === 'win32') {
    const b = normBase.toLowerCase()
    const t = normTarget.toLowerCase()
    return t === b || t.startsWith(b + sep)
  }
  return normTarget === normBase || normTarget.startsWith(normBase + sep)
}

/**
 * Refuse writing to sensitive system directories or outside configured write allowlists.
 */
function guardWritePath(rawPath, label = 'output path') {
  const target = resolvePath(String(rawPath ?? ''))
  const forbidden = process.platform === 'win32'
    ? ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)']
    : ['/etc', '/usr', '/bin', '/sbin', '/System']
  for (const dir of forbidden) {
    if (isWithinDir(dir, target)) {
      throw invalidParams(`${label} points inside protected system directory: ${target}`)
    }
  }
  const allowlist = ALLOWED_DIRS.length > 0
    ? ALLOWED_DIRS
    : STRICT_SANDBOX ? activeRoots : []
  if (allowlist.length > 0 && !allowlist.some(dir => isWithinDir(dir, target))) {
    throw invalidParams(`${label} escapes allowed write directories: ${target}`)
  }
  return target
}

/**
 * Refuse a URL the client must not make this process fetch.
 * Blocks IPv4/IPv6 link-local addresses, unspecified addresses, and hosts outside BRIDGE_MCP_ALLOWED_HOSTS.
 */
function guardUrl(raw) {
  const text = String(raw ?? '')
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw invalidParams(`not a valid url: ${text}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidParams(`only http(s) urls are fetched, got ${parsed.protocol}`)
  }
  const host = parsed.hostname.toLowerCase()
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (
    /^169\.254\./.test(bareHost)
    || bareHost === '::ffff:169.254.169.254'
    || /^fe[89ab][0-9a-f]:/i.test(bareHost)
    || bareHost === '0.0.0.0'
    || bareHost === '::'
  ) {
    throw invalidParams(`link-local or unspecified address refused: ${host}`)
  }
  if (ALLOWED_HOSTS.length > 0) {
    const composite = parsed.port ? `${host}:${parsed.port}` : host
    if (!ALLOWED_HOSTS.includes(host) && !ALLOWED_HOSTS.includes(composite)) {
      throw invalidParams(`host not allowed: ${host}. Set BRIDGE_MCP_ALLOWED_HOSTS to permit it.`)
    }
  }
  return text
}

/** Refresh active workspace roots from the MCP client when supported. */
async function refreshClientRoots() {
  if (!clientSupportsRoots || EXPLICIT_ROOT !== undefined) return
  try {
    const response = await sendServerRequest('roots/list')
    const dirs = (response?.roots ?? [])
      .map(entry => String(entry?.uri ?? ''))
      .filter(uri => uri.startsWith('file://'))
      .map(uri => {
        try { return resolvePath(fileURLToPath(uri)) } catch { return undefined }
      })
      .filter(dir => dir !== undefined && existsSync(dir))
    if (dirs.length > 0) {
      activeRoots = dirs
      log(`roots updated from client: ${activeRoots.join(', ')}`)
    }
  } catch (error) {
    log(`roots/list skipped: ${error.message}`, 'debug')
  }
}

const CONTRACT_NAME = /^(bridge-contract|[A-Za-z0-9._-]+\.bridge)\.json$/i
const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'data', 'dist', 'build', 'vendor', 'runtime', '__pycache__'])

/** Contract files under the active roots, bounded in depth and count. */
function listContractFiles(dir = activeRoots[0], depth = 0, out = []) {
  if (depth > 4 || out.length > 200) return out
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) listContractFiles(full, depth + 1, out)
      continue
    }
    if (entry.isFile() && CONTRACT_NAME.test(entry.name)) out.push(full)
  }
  return out
}

/** `bridge://contracts/<path relative to the primary root>` */
function contractUri(file) {
  return `bridge://contracts/${relative(activeRoots[0], file).replace(/\\/g, '/')}`
}

const SCHEMA_URI = 'bridge://schema/contract'
const CONTRACT_TEMPLATE = `{
  "version": 1,
  "kind": "openapi",
  "name": "service-name",
  "baseUrl": "http://127.0.0.1:8080",
  "operations": [
    {
      "id": "readOrder",
      "method": "GET",
      "path": "/orders/{id}",
      "summary": "Fetch one order.",
      "params": [
        { "in": "path", "name": "id", "type": { "kind": "scalar", "name": "string" }, "required": true }
      ],
      "responses": [{ "status": 200, "type": { "kind": "ref", "name": "Order" } }],
      "errors": [{ "status": 404, "type": { "kind": "scalar", "name": "json" } }]
    }
  ],
  "models": [
    { "name": "Order", "fields": [
      { "name": "id", "type": { "kind": "scalar", "name": "string" }, "required": true }
    ] }
  ],
  "security": [
    { "name": "bearerAuth", "type": "http", "scheme": "bearer", "param": "Authorization" },
    { "name": "apiKey", "type": "apiKey", "in": "header", "param": "X-Api-Key" }
  ],
  "securityDefault": ["bearerAuth"],
  "warnings": []
}

Rules:
1. version must be 1. Every operation needs id, method, path (starting with /), params, responses.
2. A type is one of:
   { "kind": "scalar", "name": "string|int|double|decimal|boolean|datetime|date|time|uuid|bytes|json|any|void" }
   { "kind": "list", "of": <type> }
   { "kind": "map", "of": <type> }
   { "kind": "ref", "name": "Model" }
   { "kind": "enum", "name": "State", "values": ["active", "closed"] }
   { "kind": "union", "discriminator": "kind", "variants": [{ "name": "Card", "tag": "card" }] }
3. Every ref, enum variant and union variant must name an entry in models.
4. Put anything you could not confirm into warnings[] instead of guessing a type.
5. Do not invent routes. A route that does not exist produces a client that always fails.
6. Errors are separate from responses: success statuses in responses, declared failures in errors.
7. Authentication: declare named schemes in security[] (type http with scheme bearer|basic, or
   type apiKey with in header|query and param), set securityDefault for the contract-wide
   requirement, and give an operation its own security list to override it. Use [] to mark a route
   as unauthenticated. A scheme type outside those is rejected, because a generated client cannot
   apply it.`

/** Resolve a tool argument into a contract value. */
async function resolve(text, label) {
  const candidate = /^https?:\/\//i.test(text) ? guardUrl(text) : text
  const { contract } = await resolveContract(candidate, { label })
  return contract
}

/** Tool definitions with MCP 2025 annotations. */
const TOOLS = [
  {
    name: 'bridge_discover',
    description: 'Find candidate API documents (OpenAPI/Swagger JSON & YAML, Markdown pointers) in a project or on a running service, ranked with evidence.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string', description: 'Directory to scan.' },
        url: { type: 'string', description: 'Running service to probe.' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'Ranking terms for a local scan.' },
        headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Request headers for a protected service.' },
      },
    },
  },
  {
    name: 'bridge_extract',
    description: 'Read a contract from a project directory (OpenAPI JSON/YAML, FastAPI, Flask, Spring, Postman) or a running service, and write bridge-contract.json.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: { type: 'string' },
        url: { type: 'string' },
        framework: { type: 'string', description: 'auto, openapi, fastapi, flask, spring or postman.' },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        outFile: { type: 'string', description: 'Where to write the contract. Defaults inside the project directory.' },
        name: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_generate',
    description: `Generate a typed client, server skeleton, or contract test suite from a contract. Targets: ${TARGETS.map(entry => entry.id).join(', ')}.`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        contract: { type: 'string', description: 'Contract file, project directory or service URL.' },
        target: { type: 'string', enum: TARGETS.map(entry => entry.id) },
        outDir: { type: 'string' },
        serviceName: { type: 'string' },
        packageName: { type: 'string' },
        moduleName: { type: 'string' },
        baseUrl: { type: 'string' },
        overwrite: { type: 'boolean', description: 'Write even into a non-empty directory this plugin did not generate.' },
      },
      required: ['contract', 'target', 'outDir'],
    },
  },
  {
    name: 'bridge_check',
    description: 'Compare two contracts and grade every difference (breaking / additive / cosmetic). failOn turns it into a gate: A is the baseline, B the candidate.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        contractA: { type: 'string' },
        contractB: { type: 'string' },
        failOn: { type: 'string', enum: ['none', 'breaking', 'additive'] },
      },
      required: ['contractA', 'contractB'],
    },
  },
  {
    name: 'bridge_validate',
    description: 'Check a contract structurally without generating anything, returning one-line errors that name each problem.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        contract: { type: 'string', description: 'Contract file, project directory or service URL to validate.' },
      },
      required: ['contract'],
    },
  },
  {
    name: 'bridge_sync',
    description: 'Sync multiple services and targets declaratively from koine.config.json, skipping unchanged outputs via .bridge-manifest.json hashes.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        config: { type: 'string', description: 'Path to koine.config.json. Defaults to <root>/koine.config.json.' },
        service: { type: 'string', description: 'Optional service name filter.' },
        check: { type: 'boolean', description: 'Check whether generated outputs are stale without writing files.' },
        force: { type: 'boolean', description: 'Regenerate even when manifest hashes match.' },
      },
    },
  },
]

/** Built-in MCP workflow prompts. */
const PROMPTS = [
  {
    name: 'compose-contract',
    description: 'Guide the model to author and validate a Koine contract for a framework without a static extractor.',
    arguments: [
      { name: 'serviceName', description: 'Name of the service.', required: true },
      { name: 'sourceDir', description: 'Directory holding the service source code.', required: true },
    ],
  },
  {
    name: 'api-drift-review',
    description: 'Compare a baseline contract against a candidate (branch, file, or live URL) and summarize breaking changes.',
    arguments: [
      { name: 'baseline', description: 'Baseline contract path, directory, or URL.', required: true },
      { name: 'candidate', description: 'Candidate contract path, directory, or URL.', required: true },
    ],
  },
  {
    name: 'bootstrap-bridge',
    description: 'Discover API docs, extract a contract, generate a typed client/server, and verify it compiles.',
    arguments: [
      { name: 'source', description: 'Service directory or live URL.', required: true },
      { name: 'target', description: `Generation target (${TARGETS.map(t => t.id).join(', ')}).`, required: true },
      { name: 'outDir', description: 'Destination directory for generated code.', required: true },
    ],
  },
]

/** Render a prompt template into MCP messages. */
function getPromptMessages(name, args = {}) {
  switch (name) {
    case 'compose-contract':
      return {
        description: `Author and validate a Koine contract for ${args.serviceName ?? 'the service'}`,
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Compose a Koine contract for service "${args.serviceName ?? 'service'}" under "${args.sourceDir ?? '.'}".`,
              'Follow this loop strictly:',
              '1. Run `bridge_discover` first. If a machine-readable OpenAPI JSON/YAML document exists, use `bridge_extract` instead of hand-writing.',
              '2. Otherwise read the MCP resource `bridge://schema/contract` for the exact IR v1 schema and rules.',
              '3. Inspect the source routes and models, write `<service>.bridge.json` (never invent routes; record uncertainty in `warnings[]`).',
              '4. Run `bridge_validate` on the file and fix every error until valid.',
              '5. Never hand-edit generated client/server code — edit the contract and re-run `bridge_generate`.',
            ].join('\n'),
          },
        }],
      }
    case 'api-drift-review':
      return {
        description: 'Review API contract drift and compatibility impact',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Run \`bridge_check\` with contractA="${args.baseline ?? ''}" and contractB="${args.candidate ?? ''}" (failOn="breaking").`,
              'Summarize every breaking, additive, and cosmetic change, highlight removed routes or models, and recommend migration steps for callers.',
            ].join('\n'),
          },
        }],
      }
    case 'bootstrap-bridge':
      return {
        description: 'Bootstrap a cross-language bridge end to end',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Bootstrap a Koine bridge from "${args.source ?? ''}" to target "${args.target ?? 'typescript-client'}" in "${args.outDir ?? './generated'}":`,
              '1. Run `bridge_discover` to locate the most trustworthy API document.',
              '2. Run `bridge_extract` to produce `bridge-contract.json` and review any `warnings`.',
              `3. Run \`bridge_generate\` with target="${args.target ?? 'typescript-client'}" and outDir="${args.outDir ?? './generated'}".`,
              '4. Report the generated files and the compiler check command the user should run to verify them.',
            ].join('\n'),
          },
        }],
      }
    default:
      throw invalidParams(`unknown prompt ${name}`)
  }
}

/** Run one tool and return `{ text, structuredContent, isError? }`. */
async function callTool(name, args) {
  switch (name) {
    case 'bridge_discover': {
      const candidates = await discover({
        projectDir: args.projectDir,
        url: args.url === undefined ? undefined : guardUrl(args.url),
        keywords: args.keywords,
        headers: args.headers,
      })
      const text = candidates.length === 0
        ? 'No API document found. If the service is running, pass url.'
        : candidates.map(entry => `${entry.trust}\t${entry.path}\t${entry.title}\t${entry.routes} routes\t${entry.match || '-'}`).join('\n')
      return { text, structuredContent: { candidates } }
    }
    case 'bridge_extract': {
      const { contract, framework } = await extract({
        projectDir: args.projectDir,
        url: args.url === undefined ? undefined : guardUrl(args.url),
        framework: args.framework,
        name: args.name,
        headers: args.headers,
      })
      let outFile = args.outFile
      if (outFile === undefined) {
        if (args.url !== undefined) throw invalidParams('outFile is required when extracting from a url')
        const defaultDir = existsSync(args.projectDir) && statSync(args.projectDir).isDirectory()
          ? args.projectDir
          : args.projectDir.replace(/[\\/][^\\/]+$/, '')
        outFile = join(defaultDir, 'bridge-contract.json')
      }
      const safeOut = guardWritePath(outFile, 'outFile')
      writeContractFile(safeOut, contract)
      sendNotification('notifications/resources/list_changed')
      return {
        text: `${framework} contract: ${contract.operations.length} route(s), ${contract.models.length} model(s) -> ${safeOut}`,
        structuredContent: {
          framework,
          contractPath: safeOut,
          service: contract.name,
          operations: contract.operations.length,
          models: contract.models.length,
          warnings: contract.warnings.length,
        },
      }
    }
    case 'bridge_generate': {
      const isLocalFile = !/^https?:\/\//i.test(String(args.contract ?? ''))
        && existsSync(args.contract)
        && statSync(args.contract).isFile()
      const contractText = isLocalFile ? readFileSync(args.contract, 'utf8') : undefined
      const contract = await resolve(args.contract, 'contract')
      if (contract.version !== IR_VERSION) {
        throw new Error(`contract IR version ${contract.version} does not match server IR version ${IR_VERSION}`)
      }
      const safeOutDir = guardWritePath(args.outDir, 'outDir')
      assertWritableTarget(safeOutDir, args.overwrite === true)
      const generated = generate(contract, args.target, {
        serviceName: args.serviceName,
        packageName: args.packageName,
        moduleName: args.moduleName,
        baseUrl: args.baseUrl,
      })
      const files = writeFiles(safeOutDir, generated.files)
      const manifestPath = writeManifest(safeOutDir, { contract, contractText, target: args.target })
      return {
        text: `${args.target}: ${files.length} file(s) in ${safeOutDir}${generated.notes?.length ? `\nnotes: ${generated.notes.join('; ')}` : ''}`,
        structuredContent: {
          target: args.target,
          outDir: safeOutDir,
          className: generated.className ?? '',
          files,
          manifestPath,
          notes: generated.notes ?? [],
        },
      }
    }
    case 'bridge_validate': {
      const raw = !/^https?:\/\//i.test(args.contract) && existsSync(args.contract) && statSync(args.contract).isFile()
      if (raw && statSync(args.contract).size > MAX_READ_BYTES) {
        throw new Error(`contract is too large: ${statSync(args.contract).size} bytes, limit ${MAX_READ_BYTES}`)
      }
      const contract = raw ? JSON.parse(readFileSync(args.contract, 'utf8')) : await resolve(args.contract, 'contract')
      const { ok, errors } = validateContract(contract)
      return {
        text: ok
          ? `contract ok: ${contract.operations.length} route(s), ${contract.models.length} model(s)`
          : `contract has ${errors.length} problem(s):\n${errors.map(error => `- ${error}`).join('\n')}`,
        structuredContent: {
          ok,
          operations: (contract.operations ?? []).length,
          models: (contract.models ?? []).length,
          errors,
        },
        ...(ok ? {} : { isError: true }),
      }
    }
    case 'bridge_check': {
      const left = await resolve(args.contractA, 'contractA')
      const right = await resolve(args.contractB, 'contractB')
      const { result, counts, removed, tripped } = compare(left, right, { failOn: args.failOn ?? 'none' })
      const details = []
      for (const entry of result.onlyInA.slice(0, 10)) details.push(`only in A: ${entry.key}`)
      for (const entry of result.onlyInB.slice(0, 10)) details.push(`only in B: ${entry.key}`)
      for (const entry of result.changed.slice(0, 10)) {
        const tagged = entry.details.slice(0, 3).map(detail => `[${severityOf(detail)}] ${detail}`)
        details.push(`changed ${entry.key}: ${tagged.join('; ')}`)
      }
      for (const name of result.models.onlyInA.slice(0, 5)) details.push(`model only in A: ${name}`)
      for (const name of result.models.onlyInB.slice(0, 5)) details.push(`model only in B: ${name}`)
      for (const entry of result.models.changed.slice(0, 5)) {
        details.push(`model ${entry.name}: ${entry.details.slice(0, 3).join('; ')}`)
      }
      const lines = [
        `${result.status}: ${result.onlyInA.length} only in A, ${result.onlyInB.length} only in B, ${result.changed.length} changed`,
        `breaking=${counts.breaking} additive=${counts.additive} cosmetic=${counts.cosmetic} removedRoutes=${removed.routes} removedModels=${removed.models}`,
        ...details.slice(0, 15).map(detail => `- ${detail}`),
      ]
      if (tripped) lines.push(`GATE FAILED (failOn=${args.failOn})`)
      return {
        text: lines.join('\n'),
        structuredContent: { status: result.status, failOn: args.failOn ?? 'none', tripped, counts, removed, details: details.slice(0, 15) },
        ...(tripped ? { isError: true } : {}),
      }
    }
    case 'bridge_sync': {
      const configPath = resolvePath(args.config ?? join(activeRoots[0], 'koine.config.json'))
      const report = await syncWorkspace(configPath, {
        check: args.check === true,
        force: args.force === true,
        service: args.service,
      })
      const lines = report.items.map(item =>
        `${item.status.padEnd(10)} ${item.service} -> ${item.target} (${item.outDir})${item.status === 'generated' ? ` (${item.files} file(s))` : ''}`)
      if (!report.ok) lines.push('SYNC CHECK FAILED: generated outputs are stale')
      return {
        text: lines.join('\n') || 'no targets configured',
        structuredContent: report,
        ...(report.ok ? {} : { isError: true }),
      }
    }
    default:
      throw invalidParams(`unknown tool ${name}`)
  }
}

/** Handle one JSON-RPC message; returns the response object or undefined for notifications. */
async function handle(message) {
  // Handle responses to server-initiated requests (e.g. roots/list).
  if (message.method === undefined && message.id !== undefined && pendingServerRequests.has(message.id)) {
    const pending = pendingServerRequests.get(message.id)
    pendingServerRequests.delete(message.id)
    if (message.error !== undefined) pending.reject(new Error(message.error.message ?? 'client error'))
    else pending.resolve(message.result)
    return undefined
  }

  const { id, method, params } = message
  const reply = result => ({ jsonrpc: '2.0', id, result })

  try {
    switch (method) {
      case 'initialize': {
        const asked = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined
        const agreed = asked !== undefined && SUPPORTED_PROTOCOLS.includes(asked) ? asked : PROTOCOL_VERSION
        clientSupportsRoots = params?.capabilities?.roots !== undefined
        log(`initialize: agreed=${agreed} root=${activeRoots[0]} hosts=${ALLOWED_HOSTS.length > 0 ? ALLOWED_HOSTS.join(',') : '(any, link-local refused)'}`)
        return reply({
          protocolVersion: agreed,
          capabilities: {
            tools: {},
            resources: { listChanged: true },
            prompts: {},
            logging: {},
          },
          serverInfo: SERVER,
        })
      }
      case 'notifications/initialized':
        void refreshClientRoots()
        return undefined
      case 'notifications/roots/list_changed':
        void refreshClientRoots()
        return undefined
      case 'notifications/cancelled': {
        const reqId = params?.requestId
        const cancel = activeToolCalls.get(reqId)
        if (cancel !== undefined) cancel()
        log(`cancelled request ${reqId}`, 'debug')
        return undefined
      }
      case 'logging/setLevel': {
        const level = String(params?.level ?? '')
        if (!LOG_LEVELS.includes(level)) throw invalidParams(`invalid log level: ${level}`)
        mcpLogLevel = level
        loggingSubscribed = true
        return reply({})
      }
      case 'tools/list':
        return reply({ tools: TOOLS })
      case 'tools/call': {
        const name = String(params?.name ?? '')
        if (!TOOLS.some(tool => tool.name === name)) {
          log(`tools/call ${name} rejected: unknown tool`, 'warning')
          throw invalidParams(`unknown tool ${name}`)
        }
        const started = Date.now()
        let cancelReject
        const cancelPromise = new Promise((_, reject) => { cancelReject = () => reject(new Error(`tool ${name} cancelled`)) })
        activeToolCalls.set(id, cancelReject)
        let timer
        try {
          const outcome = await Promise.race([
            callTool(name, params?.arguments ?? {}),
            cancelPromise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(`tool ${name} timed out after ${TOOL_TIMEOUT_MS} ms`)), TOOL_TIMEOUT_MS)
            }),
          ])
          const text = typeof outcome === 'string' ? outcome : outcome.text
          const isError = typeof outcome === 'object' && outcome !== null && outcome.isError === true
          log(`tools/call ${name} ${isError ? 'error' : 'ok'} ${Date.now() - started}ms ${text.length > 80 ? `${text.slice(0, 80)}…` : text}`)
          return reply({
            content: [{ type: 'text', text }],
            ...(outcome.structuredContent === undefined ? {} : { structuredContent: outcome.structuredContent }),
            ...(isError ? { isError: true } : {}),
          })
        } catch (error) {
          log(`tools/call ${name} failed ${Date.now() - started}ms: ${error.message}`, 'error')
          throw error
        } finally {
          clearTimeout(timer)
          activeToolCalls.delete(id)
        }
      }
      case 'prompts/list':
        return reply({ prompts: PROMPTS })
      case 'prompts/get':
        return reply(getPromptMessages(String(params?.name ?? ''), params?.arguments ?? {}))
      case 'resources/list':
        return reply({
          resources: [
            {
              uri: SCHEMA_URI,
              name: 'contract-schema',
              mimeType: 'text/plain',
              description: 'Shape and rules for a contract you compose yourself',
            },
            ...listContractFiles().map(file => ({
              uri: contractUri(file),
              name: relative(activeRoots[0], file).replace(/\\/g, '/'),
              mimeType: 'application/json',
              description: 'Bridge contract',
            })),
          ],
        })
      case 'resources/templates/list':
        return reply({
          resourceTemplates: [
            {
              uriTemplate: 'bridge://contracts/{path}',
              name: 'bridge-contract',
              mimeType: 'application/json',
              description: 'Read a contract JSON file relative to the active workspace root.',
            },
          ],
        })
      case 'resources/read': {
        const uri = String(params?.uri ?? '')
        if (uri === SCHEMA_URI) {
          return reply({ contents: [{ uri, mimeType: 'text/plain', text: CONTRACT_TEMPLATE }] })
        }
        if (!uri.startsWith('bridge://contracts/')) throw invalidParams(`unsupported uri ${uri}`)
        const root = resolvePath(activeRoots[0])
        const target = resolvePath(join(root, uri.slice('bridge://contracts/'.length)))
        if (!isWithinDir(root, target)) {
          throw invalidParams(`uri escapes the root: ${uri}`)
        }
        const stats = statSync(target)
        if (stats.size > MAX_READ_BYTES) {
          log(`resources/read ${uri} refused: ${stats.size} bytes`, 'warning')
          throw new Error(`contract is too large: ${stats.size} bytes, limit ${MAX_READ_BYTES}`)
        }
        log(`resources/read ${uri} ok ${stats.size}B`)
        return reply({ contents: [{ uri, mimeType: 'application/json', text: readFileSync(target, 'utf8') }] })
      }
      case 'ping':
        return reply({})
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } }
    }
  } catch (error) {
    const code = error.rpcCode ?? -32603
    return { jsonrpc: '2.0', id, error: { code, message: error.message } }
  }
}

/** Graceful shutdown on signals. */
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`received ${signal}, shutting down`)
    process.exit(0)
  })
}

/** Newline-delimited JSON over stdio. */
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', async (chunk) => {
  buffer += chunk
  let newline
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line.length === 0) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } })
      continue
    }
    const response = await handle(message)
    if (response !== undefined) sendMessage(response)
  }
})
