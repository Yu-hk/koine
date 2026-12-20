#!/usr/bin/env node
/**
 * 使用真实 Go 编译器（`go build` + `go vet`）校验生成的 `go-client` 源码。
 *
 * 运行方式：node scripts/check-go.mjs
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeContract } from '../lib/ir.js'
import { generateGoClient } from '../lib/gen-go.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const work = join(root, 'test', '.gocheck')

/** 查找 go 可执行文件（兼容刚安装尚未刷新当前进程 PATH 的 Windows 默认路径）。 */
function findGoBinary() {
  const probe = spawnSync('go', ['version'], { encoding: 'utf8' })
  if (probe.status === 0) return 'go'
  if (process.platform === 'win32') {
    const candidates = [
      join(process.env.LOCALAPPDATA ?? '', 'Programs', 'go', 'bin', 'go.exe'),
      'C:\\Program Files\\Go\\bin\\go.exe',
    ]
    for (const candidate of candidates) {
      if (candidate && existsSync(candidate)) return candidate
    }
  }
  return undefined
}

const goBin = findGoBinary()
if (goBin === undefined) {
  console.error('go check could not run: `go` compiler not found in PATH')
  process.exit(2)
}

const contract = makeContract({
  kind: 'openapi',
  name: 'ledger',
  baseUrl: 'http://127.0.0.1:9000',
  security: [
    { name: 'bearerAuth', type: 'http', scheme: 'bearer', param: 'Authorization' },
    { name: 'basicAuth', type: 'http', scheme: 'basic', param: 'Authorization' },
    { name: 'apiKey', type: 'apiKey', in: 'header', param: 'X-Api-Key' },
  ],
  securityDefault: ['bearerAuth'],
  operations: [
    {
      id: 'readAccount',
      method: 'GET',
      path: '/accounts/{id}',
      summary: 'Fetch one account by id.',
      params: [
        { in: 'path', name: 'id', required: true, type: { kind: 'scalar', name: 'string' } },
        { in: 'query', name: 'verbose', required: false, type: { kind: 'scalar', name: 'boolean' } },
        { in: 'header', name: 'X-Tenant', required: true, type: { kind: 'scalar', name: 'string' } },
      ],
      responses: [{ status: 200, type: { kind: 'ref', name: 'Account' } }],
      errors: [{ status: 404, type: { kind: 'ref', name: 'Problem' } }],
    },
    {
      id: 'uploadReceipt',
      method: 'POST',
      path: '/accounts/{id}/receipt',
      params: [{ in: 'path', name: 'id', required: true, type: { kind: 'scalar', name: 'string' } }],
      requestBody: { kind: 'ref', name: 'UploadRequest' },
      requestContentType: 'multipart/form-data',
      responses: [{ status: 204, type: { kind: 'scalar', name: 'void' } }],
    },
    {
      id: 'streamThread',
      method: 'GET',
      path: '/threads/{id}/stream',
      summary: 'Server-sent events for a run.',
      streaming: true,
      params: [{ in: 'path', name: 'id', required: true, type: { kind: 'scalar', name: 'string' } }],
      responses: [{ status: 200, type: { kind: 'scalar', name: 'void' } }],
    },
  ],
  models: [
    {
      name: 'Account',
      fields: [
        { name: 'owner', type: { kind: 'scalar', name: 'string' }, required: true },
        { name: 'balance', type: { kind: 'scalar', name: 'decimal' }, required: true },
        { name: 'note', type: { kind: 'scalar', name: 'string' }, required: false, nullable: true },
        { name: 'state', type: { kind: 'ref', name: 'State' }, required: true },
      ],
    },
    { name: 'Problem', fields: [{ name: 'title', type: { kind: 'scalar', name: 'string' }, required: true }] },
    {
      name: 'Payment',
      kind: 'union',
      discriminator: 'kind',
      fields: [],
      variants: [{ name: 'Card', tag: 'card' }, { name: 'Cash', tag: 'cash' }],
    },
    { name: 'Card', fields: [{ name: 'number', type: { kind: 'scalar', name: 'string' }, required: true }] },
    { name: 'Cash', fields: [{ name: 'amount', type: { kind: 'scalar', name: 'double' }, required: true }] },
    { name: 'State', kind: 'enum', fields: [], values: ['active', 'closed'] },
    {
      name: 'UploadRequest',
      fields: [
        { name: 'file', type: { kind: 'scalar', name: 'bytes' }, required: true },
        { name: 'label', type: { kind: 'scalar', name: 'string' }, required: false },
      ],
    },
  ],
})

rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })

for (const file of generateGoClient(contract, { serviceName: 'ledger' }).files) {
  const path = join(work, file.path)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, file.content, 'utf8')
}

const build = spawnSync(goBin, ['build', './...'], { cwd: work, encoding: 'utf8' })
if (build.status !== 0) {
  console.error('go build failed:')
  console.error((build.stdout ?? '').trim())
  console.error((build.stderr ?? '').trim())
  process.exit(1)
}

const vet = spawnSync(goBin, ['vet', './...'], { cwd: work, encoding: 'utf8' })
if (vet.status !== 0) {
  console.error('go vet failed:')
  console.error((vet.stdout ?? '').trim())
  console.error((vet.stderr ?? '').trim())
  process.exit(1)
}

rmSync(work, { recursive: true, force: true })
console.log('go ok: generated client builds and passes go vet')
process.exit(0)
