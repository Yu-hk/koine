/**
 * OpenAPI → bridge contract adapter.
 *
 * Both Spring (springdoc) and FastAPI can export OpenAPI, so consuming that document is a
 * route to frameworks the source extractors do not understand. This covers the common
 * subset: paths, parameters, JSON request bodies, responses, and `components.schemas`,
 * including `$ref`, arrays, and single-level `allOf`.
 *
 * @module polyglot-bridge/openapi
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { JSON_TYPE, VOID_TYPE, listOf, makeContract, mapOf, normalizeSecurityScheme, refOf, scalar } from './ir.js'
import { toCamel, toPascal } from './naming.js'
import { parseYaml } from './yaml.js'

/** File names looked for when a project directory carries an OpenAPI document. */
export const OPENAPI_FILES = [
  'openapi.json', 'swagger.json',
  'openapi.yaml', 'openapi.yml', 'swagger.yaml', 'swagger.yml',
]

/** 解析 OpenAPI JSON 或 YAML 文本为对象。 */
export function parseOpenApiText(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed) } catch { /* 继续尝试 YAML */ }
  }
  try {
    const parsed = parseYaml(trimmed)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Methods this adapter maps; anything else in the document is ignored. */
const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']

/** Last segment of a `$ref`, e.g. `#/components/schemas/Order` → `Order`. */
function refName(ref) {
  return String(ref).split('/').pop()
}

/** Title FastAPI derives from a path: `/threads/{id}/runs` → `ThreadsIdRuns`. */
function pathTitle(path) {
  return path
    .split('/')
    .filter(segment => segment.length > 0)
    .map(segment => segment
      .replace(/[{}]/g, '')
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map(part => part.charAt(0).toUpperCase() + part.slice(1))
      .join(''))
    .join('')
}

/**
 * Drop the auto-generated suffix from an operationId.
 *
 * FastAPI names a route `<function><path title><method>`, so `runGraphRunsPost` becomes
 * `runGraph`. An explicit operationId that happens to end the same way is indistinguishable
 * and gets the same treatment, which is what a hand-written id usually wants anyway.
 */
function cleanOperationId(identifier, path, method) {
  const suffix = `${pathTitle(path)}${method.charAt(0).toUpperCase()}${method.slice(1).toLowerCase()}`
  if (suffix.length === 0 || identifier.length <= suffix.length) return identifier
  if (!identifier.toLowerCase().endsWith(suffix.toLowerCase())) return identifier
  const trimmed = identifier.slice(0, identifier.length - suffix.length)
  return trimmed.charAt(0).toLowerCase() + trimmed.slice(1)
}

/** Neutral type of one schema node. */
function typeOf(schema, models) {
  if (schema === undefined || schema === null) return JSON_TYPE
  if (typeof schema.$ref === 'string') {
    const name = refName(schema.$ref)
    return models.has(name) ? refOf(name) : JSON_TYPE
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const refs = schema.allOf.map(part => typeOf(part, models)).filter(type => type.kind === 'ref')
    return refs.length === 1 ? refs[0] : JSON_TYPE
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) return JSON_TYPE
  const schemaType = Array.isArray(schema.type)
    ? (() => {
        const nonNull = schema.type.filter(entry => entry !== 'null')
        return nonNull.length === 1 ? nonNull[0] : undefined
      })()
    : schema.type
  switch (schemaType) {
    case 'array': return listOf(typeOf(schema.items, models))
    case 'object':
      if (schema.additionalProperties !== undefined) {
        return mapOf(typeOf(schema.additionalProperties, models))
      }
      return JSON_TYPE
    case 'integer': return scalar('int')
    case 'number': return scalar('double')
    case 'boolean': return scalar('boolean')
    case 'string':
      if (schema.format === 'date-time') return scalar('datetime')
      if (schema.format === 'date') return scalar('date')
      if (schema.format === 'uuid') return scalar('uuid')
      if (schema.format === 'binary' || schema.format === 'byte') return scalar('bytes')
      // The allowed values are kept on the scalar: the contract then records the real domain
      // and `bridge_check` treats a changed value set as a wire change, while code generation
      // still emits a plain string until enum types are generated.
      return Array.isArray(schema.enum) && schema.enum.length > 0
        ? { ...scalar('string'), values: schema.enum.map(String) }
        : scalar('string')
    default: return JSON_TYPE
  }
}

/** Models from `components.schemas`, one level of `allOf` inheritance included. */
function modelsOf(schemas, names) {
  const models = []
  for (const [name, schema] of Object.entries(schemas ?? {})) {
    // A named enumeration is a type of its own, not a string field producer.
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      models.push({ name, kind: 'enum', values: schema.enum.map(String) })
      continue
    }
    // A discriminated union becomes a model too, so references to it stay a `ref` and the
    // generators can emit a real union type instead of an opaque json.
    const branches = Array.isArray(schema.oneOf) ? schema.oneOf : undefined
    if (branches !== undefined && schema.discriminator?.propertyName !== undefined) {
      const mapping = schema.discriminator.mapping ?? {}
      const variants = branches
        .map(branch => {
          const branchName = typeof branch.$ref === 'string' ? refName(branch.$ref) : ''
          const tag = Object.entries(mapping)
            .find(([, target]) => refName(String(target)) === branchName)?.[0]
          return { name: branchName, tag: tag ?? branchName }
        })
        .filter(variant => variant.name.length > 0)
      if (variants.length > 0) {
        models.push({ name, kind: 'union', discriminator: schema.discriminator.propertyName, variants })
        continue
      }
    }
    const properties = {}
    const required = new Set()
    const collectAllOf = (node, visited) => {
      if (node === null || typeof node !== 'object') return
      if (typeof node.$ref === 'string') {
        const target = refName(node.$ref)
        if (visited.has(target)) return
        visited.add(target)
        collectAllOf(schemas[target], visited)
        return
      }
      if (Array.isArray(node.allOf) && node.allOf.length > 0) {
        for (const part of node.allOf) collectAllOf(part, visited)
      }
      for (const [key, value] of Object.entries(node.properties ?? {})) properties[key] = value
      for (const key of node.required ?? []) required.add(key)
    }
    collectAllOf(schema, new Set([name]))
    const fields = Object.entries(properties).map(([key, value]) => ({
      name: key,
      type: typeOf(value, names),
      required: required.has(key),
      ...(isNullable(value) ? { nullable: true } : {}),
    }))
    if (fields.length > 0) models.push({ name, origin: 'json', fields })
  }
  return models
}

/** True when schema declares `nullable: true` (OpenAPI 3.0) or a `"null"` member in `type` (OpenAPI 3.1). */
function isNullable(schema) {
  if (schema === null || typeof schema !== 'object') return false
  if (schema.nullable === true) return true
  return Array.isArray(schema.type) && schema.type.includes('null')
}

/** One parameter of an operation. */
function paramOf(parameter) {
  const kind = parameter.in
  // Cookie parameters carry no cross-language meaning this bridge can honour, so they are
  // skipped; header parameters do, and the generators emit them.
  if (kind !== 'path' && kind !== 'query' && kind !== 'header') return undefined
  const schema = parameter.schema ?? {}
  const location = kind === 'path' ? 'path' : kind === 'header' ? 'header' : 'query'
  const param = {
    in: location,
    name: String(parameter.name),
    type: typeOf(schema, new Set()),
    required: location === 'path' ? true : parameter.required === true,
  }
  if (schema.default !== undefined) param.default = String(schema.default)
  if (isNullable(schema)) param.nullable = true
  return param
}

/**
 * Recognise a paging convention from the query parameters and the response envelope.
 *
 * Two shapes cover most APIs: a page number (`page`/`size`) and a cursor (`cursor`/`limit`). The
 * result is stored on the operation so every call site reads the same answer instead of each
 * generator (or caller) guessing from parameter names. Detection is conservative: without a list
 * field in the response envelope nothing is recorded, and the operation stays unpaginated.
 */
function detectPagination(parameters, responses, models) {
  const query = new Map(parameters.filter(param => param.in === 'query').map(param => [param.name.toLowerCase(), param.name]))
  const sizeName = ['size', 'limit', 'per_page', 'page_size', 'pagesize'].find(name => query.has(name))
  const cursorName = ['cursor', 'page_token', 'start_after', 'after'].find(name => query.has(name))
  const pageName = ['page', 'page_number', 'offset'].find(name => query.has(name))
  if (sizeName === undefined || (cursorName === undefined && pageName === undefined)) return undefined

  const envelope = (responses ?? []).map(response => response?.type).find(type => type?.kind === 'ref')
  const model = envelope === undefined ? undefined : (models ?? []).find(entry => entry.name === envelope.name)
  const listField = (model?.fields ?? []).find(field => field.type?.kind === 'list')
  if (listField === undefined) return undefined

  const fieldNames = new Map((model?.fields ?? []).map(field => [field.name.toLowerCase(), field.name]))
  const totalField = ['total', 'total_count', 'count'].find(name => fieldNames.has(name))
  const nextField = ['next_cursor', 'next', 'cursor', 'next_page_token'].find(name => fieldNames.has(name))

  return {
    style: cursorName === undefined ? 'page' : 'cursor',
    ...(cursorName === undefined ? { pageParam: query.get(pageName) } : { cursorParam: query.get(cursorName) }),
    sizeParam: query.get(sizeName),
    itemsField: listField.name,
    ...(totalField === undefined ? {} : { totalField: fieldNames.get(totalField) }),
    ...(nextField === undefined ? {} : { nextField: fieldNames.get(nextField) }),
  }
}

/** Operations of one path item. */
function operationsOf(path, item, names, models) {
  const operations = []
  for (const method of METHODS) {
    const operation = item[method]
    if (operation === undefined) continue
    const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])]
      .map(paramOf)
      .filter(parameter => parameter !== undefined)
    // A request body may be JSON or multipart; the encoding decides how a client must send it.
    const requestContent = operation.requestBody?.content ?? {}
    const multipartSchema = requestContent['multipart/form-data']?.schema
    const urlEncodedSchema = requestContent['application/x-www-form-urlencoded']?.schema
    const bodySchema = requestContent['application/json']?.schema ?? multipartSchema ?? urlEncodedSchema
    let requestContentType = multipartSchema !== undefined
      ? 'multipart/form-data'
      : urlEncodedSchema !== undefined ? 'application/x-www-form-urlencoded' : undefined
    // A multipart body is a set of named parts, so it is modelled as a record whose fields are the
    // parts. That keeps one representation across every generator: `bytes` parts become files.
    let multipartBody = bodySchema
    if (requestContentType === 'multipart/form-data' && multipartSchema?.properties !== undefined) {
      const required = new Set(multipartSchema.required ?? [])
      const parts = Object.entries(multipartSchema.properties).map(([name, schema]) => {
        const binary = schema?.format === 'binary' || schema?.format === 'byte'
        return {
          name,
          type: binary ? scalar('bytes') : typeOf(schema ?? {}, names),
          required: required.has(name),
        }
      })
      const modelName = `${toPascal(operation.operationId ?? `${method}_${path.replace(/[^A-Za-z0-9]+/g, '_')}`)}Request`
      if (!names.has(modelName)) {
        names.add(modelName)
        models.push({ name: modelName, origin: 'json', fields: parts })
      }
      multipartBody = refOf(modelName)
    }
    // OpenAPI has no dedicated "streaming" flag, but a server-sent event endpoint declares a
    // `text/event-stream` response body. Without this the generated client would read an SSE
    // endpoint to completion instead of consuming it incrementally.
    const streaming = Object.values(operation.responses ?? {})
      .some(response => response?.content?.['text/event-stream'] !== undefined)
    const responses = Object.entries(operation.responses ?? {})
      .filter(([code]) => /^\d{3}$/.test(code) || code === 'default')
      .map(([code, response]) => {
        const status = Number(code)
        if (!Number.isInteger(status)) return { status: 200, type: JSON_TYPE }
        const content = response?.content ?? {}
        const jsonSchema = content['application/json']?.schema
        if (jsonSchema !== undefined) return { status, type: typeOf(jsonSchema, names) }
        // A stream is consumed by the streaming path, not parsed as one value.
        if (content['text/event-stream'] !== undefined) return { status, type: VOID_TYPE }
        const kinds = Object.keys(content)
        if (kinds.some(kind => kind.startsWith('text/'))) {
          return { status, type: scalar('string') }
        }
        // Any other declared body (octet-stream, image/*, application/pdf) is a byte payload:
        // decoding it as JSON would fail, so the contract says `bytes` instead.
        if (kinds.length > 0) return { status, type: scalar('bytes') }
        return { status, type: VOID_TYPE }
      })
    const pagination = detectPagination(parameters, responses, models)
    operations.push({
      // Camel first: FastAPI emits snake_case ids (`run_graph_runs_post`), and the suffix
      // comparison only works on the camel form.
      id: cleanOperationId(toCamel(
        operation.operationId ?? `${method}_${path.replace(/[^A-Za-z0-9]+/g, '_')}`,
      ), path, method),
      method: method.toUpperCase(),
      path,
      summary: operation.summary ?? operation.description ?? '',
      params: parameters,
      ...(multipartBody === undefined ? {} : { requestBody: multipartBody === bodySchema ? typeOf(bodySchema, names) : multipartBody }),
      ...(requestContentType === undefined ? {} : { requestContentType }),
      ...(pagination === undefined ? {} : { pagination }),
      responses: responses.length > 0 ? responses : [{ status: 200, type: JSON_TYPE }],
      ...(streaming ? { streaming: true } : {}),
      // A route's own list overrides the document default; an empty list means "no auth here".
      ...(Array.isArray(operation.security)
        ? { security: operation.security.flatMap(requirement => Object.keys(requirement ?? {})) }
        : {}),
      source: { file: 'openapi', line: 0 },
    })
  }
  return operations
}

/** Build a contract from an already parsed OpenAPI document. */
export function contractFromOpenApi(document, options = {}) {
  const schemas = document.components?.schemas ?? {}
  const names = new Set(Object.keys(schemas))
  const models = modelsOf(schemas, names)
  const operations = []
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (item === null || typeof item !== 'object') continue
    operations.push(...operationsOf(path, item, names, models))
  }
  // `oneOf`/`anyOf` has no neutral representation yet, so it degrades to `json`. The warning
  // names the branches and the discriminator, because that is what a caller needs in order to
  // model the union by hand instead of guessing why the type became opaque.
  const warnings = []
  for (const [name, schema] of Object.entries(schemas)) {
    const branches = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined
    if (branches === undefined) continue
    const names = branches.map(branch => (typeof branch.$ref === 'string' ? refName(branch.$ref) : branch.type ?? 'inline')).join(' | ')
    const property = schema.discriminator?.propertyName
    const hint = property === undefined ? 'no discriminator' : `discriminated by \`${property}\``
    warnings.push({
      file: 'openapi',
      message: `schema \`${name}\` uses oneOf/anyOf (${names}; ${hint}) and degrades to json`,
    })
  }
  // A component with the RFC 7807 members is almost certainly the shared error envelope.
  const problemDetails = Object.entries(schemas)
    .filter(([, schema]) => {
      const properties = schema.properties ?? {}
      return ['type', 'title', 'detail', 'status'].every(member => Object.prototype.hasOwnProperty.call(properties, member))
    })
    .map(([name]) => name)[0]

  // Authentication schemes live in components.securitySchemes; a route's own `security` list
  // overrides the document default. Only schemes a client can apply are kept, and a scheme the
  // client cannot apply is warned about instead of being dropped silently, because that would
  // produce a client that sends no credential against a route that needs one.
  const security = []
  for (const [name, scheme] of Object.entries(document.components?.securitySchemes ?? {})) {
    const normalized = normalizeSecurityScheme({
      name,
      type: scheme?.type,
      scheme: scheme?.scheme,
      in: scheme?.in,
      paramName: scheme?.name,
      description: scheme?.description,
    })
    if (normalized === undefined) {
      warnings.push({
        file: 'openapi',
        message: `security scheme \`${name}\` (${scheme?.type ?? 'unknown'}${scheme?.scheme === undefined ? '' : ` ${scheme.scheme}`}) is not supported and is omitted; generated clients will not authenticate for it`,
      })
      continue
    }
    security.push(normalized)
  }
  const securityDefault = Array.isArray(document.security)
    ? document.security.flatMap(requirement => Object.keys(requirement ?? {}))
    : undefined

  return makeContract({
    kind: 'openapi',
    name: options.name ?? document.info?.title ?? 'openapi',
    baseUrl: document.servers?.[0]?.url ?? '',
    source: { root: options.sourceDir ?? '', files: 1 },
    operations,
    models,
    problemDetails,
    security,
    securityDefault,
    warnings,
  })
}

/** Read and extract from an OpenAPI file (JSON or YAML). Mirrors the shape of the source extractors. */
export function extractOpenApi(root, options = {}) {
  const file = options.file ?? OPENAPI_FILES.map(name => join(root, name)).find(candidate => existsSync(candidate))
  if (file === undefined) {
    throw new Error(`no OpenAPI document found under ${root} (checked ${OPENAPI_FILES.join(', ')})`)
  }
  const document = parseOpenApiText(readFileSync(file, 'utf8'))
  if (document === undefined || (document.openapi === undefined && document.swagger === undefined)) {
    throw new Error(`${file} is not an OpenAPI document (no openapi/swagger version field)`)
  }
  const contract = contractFromOpenApi(document, { ...options, name: options.name ?? basename(root), sourceDir: root })
  return { framework: 'openapi', contract, warnings: contract.warnings ?? [] }
}

/** Whether a directory carries an OpenAPI document this adapter can read. */
export function hasOpenApi(root) {
  return OPENAPI_FILES.some(name => existsSync(join(root, name)))
}

/**
 * Routes a running service commonly serves its own document on.
 *
 * Ordered from the most specific convention to the most generic. A YAML document is reported
 * separately: it is recognised, but not parsed, so the caller is told to convert it rather than
 * being told that nothing was found.
 */
export const OPENAPI_PATHS = [
  '/openapi.json',
  '/v3/api-docs',
  '/swagger.json',
  '/api-docs',
  '/swagger/v1/swagger.json',
  '/.well-known/openapi.json',
]

/** YAML document routes probed when JSON routes are absent. */
export const OPENAPI_YAML_PATHS = ['/openapi.yaml', '/openapi.yml', '/swagger.yaml', '/swagger.yml']

/**
 * Fetch the document a running service describes itself with.
 *
 * Runtime documents often carry a relative or placeholder `servers` entry, so the base URL
 * comes from the address actually used unless the document names an absolute one.
 *
 * @param baseUrl service origin, e.g. `http://127.0.0.1:8021`
 * @param options.headers extra request headers, for a protected endpoint
 */
export async function fetchOpenApi(baseUrl, options = {}) {
  const origin = String(baseUrl).replace(/\/+$/, '')
  const failures = []
  const allPaths = [...OPENAPI_PATHS, ...OPENAPI_YAML_PATHS]
  for (const path of allPaths) {
    const url = `${origin}${path}`
    let response
    try {
      response = await fetch(url, {
        headers: options.headers ?? {},
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      })
    } catch (error) {
      failures.push(`${path}: ${error.message}`)
      continue
    }
    if (!response.ok) {
      failures.push(`${path}: HTTP ${response.status}`)
      continue
    }
    const text = await response.text().catch(() => '')
    const document = parseOpenApiText(text)
    if (document === undefined || (document.openapi === undefined && document.swagger === undefined)) {
      failures.push(`${path}: not an OpenAPI document`)
      continue
    }
    const declared = document.servers?.[0]?.url ?? ''
    const absolute = /^https?:\/\//i.test(declared) ? declared : origin
    const contract = contractFromOpenApi(document, {
      name: options.name ?? document.info?.title ?? origin,
      sourceDir: origin,
    })
    return {
      framework: 'openapi',
      contract: { ...contract, baseUrl: absolute },
      warnings: contract.warnings ?? [],
    }
  }
  throw new Error(
    `no OpenAPI document at ${origin}; tried ${allPaths.join(', ')} (${failures.join('; ')})`)
}
