#!/usr/bin/env node
/**
 * Koine CLI 端到端冒烟测试：覆盖 discover / extract / generate / check / validate / sync
 * 以及 OpenAPI YAML 解析、CI 门禁退出码与增量同步跳过行为。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(root, 'bin', 'koine.mjs')
const work = mkdtempSync(join(tmpdir(), 'koine-cli-'))

let failed = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name} - ${detail}`)
  }
}

function runCli(args, cwd = work) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
  return { code: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

// 1. 准备一个 OpenAPI YAML 服务目录（含注释、多级 allOf、可空数组类型）
const yamlSvc = join(work, 'orders-yaml')
mkdirSync(yamlSvc, { recursive: true })
const yamlSpecV1 = `openapi: 3.1.0
info:
  title: Orders YAML Service # 注释测试
  version: "1.0.0"
servers:
  - url: http://127.0.0.1:9000
paths:
  /orders/{id}:
    get:
      operationId: getOrder
      summary: Fetch one order
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
components:
  schemas:
    Entity:
      type: object
      required: [id]
      properties:
        id:
          type: string
    Audited:
      allOf:
        - $ref: '#/components/schemas/Entity'
        - type: object
          properties:
            createdAt:
              type: string
              format: date-time
    Order:
      allOf:
        - $ref: '#/components/schemas/Audited'
        - type: object
          properties:
            note:
              type: [string, "null"]
`
writeFileSync(join(yamlSvc, 'openapi.yaml'), yamlSpecV1, 'utf8')

// discover YAML
const disc = runCli(['discover', '--dir', yamlSvc, '--json'])
const discJson = disc.code === 0 ? JSON.parse(disc.stdout) : []
check('discover recognises openapi.yaml as high trust',
  disc.code === 0 && discJson.some(c => c.kind === 'openapi' && c.trust === 'high' && c.routes === 1),
  disc.stdout || disc.stderr)

// extract YAML
const contractFile = join(work, 'orders.bridge.json')
const ext = runCli(['extract', '--dir', yamlSvc, '--out', contractFile])
check('extract parses openapi.yaml and writes contract',
  ext.code === 0 && existsSync(contractFile) && ext.stdout.includes('1 route(s)'),
  ext.stdout + ext.stderr)

// validate ok & invalid
const valOk = runCli(['validate', contractFile])
check('validate passes on valid contract (exit 0)', valOk.code === 0 && valOk.stdout.includes('contract ok'), valOk.stdout + valOk.stderr)

const badContract = join(work, 'bad.bridge.json')
writeFileSync(badContract, JSON.stringify({ version: 99, operations: [], models: [] }), 'utf8')
const valBad = runCli(['validate', badContract])
check('validate fails on invalid contract (exit 1)', valBad.code === 1 && valBad.stderr.includes('contract invalid'), valBad.stdout + valBad.stderr)

// generate (typescript-client, go-client, typescript-server)
const tsOut = join(work, 'gen-ts')
const gen = runCli(['generate', '--contract', contractFile, '--target', 'typescript-client', '--out', tsOut])
check('generate writes client and manifest',
  gen.code === 0 && existsSync(join(tsOut, '.bridge-manifest.json')) && existsSync(join(tsOut, 'README-BRIDGE.md')),
  gen.stdout + gen.stderr)

const goOut = join(work, 'gen-go')
const genGo = runCli(['generate', '--contract', contractFile, '--target', 'go-client', '--out', goOut])
check('generate supports go-client',
  genGo.code === 0 && existsSync(join(goOut, 'client.go')) && existsSync(join(goOut, 'models.go')) && existsSync(join(goOut, 'go.mod')),
  genGo.stdout + genGo.stderr)

const tsSrvOut = join(work, 'gen-ts-server')
const genTsSrv = runCli(['generate', '--contract', contractFile, '--target', 'typescript-server', '--out', tsSrvOut])
check('generate supports typescript-server',
  genTsSrv.code === 0 && existsSync(join(tsSrvOut, 'server.ts')) && existsSync(join(tsSrvOut, 'models.ts')),
  genTsSrv.stdout + genTsSrv.stderr)

// check gate: same -> 0, breaking -> 1
const chkSame = runCli(['check', contractFile, contractFile, '--fail-on', 'breaking'])
check('check identical contracts passes gate (exit 0)', chkSame.code === 0 && chkSame.stdout.includes('in-sync'), chkSame.stdout + chkSame.stderr)

const emptyContract = join(work, 'empty.bridge.json')
writeFileSync(emptyContract, JSON.stringify({
  version: 1, kind: 'openapi', name: 'empty', baseUrl: '', operations: [], models: [], warnings: [],
}), 'utf8')
const chkBreak = runCli(['check', contractFile, emptyContract, '--fail-on', 'breaking'])
check('check breaking drift trips gate (exit 1)',
  chkBreak.code === 1 && chkBreak.stderr.includes('GATE FAILED') && chkBreak.stdout.includes('only in A: GET /orders/{id}'),
  chkBreak.stdout + chkBreak.stderr)

// sync: 初次生成 -> 增量跳过 -> 契约更新后 --check 报 stale (exit 1) -> 重新 sync 恢复
const syncOut = join(work, 'sync-ts')
const configPath = join(work, 'koine.config.json')
writeFileSync(configPath, JSON.stringify({
  services: [
    {
      name: 'orders',
      source: './orders-yaml',
      contract: './synced-orders.bridge.json',
      targets: [
        { target: 'typescript-client', outDir: './sync-ts', serviceName: 'orders' },
      ],
    },
  ],
}, null, 2), 'utf8')

const sync1 = runCli(['sync', '--config', configPath, '--json'])
const sync1Json = sync1.code === 0 ? JSON.parse(sync1.stdout) : null
check('sync generates outputs on first run',
  sync1.code === 0 && sync1Json?.items?.[0]?.status === 'generated' && existsSync(join(syncOut, '.bridge-manifest.json')),
  sync1.stdout + sync1.stderr)

const sync2 = runCli(['sync', '--config', configPath, '--json'])
const sync2Json = sync2.code === 0 ? JSON.parse(sync2.stdout) : null
check('sync skips unchanged outputs (up-to-date)',
  sync2.code === 0 && sync2Json?.items?.[0]?.status === 'up-to-date',
  sync2.stdout + sync2.stderr)

// 改动 YAML 规范新增一个字段，验证 sync --check 检出过期并返回 exit 1
writeFileSync(join(yamlSvc, 'openapi.yaml'), `${yamlSpecV1}            status:\n              type: string\n`, 'utf8')
const syncCheckStale = runCli(['sync', '--config', configPath, '--check', '--json'])
const syncCheckJson = JSON.parse(syncCheckStale.stdout || '{}')
check('sync --check detects stale outputs (exit 1)',
  syncCheckStale.code === 1 && syncCheckJson?.items?.[0]?.status === 'stale',
  syncCheckStale.stdout + syncCheckStale.stderr)

const sync3 = runCli(['sync', '--config', configPath, '--json'])
const sync3Json = sync3.code === 0 ? JSON.parse(sync3.stdout) : null
check('sync regenerates stale outputs',
  sync3.code === 0 && sync3Json?.items?.[0]?.status === 'generated',
  sync3.stdout + sync3.stderr)

console.log('')
console.log(failed === 0 ? 'CLI OK' : `CLI FAILED (${failed})`)
process.exit(failed === 0 ? 0 : 1)
