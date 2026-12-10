import { createHash, createHmac, createCipheriv, randomBytes } from 'node:crypto'

/**
 * 小黑盒 Web 请求签名（v15，只读接口）。
 * 算法移植自公开的非官方接口研究（foxlesbiao/xiaoheihe-mcp, MIT）。
 * v16（发帖用 AES-GCM）在发布通道实现时再加。
 */

const R_CHARSET = 'AB45STUVWZEFGJ6CH01D237IXYPQRKLMN89'
const RND_KEY = 'Z7mFG4tQp9Ws2LxB8H'
const NONCE_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'

function tw(s: string, charset: string, n: number): string {
  const sub = charset.slice(0, n) // n 为负时等价 Python 的 charset[:n]
  let out = ''
  for (const ch of s) out += sub[ch.charCodeAt(0) % sub.length]
  return out
}

function rw(s: string, charset: string): string {
  let out = ''
  for (const ch of s) out += charset[ch.charCodeAt(0) % charset.length]
  return out
}

function interleave(values: string[]): string {
  const maxLen = Math.max(...values.map((v) => v.length))
  let out = ''
  for (let i = 0; i < maxLen; i++) {
    for (const v of values) if (i < v.length) out += v[i]
  }
  return out
}

function ty(v: number): number {
  return v & 128 ? ((v << 1) ^ 27) & 255 : v << 1
}
function da(v: number): number {
  return ty(v) ^ v
}
function vs(v: number): number {
  return da(ty(v))
}
function dolC(v: number): number {
  return vs(da(ty(v)))
}
function dl(v: number): number {
  return dolC(v) ^ vs(v) ^ da(v)
}

/** 对应 Python 版的原地语义：前 4 位替换为计算值，保留其余位 */
function mixColumns(values: number[]): number[] {
  const [a, b, c, d] = values
  const result = [
    dl(a) ^ dolC(b) ^ vs(c) ^ da(d),
    da(a) ^ dl(b) ^ dolC(c) ^ vs(d),
    vs(a) ^ da(b) ^ dl(c) ^ dolC(d),
    dolC(a) ^ vs(b) ^ da(c) ^ dl(d),
  ]
  return [...result, ...values.slice(4)]
}

function md5hex(s: string): string {
  return createHash('md5').update(s, 'utf8').digest('hex')
}

export function cleanPath(path: string): string {
  return '/' + path.split('/').filter(Boolean).join('/') + '/'
}

export function calcHkey(path: string, timestamp: number, nonce: string): string {
  const normalized = cleanPath(path)
  const partTime = tw(String(timestamp + 1), R_CHARSET, -2)
  const partPath = rw(normalized, R_CHARSET)
  const partNonce = rw(nonce, R_CHARSET)
  const digest = md5hex(interleave([partTime, partPath, partNonce]).slice(0, 20))
  const transformed = mixColumns([...digest.slice(-6)].map((c) => c.charCodeAt(0)))
  const upper = String(transformed.reduce((s, v) => s + v, 0) % 100).padStart(2, '0')
  const lower = tw(digest.slice(0, 5), R_CHARSET, -4)
  return lower + upper
}

export function calcRnd(nonce: string, timestamp: number): string {
  const msg = RND_KEY + nonce + `${timestamp}:${nonce}`
  return '15:' + createHmac('sha256', RND_KEY).update(msg, 'utf8').digest('hex')
}

function randomNonce(len = 32): string {
  let out = ''
  for (let i = 0; i < len; i++) out += NONCE_CHARS[Math.floor(Math.random() * NONCE_CHARS.length)]
  return out
}

export function randomNonce32(): string {
  return randomNonce(32)
}

export interface WebSign {
  _time: string
  nonce: string
  hkey: string
  _rnd: string
  version: string
}

export function signWebRequest(path: string, timestamp?: number, nonce?: string): WebSign {
  const now = timestamp ?? Math.floor(Date.now() / 1000)
  const n = nonce ?? randomNonce(32)
  return {
    _time: String(now),
    nonce: n,
    hkey: calcHkey(path, now, n),
    _rnd: calcRnd(n, now),
    version: '999.0.4',
  }
}

// ---------- v16：写接口（发帖/评论/上传）用 AES-256-GCM ----------

/** 官方 Web 客户端的公开协议常量，非用户凭证 */
const RND16_KEY = Buffer.from('HFFSTsqmvG3uGxPNXDQW+1VARfqgG4nT6LS1PX7F8NQ=', 'base64')
const RND16_AAD = Buffer.from('heybox-rnd:v16')

export function calcRnd16(path: string, timestamp: number, nonce: string): string {
  const pathname = path.endsWith('/') ? path : path + '/'
  const iv = randomBytes(12)
  const plaintext = Buffer.from(JSON.stringify([String(timestamp), nonce, pathname]), 'utf8')
  const cipher = createCipheriv('aes-256-gcm', RND16_KEY, iv)
  cipher.setAAD(RND16_AAD)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const sealed = Buffer.concat([ct, cipher.getAuthTag()])
  return '16:' + sealed.toString('base64url')
}

export interface PostSign {
  _time: string
  nonce: string
  hkey: string
  _rnd: string
}

/** 写接口签名（_rnd 为 v16） */
export function signPostRequest(path: string, timestamp?: number): PostSign {
  const now = timestamp ?? Math.floor(Date.now() / 1000)
  const nonce = createHash('md5').update(`${now}${Math.random()}`, 'utf8').digest('hex').toUpperCase()
  return {
    _time: String(now),
    nonce,
    hkey: calcHkey(path, now, nonce),
    _rnd: calcRnd16(path, now, nonce),
  }
}
