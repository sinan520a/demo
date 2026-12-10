import { createHmac, createHash } from 'node:crypto'
import { calcHkey, calcRnd, calcRnd16, randomNonce32 } from './signer.ts'
import type { XhhSession } from './session.ts'
import { cookieHeader } from './session.ts'

/**
 * 小黑盒 Web 写通道。
 * 签名：hkey + _time + nonce + _rnd(Workshop v15 HMAC)。
 * 契约对齐公开参考实现（AaronZ345/xiaoheihe-cli，2026-10 复核）。
 */

const API_BASE = 'https://api.xiaoheihe.cn'
const WEB_ORIGIN = 'https://www.xiaoheihe.cn'
const UA = 'Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36'

export class XhhPublishError extends Error {
  status: string
  constructor(message: string, status = 'error') {
    super(message)
    this.status = status
  }
}

function signedQuery(path: string): Record<string, string> {
  const _time = Math.floor(Date.now() / 1000)
  const nonce = randomNonce32()
  return {
    hkey: calcHkey(path, _time, nonce),
    _time: String(_time),
    nonce,
  }
}

/** 写通道 query（对齐真实网页编辑器抓包契约：v16 _rnd + x_client_version） */
function writeQuery(path: string, session: XhhSession): URLSearchParams {
  const _time = Math.floor(Date.now() / 1000)
  const nonce = randomNonce32()
  return new URLSearchParams({
    app: 'heybox',
    heybox_id: session.heyboxId ?? '0',
    os_type: 'web',
    x_app: 'heybox_website',
    x_client_type: 'web',
    x_os_type: 'Windows',
    x_client_version: '',
    client_type: 'web',
    web_version: '3.0',
    version: '999.0.4',
    hkey: calcHkey(path, _time, nonce),
    _time: String(_time),
    nonce,
    _rnd: calcRnd16(path, _time, nonce),
  })
}

async function parseResult(res: Response, what: string): Promise<any> {
  if (res.status === 401 || res.status === 403) throw new XhhPublishError(`${what}: 认证失败`, 'auth')
  if (res.status === 429) throw new XhhPublishError(`${what}: 限流`, 'rate_limit')
  if (!res.ok) throw new XhhPublishError(`${what}: HTTP ${res.status}`, `http_${res.status}`)
  let payload: any
  try {
    payload = await res.json()
  } catch {
    throw new XhhPublishError(`${what}: 无效 JSON`)
  }
  const status = payload?.status
  // 部分端点无 status 包装（如 user/permission），直接返回本体
  if (status === undefined || status === null) return payload
  if (status === 'login' || status === 'relogin') {
    throw new XhhPublishError(`${what}: 需要网页登录态`, 'login')
  }
  if (status === 'show_captcha') throw new XhhPublishError(`${what}: 触发验证码`, 'show_captcha')
  if (status !== 'ok') throw new XhhPublishError(`${what}: ${payload?.msg ?? status}`, String(status))
  return payload?.result ?? payload
}

/** 读通道 query（已验证可用：Mac 风格 + Workshop _rnd） */
function readQuery(path: string): URLSearchParams {
  const _time = Math.floor(Date.now() / 1000)
  const nonce = randomNonce32()
  return new URLSearchParams({
    os_type: 'web',
    app: 'heybox',
    client_type: 'web',
    version: '999.0.4',
    web_version: '3.0',
    x_app: 'heybox_website',
    x_client_type: 'web',
    x_os_type: 'Mac',
    hkey: calcHkey(path, _time, nonce),
    _time: String(_time),
    nonce,
    _rnd: calcRnd(nonce, _time),
  })
}

/** GET（读接口，带会话） */
export async function xhhWebGet<T = any>(
  path: string,
  query: Record<string, string> = {},
  session?: XhhSession,
  timeoutMs = 15000,
): Promise<T> {
  const params = readQuery(path)
  for (const [k, v] of Object.entries(query)) params.set(k, v)
  const res = await fetch(`${API_BASE}${path}?${params.toString()}`, {
    headers: {
      'User-Agent': UA,
      Origin: WEB_ORIGIN,
      Referer: `${WEB_ORIGIN}/`,
      Accept: 'application/json',
      ...(session ? { Cookie: cookieHeader(session) } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  return parseResult(res, path)
}

/** POST（写接口，表单 + 会话；link/post 不带 _rnd） */
export async function xhhWebPost<T = any>(
  path: string,
  form: Record<string, string>,
  session: XhhSession,
  timeoutMs = 30000,
): Promise<T> {
  const params = writeQuery(path, session)
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries(form)) body.set(k, v)
  const res = await fetch(`${API_BASE}${path}?${params.toString()}`, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Origin: WEB_ORIGIN,
      Referer: `${WEB_ORIGIN}/`,
      Accept: 'application/json',
      Cookie: cookieHeader(session),
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  })
  return parseResult(res, path)
}

// ---------- 分区/话题解析（准确名称匹配，不静默取首项） ----------

export async function resolveSelection(
  session: XhhSession,
  kind: 'topic' | 'hashtag',
  name: string,
): Promise<{ topicId?: string; name: string }> {
  const result = await xhhWebGet<any>(
    '/bbs/app/api/post_editor/topic_selection/search',
    { q: name, only_hashtag: '0' },
    session,
  )
  const items: any[] = result?.search_result ?? []
  const matches = items.filter(
    (it) => it?.search_type === kind && (it?.name ?? it?.title) === name,
  )
  if (matches.length !== 1) {
    throw new XhhPublishError(`社区/话题 "${name}" 不存在或同名不唯一（${matches.length} 匹配）`, 'selection')
  }
  const item = matches[0]
  if (kind === 'topic' && !item.topic_id) throw new XhhPublishError(`社区 "${name}" 缺少 topic_id`, 'selection')
  return { topicId: item.topic_id ? String(item.topic_id) : undefined, name: item.name }
}

// ---------- 图片转存（COS 三步流，契约见参考实现 media.py） ----------

export interface UploadedImage {
  url: string
  thumb?: string
  key: string
}

function cosAuthorization(
  tmpSecretId: string,
  tmpSecretKey: string,
  method: string,
  cosPath: string,
  headers: Record<string, string>,
  start: number,
  end: number,
): string {
  const keyTime = `${start};${end}`
  const canonical: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) canonical[k.toLowerCase()] = String(v)
  const names = Object.keys(canonical).sort()
  const headerText = names
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(canonical[k]))
    .join('&')
  const httpString = `${method.toLowerCase()}\n${cosPath}\n\n${headerText}\n`
  const signKey = createHmac('sha1', tmpSecretKey).update(keyTime).digest('hex')
  const toSign = `sha1\n${keyTime}\n${createHash('sha1').update(httpString).digest('hex')}\n`
  const signature = createHmac('sha1', signKey).update(toSign).digest('hex')
  return (
    `q-sign-algorithm=sha1&q-ak=${tmpSecretId}&q-sign-time=${keyTime}` +
    `&q-key-time=${keyTime}&q-header-list=${names.join(';')}&q-url-param-list=&q-signature=${signature}`
  )
}

export async function uploadImage(
  session: XhhSession,
  fileName: string,
  bytes: Buffer,
  mimeType: string,
  width: number,
  height: number,
): Promise<UploadedImage> {
  // 1) 预检：拿 bucket/region/key
  const info = await xhhWebPost<any>(
    '/bbs/app/api/qcloud/cos/upload/info/v2',
    {
      file_infos: JSON.stringify([
        { name: fileName, mimetype: mimeType, fsize: bytes.length, width, height },
      ]),
      scope: 'bbs',
      need_cache: '0',
    },
    session,
  )
  const key: string = info?.keys?.[0]
  const bucket: string = info?.bucket
  const region: string = info?.region || 'ap-shanghai'
  if (!key || !bucket) throw new XhhPublishError('upload info 未返回 keys/bucket，接口结构可能有变')

  // 2) 临时凭据
  const token = await xhhWebPost<any>(
    '/bbs/app/api/qcloud/cos/upload/token/v2',
    {
      bucket,
      keys: JSON.stringify([key]),
      mimetypes: JSON.stringify([mimeType]),
      is_multipart_upload: '0',
    },
    session,
  )
  const cred = token?.credentials
  const tmpSecretId = cred?.tmpSecretId
  const tmpSecretKey = cred?.tmpSecretKey
  const sessionToken = cred?.sessionToken
  const startTime = Number(token?.startTime)
  const expiredTime = Number(token?.expiredTime)
  if (!tmpSecretId || !tmpSecretKey || !sessionToken || !startTime || !expiredTime) {
    throw new XhhPublishError('upload token 凭据字段缺失，接口结构可能有变')
  }

  // 3) PUT 对象
  const host = `${bucket}.cos.${region}.myqcloud.com`
  const cosPath = '/' + key.replace(/^\/+/, '')
  const signedHeaders = { host, 'content-type': mimeType }
  const put = await fetch(`https://${host}${cosPath}`, {
    method: 'PUT',
    headers: {
      ...signedHeaders,
      'Content-Length': String(bytes.length),
      'x-cos-security-token': sessionToken,
      Authorization: cosAuthorization(tmpSecretId, tmpSecretKey, 'put', cosPath, signedHeaders, startTime, expiredTime),
    },
    body: bytes as unknown as BodyInit,
    signal: AbortSignal.timeout(60000),
  })
  if (put.status === 401 || put.status === 403) throw new XhhPublishError('COS 上传认证失败', 'auth')
  if (!put.ok) throw new XhhPublishError(`COS PUT HTTP ${put.status}`)

  // 4) 回调：拿 CDN 预览地址
  const cbParams = writeQuery('/bbs/app/api/qcloud/cos/upload/callback/v2', session)
  cbParams.set('is_finished', 'true')
  const cb = await fetch(`${API_BASE}/bbs/app/api/qcloud/cos/upload/callback/v2?${cbParams.toString()}`, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Origin: WEB_ORIGIN,
      Referer: `${WEB_ORIGIN}/`,
      Accept: 'application/json',
      Cookie: cookieHeader(session),
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
    },
    body: new URLSearchParams({ keys: JSON.stringify([key]) }).toString(),
    signal: AbortSignal.timeout(30000),
  })
  const cbResult = await parseResult(cb, 'upload callback')
  const previewUrl: string | undefined = cbResult?.preview_urls?.[0]
  if (!previewUrl) throw new XhhPublishError('callback 未返回 preview_urls')
  const thumb: string | undefined = cbResult?.thumbs?.[0] || undefined
  return { url: previewUrl, thumb, key }
}

// ---------- 发文 ----------

export interface ImgBlock {
  type: 'img'
  url: string
  width: number | null
  height: number | null
}

export interface CreatePostInput {
  title: string
  /** 文章正文 HTML（图已用 CDN url 内联） */
  html: string
  /** 图片元数据块（追加在 html 块之后，编辑器用） */
  imgBlocks: ImgBlock[]
  /** 供 words_count 统计的正文纯文本 */
  plainText: string
  /** 分区 id（≤2，逗号串） */
  topicIds?: string
  /** 话题标签名（≤5） */
  hashtags?: string[]
  draft?: boolean
  /** 11=文章 21=杂谈默认 27=图文 28=动态 */
  linkTag?: number
}

export async function createPost(session: XhhSession, input: CreatePostInput) {
  const title = input.title.trim()
  if (!title) throw new XhhPublishError('标题不能为空', 'bad_input')
  if (title.length > 30) throw new XhhPublishError(`标题超长（${title.length}/30）`, 'bad_input')

  // 文章（link_tag=11）：单一 html 块、图片内联；图文（27）才附加 img 元数据块
  const blocks: Record<string, unknown>[] = [{ type: 'html', text: input.html }]
  if ((input.linkTag ?? 11) !== 11) {
    for (const im of input.imgBlocks) {
      blocks.push({ type: 'img', url: im.url, width: im.width, height: im.height })
    }
  }

  const form: Record<string, string> = {
    draft: input.draft === false ? '0' : '1',
    link_tag: String(input.linkTag ?? 11),
    title,
    text: JSON.stringify(blocks),
    desc: input.plainText.replace(/\s+/g, ' ').slice(0, 100),
    words_count: String(input.plainText.length),
    hashtags: JSON.stringify(input.hashtags ?? []),
    schedule_ts: '0',
    view_limit: '1',
    post_type: '1',
    original: '1',
    declaration: '0',
    ...(input.topicIds ? { topic_ids: input.topicIds } : {}),
  }

  const result = await xhhWebPost<any>('/bbs/app/api/link/post', form, session)
  const linkId = result?.link_id ?? result?.result?.link_id
  return { linkId: linkId ? String(linkId) : undefined, raw: result, isDraft: input.draft !== false }
}
