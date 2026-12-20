/**
 * 零依赖 YAML 1.2 子集解析器（面向 OpenAPI / Swagger 规范）。
 *
 * 支持块级映射、块级序列（含 `- key: value` 内联对象）、流式集合（`[]` / `{}`）、
 * 单双引号字符串、块标量（`|` / `>` 及裁剪修饰符）、注释剥离与标准标量类型。
 *
 * @module polyglot-bridge/yaml
 */

/** 去除行尾注释，保留引号内部和 URL 中的 `#`。 */
function stripComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") { i++; continue }
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

/** 统计行首空格缩进数。 */
function indentOf(line) {
  let count = 0
  while (count < line.length && line[count] === ' ') count++
  return count
}

/** 在顶层（引号与括号外部）查找键值对分隔符 `:` 的索引。 */
function findColon(text) {
  let quote = null
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") { i++; continue }
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '[' || ch === '{') { depth++; continue }
    if (ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue }
    if (ch === ':' && depth === 0 && (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
      return i
    }
  }
  return -1
}

/** 按顶层逗号拆分流式集合内部元素。 */
function splitFlow(inner) {
  const parts = []
  let quote = null
  let depth = 0
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote === "'") {
      if (ch === "'" && inner[i + 1] === "'") { i++; continue }
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '[' || ch === '{') { depth++; continue }
    if (ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue }
    if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = inner.slice(start).trim()
  if (tail.length > 0) parts.push(tail)
  return parts
}

/** 解析键名（去除单双引号）。 */
function parseKey(raw) {
  const text = raw.trim()
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return JSON.parse(text)
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'")
  }
  return text
}

/** 解析单个 YAML 标量或流式集合。 */
function parseScalar(raw) {
  const text = raw.trim()
  if (text.length === 0 || text === 'null' || text === '~') return null
  if (text === 'true') return true
  if (text === 'false') return false
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return JSON.parse(text)
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'")
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitFlow(inner).map(parseScalar)
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return {}
    const obj = {}
    for (const entry of splitFlow(inner)) {
      const idx = findColon(entry)
      if (idx < 0) continue
      const key = parseKey(entry.slice(0, idx))
      const val = entry.slice(idx + 1).trim()
      obj[key] = parseScalar(val)
    }
    return obj
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) {
    const num = Number(text)
    if (Number.isFinite(num)) return num
  }
  return text
}

/**
 * 解析 YAML 文档为 JavaScript 对象/数组/标量。
 *
 * @param {string} source YAML 文本内容
 * @returns {unknown} 解析结果
 */
export function parseYaml(source) {
  const cleaned = String(source ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const trimmed = cleaned.trim()
  if (trimmed.length === 0) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed) } catch { /* 回退到 YAML 解析 */ }
  }

  const rawLines = cleaned.split('\n')
  const lines = []
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]
    const stripped = stripComment(raw)
    const trim = stripped.trim()
    if (trim === '---' || trim === '...') continue
    lines.push({ raw, stripped, indent: indentOf(raw), trim, lineNo: i + 1 })
  }

  let index = 0

  /** 跳过空行。 */
  function skipBlanks() {
    while (index < lines.length && lines[index].trim.length === 0) index++
  }

  /** 读取块标量（`|` 或 `>` 及其修饰符）。 */
  function readBlockScalar(indicator, parentIndent) {
    const folded = indicator.startsWith('>')
    const chomp = indicator.endsWith('-') ? 'strip' : indicator.endsWith('+') ? 'keep' : 'clip'
    const collected = []
    let blockIndent = null
    while (index < lines.length) {
      const entry = lines[index]
      if (entry.raw.trim().length === 0) {
        collected.push('')
        index++
        continue
      }
      if (entry.indent <= parentIndent) break
      if (blockIndent === null) blockIndent = entry.indent
      collected.push(entry.raw.slice(Math.min(blockIndent, entry.indent)))
      index++
    }
    let trailingNewlines = 0
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop()
      trailingNewlines++
    }
    let text
    if (folded) {
      text = collected.reduce((acc, cur, idx) => {
        if (idx === 0) return cur
        if (cur === '' || collected[idx - 1] === '') return `${acc}\n${cur}`
        return `${acc} ${cur}`
      }, '')
    } else {
      text = collected.join('\n')
    }
    if (chomp === 'strip') return text
    if (chomp === 'keep') return `${text}\n${'\n'.repeat(trailingNewlines)}`
    return text.length > 0 ? `${text}\n` : ''
  }

  /** 解析指定缩进层级的节点（映射、序列或标量）。 */
  function parseNode(minIndent) {
    skipBlanks()
    if (index >= lines.length) return null
    const first = lines[index]
    if (first.indent < minIndent) return null
    if (first.trim === '-' || first.trim.startsWith('- ')) {
      return parseSequence(first.indent)
    }
    if (findColon(first.trim) >= 0) {
      return parseMapping(first.indent)
    }
    index++
    return parseScalar(first.trim)
  }

  /** 解析块级序列。 */
  function parseSequence(seqIndent) {
    const items = []
    while (true) {
      skipBlanks()
      if (index >= lines.length) break
      const line = lines[index]
      if (line.indent !== seqIndent) break
      if (!(line.trim === '-' || line.trim.startsWith('- '))) break

      const afterDash = line.trim.length === 1 ? '' : line.trim.slice(2).trim()
      index++

      if (afterDash.length === 0) {
        items.push(parseNode(seqIndent + 1))
        continue
      }
      if (/^[|>][+-]?$/.test(afterDash)) {
        items.push(readBlockScalar(afterDash, seqIndent))
        continue
      }
      const colon = findColon(afterDash)
      if (colon >= 0) {
        // `- key: val` 形式的内联对象项，后续更大缩进的键值归入同一对象
        const itemIndent = seqIndent + 2
        const obj = {}
        const key = parseKey(afterDash.slice(0, colon))
        const valText = afterDash.slice(colon + 1).trim()
        if (valText.length === 0) {
          obj[key] = parseNode(itemIndent + 1)
        } else if (/^[|>][+-]?$/.test(valText)) {
          obj[key] = readBlockScalar(valText, itemIndent)
        } else {
          obj[key] = parseScalar(valText)
        }
        skipBlanks()
        if (index < lines.length && lines[index].indent >= itemIndent && findColon(lines[index].trim) >= 0) {
          Object.assign(obj, parseMapping(lines[index].indent))
        }
        items.push(obj)
        continue
      }
      items.push(parseScalar(afterDash))
    }
    return items
  }

  /** 解析块级映射。 */
  function parseMapping(mapIndent) {
    const obj = {}
    while (true) {
      skipBlanks()
      if (index >= lines.length) break
      const line = lines[index]
      if (line.indent !== mapIndent) break
      if (line.trim === '-' || line.trim.startsWith('- ')) break

      const colon = findColon(line.trim)
      if (colon < 0) break

      const key = parseKey(line.trim.slice(0, colon))
      const valText = line.trim.slice(colon + 1).trim()
      index++

      if (valText.length === 0) {
        skipBlanks()
        if (index < lines.length && (lines[index].indent > mapIndent
          || (lines[index].indent === mapIndent && (lines[index].trim === '-' || lines[index].trim.startsWith('- '))))) {
          obj[key] = parseNode(lines[index].indent)
        } else {
          obj[key] = null
        }
      } else if (/^[|>][+-]?$/.test(valText)) {
        obj[key] = readBlockScalar(valText, mapIndent)
      } else {
        obj[key] = parseScalar(valText)
      }
    }
    return obj
  }

  return parseNode(0)
}
