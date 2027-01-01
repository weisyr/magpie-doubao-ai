/**
 * 原生生图贴图交付：按 Muse 插件 v1.3.20 的客户端标准适配。
 *
 * 标准来源（用户最新版 Muse 插件 README「产物/Eta/Operit」段 +
 * index.mjs 交付状态机、lib/bridge.mjs detectClient）：
 *  - 图片统一存 /storage/emulated/0/Pictures/Magpie/；成功不贴存盘
 *    路径脚注、不重复正文、不附结构化附件/镜像重复副本；同图双
 *    格式只留一份；剥签名占位块（C2PA/XMP/EXIF）防网关防循环；
 *    超限/取不到如实说明不静默。
 *  - DSH Go / Operit2 / 未知客户端：正文 Markdown data URI 内嵌
 *    （![图片](data:...)），零工具调用；同时尝试直写共享目录，
 *    写失败不挡显示。
 *  - Eta：不渲染 Markdown 图片，show_image 只认本地路径。先直写
 *    Pictures/Magpie/，成功只调一次 show_image 出图片卡片；直写
 *    失败退 write_file 大块写入（一次 512KiB）+终端解码展示；
 *    write_file 没开/失败退终端 32KB 分片。旧版 Eta 或 show_image
 *    关着时存图并打开查看，成败如实说。工具须本轮声明才用。
 *  - 客户端识别按本轮请求实际声明的工具：show_image→Eta；
 *    package_proxy+use_package→Operit；DSH 工具/标记→DSH；
 *    识别不了不猜，走通用 Markdown 内嵌。
 *
 * 豆包侧差异：上游只给图片 URL，先下载字节（超时/大小上限/
 * content-type 与魔数校验）再按上面标准交付；下载失败/超限退回
 * 远程 URL Markdown 并如实说明。保留一句扣积分说明（成本透明），
 * 但不贴存盘路径脚注。Eta 交付的工具结果轮本地拦截收尾，不发
 * 上游、不重复生图、不重复正文。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const SHARED_IMAGE_DIR = '/storage/emulated/0/Pictures/Magpie'
const FALLBACK_IMAGE_DIR = '/storage/emulated/0/Download/magpie'

export const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
const INLINE_CAP = {
  dsh: 3 * 1024 * 1024,
  unknown: 3 * 1024 * 1024,
  operit: 16 * 1024 * 1024,
}
const INLINE_TOTAL_CAP = {
  dsh: 4 * 1024 * 1024,
  unknown: 4 * 1024 * 1024,
  operit: 16 * 1024 * 1024,
}
// Eta 工具传输上限（Muse 标准）：超 2MB 不走工具分片传输，
// 直写成功仍从磁盘展示，直写也失败才明说并给远程链接。
const ETA_TRANSFER_BYTES = 2 * 1024 * 1024
const ETA_CHUNK = 32768
const ETA_WRITE_CHUNK = 511 * 1024
const MAX_IMAGES = 4
const DELIVERY_TTL_MS = 10 * 60_000

const DSH_TOOLS = ['read', 'grep', 'glob', 'edit', 'write', 'bash', 'apply_patch', 'present']
const ETA_SIGNATURE_TOOLS = [
  'terminal', 'terminal_job', 'terminal_daemon',
  'read_file', 'write_file', 'edit_file', 'stat_file',
  'list_directory', 'glob_files', 'grep_files', 'read_image', 'show_image',
  'present_to_user', 'observe_screen', 'get_current_context',
  'search_apps', 'launch_app', 'skills_list', 'skills_read',
  'memory_get', 'memory_write', 'device_info', 'open_uri',
]
const OPERIT_SIGNATURE_TOOLS = ['package_proxy', 'use_package', 'package_wait', 'list_core_nodes', 'switch_core']

export function declaredToolNames(tools) {
  const names = []
  for (const tool of tools ?? []) {
    const name = tool?.function?.name ?? tool?.name
    if (typeof name === 'string' && name) names.push(name)
  }
  return names
}

function systemText(messages) {
  const parts = []
  for (const m of messages ?? []) {
    const role = String(m?.role || '').trim().toLowerCase()
    if (role !== 'system' && role !== 'developer') continue
    const c = m.content
    parts.push(typeof c === 'string' ? c
      : Array.isArray(c) ? c.map((p) => p?.text ?? '').join('\n') : '')
  }
  return parts.join('\n')
}

/**
 * 按本轮声明工具识别客户端（照 Muse bridge.detectClient 口径，
 * 贴图只需分清三端）：show_image→eta，package_proxy+use_package
 * →operit，Eta/DSH 签名工具与系统标记次之，识别不了 unknown。
 */
export function detectImageClient(tools, messages) {
  const names = new Set(declaredToolNames(tools))
  const sys = systemText(messages)
  if (names.has('package_proxy') && names.has('use_package')) return 'operit'
  if (names.has('show_image')) return 'eta'
  const etaSys = /phone_context|tool_routing|运行载体：Eta|Mangi-11\/Eta/.test(sys)
  const dshSys = /dsh-ui|dsh-go|\bDSH\b/.test(sys)
  const operitSys = /operit2?|com\.operit|package_proxy|use_package|\.operit\/|Available packages:/i.test(sys)
  if (operitSys && !etaSys && !dshSys) return 'operit'
  if (etaSys && !dshSys) return 'eta'
  if (dshSys && !etaSys) return 'dsh'
  if (OPERIT_SIGNATURE_TOOLS.some((n) => names.has(n))) return 'operit'
  const eta = ETA_SIGNATURE_TOOLS.filter((n) => names.has(n)).length
  const dsh = DSH_TOOLS.filter((n) => names.has(n)).length
  if (eta >= 2 && eta > dsh) return 'eta'
  if (dsh >= 2 && dsh > eta) return 'dsh'
  if (eta >= 1 && dsh === 0) return 'eta'
  if (dsh >= 1 && eta === 0) return 'dsh'
  return 'unknown'
}

// ---- 图片字节：魔数嗅探、尺寸、剥签名占位块、去重 ----

export function sniffImageMime(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? [])
  if (buf.length >= 8 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))) return 'image/gif'
  if (buf.length >= 2 && buf.toString('ascii', 0, 2) === 'BM') return 'image/bmp'
  return ''
}

const EXT_OF = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp' }

function imageSize(data, mime) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? [])
  try {
    if (mime === 'image/png' && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    if (mime === 'image/gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    }
    if (mime === 'image/webp' && buf.length >= 30) {
      const tag = buf.toString('ascii', 12, 16)
      if (tag === 'VP8X') {
        return {
          width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
          height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
        }
      }
      if (tag === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      }
      if (tag === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21)
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }
      }
    }
    if (mime === 'image/jpeg') {
      let off = 2
      while (off + 9 < buf.length && buf[off] === 0xff) {
        const marker = buf[off + 1]
        if (marker === 0xda) break
        const size = buf.readUInt16BE(off + 2)
        if (size < 2 || off + 2 + size > buf.length) break
        if ([0xc0, 0xc1, 0xc2].includes(marker)) {
          return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) }
        }
        off += 2 + size
      }
    }
  } catch { /* 尺寸只是去重辅助，读不出不挡交付 */ }
  return { width: 0, height: 0 }
}

/**
 * 剥 C2PA/XMP/EXIF 签名占位块（照 Muse stripMediaMetadata）：
 * 占位块大片零字节的 base64 会触发网关防循环，剥掉不伤画面。
 * 容器损坏/不认识原样返回。
 */
export function stripImageMetadata(data, mime = '') {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? [])
  const type = String(mime).toLowerCase()
  try {
    if (type === 'image/webp' || buf.toString('ascii', 8, 12) === 'WEBP') {
      if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF') return buf
      const parts = [buf.subarray(0, 12)]
      let off = 12; let total = 4; let dropped = false
      while (off + 8 <= buf.length) {
        const tag = buf.toString('ascii', off, off + 4)
        const size = buf.readUInt32LE(off + 4)
        const end = off + 8 + size + (size & 1)
        if (end > buf.length) return buf
        if (tag === 'C2PA' || tag === 'XMP ' || tag === 'EXIF') {
          dropped = true
        } else {
          const chunk = Buffer.from(buf.subarray(off, end))
          if (tag === 'VP8X' && chunk.length > 8) chunk[8] &= ~0x0c
          parts.push(chunk)
          total += end - off
        }
        off = end
      }
      if (!dropped || off !== buf.length) return buf
      const out = Buffer.concat(parts)
      out.writeUInt32LE(total, 4)
      return out
    }
    if (type === 'image/jpeg' || (buf[0] === 0xff && buf[1] === 0xd8)) {
      if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return buf
      const parts = [buf.subarray(0, 2)]
      let off = 2; let dropped = false
      while (off + 4 <= buf.length && buf[off] === 0xff) {
        const marker = buf[off + 1]
        if (marker === 0xda) break
        if (marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          parts.push(buf.subarray(off, off + 2)); off += 2; continue
        }
        const size = buf.readUInt16BE(off + 2)
        const end = off + 2 + size
        if (size < 2 || end > buf.length) return buf
        if (marker === 0xe1 || marker === 0xeb) dropped = true
        else parts.push(buf.subarray(off, end))
        off = end
      }
      if (!dropped) return buf
      parts.push(buf.subarray(off))
      return Buffer.concat(parts)
    }
    if (type === 'image/png' || buf.toString('ascii', 1, 4) === 'PNG') {
      if (buf.length < 8 || buf.toString('ascii', 1, 4) !== 'PNG') return buf
      const parts = [buf.subarray(0, 8)]
      let off = 8; let dropped = false
      while (off + 12 <= buf.length) {
        const size = buf.readUInt32BE(off)
        const tag = buf.toString('ascii', off + 4, off + 8)
        const end = off + 12 + size
        if (end > buf.length) return buf
        if (['caBX', 'eXIf', 'iTXt', 'zTXt', 'tEXt'].includes(tag)) dropped = true
        else parts.push(buf.subarray(off, end))
        off = end
        if (tag === 'IEND') break
      }
      if (!dropped) return buf
      if (off < buf.length) parts.push(buf.subarray(off))
      return Buffer.concat(parts)
    }
  } catch { return buf }
  return buf
}

const FORMAT_RANK = { 'image/jpeg': 0, 'image/png': 1, 'image/webp': 2, 'image/gif': 3, 'image/bmp': 4 }

function urlStem(url) {
  try {
    const name = new URL(url).pathname.split('/').pop() ?? ''
    return name.replace(/\.[a-z0-9]+$/i, '').trim().toLowerCase()
  } catch { return '' }
}

/**
 * 同图去重：字节哈希相同只留一份；同名主干/同尺寸的双格式
 * （如 WEBP+JPEG）只留一份，优先 JPEG> PNG> WEBP（照 Muse）。
 * 下载失败的条目（只有 URL）按 URL 去重后保留，交付时明说。
 */
export function dedupeImages(images) {
  const raw = [...(images ?? [])]
  // 先按字节哈希/URL 精确去重（同图三份时双格式吸收会漏掉第三份）
  const seenHash = new Set()
  const seenUrl = new Set()
  const list = raw.filter((img) => {
    if (img?.hash && seenHash.has(img.hash)) return false
    if (img?.url && seenUrl.has(img.url)) return false
    if (img?.hash) seenHash.add(img.hash)
    if (img?.url) seenUrl.add(img.url)
    return true
  })
  const order = list.map((_, i) => i)
    .sort((a, b) => (FORMAT_RANK[list[a]?.mime] ?? 5) - (FORMAT_RANK[list[b]?.mime] ?? 5) || a - b)
  const kept = []
  for (const i of order) {
    const img = list[i]
    const host = kept.find((k) => {
      if (img.hash && k.img.hash && img.hash === k.img.hash) return true
      if (img.url && k.img.url && img.url === k.img.url) return true
      if (!img.data?.length || !k.img.data?.length) return false
      if (k.absorbed.has(img.mime)) return false
      const stem = urlStem(img.url)
      if (stem.length >= 3 && stem === urlStem(k.img.url)) return true
      return img.width > 0 && img.height > 0
        && img.width === k.img.width && img.height === k.img.height
        && img.mime !== k.img.mime
    })
    if (host) { host.absorbed.add(img.mime); continue }
    kept.push({ img, index: i, absorbed: new Set() })
  }
  kept.sort((a, b) => a.index - b.index)
  let imgs = kept.map((k) => k.img)
  // 原生生图事件里混着头像/图标/缩略图（Eta 实测：4 张里一张是
  // 聊天气泡头像、其余是同图不同尺寸，全部贴出来还破图）。
  // 有大图时丢掉小图；同宽高比的尺寸变体只留最大的一张。
  const isLarge = (i) => i.data?.length >= 25 * 1024 && Math.max(i.width || 0, i.height || 0) >= 512
  if (imgs.some(isLarge)) {
    imgs = imgs.filter((i) => !i.data?.length || isLarge(i))
    const byRatio = new Map()
    for (const i of imgs) {
      if (!i.width || !i.height) continue
      const key = (i.width / i.height).toFixed(2)
      const prev = byRatio.get(key)
      if (!prev || i.data.length > prev.data.length) byRatio.set(key, i)
    }
    if (byRatio.size) imgs = imgs.filter((i) => !i.width || !i.height || byRatio.get((i.width / i.height).toFixed(2)) === i)
  }
  // 一次原生生图只交付一张：事件里其余的是头像/变体/预览，
  // 全贴出来就是一排破图（Eta 实测）。留字节最大的一张大图；
  // 没有大图时留最大的一张，不编造。
  const withData = imgs.filter((i) => i.data?.length)
  if (withData.length > 1) {
    const best = [...withData].sort((a, b) => b.data.length - a.data.length)[0]
    imgs = [best, ...imgs.filter((i) => !i.data?.length)]
  }
  return imgs.slice(0, MAX_IMAGES)
}

/**
 * 下载一张生成图：超时、大小上限、content-type 与魔数双校验。
 * 失败不抛错，返回 {url, error} 交交付层退远程 URL 明说。
 */
export async function downloadImage(url, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const maxBytes = opts.maxBytes ?? MAX_DOWNLOAD_BYTES
  const timeoutMs = opts.timeoutMs ?? 30_000
  try {
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)
    const response = await fetchImpl(url, { signal })
    if (!response?.ok) return { url, error: `下载失败（HTTP ${response?.status ?? '无响应'}）` }
    const declared = Number(response.headers?.get?.('content-length') || 0)
    if (declared > maxBytes) return { url, error: `图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限` }
    const contentType = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase()
    let data = Buffer.from(await response.arrayBuffer())
    if (data.length > maxBytes) return { url, error: `图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限` }
    const mime = sniffImageMime(data)
    if (!mime) return { url, error: '下载到的内容不是可识别的图片' }
    if (contentType && !contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
      return { url, error: `下载到的内容类型是 ${contentType}，不是图片` }
    }
    data = stripImageMetadata(data, mime)
    const { width, height } = imageSize(data, mime)
    return {
      url,
      data,
      mime,
      ext: EXT_OF[mime] ?? 'jpg',
      width,
      height,
      hash: createHash('sha256').update(data).digest('hex'),
    }
  } catch (error) {
    return { url, error: `下载失败（${String(error?.message || error).slice(0, 80)}）` }
  }
}

export async function downloadImages(urls, opts = {}) {
  const list = [...new Set(urls ?? [])].slice(0, MAX_IMAGES * 2)
  const fetched = await Promise.all(list.map((url) => downloadImage(url, opts)))
  return dedupeImages(fetched)
}

// ---- 直写共享目录 ----

function imageFileName(img) {
  const hash = (img.hash || createHash('sha256').update(img.data ?? img.url ?? '').digest('hex')).slice(0, 16)
  return `doubao-${hash}.${img.ext || EXT_OF[img.mime] || 'jpg'}`
}

/**
 * 直写 Pictures/Magpie/（失败退 Download/magpie）。同图哈希命名，
 * 重建同一回复复用同一文件不产生副本。返回落盘路径或 ''。
 */
export function directSaveImage(img, opts = {}) {
  if (!img?.data?.length) return ''
  const dirs = opts.dirs ?? (process.env.DOUBAO_IMAGE_DIR
    ? [process.env.DOUBAO_IMAGE_DIR]
    : process.env.NODE_TEST_CONTEXT ? [] : [SHARED_IMAGE_DIR, FALLBACK_IMAGE_DIR])
  const name = imageFileName(img)
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true })
      const dest = path.join(dir, name)
      if (!existsSync(dest) || statSync(dest).size < img.data.length - 2) {
        writeFileSync(dest, img.data)
      }
      if (statSync(dest).size >= img.data.length - 2) return dest
    } catch { /* 换下一个目录，都不行返回空，交付层明说 */ }
  }
  return ''
}

// ---- 回复正文清理与拼装 ----

/** 剥掉正文里已有的图片 markdown/裸图片 URL，交付只贴一份。 */
export function cleanNativeText(content, urls = []) {
  let text = String(content ?? '')
  text = text.replace(/!\[[^\]]*\]\(\s*(?:https?:\/\/|data:)[^)\s]+\s*\)/g, '')
  for (const url of urls) text = text.split(url).join('')
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

export function costNote(type) {
  return type === 'tool-fallback'
    ? '客户端生图工具失败，已用豆包原生生图（Seedream）兜底生成，会扣豆包积分。'
    : '已用豆包原生生图（Seedream）生成，会扣豆包积分。'
}

function remoteMarkdown(img) {
  const url = String(img.url).replace(/\(/g, '%28').replace(/\)/g, '%29')
  return `![图片](${url})`
}

/**
 * DSH / Operit / 未知客户端交付：正文 data URI 内嵌 + 尝试直写。
 * 下载失败/超内嵌上限退远程 URL markdown 并明说；不贴存盘脚注、
 * 不附结构化附件。返回 {text, toolCall:null}。
 */
export function inlineImageReply({ content, images, type, client, saveOpts }) {
  const cap = INLINE_CAP[client] ?? INLINE_CAP.unknown
  const totalCap = INLINE_TOTAL_CAP[client] ?? INLINE_TOTAL_CAP.unknown
  const parts = []
  const text = cleanNativeText(content, images.map((i) => i.url))
  if (text) parts.push(text)
  let inlineBytes = 0
  for (const img of images) {
    if (!img.data?.length) {
      parts.push(remoteMarkdown(img))
      parts.push(`（图片没能取回本地${img.error ? `：${img.error}` : ''}，已退回远程链接显示，链接可能过期。）`)
      continue
    }
    directSaveImage(img, saveOpts) // 写失败不挡显示，成功也不贴脚注
    if (img.data.length <= cap && inlineBytes + img.data.length <= totalCap) {
      inlineBytes += img.data.length
      parts.push(`![图片](data:${img.mime};base64,${img.data.toString('base64')})`)
    } else {
      parts.push(remoteMarkdown(img))
      parts.push('（图片体积超过内嵌上限，已退回远程链接显示，链接可能过期。）')
    }
  }
  parts.push(costNote(type))
  return { text: parts.join('\n\n'), toolCall: null }
}

// ---- Eta 交付状态机 ----

const deliveriesByCall = new Map()
const deliveryTombstones = new Map()

function pruneDeliveries() {
  const now = Date.now()
  for (const [id, s] of deliveriesByCall) if (now - s.at > DELIVERY_TTL_MS) deliveriesByCall.delete(id)
  for (const [id, t] of deliveryTombstones) if (now - t.at > DELIVERY_TTL_MS) deliveryTombstones.delete(id)
}

export function toolCallOf(name, args) {
  return {
    id: `call_${randomUUID().replaceAll('-', '').slice(0, 24)}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  }
}

const etaShowable = (img) => /^image\/(jpeg|png|webp|gif|bmp)$/i.test(img?.mime ?? '')

function etaTarget(img) {
  return `${SHARED_IMAGE_DIR}/${imageFileName(img)}`
}

function etaSaveCall(state, img, chunkIndex, target, openAfter) {
  const base64 = img.data.toString('base64')
  const chunks = Math.ceil(base64.length / ETA_CHUNK)
  const piece = base64.slice(chunkIndex * ETA_CHUNK, (chunkIndex + 1) * ETA_CHUNK)
  const tmp = `$HOME/.doubao-img-${target.split('/').pop()}.b64`
  let command
  if (chunkIndex + 1 < chunks) {
    command = `${chunkIndex === 0 ? `rm -f "${tmp}"; ` : ''}printf %s '${piece}' >> "${tmp}" && echo chunk:${chunkIndex + 1}/${chunks}`
  } else {
    const expected = Math.floor(base64.length * 3 / 4)
    const name = target.split('/').pop()
    command = `${chunks === 1 ? `printf %s '${piece}' > "${tmp}" && ` : `printf %s '${piece}' >> "${tmp}" && `}`
      + `for d in '${SHARED_IMAGE_DIR}' '${FALLBACK_IMAGE_DIR}' "$HOME/magpie-images"; do `
      + `if mkdir -p "$d" 2>/dev/null && base64 -d "${tmp}" > "$d/${name}" 2>/dev/null && `
      + `[ "$(wc -c < "$d/${name}")" -ge ${expected - 2} ]; then `
      + `echo "saved:$d/${name}"; am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file://$d/${name}" >/dev/null 2>&1; `
      + `${openAfter ? `am start -a android.intent.action.VIEW -d "file://$d/${name}" -t '${img.mime}' >/dev/null 2>&1 && echo opened:ok || echo opened:fail; ` : ''}`
      + `rm -f "${tmp}"; exit 0; fi; done; echo save-failed >&2; exit 1`
  }
  return { call: toolCallOf('terminal', { environment: 'android', command }), chunks }
}

function etaDecodeCall(state, img, target, openAfter) {
  const base64 = img.data.toString('base64')
  const expected = Math.floor(base64.length * 3 / 4)
  const name = target.split('/').pop()
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
  const srcs = [state.tmpPath, state.tmpRel].filter(Boolean).map(q).join(' ')
  const command =
    `src=""; for f in ${srcs} "$HOME/${state.tmpRel}"; do if [ -f "$f" ]; then src="$f"; break; fi; done; `
    + `[ -n "$src" ] || { echo save-failed >&2; exit 1; }; `
    + `for d in '${SHARED_IMAGE_DIR}' '${FALLBACK_IMAGE_DIR}' "$HOME/magpie-images"; do `
    + `if mkdir -p "$d" 2>/dev/null && base64 -d "$src" > "$d/${name}" 2>/dev/null && `
    + `[ "$(wc -c < "$d/${name}")" -ge ${expected - 2} ]; then `
    + `echo "saved:$d/${name}"; am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file://$d/${name}" >/dev/null 2>&1; `
    + `${openAfter ? `am start -a android.intent.action.VIEW -d "file://$d/${name}" -t '${img.mime}' >/dev/null 2>&1 && echo opened:ok || echo opened:fail; ` : ''}`
    + `rm -f "$src"; exit 0; fi; done; echo save-failed >&2; exit 1`
  return toolCallOf('terminal', { environment: 'android', command })
}

function etaOpenAfter(state, img) {
  return !(state.showImage && etaShowable(img))
}

function etaSummary(state) {
  const parts = []
  if (state.showFailed) parts.push(`${state.showFailed} 张图片对话内展示失败，已存到手机，可在相册或文件里查看。`)
  if (state.openFailed) parts.push('图片已存到手机，打开查看失败，可在相册或文件里查看。')
  if (state.failed) parts.push(`${state.failed} 张图片没能存到手机展示（工具未开启或直写被拒）。`)
  for (const img of state.remoteOnly) {
    parts.push(`有图片没能取回本地${img.error ? `（${img.error}）` : ''}，远程链接：${img.url}（可能过期）。`)
  }
  return parts.length ? `（${parts.join('')}）` : '图片已生成。'
}

/** 开始交付 files[state.index]；返回 tool_call 或 null（已消费）。 */
function etaBeginFile(state) {
  const img = state.files[state.index]
  state.chunkIndex = 0
  state.directShow = false
  state.paths[state.index] = state.reusePath || etaTarget(img)
  state.reusePath = ''
  state.tmpRel = `.doubao-img-${state.paths[state.index].split('/').pop()}.b64`
  state.tmpPath = ''
  if (state.direct) {
    const saved = directSaveImage(img, state.saveOpts)
    if (saved) {
      state.paths[state.index] = saved
      if (state.showImage && etaShowable(img)) {
        state.stage = 'eta-show'
        state.directShow = true
        const call = toolCallOf('show_image', { path: saved })
        deliveriesByCall.set(call.id, state)
        return call
      }
      if (etaOpenAfter(state, img) && state.hasTerminal) {
        state.stage = 'eta-open'
        const call = toolCallOf('terminal', {
          environment: 'android',
          command: `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file://${saved}" >/dev/null 2>&1; am start -a android.intent.action.VIEW -d "file://${saved}" -t '${img.mime}' >/dev/null 2>&1 && echo opened:ok || echo opened:fail`,
        })
        deliveriesByCall.set(call.id, state)
        return call
      }
      state.savedOnly++
      return null
    }
    state.direct = false
    state.directFellBack = true
  }
  // 工具传输：write_file 需 terminal 解码；超 2MB 不走工具传输
  const canTransfer = img.data.length <= ETA_TRANSFER_BYTES
  if (!canTransfer || (!state.useWrite && !state.hasTerminal)) {
    state.failed++
    state.remoteOnly.push({ url: img.url, error: canTransfer ? '直写被拒且展示工具未开启' : '图片超过 2MB 且直写被拒' })
    return null
  }
  let call
  if (state.useWrite) {
    state.stage = 'eta-write'
    call = toolCallOf('write_file', {
      environment: 'android',
      path: state.tmpRel,
      content: img.data.toString('base64').slice(0, ETA_WRITE_CHUNK),
      append: false,
    })
  } else {
    state.stage = 'eta-save'
    call = etaSaveCall(state, img, 0, state.paths[state.index], etaOpenAfter(state, img)).call
  }
  deliveriesByCall.set(call.id, state)
  return call
}

function etaNextStep(state) {
  while (state.index + 1 < state.files.length) {
    state.index++
    const call = etaBeginFile(state)
    if (call) return { text: '', toolCall: call }
  }
  return { text: etaSummary(state), toolCall: null }
}

/**
 * Eta 交付第一步：直写成功只调一次 show_image；无 show_image
 * 存图打开；都无路则正文说明 + 远程链接。firstText 是上游正文
 * 清理后 + 扣积分说明，随第一步发出，收尾不重复。
 */
export function startEtaImageDelivery({ content, images, type, declaredNames, saveOpts }) {
  pruneDeliveries()
  const text = cleanNativeText(content, images.map((i) => i.url))
  const firstText = [text, costNote(type)].filter(Boolean).join('\n\n')
  const files = images.filter((i) => i.data?.length)
  const remoteOnly = images.filter((i) => !i.data?.length)
  if (!files.length) {
    const notes = remoteOnly.map((img) =>
      `图片没能取回本地${img.error ? `（${img.error}）` : ''}，远程链接：${img.url}（可能过期）。`)
    return { text: [firstText, ...notes].join('\n\n'), toolCall: null }
  }
  const names = new Set(declaredNames ?? [])
  const state = {
    at: Date.now(),
    stage: 'eta-save',
    index: 0,
    chunkIndex: 0,
    files,
    paths: [],
    remoteOnly,
    showImage: names.has('show_image'),
    hasTerminal: names.has('terminal'),
    useWrite: names.has('write_file') && names.has('terminal'),
    direct: true,
    directShow: false,
    directFellBack: false,
    reusePath: '',
    tmpRel: '',
    tmpPath: '',
    shown: 0,
    savedOnly: 0,
    failed: 0,
    showFailed: 0,
    openFailed: 0,
    saveOpts,
  }
  let firstCall = null
  while (state.index < state.files.length && !firstCall) {
    firstCall = etaBeginFile(state)
    if (!firstCall) state.index++
  }
  if (!firstCall) {
    const summary = etaSummary(state)
    const savedNote = state.savedOnly && !state.showImage
      ? '（图片已存到手机相册 Pictures/Magpie，当前 Eta 没开 show_image，对话里显示不了。）'
      : ''
    return { text: [firstText, summary, savedNote].filter(Boolean).join('\n\n'), toolCall: null }
  }
  return { text: firstText, toolCall: firstCall }
}

function toolResultText(message) {
  const c = message?.content
  return typeof c === 'string' ? c
    : Array.isArray(c) ? c.map((p) => p?.text ?? '').join(' ') : ''
}

function toolResultFailed(message) {
  const text = toolResultText(message)
  try {
    const o = JSON.parse(text)
    if (o && typeof o === 'object') {
      if (o.ok === true) return false
      if (o.ok === false) return true
      if (typeof o.exit_code === 'number') return o.exit_code !== 0
      if (o.error) return true
    }
  } catch { /* 非 JSON 按文本判 */ }
  return /"error"\s*:\s*"|"ok"\s*:\s*false|"exit_code"\s*:\s*-?[1-9]|save-failed|opened:fail|\berror\b[^\n]{0,40}\b(failed|denied)\b|tool (call )?failed|permission denied|失败|错误/i
    .test(text)
}

/**
 * 拦截 Eta 交付工具结果轮：本地推进状态机，不发上游。
 * 返回 {text, toolCall} 一步，或 undefined（不是交付轮）。
 * 状态丢了（插件重启）但尾随结果是我们发出的 show_image/
 * write_file/terminal（路径带 doubao- 哈希名或 .doubao-img- 标记）
 * 时本地收尾明说，绝不重新生图。
 */
export function advanceImageDelivery(conversation) {
  if (!Array.isArray(conversation) || !conversation.length) return undefined
  const tail = []
  for (let i = conversation.length - 1; i >= 0 && conversation[i]?.role === 'tool'; i--) {
    tail.unshift(conversation[i])
  }
  if (!tail.length) return undefined
  pruneDeliveries()
  for (const msg of tail) {
    const callId = msg.tool_call_id
    const tomb = callId ? deliveryTombstones.get(callId) : null
    if (tomb) return tomb.payload
    const state = callId ? deliveriesByCall.get(callId) : null
    if (!state) continue
    deliveriesByCall.delete(callId)
    state.at = Date.now()
    const img = state.files[state.index]
    let payload
    if (toolResultFailed(msg) && state.stage === 'eta-show' && state.directShow) {
      // 直写文件 Eta 读不了：退 write_file 重做同一路径，不产生副本
      state.direct = false
      state.directFellBack = true
      state.reusePath = state.paths[state.index]
      const call = etaBeginFile(state)
      payload = call ? { text: '', toolCall: call } : (state.showFailed++, etaNextStep(state))
    } else if (state.stage === 'eta-open') {
      const raw = toolResultText(msg)
      if (/opened:ok/.test(raw)) { /* 已打开，成功不贴脚注 */ }
      else if (/opened:fail/.test(raw) || toolResultFailed(msg)) state.openFailed++
      else state.savedOnly++
      payload = etaNextStep(state)
    } else if (toolResultFailed(msg) && state.stage === 'eta-write') {
      state.useWrite = false
      const call = etaBeginFile(state)
      payload = call ? { text: '', toolCall: call } : etaNextStep(state)
    } else if (toolResultFailed(msg) && state.stage === 'eta-show') {
      state.showFailed++
      payload = etaNextStep(state)
    } else if (toolResultFailed(msg) && (state.stage === 'eta-save' || state.stage === 'eta-decode')) {
      state.failed++
      state.remoteOnly.push({ url: img.url, error: '存图到手机失败' })
      payload = etaNextStep(state)
    } else if (state.stage === 'eta-write') {
      const raw = toolResultText(msg)
      const m = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw)
      if (m) {
        try { state.tmpPath = JSON.parse(`"${m[1]}"`) } catch { /* 路径解析不了用相对名兜底 */ }
      }
      const base64 = img.data.toString('base64')
      if ((state.chunkIndex + 1) * ETA_WRITE_CHUNK < base64.length) {
        state.chunkIndex++
        const call = toolCallOf('write_file', {
          environment: 'android',
          path: state.tmpRel,
          content: base64.slice(state.chunkIndex * ETA_WRITE_CHUNK, (state.chunkIndex + 1) * ETA_WRITE_CHUNK),
          append: true,
        })
        deliveriesByCall.set(call.id, state)
        payload = { text: '', toolCall: call }
      } else {
        state.stage = 'eta-decode'
        const call = etaDecodeCall(state, img, state.paths[state.index], etaOpenAfter(state, img))
        deliveriesByCall.set(call.id, state)
        payload = { text: '', toolCall: call }
      }
    } else if (state.stage === 'eta-save'
      && (state.chunkIndex + 1) * ETA_CHUNK < img.data.toString('base64').length) {
      state.chunkIndex++
      const next = etaSaveCall(state, img, state.chunkIndex, state.paths[state.index], etaOpenAfter(state, img))
      deliveriesByCall.set(next.call.id, state)
      payload = { text: '', toolCall: next.call }
    } else if (state.stage === 'eta-save' || state.stage === 'eta-decode') {
      const raw = toolResultText(msg)
      const saved = /saved:(\/[^\s"\\]+)/.exec(raw.replace(/\\\//g, '/'))
      if (saved) state.paths[state.index] = saved[1]
      if (/opened:fail/.test(raw)) state.openFailed++
      if (state.showImage && etaShowable(img)) {
        state.stage = 'eta-show'
        state.directShow = false
        const call = toolCallOf('show_image', { path: state.paths[state.index] })
        deliveriesByCall.set(call.id, state)
        payload = { text: '', toolCall: call }
      } else {
        payload = etaNextStep(state)
      }
    } else if (state.stage === 'eta-show') {
      state.shown++
      payload = etaNextStep(state)
    } else {
      payload = { text: etaSummary(state), toolCall: null }
    }
    if (callId) deliveryTombstones.set(callId, { at: Date.now(), payload })
    return payload
  }
  // 状态不在内存（插件重启/过期）：认我们发出的交付调用形状，
  // 本地收尾，不上游、不重新生图。普通 show_image（用户本地图）
  // 路径不带 doubao- 哈希名，不拦截。
  const calls = new Map()
  for (const message of conversation) {
    for (const call of message?.tool_calls ?? []) {
      if (call?.id) calls.set(call.id, call.function ?? {})
    }
  }
  for (const msg of tail) {
    const call = calls.get(msg.tool_call_id) ?? {}
    const args = String(call.arguments ?? '')
    const ours = (call.name === 'show_image' && /Pictures\/Magpie\/doubao-[0-9a-f]{16}\./.test(args))
      || (call.name === 'write_file' && args.includes('.doubao-img-'))
      || (call.name === 'terminal' && args.includes('.doubao-img-'))
    if (!ours) continue
    const failed = toolResultFailed(msg)
    return {
      text: failed
        ? '（图片展示这一步失败了，图已生成并扣过积分，不重复生成；可在手机相册 Pictures/Magpie 里查看，或再说一次「豆包生图 + 描述」重画。）'
        : '图片已生成。',
      toolCall: null,
    }
  }
  return undefined
}

/**
 * 原生生图交付总入口：下载 → 去重 → 按客户端标准交付。
 * 无图时返回明确未返回说明（不编造）。
 */
export async function deliverNativeImages({ content, urls, type, client, declaredNames, downloadOpts, saveOpts }) {
  const list = [...new Set(urls ?? [])]
  const text = cleanNativeText(content, list)
  if (!list.length) {
    const note = type === 'tool-fallback'
      ? '客户端生图工具失败，豆包原生生图兜底也未返回图片，没有可用的图。可以换个描述再试，或说「豆包生图 + 描述」重试。'
      : '豆包原生生图未返回图片，没有可用的图。可以换个描述再试。'
    return { text: text ? `${text}\n\n${note}` : note, toolCall: null }
  }
  const images = await downloadImages(list, downloadOpts)
  if (client === 'eta') {
    return startEtaImageDelivery({ content, images, type, declaredNames, saveOpts })
  }
  return inlineImageReply({ content, images, type, client, saveOpts })
}

export const _internal = { imageFileName, imageSize, etaSummary, ETA_CHUNK, ETA_WRITE_CHUNK }
