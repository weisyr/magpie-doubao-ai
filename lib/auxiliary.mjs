/**
 * 客户端辅助请求本地拦截。
 *
 * DSH 等客户端会在后台发标题生成这类辅助请求。它们不是用户对话，
 * 整包上游会在豆包侧栏多出一条会话、耗一轮额度，还可能触发审核。
 * 只拦形状明确的标题生成：system 指令或 user 正文带固定英文句式，
 * 且不带工具。正常聊天里提到「标题」不会命中。
 */

const TITLE_PATTERNS = [
  /Generate the session title from this JSON array of human messages/i,
  /Create a concise title for an AI coding-assistant session/i,
]

/**
 * @param {Array<{role:string, content:string}>} messages 归一化消息（含 system）
 * @param {boolean} hasTools 本轮是否带工具定义
 * @returns {{type:'title', title:string}|undefined}
 */
export function detectAuxiliary(messages, hasTools) {
  if (hasTools || !Array.isArray(messages) || !messages.length) return undefined
  const joined = messages.map((m) => String(m?.content ?? '')).join('\n')
  if (!TITLE_PATTERNS.some((re) => re.test(joined))) return undefined
  return { type: 'title', title: deriveTitle(messages) }
}

function deriveTitle(messages) {
  const texts = []
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const content = String(message.content ?? '')
    // DSH 形状：Generate the session title ...:\n[{"seq":8,"text":"你好"}]
    const bracket = content.indexOf('[')
    if (bracket >= 0) {
      try {
        const parsed = JSON.parse(content.slice(bracket))
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const text = typeof item === 'string' ? item : item?.text
            if (typeof text === 'string' && text.trim()) texts.push(text.trim())
          }
          continue
        }
      } catch { /* 不是 JSON 数组就退回原文 */ }
    }
    if (content.trim() && !TITLE_PATTERNS.some((re) => re.test(content))) texts.push(content.trim())
  }
  const first = (texts[0] ?? '').replace(/\s+/g, ' ').trim()
  if (!first) return '新对话'
  if (/^(你好|您好|hi|hello|hey)[!！。.~～\s]*$/i.test(first)) return '问候'
  // 约 10 个 CJK 字符 / 40 个总字符，和标题指令的要求对齐
  let out = ''
  let cjk = 0
  for (const ch of first) {
    if (/[\u3400-\u9fff]/.test(ch)) cjk += 1
    if (cjk > 10 || out.length >= 40) break
    out += ch
  }
  return out.trim() || '新对话'
}

export const _internal = { deriveTitle, TITLE_PATTERNS }
