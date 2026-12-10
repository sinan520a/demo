import { readFileSync, writeFileSync, existsSync } from 'node:fs'

/** 小黑盒 Web 会话管理（cookie 存 .xhh-session.json，不入库） */

export interface SessionCookie {
  name: string
  value: string
  domain: string
  path: string
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite: string
}

export interface XhhSession {
  savedAt: string
  heyboxId?: string
  cookies: SessionCookie[]
}

export const SESSION_FILE = '.xhh-session.json'

export function loadSession(path = SESSION_FILE): XhhSession {
  if (!existsSync(path)) {
    throw new Error(
      `未找到会话文件 ${path}。请先运行: node scripts/xhh-login.ts （浏览器扫码登录）`,
    )
  }
  return JSON.parse(readFileSync(path, 'utf8')) as XhhSession
}

export function saveSession(session: XhhSession, path = SESSION_FILE): void {
  writeFileSync(path, JSON.stringify(session, null, 2), 'utf8')
}

export function cookieHeader(session: XhhSession): string {
  return session.cookies
    .filter((c) => /xiaoheihe\.cn$/.test(c.domain.replace(/^\./, '')))
    .map((c) => `${c.name}=${c.value}`)
    .join('; ')
}

/** 从 cookie 提取 heybox_id（登录后网页会种下 heybox_id / user_heybox_id） */
export function extractHeyboxId(session: XhhSession): string | undefined {
  const c = session.cookies.find((c) => c.name === 'heybox_id') ?? session.cookies.find((c) => c.name === 'user_heybox_id')
  return c?.value || undefined
}

/** 会话有效性粗检：关键 cookie 存在且未过期 */
export function sessionFresh(session: XhhSession): boolean {
  const pkey = session.cookies.find((c) => c.name === 'pkey')
  if (!pkey) return false
  if (pkey.expires > 0 && pkey.expires * 1000 < Date.now()) return false
  return true
}
