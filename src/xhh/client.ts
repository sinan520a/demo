import { signWebRequest } from './signer.ts'
import type { XhhSession } from './session.ts'
import { cookieHeader } from './session.ts'

/**
 * 小黑盒 Web API 只读客户端（免登录公开浏览）。
 * GET 请求模板与公共 query 参数对齐官方 Web 端行为。
 */

const API_BASE = 'https://api.xiaoheihe.cn'
const WEB_ORIGIN = 'https://www.xiaoheihe.cn'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const BASE_QUERY: Record<string, string> = {
  os_type: 'web',
  app: 'heybox',
  x_client_type: 'weboutapp',
  x_client_version: '',
  x_os_type: 'Windows',
  x_app: 'heybox',
  heybox_id: '0',
}

export class XhhApiError extends Error {
  status: string
  constructor(message: string, status = 'error') {
    super(message)
    this.status = status
  }
}

export async function xhhGet<T = any>(
  path: string,
  query: Record<string, string | number | undefined | null> = {},
  timeoutMs = 15000,
  session?: XhhSession,
): Promise<T> {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...BASE_QUERY, ...signWebRequest(path) })) params.set(k, v)
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    params.set(k, String(v))
  }
  if (session?.heyboxId) params.set('heybox_id', session.heyboxId)
  const url = `${API_BASE}${path}?${params.toString()}`
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json, text/plain, */*',
      Referer: `${WEB_ORIGIN}/`,
      Origin: WEB_ORIGIN,
      'User-Agent': UA,
      ...(session ? { Cookie: cookieHeader(session) } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new XhhApiError(`HTTP ${res.status}`, `http_${res.status}`)
  let payload: any
  try {
    payload = await res.json()
  } catch {
    throw new XhhApiError(`invalid JSON (HTTP ${res.status})`)
  }
  const status = String(payload?.status ?? '')
  if (status === 'login') throw new XhhApiError('此接口需要登录', 'login')
  if (status === 'show_captcha') throw new XhhApiError('触发验证码', 'show_captcha')
  if (status === 'failed') throw new XhhApiError(String(payload?.msg || '请求失败'), 'failed')
  return (payload?.result ?? payload) as T
}

// ---------- 只读端点 ----------

export async function topicFeeds(
  topicId: number | string,
  opts: { offset?: number; limit?: number; lastval?: string } = {},
) {
  return xhhGet('/bbs/app/topic/feeds', {
    topic_id: topicId,
    offset: opts.offset ?? 0,
    limit: opts.limit ?? 20,
    lastval: opts.lastval,
    h_src: '',
  })
}

export async function hashtagLinkList(
  hashtagName: string,
  opts: { offset?: number; limit?: number; sortFilter?: string } = {},
) {
  return xhhGet('/bbs/app/hashtag/link/list', {
    hashtag_name: hashtagName,
    offset: opts.offset ?? 0,
    limit: opts.limit ?? 10,
    sort_filter: opts.sortFilter ?? 'hot-rank',
  })
}

export async function linkTree(linkId: number | string, opts: { page?: number; limit?: number } = {}) {
  return xhhGet('/bbs/app/link/tree/v2', {
    link_id: linkId,
    page: opts.page ?? 1,
    limit: opts.limit ?? 10,
  })
}

export async function hotNewsMainList(opts: { offset?: number; limit?: number } = {}) {
  return xhhGet('/bbs/app/hot_news/main_list', {
    offset: opts.offset ?? 0,
    limit: opts.limit ?? 10,
  })
}

export async function generalSearch(q: string, opts: { searchType?: string; offset?: number; limit?: number } = {}) {
  return xhhGet('/bbs/app/api/general/search/v1', {
    q,
    search_type: opts.searchType ?? 'link',
    request_source: 'box',
    offset: opts.offset ?? 0,
    limit: opts.limit ?? 10,
  })
}

export async function topicCategories() {
  return xhhGet('/bbs/app/topic/categories')
}

/** 校验会话并取回账号 heybox_id */
export async function restoreLogin(session: XhhSession) {
  return xhhGet<any>('/account/restore_login', {}, 15000, session)
}
