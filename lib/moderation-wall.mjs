/**
 * 豆包内容审核墙识别。
 *
 * 审核拦截时豆包不报错，把固定文案当 HTTP 200 正文下发：
 * 「该内容涉嫌违反豆包使用规范，若有误判，请长按本条消息后点击
 * “反馈与举报”进行反馈。」
 *
 * 不认出来的后果比额度墙还糟：墙文被当正常 assistant 回复发给客户端、
 * 存进客户端历史、还登记进会话复用 registry，后续每轮都带着墙文
 * 继续撞墙（真机实测：第二轮被拦后连「你好」也拦）。
 *
 * 判断保守：固定句式必须落在正文开头。正常回复讨论审核规范、
 * 或引用这句话，都不算墙。
 */

const WALL_HEAD = '该内容涉嫌违反豆包使用规范'
const HEAD_LIMIT = 60
const PROBE_LIMIT = 200

const squeeze = (s) => String(s ?? '')
  // 墙文里的「豆包使用规范」可能是 markdown 链接/HTML 链接，先剥掉
  // 链接外壳只留文字，否则 URL 插进句中会让句式对不上、墙文漏放。
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, '$1')
  .replace(/<[^>]+>/g, '')
  .replace(/[\s，,。、：:；;“”"'‘’\[\]()]/g, '')

/** 判断一段完整正文是不是审核墙文。 */
export function detectModerationWall(text) {
  const s = squeeze(String(text ?? '').slice(0, HEAD_LIMIT))
  return s.startsWith(squeeze(WALL_HEAD))
}

/**
 * 流式探测，形状与 probeQuotaWall 一致：
 *   { wall: true }   认定是墙
 *   { hold: true }   还可能是墙，先攒着
 *   { hold: false }  确定不是，立刻放行
 */
export function probeModerationWall(text) {
  if (detectModerationWall(text)) return { wall: true, hold: false }
  const s = String(text ?? '')
  if (s.length >= PROBE_LIMIT) return { wall: false, hold: false }
  const squeezed = squeeze(s)
  if (!squeezed) return { wall: false, hold: true }
  return { wall: false, hold: squeeze(WALL_HEAD).startsWith(squeezed) }
}

export const MODERATION_WALL_TEXT =
  '该内容涉嫌违反豆包使用规范，若有误判，请长按本条消息后点击“反馈与举报”进行反馈。'

export const _internal = { detectModerationWall, probeModerationWall, WALL_HEAD }
