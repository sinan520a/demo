import { createHmac, createHash } from 'node:crypto'
import { signPostRequest, signWebRequest } from './signer.ts'
import type { XhhSession } from './session.ts'
import { cookieHeader } from './session.ts'

/**
 * 小黑盒 Web 写通道（v16 签名 + 登录 cookie）：
 * - postWeb: 通用 POST 表单
 * - topicSelectionSearch: 查发帖可用分区/话题
 * - uploadImage: 外链图转存小黑盒图床（COS 三步流）
 * - createPost: 发文（rich=HTML 文章 link_tag=11）
 *
 * 契约来源：公开逆向研究（api-contract.md / xiaoheihe-mcp）。
 */

const API_BASE = 'https://api.xiaoheihe.cn'
const WEB_ORIGIN = 'https://www.xiaoheihe.cn'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** Web 写通道公共 query（与官方 Web 端一致，x_app 为 heybox_website） */
const WRITE_QUERY: Record<string, string> = {
  app: 'heybox',
  os_type: 'web',
  x_app: 'heybox_website',
  x_client_type: 'web',
  x_os_type: 'Windows',
  x_client_version: '',
  client_type: 'web',
  web_version: '3.0',
  version: '999.0.4',
}

export class XhhPublishError extends Error {
  status: string
  constructor(message: string, status = 'error') {
    super(message)
    this.status = status
  }
}

export async function postWeb<T = any>(
  path: string,
  form: Record<string, string | number>,
  session: XhhSession,
  timeoutMs = 30000,
): Promise<T> {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...WRITE_QUERY, heybox_id: session.heyboxId ?? '0', ...signPostRequest(path) })) {
    params.set(k, String(v))
  }
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries(form)) {
    if (v === undefined || v === null) continue
    body.set(k, String(v))
  }
  const res = await fetch(`${API_BASE}${path}?${params.toString()}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Referer: `${WEB_ORIGIN}/`,
      Origin: WEB_ORIGIN,
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
      Cookie: cookieHeader(session),
    },
    body: body.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new XhhPublishError(`HTTP ${res.status}`, `http_${res.status}`)
  let payload: any
  try {
    payload = await res.json()
  } catch {
    throw new XhhPublishError(`invalid JSON (HTTP ${res.status})`)
  }
  const status = String(payload?.status ?? '')
  if (status === 'login' || status === 'relogin') {
    throw new XhhPublishError(`写接口要求网页版登录态：${payload?.msg ?? status}`, 'login')
  }
  if (status === 'show_captcha') throw new XhhPublishError('触发验证码，请稍后再试', 'show_captcha')
  if (status !== 'ok') throw new XhhPublishError(String(payload?.msg ?? '写请求失败'), status)
  return (payload?.result ?? payload) as T
}

// ---------- 分区/话题 ----------

export async function topicSelectionSearch(q: string, session: XhhSession) {
  return xhhGetSigned<any>('/bbs/app/api/post_editor/topic_selection/search', { q, only_hashtag: '0' }, session)
}

async function xhhGetSigned<T = any>(
  path: string,
  query: Record<string, string | number | undefined | null>,
  session: XhhSession,
): Promise<T> {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...WRITE_QUERY, heybox_id: session.heyboxId ?? '0', ...signWebRequest(path) })) {
    params.set(k, String(v))
  }
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    params.set(k, String(v))
  }
  const res = await fetch(`${API_BASE}${path}?${params.toString()}`, {
    headers: {
      Accept: 'application/json, text/plain, */*',
      Referer: `${WEB_ORIGIN}/`,
      'User-Agent': UA,
      Cookie: cookieHeader(session),
    },
    signal: AbortSignal.timeout(15000),
  })
  const payload: any = await res.json().catch(() => null)
  if (!payload) throw new XhhPublishError(`invalid JSON (HTTP ${res.status})`)
  if (payload.status !== 'ok') throw new XhhPublishError(String(payload?.msg ?? payload.status), payload.status)
  return payload?.result as T
}

// ---------- 图片转存（COS 三步流） ----------

interface UploadInfo {
  bucket?: string
  region?: string
  key?: string
  [k: string]: unknown
}

export async function uploadImage(
  session: XhhSession,
  fileName: string,
  bytes: Buffer,
  mimeType: string,
): Promise<{ previewUrl: string; thumbUrl?: string; key: string }> {
  // 1) 上传预检
  const info = await postWeb<any>(
    '/bbs/app/api/qcloud/cos/upload/info/v2',
    {
      file_infos: JSON.stringify([{ file_name: fileName, file_size: bytes.length }]),
      scope: 'bbs',
      need_cache: '1',
    },
    session,
  )
  const fileInfo: UploadInfo = info?.file_infos?.[0] ?? info ?? {}
  const bucket = String(fileInfo.bucket ?? info?.bucket ?? '')
  const region = String(fileInfo.region ?? info?.region ?? '')
  const key = String(fileInfo.key ?? fileInfo.object_key ?? '')
  if (!bucket || !key) throw new XhhPublishError('upload info 未返回 bucket/key，接口结构可能有变')

  // 2) 临时凭据
  const token = await postWeb<any>(
    '/bbs/app/api/qcloud/cos/upload/token/v2',
    {
      bucket,
      keys: JSON.stringify([key]),
      mimetypes: JSON.stringify([mimeType]),
      is_multipart_upload: '0',
    },
    session,
  )
  const cred = token?.credentials ?? token?.creds ?? token
  const tmpSecretId = String(cred?.tmpSecretId ?? cred?.TmpSecretId ?? '')
  const tmpSecretKey = String(cred?.tmpSecretKey ?? cred?.TmpSecretKey ?? '')
  const sessionToken = String(cred?.sessionToken ?? cred?.SessionToken ?? cred?.token ?? '')
  if (!tmpSecretId || !tmpSecretKey) throw new XhhPublishError('未取到 COS 临时凭据，接口结构可能有变')

  // 3) PUT 对象到腾讯 COS
  const cosUrl = `https://${bucket}.cos.${region}.myqcloud.com/${key}`
  const put = await fetch(cosUrl, {
    method: 'PUT',
    headers: {
      Authorization: cosSignature('put', `/${key}`, tmpSecretId, tmpSecretKey, sessionToken, mimeType),
      'Content-Type': mimeType,
      'x-cos-security-token': sessionToken,
    },
    body: bytes as unknown as BodyInit,
    signal: AbortSignal.timeout(60000),
  })
  if (!put.ok) throw new XhhPublishError(`COS PUT 失败 HTTP ${put.status}`)

  // 4) 回调确认，取回 CDN 预览地址
  const cb = await postWeb<any>(
    '/bbs/app/api/qcloud/cos/upload/callback/v2',
    { keys: JSON.stringify([key]), is_finished: '1' },
    session,
  )
  const entry = cb?.keys?.[0] ?? cb?.result?.[0] ?? {}
  const previewUrl = String(entry.preview_url ?? entry.url ?? '')
  if (!previewUrl) throw new XhhPublishError('callback 未返回 preview_url，接口结构可能有变')
  return { previewUrl, thumbUrl: entry.thumb ? String(entry.thumb) : undefined, key }
}

/** COS 简易签名（原生 COS XML API q-sign-algorithm=sha1） */
function cosSignature(
  method: string,
  pathname: string,
  secretId: string,
  secretKey: string,
  token: string,
  contentType: string,
): string {
  const now = Math.floor(Date.now() / 1000) - 60
  const exp = now + 600
  const keyTime = `${now};${exp}`
  const signKey = createHmac('sha1', secretKey).update(keyTime).digest('hex')
  const httpString = `${method.toLowerCase()}\n${pathname}\n\nhost=\n`
  const sha1HttpString = createHash('sha1').update(httpString).digest('hex')
  const stringToSign = `sha1\n${keyTime}\n${sha1HttpString}\n`
  const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')
  return (
    `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${keyTime}&q-key-time=${keyTime}` +
    `&q-header-list=host&q-url-param-list=&q-signature=${signature}` +
    (token ? `&x-cos-security-token=${token}` : '')
  )
}

// ---------- 发文 ----------

export interface CreatePostInput {
  title: string
  /** rich=true 时为 HTML 正文 */
  body: string
  /** 分区 id（1-2 个） */
  topicIds: (string | number)[]
  /** 话题标签（≤5） */
  hashtags?: string[]
  rich?: boolean
  draft?: boolean
}

export async function createPost(session: XhhSession, input: CreatePostInput) {
  const title = input.title.trim()
  if (!title) throw new XhhPublishError('标题不能为空', 'bad_input')
  if (title.length > 30) throw new XhhPublishError(`标题超长（${title.length}/30）`, 'bad_input')
  if (!input.topicIds.length) throw new XhhPublishError('至少需要一个分区 topic_id', 'bad_input')
  if (input.topicIds.length > 2) throw new XhhPublishError('分区最多 2 个', 'bad_input')
  if (input.hashtags && input.hashtags.length > 5) throw new XhhPublishError('话题标签最多 5 个', 'bad_input')

  const rich = input.rich ?? false
  const plain = rich
    ? input.body.replace(/<[^>]+>/g, '').trim()
    : input.body.trim()
  if (!plain) throw new XhhPublishError('正文不能为空', 'bad_input')

  const blocks = rich ? [{ type: 'html', text: input.body }] : [{ type: 'text', text: input.body }]
  return postWeb<any>(
    '/bbs/app/api/link/post',
    {
      title,
      text: JSON.stringify(blocks),
      desc: plain.slice(0, 100),
      words_count: plain.length,
      link_tag: rich ? '11' : '27',
      topic_ids: input.topicIds.map(String).join(','),
      post_type: '1',
      draft: input.draft === false ? '0' : '1',
      original: '1',
      view_limit: '1',
      hashtags: JSON.stringify(input.hashtags ?? []),
      schedule_ts: '0',
      declaration: '0',
    },
    session,
  )
}
