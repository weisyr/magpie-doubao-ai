/**
 * 豆包原生生图（Seedream）兜底与显式触发。
 *
 * 背景：正常工具协议轮次的 preamble 明确要求模型不要用内置工具，
 * 所以豆包自带生图被关掉；客户端生图工具又可能失败（Eta 真机实测：
 * 工具调用失败、没有返回可用结果，模型只能道歉）。这里给两条窄路：
 *
 *  1. 显式触发词：用户最新一句话带「豆包生图 / 用豆包画 / 豆包画图 /
 *     原生生图 / Seedream」才走原生生图。普通「画一只猫」不触发，
 *     仍先走客户端工具——原生生图一张约十几积分，批量很贵，
 *     不能默认每轮烧积分。
 *  2. 工具失败兜底：最新一轮是图片类工具结果且明确失败时，
 *     用原提示词自动走一次原生生图。只兜底一次，成功结果不触发。
 *
 * 生图轮次新开豆包会话、只发纯文本指令，不带 preamble/工具目录/
 * 系统提示，不登记 registry、不进 delta 复用，避免污染工具协议会话。
 *
 * 图片捕获形状未真机验证：豆包原生生图在事件流里的确切块形状
 * （block_type / 字段名）没有实测样本，这里用通用扫描兜底——
 * 递归扫原始事件里所有字符串，认图片扩展名与豆包/TOS CDN 域名，
 * 去重并排除头像/图标/用户输入附件。真机拿到样本后应收紧为
 * 按块类型精确提取。
 */

export const NATIVE_IMAGE_TRIGGERS = ['豆包生图', '用豆包画', '豆包画图', '原生生图', 'Seedream', 'seedream']

const TRIGGER_RE = /(?:豆包生图|用豆包画|豆包画图|原生生图|seedream)/gi

const IMAGE_TOOL_RE = /(?:image|img|picture|photo|生图|画图|绘图|图片生成|生成图片)/i
const IMAGE_TOOL_NAME_RE = /^(?:.*[_-])?(?:generate[_-]?image|image[_-]?generation|image[_-]?gen|draw|paint)(?:[_-].*)?$/i

const FAILURE_RE = /(?:失败|错误|报错|异常|没有返回|无可用结果|未返回|调用失败|生成失败|error|failed|failure|exception|timeout|timed?\s*out|unavailable|no\s+(?:usable\s+)?result)/i
const SUCCESS_HINT_RE = /(?:成功|已生成|生成完成|success|generated|https?:\/\/\S+\.(?:png|jpe?g|webp|gif))/i

function textOf(message) {
  return String(message?.content ?? '')
}

function stripTriggers(text) {
  return String(text ?? '')
    .replace(TRIGGER_RE, ' ')
    .replace(/^[\s：:，,、。.!！?？\-—]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 语句理解：判断用户是不是在要求「用豆包自己的生图能力生图」。
 *
 * 本地规则理解，不调模型——调模型判意图要多耗一轮额度、多等几秒，
 * 还可能被审核。规则看三件事：①提到豆包/Seedream/原生能力；
 * ②有生图动作（画/生成/出图/生图）；③是请求句式（用/让/叫/请/
 * 给我/帮我/直接…），不是提问、讨论、抱怨或否定。
 *
 * 不触发的典型：普通「画一只猫」（没提豆包，先走客户端工具）、
 * 「豆包生图能力怎么样/额度多少」（提问）、「不要用豆包生图」
 * （否定）、「豆包插件生图不行」（抱怨陈述）。
 */
const INTENT_NEGATION_RE = /(?:不要|别|不用|禁止|别用|不用了)[^，。；]{0,10}(?:豆包|seedream|原生)[^，。；]{0,10}(?:生图|画图|画|生成|出图)/i
const INTENT_QUESTION_RE = /(?:豆包|seedream|原生)[^。！？]{0,16}(?:生图|画图|绘图)[^。！？]{0,16}(?:怎么样|如何|多少|额度|消耗|贵不贵|能[^。！？]{0,6}吗|可以[^。！？]{0,6}吗|行不行|为什么|怎么(?:用|实现|触发)|区别|对比|好用吗)/i
const INTENT_COMPLAINT_RE = /(?:豆包|seedream)[^。！？]{0,12}(?:生图|画图)[^。！？]{0,8}(?:不行|不能|失败|没用|不好用|用不了)/i
const INTENT_PATTERNS = [
  // 用/让/叫/请/靠/走/改用 + 豆包/Seedream/原生 + 生图动作
  /(?:用|让|叫|请|靠|走|通过|直接用|改用|换成|换用)[^，。；]{0,8}(?:豆包|seedream|原生)[^，。；]{0,14}(?:生图|画图|绘图|出图|做图|生成|画)/i,
  // 豆包的生图能力/功能 + 画/生成/给我/帮我
  /(?:豆包|seedream)(?:的)?(?:生图|画图|绘图)(?:能力|功能)?[^，。；]{0,12}(?:画|生成|做|来|给我|帮我)/i,
  // 豆包直接当主语下命令：豆包画一张… / 豆包生成… / 豆包出图…
  /^(?:请)?(?:豆包|seedream)(?:直接|来)?(?:画|生成|出图|生图|做图)/i,
  // 豆包 + 给我/帮我/来 + 画/生成/出
  /(?:豆包|seedream)[^，。；]{0,8}(?:给我|帮我|来)[^，。；]{0,8}(?:画|生成|出图|做图)/i,
  // 不要工具 + 豆包/原生/自己 + 画/生图
  /不要(?:用)?(?:工具|生图工具)[^。；]{0,16}(?:豆包|原生|自己)[^，。；]{0,14}(?:画|生图|生成|出图)/i,
  // 用/走原生能力画图
  /(?:用|走)原生(?:生图|画图|绘图|能力)[^，。；]{0,10}(?:画|生成|出图|生图)?/i,
]

/** 从意图句里剥掉「用豆包…画/生成」外壳，剩下画面描述。 */
function promptFromIntent(text) {
  let s = String(text ?? '')
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
  s = s.replace(/^[\s\S]{0,60}?(?:豆包|seedream|原生)[^，。；：:]{0,20}?(?:生图|画图|绘图|出图|做图|生成(?:一张|一幅|个)?(?:图片|图)?|画(?:一张|一幅|个)?)/i, ' ')
  s = stripTriggers(s)
  s = s.replace(/^(?:内容是|画面是|画的是|生成|画|来一张|一张|一幅)\s*[：:，,]?\s*/, '')
  return s.replace(/\s+/g, ' ').trim()
}

export function detectNativeImageIntent(text) {
  let s = String(text ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ').trim()
  // DSH/Eta 会在用户原话后面拼注入内容（技能目录、上下文说明等），
  // 整段一起判容易被注入里的否定/提问句式误伤。只判含豆包生图
  // 意思的那一行（没有就判第一行），描述也只从那一行剥。
  const lines = s.split(/\n+/).map((x) => x.trim()).filter(Boolean)
  const hitLine = lines.find((x) => /(?:豆包|seedream|原生)/i.test(x) && /(?:生图|画图|绘图|出图|生成|画)/.test(x))
  if (hitLine) s = hitLine
  if (!s) return undefined
  if (INTENT_NEGATION_RE.test(s)) return undefined
  if (INTENT_COMPLAINT_RE.test(s)) return undefined
  const explicit = (() => { TRIGGER_RE.lastIndex = 0; return TRIGGER_RE.test(s) })()
  const intent = INTENT_PATTERNS.some((re) => re.test(s))
  if (!explicit && !intent) return undefined
  // 提问/讨论句式不触发；但同句带明确请求动作（给我画/帮我生成）时以请求为准
  if (INTENT_QUESTION_RE.test(s) && !/(?:给我|帮我|直接|现在)[^，。；]{0,10}(?:画|生成|出图|生图)/.test(s)) return undefined
  const prompt = intent ? promptFromIntent(s) : stripTriggers(s)
  if (!prompt) return { type: 'trigger', prompt: '', needsPrompt: true }
  return { type: 'trigger', prompt }
}

function promptFromArguments(raw) {
  if (!raw) return ''
  let args = raw
  if (typeof raw === 'string') {
    try { args = JSON.parse(raw) } catch { return '' }
  }
  if (!args || typeof args !== 'object') return ''
  for (const key of ['prompt', 'description', 'text', 'query', 'input', 'instruction']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim()
  }
  return ''
}

function isImageTool(name, argsRaw) {
  const toolName = String(name ?? '')
  if (!toolName) return false
  // 贴图交付工具（show_image/write_file/terminal）失败不是生图失败，
  // 不能触发兜底重画——那会重复扣积分。交付轮由 image-delivery 拦截。
  if (/^(?:show_image|write_file|terminal)$/i.test(toolName)) return false
  if (IMAGE_TOOL_RE.test(toolName) || IMAGE_TOOL_NAME_RE.test(toolName)) return true
  // 工具名不像生图、但参数带 prompt 也不能乱认——很多工具都有 prompt。
  // 只有名字带 generate/draw/paint 且参数有 prompt 时才算。
  return /(?:generate|draw|paint|create)/i.test(toolName) && Boolean(promptFromArguments(argsRaw))
}

function toolResultFailed(text) {
  const value = String(text ?? '').trim()
  if (!value) return true // 空结果 = 没有返回可用结果
  if (!FAILURE_RE.test(value)) return false
  // 带图片链接/明确成功字样的不算失败，哪怕文案里提了「错误」二字
  if (SUCCESS_HINT_RE.test(value) && !/(?:失败|调用失败|生成失败|failed|error)/i.test(value)) return false
  return true
}

/**
 * 判断本轮是否走豆包原生生图。
 *
 * @param {Array} conversation 归一化对话（不含 system/developer）
 * @returns {{type:'trigger'|'tool-fallback', prompt:string, needsPrompt?:boolean}|undefined}
 */
export function detectNativeImage(conversation) {
  if (!Array.isArray(conversation) || !conversation.length) return undefined
  const last = conversation[conversation.length - 1]

  // 工具失败兜底优先：最新一轮是尾随的 tool 结果
  if (last?.role === 'tool') {
    const trailing = []
    for (let i = conversation.length - 1; i >= 0 && conversation[i].role === 'tool'; i--) {
      trailing.unshift(conversation[i])
    }
    // tool_call_id -> {name, arguments}
    const calls = new Map()
    for (const message of conversation) {
      for (const call of message?.tool_calls ?? []) {
        if (call?.id) calls.set(call.id, call.function ?? {})
      }
    }
    for (const result of trailing) {
      const call = calls.get(result.tool_call_id) ?? {}
      if (!isImageTool(call.name, call.arguments)) continue
      if (!toolResultFailed(textOf(result))) continue
      let prompt = promptFromArguments(call.arguments)
      if (!prompt) {
        for (let i = conversation.length - 1; i >= 0; i--) {
          if (conversation[i].role === 'user' && textOf(conversation[i]).trim()) {
            prompt = stripTriggers(textOf(conversation[i]))
            break
          }
        }
      }
      if (prompt) return { type: 'tool-fallback', prompt }
      return { type: 'tool-fallback', prompt: '', needsPrompt: true }
    }
    return undefined
  }

  // 只看最新一条实质 user 消息：客户端可能在原话后面再拼一条
  // 纯注入的 user 消息（system-reminder 等），跳过它往前找一句。
  for (let i = conversation.length - 1; i >= 0; i--) {
    const m = conversation[i]
    if (m?.role !== 'user') break
    const cleaned = textOf(m).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim()
    if (!cleaned) continue
    const hit = detectNativeImageIntent(cleaned)
    if (hit) return hit
    // 最新一条是客户端拼的上下文/续轮说明、原话在前一条 user 里时，
    // 继续往前找；只找尾随的 user 段，不翻旧轮次。
  }
  return undefined
}

/** 生图轮次发给上游的纯文本指令：明确要求用内置生图，不要只给提示词。 */
export function nativeImagePrompt(prompt) {
  // 真机教训（2027-01-01）：带「内置生图能力（Seedream）/不要只回复文字」
  // 的元指令句式被豆包审核判注入，整轮回审核墙。原生生图就发一句
  // 正常人会说的话，和在豆包里直接打「生成一张…」同形。
  return `生成一张图片：${prompt}`
}

/** 审核墙重试用的更简句式：只剩画面描述本身。 */
export function nativeImageRetryPrompt(prompt) {
  return `画一张${prompt}`
}

const URL_RE = /https?:\/\/[^\s"'<>\\)\]]+/gi
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)(?:[?#]|$)/i
const IMAGE_CDN_RE = /(?:doubao\.com|byteimg\.com|bytedance\.com|volces\.com|volcengine\.com|tos-[a-z0-9-]+\.|lf-[a-z0-9-]*cdn|p\d+-.*\.byteimg)/i
const EXCLUDE_RE = /(?:avatar|favicon|icon|logo|profile[_-]?pic|head[_-]?img|user[_-]?head)/i

function cleanUrl(raw) {
  return String(raw)
    .replace(/\\u0026/gi, '&')
    .replace(/&amp;/g, '&')
    .replace(/[，。；：、）】》」』]+$/, '')
    .trim()
}

function isImageUrl(url, exclude) {
  if (!url || exclude.has(url)) return false
  if (EXCLUDE_RE.test(url)) return false
  return IMAGE_EXT_RE.test(url) || IMAGE_CDN_RE.test(url)
}

/**
 * 通用扫描原始事件/文本里的图片 URL。
 * 形状未真机验证（见文件头），所以递归扫所有字符串而不是认字段名。
 *
 * @param {*} value 原始事件对象或文本
 * @param {Iterable<string>} [excludeUrls] 用户输入附件等要排除的 URL
 * @returns {string[]} 去重后的图片 URL，保序
 */
export function extractImageUrls(value, excludeUrls = []) {
  // 真图的确切位置（DSH Connect Doubao 抓包对照，2026-11-07）：
  // block_type 2074 → content.creation_block.creations[].image
  // .{image_ori_raw,image_ori,image_preview,image_thumb}。
  // 认到 creation_block 就只取这里的图（原图优先、不要缩略图），
  // 事件里的头像/图标一律不看。
  const creations = []
  const findCreations = (node, depth) => {
    if (depth > 12 || node == null) return
    if (Array.isArray(node)) { for (const item of node) findCreations(item, depth + 1); return }
    if (typeof node === 'object') {
      const list = node.creation_block?.creations ?? node.creations
      if (Array.isArray(list)) {
        for (const c of list) {
          const img = c?.image ?? c
          const url = img?.image_ori_raw?.url ?? img?.image_ori_raw
            ?? img?.image_ori?.url ?? img?.image_ori
            ?? img?.image_preview?.url ?? img?.image_preview
          if (typeof url === 'string' && /^https?:\/\//.test(url)) creations.push(cleanUrl(url))
        }
      }
      for (const item of Object.values(node)) findCreations(item, depth + 1)
    }
  }
  findCreations(value, 0)
  if (creations.length) return [...new Set(creations)]
  const exclude = new Set([...excludeUrls].map(cleanUrl))
  const found = []
  const seen = new Set()
  // 事件里混着 bot 头像、技能图标、书籍图标等图片 URL（手机实测：
  // 贴出来的全是聊天气泡头像和图标，真图反而没贴上）。按字段名
  // 分层：头像/图标类字段整棵跳过；图片类字段里的 URL 不限域名
  // 直接收；其余字符串只收图片扩展名/CDN 域名。
  const SKIP_KEY_RE = /(?:avatar|icon|logo|favicon|skill|bot|profile|user[_-]?info|author|badge|emoji|sticker)/i
  const IMAGE_KEY_RE = /(?:image|img|picture|photo|creation|generated|media|attachment|cover|thumb|origin|src|url)/i
  const add = (url) => {
    if (seen.has(url) || exclude.has(url) || EXCLUDE_RE.test(url)) return
    seen.add(url)
    found.push(url)
  }
  const scanText = (text, imageKey) => {
    for (const match of String(text).matchAll(URL_RE)) {
      const url = cleanUrl(match[0])
      if (imageKey || isImageUrl(url, exclude)) add(url)
    }
  }
  const walk = (node, depth, key) => {
    if (depth > 12 || node == null) return
    if (key && SKIP_KEY_RE.test(key)) return
    if (typeof node === 'string') { scanText(node, key && IMAGE_KEY_RE.test(key)); return }
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1, key); return }
    if (typeof node === 'object') {
      for (const [k, item] of Object.entries(node)) walk(item, depth + 1, k)
    }
  }
  walk(value, 0, '')
  return found
}

/**
 * 把捕获到的图片拼进回复正文。
 * 没捕获到图、正文里也没有 markdown 图时明确说未返回，不编造链接。
 */
export function formatNativeImageReply(content, urls, type) {
  const text = String(content ?? '').trim()
  const list = [...new Set(urls ?? [])]
  const reason = type === 'tool-fallback'
    ? '客户端生图工具失败，已用豆包原生生图（Seedream）兜底生成，会扣豆包积分。'
    : '已用豆包原生生图（Seedream）生成，会扣豆包积分。'
  const inText = new Set(extractImageUrls(text))
  const missing = list.filter((url) => !inText.has(url))
  if (!list.length && !/!\[[^\]]*\]\(https?:\/\//.test(text)) {
    const note = type === 'tool-fallback'
      ? '客户端生图工具失败，豆包原生生图兜底也未返回图片，没有可用的图。可以换个描述再试，或说「豆包生图 + 描述」重试。'
      : '豆包原生生图未返回图片，没有可用的图。可以换个描述再试。'
    return text ? `${text}\n\n${note}` : note
  }
  const parts = []
  if (text) parts.push(text)
  for (const url of missing) parts.push(`![生成图片](${url})`)
  parts.push(reason)
  return parts.join('\n\n')
}

export const _internal = { stripTriggers, isImageTool, toolResultFailed, promptFromArguments }
