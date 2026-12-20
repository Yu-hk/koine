/**
 * 声明式多服务同步引擎（`koine.config.json`）。
 *
 * 允许项目在单个配置文件中声明多个服务契约源与多语言生成目标，
 * 并结合 `.bridge-manifest.json` 中的契约哈希实现增量跳过与过期检查（`--check`）。
 *
 * @module polyglot-bridge/sync
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { extract, generate, resolveContract } from './engine.js'
import { assertWritableTarget, writeContractFile, writeFiles, writeManifest } from './io.js'

/** 计算与 writeManifest 一致的契约文本 SHA-256 哈希。 */
function hashContractText(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

/** 读取目标目录已有清单；缺失或损坏时返回 undefined。 */
function readManifest(outDir) {
  const file = join(outDir, '.bridge-manifest.json')
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 解析相对于配置文件目录的路径（HTTP URL 原样保留）。 */
function resolveConfigPath(baseDir, value) {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const trimmed = value.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return resolve(baseDir, trimmed)
}

/**
 * 加载并校验 `koine.config.json`。
 *
 * @param {string} configPath 配置文件路径
 * @returns {{ configPath: string, baseDir: string, services: object[] }}
 */
export function loadConfig(configPath) {
  const resolved = resolve(configPath)
  if (!existsSync(resolved)) {
    throw new Error(`config file does not exist: ${resolved}`)
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'))
  } catch (error) {
    throw new Error(`config file is not valid JSON (${resolved}): ${error.message}`)
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.services)) {
    throw new Error(`config file must contain a "services" array: ${resolved}`)
  }
  return {
    configPath: resolved,
    baseDir: dirname(resolved),
    services: parsed.services,
  }
}

/**
 * 按配置同步全部或指定服务：抽取契约、比对清单哈希并按需重新生成目标代码。
 *
 * @param {string} configPath 配置文件路径
 * @param {{ check?: boolean, force?: boolean, service?: string }} options 同步选项
 * @returns {Promise<{ ok: boolean, check: boolean, items: object[] }>}
 */
export async function syncWorkspace(configPath, options = {}) {
  const checkOnly = options.check === true
  const force = options.force === true
  const filterService = options.service
  const { baseDir, services } = loadConfig(configPath)

  const selected = filterService === undefined
    ? services
    : services.filter(entry => entry?.name === filterService)

  if (filterService !== undefined && selected.length === 0) {
    throw new Error(`service "${filterService}" not found in ${configPath}`)
  }

  const items = []
  for (const service of selected) {
    const name = String(service?.name ?? '').trim()
    if (name.length === 0) throw new Error('each service entry in config needs a non-empty "name"')

    const source = resolveConfigPath(baseDir, service.source)
    const contractPath = resolveConfigPath(baseDir, service.contract)
    if (source === undefined && contractPath === undefined) {
      throw new Error(`service "${name}" needs at least one of "source" or "contract"`)
    }

    let contract
    let contractText
    if (source !== undefined) {
      const isUrl = /^https?:\/\//i.test(source)
      const extracted = await extract(isUrl
        ? { url: source, name, headers: service.headers }
        : { projectDir: source, framework: service.framework ?? 'auto', name })
      contract = extracted.contract
      contractText = `${JSON.stringify(contract, undefined, 2)}\n`
      if (contractPath !== undefined && !checkOnly) {
        writeContractFile(contractPath, contract)
      }
    } else {
      contractText = readFileSync(contractPath, 'utf8')
      const resolved = await resolveContract(contractPath, { label: `service ${name} contract` })
      contract = resolved.contract
    }

    const contractHash = hashContractText(contractText)
    const targets = Array.isArray(service.targets) ? service.targets : []
    for (const entry of targets) {
      const target = String(entry?.target ?? '').trim()
      const outDir = resolveConfigPath(baseDir, entry?.outDir)
      if (target.length === 0 || outDir === undefined) {
        throw new Error(`service "${name}" has a target entry missing "target" or "outDir"`)
      }

      const manifest = readManifest(outDir)
      const upToDate = !force
        && manifest !== undefined
        && manifest.contractHash === contractHash
        && manifest.target === target
        && manifest.ir === contract.version

      if (upToDate) {
        items.push({ service: name, target, outDir, status: 'up-to-date', files: 0 })
        continue
      }

      if (checkOnly) {
        items.push({ service: name, target, outDir, status: 'stale', files: 0 })
        continue
      }

      assertWritableTarget(outDir, entry.overwrite === true)
      const generated = generate(contract, target, {
        serviceName: entry.serviceName ?? name,
        packageName: entry.packageName,
        moduleName: entry.moduleName,
        baseUrl: entry.baseUrl ?? contract.baseUrl,
      })
      const files = writeFiles(outDir, generated.files)
      writeManifest(outDir, { contract, contractText, target })
      items.push({ service: name, target, outDir, status: 'generated', files: files.length })
    }
  }

  const staleCount = items.filter(item => item.status === 'stale').length
  return {
    ok: staleCount === 0,
    check: checkOnly,
    items,
  }
}
