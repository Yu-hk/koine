/**
 * Server skeleton generation: turn a contract into the producer side.
 *
 * The client generators cover the consumer half of a bridge. This completes the loop: from
 * the same contract it emits a Spring MVC interface (annotations on an interface are enough
 * for `@RestController` implementations) and a FastAPI router stub, so both sides can be
 * written against one declared surface instead of one being reverse-engineered.
 *
 * @module polyglot-bridge/gen-server
 */

import { VOID_TYPE, describeType, enumConstant } from './ir.js'
import { emitJavaEnum, emitJavaUnion } from './gen-java.js'
import { toCamel, toPascal, toSnake } from './naming.js'

/** Java type of a neutral type, boxed when usable as a generic argument. */
function javaType(type) {
  switch (type.kind) {
    case 'list': return `List<${javaTypeOf(type.of, true)}>`
    case 'map': return `Map<String, ${javaTypeOf(type.of, true)}>`
    case 'ref': return toPascal(type.name)
    default: break
  }
  switch (type.name) {
    case 'string': return 'String'
    case 'int': return 'int'
    case 'double': return 'double'
    case 'decimal': return 'BigDecimal'
    case 'boolean': return 'boolean'
    case 'datetime': return 'OffsetDateTime'
    case 'date': return 'LocalDate'
    case 'time': return 'LocalTime'
    case 'uuid': return 'UUID'
    case 'bytes': return 'byte[]'
    case 'void': return 'void'
    case 'json': return 'JsonNode'
    default: return 'Object'
  }
}

/** Same mapping, but boxed for positions where primitives are invalid. */
function javaTypeOf(type, boxed) {
  const plain = javaType(type)
  if (!boxed) return plain
  return ({ int: 'Integer', double: 'Double', boolean: 'Boolean' })[plain] ?? plain
}

/** Python type annotation of a neutral type. */
function pythonType(type) {
  switch (type.kind) {
    case 'list': return `list[${pythonType(type.of)}]`
    case 'map': return `dict[str, ${pythonType(type.of)}]`
    case 'ref': return toPascal(type.name)
    default: break
  }
  switch (type.name) {
    case 'string': return 'str'
    case 'int': return 'int'
    case 'double':
    case 'decimal': return 'float'
    case 'boolean': return 'bool'
    case 'datetime': return 'datetime'
    case 'date': return 'date'
    case 'time': return 'time'
    case 'uuid': return 'UUID'
    case 'bytes': return 'bytes'
    case 'void': return 'None'
    default: return 'Any'
  }
}

/** Return type of an operation: the first 2xx response, else the first one. */
function returnType(operation) {
  const responses = operation.responses ?? []
  const success = responses.filter(response => response.status >= 200 && response.status < 300)
  const chosen = success.length > 0 ? success[0] : responses[0]
  return chosen?.type ?? VOID_TYPE
}

/** Whether any operation uses a type that needs the Jackson node import. */
function needsJsonNode(contract) {
  const types = [...(contract.operations ?? []).flatMap(operation => [
    ...operation.params.map(param => param.type),
    ...(operation.requestBody ? [operation.requestBody] : []),
    ...operation.responses.map(response => response.type),
  ])]
  const walk = type => (type.kind === 'list' || type.kind === 'map' ? walk(type.of) : type.name === 'json')
  return types.some(walk)
}

const SPRING = {
  GET: ['GetMapping', ''],
  POST: ['PostMapping', ''],
  PUT: ['PutMapping', ''],
  PATCH: ['PatchMapping', ''],
  DELETE: ['DeleteMapping', ''],
  HEAD: ['HeadMapping', ''],
  OPTIONS: ['OptionsMapping', ''],
}

/** Spring MVC interface plus the records its signatures reference. */
export function generateJavaServer(contract, options = {}) {
  const service = toPascal(options.serviceName ?? contract.name ?? 'service')
  const packageName = options.packageName ?? `com.example.${toSnake(service).replace(/_/g, '')}.bridge`
  const files = []

  const imports = new Set([
    'java.util.List',
    'java.util.Map',
    'java.math.BigDecimal',
    'java.time.LocalDate',
    'java.time.LocalTime',
    'java.time.OffsetDateTime',
    'java.util.UUID',
    'org.springframework.web.bind.annotation.*',
    'org.springframework.http.HttpStatus',
    'org.springframework.web.bind.annotation.ResponseStatus',
  ])
  if (needsJsonNode(contract)) imports.add('com.fasterxml.jackson.databind.JsonNode')
  // Decided before the interface is assembled: the import block is already written by the time the
  // per-operation loop runs.
  if ((contract.operations ?? []).some(operation => operation.requestContentType === 'multipart/form-data')) {
    imports.add('org.springframework.web.multipart.MultipartFile')
  }
  if ((contract.models ?? []).length > 0) imports.add(`${packageName}.model.*`)

  const lines = []
  lines.push(`package ${packageName}.api;`, '')
  for (const entry of [...imports].sort()) lines.push(`import ${entry};`)
  lines.push('', '/**')
  lines.push(` * Producer side of the ${service} bridge, generated from the contract.`)
  lines.push(' *')
  lines.push(' * <p>Implement this interface in a {@code @RestController}; the annotations define the')
  lines.push(' * wire surface, so an implementation that compiles is one the contract promises.')
  lines.push(' */')
  lines.push(`public interface ${service}Api {`, '')

  for (const operation of contract.operations ?? []) {
    const [annotation] = SPRING[operation.method] ?? ['RequestMapping', operation.method]
    const path = operation.path
    const status = returnTypeOfStatus(operation)
    if (status !== undefined) lines.push(`    @ResponseStatus(HttpStatus.${status})`)
    // Declared failures belong in the skeleton: an implementer must know which bodies the
    // contract promises. A Javadoc note is used rather than springdoc annotations, so the
    // generated interface compiles without an extra dependency.
    const errors = operation.errors ?? []
    if (errors.length > 0) {
      const described = errors.map(error => `${error.status} ${describeType(error.type)}`).join(', ')
      lines.push(`    /** Declared errors: ${described}. */`)
    }
    lines.push(`    @${annotation}("${path}")`)
    const params = []
    for (const param of operation.params ?? []) {
      const type = javaTypeOf(param.type, false)
      if (param.in === 'path') {
        params.push(`@PathVariable("${param.name}") ${type} ${toCamel(param.name)}`)
      } else if (param.in === 'query') {
        params.push(`@RequestParam(name = "${param.name}", required = ${param.required}) ${javaTypeOf(param.type, true)} ${toCamel(param.name)}`)
      } else {
        params.push(`@RequestHeader("${param.name}") ${type} ${toCamel(param.name)}`)
      }
    }
    if (operation.requestContentType === 'multipart/form-data' && operation.requestBody?.kind === 'ref') {
      // Spring binds each part with @RequestPart; a binary part is a MultipartFile.
      imports.add('org.springframework.web.multipart.MultipartFile')
      imports.add('org.springframework.web.bind.annotation.RequestPart')
      const parts = (contract.models ?? []).find(model => model.name === operation.requestBody.name)?.fields ?? []
      for (const part of parts) {
        const isFile = part.type?.kind === 'scalar' && part.type.name === 'bytes'
        const annotation = isFile ? 'MultipartFile' : javaType(part.type)
        params.push(`@RequestPart(value = "${part.name}", required = ${part.required}) ${annotation} ${toCamel(part.name)}`)
      }
    } else if (operation.requestBody !== undefined) {
      params.push(`@RequestBody ${javaType(operation.requestBody)} payload`)
    }
    const name = toCamel(operation.id ?? `${operation.method.toLowerCase()}_${path}`)
    lines.push(`    ${javaType(returnType(operation))} ${name}(${params.join(', ')});`, '')
  }
  if (lines[lines.length - 1] === '') lines.pop()
  lines.push('}', '')
  files.push({ path: `src/main/java/${packageName.replace(/\./g, '/')}/api/${service}Api.java`, content: lines.join('\n') })
  for (const model of contract.models ?? []) {
    if (model.kind === 'union') {
      files.push({
        path: `src/main/java/${packageName.replace(/\./g, '/')}/model/${toPascal(model.name)}.java`,
        content: emitJavaUnion(model, packageName),
      })
      continue
    }
    if (model.kind === 'enum') {
      files.push({
        path: `src/main/java/${packageName.replace(/\./g, '/')}/model/${toPascal(model.name)}.java`,
        content: emitJavaEnum(model, packageName),
      })
      continue
    }
    const body = model.fields.map(field => {
      const annotation = `@JsonProperty("${field.name}")`
      return `        ${annotation} ${javaTypeOf(field.type, true)} ${toCamel(field.name)}`
    })
    files.push({
      path: `src/main/java/${packageName.replace(/\./g, '/')}/model/${toPascal(model.name)}.java`,
      content: [
        `package ${packageName}.model;`, '',
        'import com.fasterxml.jackson.annotation.JsonProperty;',
        'import java.math.BigDecimal;',
        'import java.time.LocalDate;',
        'import java.time.LocalTime;',
        'import java.time.OffsetDateTime;',
        'import java.util.List;',
        'import java.util.Map;',
        'import java.util.UUID;', '',
        `public record ${toPascal(model.name)}(`,
        body.join(',\n'),
        ') { }', '',
      ].join('\n'),
    })
  }
  return { files, className: `${service}Api`, moduleName: packageName }
}

/** Spring status constant for a non-200 declared success, when there is one. */
function returnTypeOfStatus(operation) {
  const success = (operation.responses ?? []).filter(response => response.status >= 200 && response.status < 300)
  if (success.length === 0) return undefined
  const status = success[0].status
  if (status === 200) return undefined
  const names = { 201: 'CREATED', 202: 'ACCEPTED', 204: 'NO_CONTENT' }
  return names[status]
}

/** FastAPI router stub plus pydantic models. */
export function generatePythonServer(contract, options = {}) {
  const service = toSnake(options.serviceName ?? contract.name ?? 'service')
  const models = contract.models ?? []
  const files = []

  const modelLines = ['"""Contract models. Field names follow the wire format."""', '', 'from __future__ import annotations', '']
  const modelImports = new Set(['datetime', 'date', 'time', 'typing.Any', 'uuid.UUID', 'pydantic.BaseModel'])
  if (models.some(model => model.fields.some(field => field.type.kind === 'list' || field.type.kind === 'map'))) {
    modelImports.add('typing.Optional')
  }
  for (const entry of [...modelImports].sort()) {
    if (entry === 'datetime') modelLines.push('from datetime import datetime')
    else if (entry === 'date') modelLines.push('from datetime import date')
    else if (entry === 'time') modelLines.push('from datetime import time')
    else if (entry === 'typing.Any') modelLines.push('from typing import Any')
    else if (entry === 'typing.Optional') modelLines.push('from typing import Optional')
    else if (entry === 'uuid.UUID') modelLines.push('from uuid import UUID')
    else modelLines.push('from pydantic import BaseModel')
  }
  modelLines.push('')
  if (models.some(model => model.kind === 'enum')) modelLines.push('from enum import Enum', '')
  for (const model of models) {
    if (model.kind === 'union') {
      modelLines.push('', `${toPascal(model.name)} = ${model.variants.map(variant => toPascal(variant.name)).join(' | ') || 'Any'}`)
      continue
    }
    if (model.kind === 'enum') {
      modelLines.push('', `class ${toPascal(model.name)}(str, Enum):`)
      for (const value of model.values ?? []) {
        modelLines.push(`    ${enumConstant(value)} = "${value}"`)
      }
      continue
    }
    modelLines.push('', `class ${toPascal(model.name)}(BaseModel):`)
    for (const field of model.fields) {
      const annotation = pythonType(field.type)
      const fallback = field.required ? '...' : 'None'
      const type = field.required ? annotation : `${annotation} | None`
      modelLines.push(`    ${toSnake(field.name)}: ${type} = ${fallback}`)
    }
  }
  modelLines.push('')
  files.push({ path: `${service}/models.py`, content: modelLines.join('\n') })

  const routerLines = [
    '"""Contract router. Replace each NotImplementedError with the implementation."""',
    '',
    'from __future__ import annotations',
    '',
    'from fastapi import APIRouter, Body, File, Form, Header, UploadFile',
    models.length > 0 ? `from .models import *  # noqa: F401,F403` : '',
    '',
    'router = APIRouter()',
    '',
  ]
  for (const operation of contract.operations ?? []) {
    const name = toSnake(operation.id ?? `${operation.method.toLowerCase()}_${operation.path}`)
    const params = []
    for (const param of operation.params ?? []) {
      if (param.in === 'path') params.push(`${toSnake(param.name)}: ${pythonType(param.type)}`)
      else if (param.in === 'query') {
        const type = pythonType(param.type)
        params.push(`${toSnake(param.name)}: ${param.required ? type : `${type} | None`} = ${param.required ? '...' : 'None'}`)
      } else if (param.in === 'header') {
        // Declaring the alias keeps the wire name exact: FastAPI would otherwise derive it from
        // the argument name and silently accept a different spelling.
        const type = pythonType(param.type)
        params.push(`${toSnake(param.name)}: ${param.required ? type : `${type} | None`} = Header(${param.required ? '...' : 'None'}, alias="${param.name}")`)
      }
    }
    if (operation.requestContentType === 'multipart/form-data' && operation.requestBody?.kind === 'ref') {
      // A multipart body is a set of parts: a binary part becomes an UploadFile, the rest Form
      // fields. Declaring it as a pydantic body would make FastAPI expect JSON instead.
      const parts = (contract.models ?? []).find(model => model.name === operation.requestBody.name)?.fields ?? []
      for (const part of parts) {
        const isFile = part.type?.kind === 'scalar' && part.type.name === 'bytes'
        const name = toSnake(part.name)
        const annotation = isFile ? 'UploadFile' : pythonType(part.type)
        const optional = part.required ? '' : ' | None'
        const call = isFile
          ? `File(${part.required ? '...' : 'None'}, alias="${part.name}")`
          : `Form(${part.required ? '...' : 'None'}, alias="${part.name}")`
        params.push(`${name}: ${annotation}${optional} = ${call}`)
      }
    } else if (operation.requestBody !== undefined) {
      params.push(`payload: ${pythonType(operation.requestBody)} = Body(...)`)
    }
    const result = returnType(operation)
    const returns = result.kind === 'scalar' && result.name === 'void' ? 'None' : pythonType(result)
    const errors = operation.errors ?? []
    if (errors.length > 0) {
      const described = errors.map(error => `${error.status} ${describeType(error.type)}`).join(', ')
      routerLines.push(`# Declared errors: ${described}.`)
    }
    routerLines.push(`@router.${operation.method.toLowerCase()}("${operation.path}", response_model=${returns === 'None' ? 'None' : returns})`)
    routerLines.push(`async def ${name}(${params.join(', ')}) -> ${returns}:`)
    routerLines.push(`    raise NotImplementedError("${operation.method} ${operation.path}")`)
    routerLines.push('')
  }
  files.push({ path: `${service}/router.py`, content: routerLines.join('\n') })
  files.push({ path: `${service}/__init__.py`, content: `"""${service} contract package."""\n` })
  const notes = []
  if ((contract.operations ?? []).some(operation => operation.requestContentType === 'multipart/form-data')) {
    notes.push('multipart routes need `python-multipart`: pip install python-multipart')
  }
  return { files, className: '', moduleName: service, notes }
}

/** 将中立类型映射为 TypeScript 类型表达式。 */
function tsType(type) {
  if (type === undefined) return 'unknown'
  switch (type.kind) {
    case 'list': return `${tsType(type.of)}[]`
    case 'map': return `Record<string, ${tsType(type.of)}>`
    case 'ref': return toPascal(type.name)
    case 'enum': return (type.values ?? []).map(value => JSON.stringify(value)).join(' | ') || 'string'
    case 'union': return (type.variants ?? []).map(variant => toPascal(variant.name)).join(' | ') || 'unknown'
    default: break
  }
  switch (type.name) {
    case 'string':
    case 'datetime':
    case 'date':
    case 'time':
    case 'uuid':
      return 'string'
    case 'int':
    case 'double':
    case 'decimal':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'bytes':
      return 'ArrayBuffer'
    case 'void':
      return 'void'
    default:
      return 'unknown'
  }
}

/**
 * TypeScript 服务端骨架：框架无关的强类型 Handlers 接口 + 标准 Web Fetch 路由分发器。
 *
 * 生成的 `create<Service>Router(handlers)` 接收标准 `Request` 并返回 `Promise<Response>`，
 * 可直接运行于 Node.js、Deno、Bun、Cloudflare Workers 或 Hono / Next.js 路由中。
 */
export function generateTypeScriptServer(contract, options = {}) {
  const service = toPascal(options.serviceName ?? contract.name ?? 'service')
  const handlersName = `${service}Handlers`
  const routerFn = `create${service}Router`
  const models = contract.models ?? []
  const operations = contract.operations ?? []

  // 1. models.ts
  const modelLines = ['// Code generated by Koine (typescript-server). DO NOT EDIT.', '']
  for (const model of models) {
    const name = toPascal(model.name)
    if (model.kind === 'enum') {
      const literal = (model.values ?? []).map(value => JSON.stringify(value)).join(' | ') || 'string'
      modelLines.push(`export type ${name} = ${literal}`, '')
      continue
    }
    if (model.kind === 'union' && Array.isArray(model.variants) && model.variants.length > 0) {
      const union = model.variants.map(variant => toPascal(variant.name)).join(' | ')
      modelLines.push(`export type ${name} = ${union}`, '')
      continue
    }
    modelLines.push(`export interface ${name} {`)
    for (const field of model.fields ?? []) {
      const optional = field.required ? '' : '?'
      const nullable = field.nullable === true ? ' | null' : ''
      modelLines.push(`  ${JSON.stringify(field.name)}${optional}: ${tsType(field.type)}${nullable}`)
    }
    modelLines.push('}', '')
  }

  // 2. server.ts
  const exportedModels = models.map(model => toPascal(model.name))
  const serverLines = [
    '// Code generated by Koine (typescript-server). DO NOT EDIT.',
    '',
  ]
  if (exportedModels.length > 0) {
    serverLines.push(`import type { ${exportedModels.join(', ')} } from './models.js'`, '')
  }

  serverLines.push(
    'export interface RouteMeta {',
    '  readonly id: string',
    '  readonly method: string',
    '  readonly path: string',
    '  readonly summary: string',
    '}',
    '',
    'export const ROUTES: readonly RouteMeta[] = [',
    ...operations.map(op => `  { id: ${JSON.stringify(op.id)}, method: ${JSON.stringify(op.method)}, path: ${JSON.stringify(op.path)}, summary: ${JSON.stringify(op.summary ?? '')} },`),
    '] as const',
    '',
    `export interface ${handlersName} {`,
  )

  for (const op of operations) {
    const methodName = toCamel(op.id ?? op.method.toLowerCase())
    const pathParams = (op.params ?? []).filter(p => p.in === 'path')
    const queryParams = (op.params ?? []).filter(p => p.in === 'query')
    const headerParams = (op.params ?? []).filter(p => p.in === 'header')
    const resType = returnType(op)
    const retTs = tsType(resType)
    const docParts = []
    if (op.summary) docParts.push(String(op.summary).replace(/\*\//g, '* /'))
    if ((op.errors ?? []).length > 0) {
      docParts.push(`Declared errors: ${op.errors.map(e => `${e.status} ${describeType(e.type)}`).join(', ')}.`)
    }
    if (docParts.length > 0) serverLines.push(`  /** ${docParts.join(' ')} */`)

    const ctxFields = ['request: Request']
    if (pathParams.length > 0) {
      ctxFields.push(`path: { ${pathParams.map(p => `${toCamel(p.name)}: string`).join('; ')} }`)
    }
    if (queryParams.length > 0) {
      ctxFields.push(`query: { ${queryParams.map(p => `${toCamel(p.name)}${p.required ? '' : '?'}: string`).join('; ')} }`)
    }
    if (headerParams.length > 0) {
      ctxFields.push(`headers: { ${headerParams.map(p => `${toCamel(p.name)}${p.required ? '' : '?'}: string`).join('; ')} }`)
    }
    if (op.requestBody !== undefined) {
      ctxFields.push(`body: ${tsType(op.requestBody)}`)
    }
    serverLines.push(`  ${methodName}(ctx: { ${ctxFields.join('; ')} }): Promise<${retTs} | Response>`)
  }
  serverLines.push('}', '')

  serverLines.push(
    'function matchPath(template: string, pathname: string): Record<string, string> | null {',
    '  const names: string[] = []',
    '  const pattern = template.replace(/\\{([^}]+)\\}/g, (_, name: string) => {',
    '    names.push(name)',
    '    return "([^/]+)"',
    '  })',
    '  const match = new RegExp(`^${pattern}$`).exec(pathname)',
    '  if (match === null) return null',
    '  const params: Record<string, string> = {}',
    '  for (let i = 0; i < names.length; i++) params[names[i]] = decodeURIComponent(match[i + 1])',
    '  return params',
    '}',
    '',
    `export function ${routerFn}(handlers: ${handlersName}): (request: Request) => Promise<Response> {`,
    '  return async (request: Request): Promise<Response> => {',
    '    const url = new URL(request.url)',
    '    const method = request.method.toUpperCase()',
  )

  for (const op of operations) {
    const methodName = toCamel(op.id ?? op.method.toLowerCase())
    const pathParams = (op.params ?? []).filter(p => p.in === 'path')
    const queryParams = (op.params ?? []).filter(p => p.in === 'query')
    const headerParams = (op.params ?? []).filter(p => p.in === 'header')
    const resType = returnType(op)
    const status = (op.responses ?? []).find(r => r.status >= 200 && r.status < 300)?.status ?? 200

    serverLines.push(`    if (method === ${JSON.stringify(op.method)}) {`)
    serverLines.push(`      const matched = matchPath(${JSON.stringify(op.path)}, url.pathname)`)
    serverLines.push('      if (matched !== null) {')
    if (pathParams.length > 0) {
      serverLines.push(`        const path = { ${pathParams.map(p => `${toCamel(p.name)}: matched[${JSON.stringify(p.name)}]`).join(', ')} }`)
    }
    if (queryParams.length > 0) {
      serverLines.push(`        const query = { ${queryParams.map(p => `${toCamel(p.name)}: url.searchParams.get(${JSON.stringify(p.name)}) ?? ${p.required ? '""' : 'undefined'}`).join(', ')} }`)
    }
    if (headerParams.length > 0) {
      serverLines.push(`        const headers = { ${headerParams.map(p => `${toCamel(p.name)}: request.headers.get(${JSON.stringify(p.name)}) ?? ${p.required ? '""' : 'undefined'}`).join(', ')} }`)
    }
    if (op.requestBody !== undefined) {
      serverLines.push(`        const body = (await request.json()) as ${tsType(op.requestBody)}`)
    }
    const callArgs = [
      'request',
      ...(pathParams.length > 0 ? ['path'] : []),
      ...(queryParams.length > 0 ? ['query'] : []),
      ...(headerParams.length > 0 ? ['headers'] : []),
      ...(op.requestBody !== undefined ? ['body'] : []),
    ]
    serverLines.push(`        const result = await handlers.${methodName}({ ${callArgs.join(', ')} })`)
    serverLines.push('        if (result instanceof Response) return result')
    if (resType.kind === 'scalar' && resType.name === 'void') {
      serverLines.push(`        return new Response(null, { status: ${status === 200 ? 204 : status} })`)
    } else if (resType.kind === 'scalar' && resType.name === 'string') {
      serverLines.push(`        return new Response(result, { status: ${status}, headers: { 'content-type': 'text/plain; charset=utf-8' } })`)
    } else if (resType.kind === 'scalar' && resType.name === 'bytes') {
      serverLines.push(`        return new Response(result, { status: ${status}, headers: { 'content-type': 'application/octet-stream' } })`)
    } else {
      serverLines.push(`        return Response.json(result, { status: ${status} })`)
    }
    serverLines.push('      }')
    serverLines.push('    }')
  }

  serverLines.push(
    '    return new Response("Not Found", { status: 404 })',
    '  }',
    '}',
    '',
  )

  const rows = operations.map(op =>
    `| \`${op.method}\` | \`${op.path}\` | \`${toCamel(op.id ?? op.method.toLowerCase())}\` | ${String(op.summary ?? '').replace(/\|/g, '\\|')} |`)
  const readme = [
    `# ${service} (TypeScript server skeleton)`,
    '',
    `Implement \`${handlersName}\` and wire it with \`${routerFn}(handlers)\` on any Fetch-compatible runtime (Node.js, Deno, Bun, Cloudflare Workers).`,
    '',
    '| Method | Path | Handler | Summary |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n')

  const files = [
    { path: 'models.ts', content: modelLines.join('\n') },
    { path: 'server.ts', content: serverLines.join('\n') },
    { path: 'README-BRIDGE.md', content: readme },
  ]
  const notes = ['Standard Web Fetch Request/Response router; verify with `tsc --noEmit` (strict, lib ES2022+DOM).']
  return { files, className: handlersName, moduleName: service.toLowerCase(), notes }
}
