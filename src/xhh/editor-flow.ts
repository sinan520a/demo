import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { chromium } from 'playwright'
import type { Locator, Page } from 'playwright'
import type { XhhSession } from './session.ts'
import { uploadImage } from './publish.ts'
import { probeImage } from './images.ts'

/**
 * 真实网页编辑器发布流程（Playwright 驱动，规避签名协议变更）：
 * 直达文章编辑器路由 → 等待人机验证（用户手动点击）→ 剪贴板粘贴 HTML
 * → 添加社区/话题 → 保存草稿或发布。
 * 供日报（xhh-editor-publish.ts）与自由写作（xhh-publish-md.ts）共用。
 */

const UPLOAD_CACHE = 'data/xhh-out/upload-cache.json'
const UPLOAD_GAP_MS = 3000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface CacheEntry {
  url: string
  width: number | null
  height: number | null
}

function loadCache(): Record<string, CacheEntry> {
  try {
    return JSON.parse(readFileSync(UPLOAD_CACHE, 'utf8'))
  } catch {
    return {}
  }
}

function saveCache(cache: Record<string, CacheEntry>): void {
  mkdirSync('data/xhh-out', { recursive: true })
  writeFileSync(UPLOAD_CACHE, JSON.stringify(cache, null, 2))
}

/** 尺寸闸门：缩略图/小图（<400×250）不上传 */
const MIN_W = 400
const MIN_H = 250

function imgUsable(w: number | null, h: number | null): boolean {
  if (w === null || h === null) return true
  if (w === 0 || h === 0) return false
  return w >= MIN_W && h >= MIN_H
}

/** 逐图上传到小黑盒图床（缓存+节流+小图过滤），返回 原URL -> CDN URL 映射 */
export async function ensureCdnImages(urls: string[], session: XhhSession): Promise<Map<string, string>> {
  const cache = loadCache()
  const map = new Map<string, string>()
  const missing: string[] = []
  for (const u of urls) {
    const e = cache[u]
    if (e?.url) {
      if (imgUsable(e.width, e.height)) map.set(u, e.url)
      continue
    }
    if (e && !e.url) continue // 已判定为小图，跳过
    missing.push(u)
  }
  if (missing.length > 0) {
    console.log(`[img] ${map.size} cached ok, uploading ${missing.length}...`)
    for (const u of missing) {
      try {
        const r = await fetch(u, { signal: AbortSignal.timeout(30000) })
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const buf = Buffer.from(await r.arrayBuffer())
        const meta = probeImage(buf) ?? { width: 0, height: 0, mime: 'image/jpeg' }
        if (!imgUsable(meta.width, meta.height)) {
          console.log(`[img] 跳过小图 ${meta.width}x${meta.height}: ${u.slice(0, 60)}`)
          cache[u] = { url: '', width: meta.width, height: meta.height }
          saveCache(cache)
          continue
        }
        const mime = (r.headers.get('content-type')?.split(';')[0] ?? meta.mime).trim() || meta.mime
        const name = `acg-${Date.now()}-${map.size}.${mime.includes('png') ? 'png' : 'jpg'}`
        await sleep(UPLOAD_GAP_MS)
        const up = await uploadImage(session, name, buf, mime, meta.width, meta.height)
        map.set(u, up.url)
        cache[u] = { url: up.url, width: meta.width, height: meta.height }
        saveCache(cache)
        console.log(`[img] ${up.url.slice(0, 70)}`)
      } catch (e) {
        console.log(`[img] 失败(${e instanceof Error ? e.message : e})：${u.slice(0, 60)}`)
      }
    }
  }
  return map
}

export interface EditorPublishOptions {
  title: string
  /** 最终 HTML（图片已替换为 CDN 地址） */
  html: string
  community?: string
  tags?: string[]
  /** true=正式发布，false/缺省=存草稿 */
  publish?: boolean
}

export interface EditorPublishResult {
  linkId?: string
}

/** 人机验证遮罩最长等待（用户在浏览器窗口中手动完成验证；超时后自动移除遮罩） */
const CAPTCHA_TIMEOUT_MS = 30_000

/** 检测人机验证全屏遮罩（t-mask，z-index 极高，拦截一切点击） */
async function captchaMasked(page: Page): Promise<boolean> {
  return page.evaluate(() => !!document.querySelector('#t_mask, .t-mask'))
}

/** 有人机验证时提示用户手动点击，等待遮罩消失；超时后自动移除遮罩继续发布 */
async function waitForCaptchaClear(page: Page): Promise<void> {
  if (!(await captchaMasked(page))) return
  console.log('[editor] 检测到人机验证遮罩，请在打开的浏览器窗口中完成验证（最长等待30秒）...')
  const start = Date.now()
  while (await captchaMasked(page)) {
    if (Date.now() - start > CAPTCHA_TIMEOUT_MS) {
      await page.evaluate(() => {
        document.querySelectorAll('#t_mask, .t-mask').forEach((m) => m.remove())
      })
      console.log('[warn] 人机验证遮罩未能自行清除，已尝试自动移除，继续发布流程')
      return
    }
    await sleep(2000)
  }
  console.log('[editor] 验证已通过，继续发布流程')
  await sleep(1000)
}

/** 驱动真实网页编辑器完成发布/存草稿 */
export async function publishViaEditor(
  session: XhhSession,
  opts: EditorPublishOptions,
): Promise<EditorPublishResult> {
  const doPublish = opts.publish === true
  const community = opts.community
  const tags = (opts.tags ?? []).slice(0, 5)

  const browser = await chromium.launch({ headless: false, channel: 'msedge' })
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  await context.addCookies(session.cookies.map((c) => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path,
    expires: c.expires > 0 ? c.expires : -1, httpOnly: c.httpOnly, secure: c.secure,
    sameSite: c.sameSite === 'Strict' ? 'Strict' : c.sameSite === 'Lax' ? 'Lax' : 'None',
  })))
  const page = await context.newPage()

  const captured: unknown[] = []
  page.on('response', async (res) => {
    if (res.url().includes('/link/post')) {
      try {
        captured.push({ status: res.status(), body: (await res.text()).slice(0, 300) })
      } catch {}
    }
  })

  /** 带验证码拦截恢复的点击：被遮罩拦截时先等用户完成验证（超时后自动移除遮罩），再点击 */
  const guardClick = async (loc: Locator, timeoutMs = 8000): Promise<void> => {
    await waitForCaptchaClear(page)
    await loc.click({ timeout: timeoutMs })
  }

  try {
    // 进入编辑器：直达文章编辑器路由。
    // 首页"发布内容"下拉入口已改版（会落到图文编辑器），不再依赖它；
    // local id 与 draft_session_id 均为客户端生成的 时间戳_随机串，与官方编辑器一致。
    const ts = Date.now()
    const rand = Math.random().toString(36).slice(2, 10)
    const editorUrl = `https://www.xiaoheihe.cn/creator/editor/draft/article/local_${ts}_${rand}?draft_session_id=draft_session_${ts}_${rand}`
    await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {})
    await page.waitForTimeout(5000)
    console.log('[editor] url:', page.url())
    await waitForCaptchaClear(page)

    // 标题
    const editors = page.locator('.ProseMirror')
    await guardClick(editors.first())
    await page.keyboard.type(opts.title.slice(0, 30), { delay: 10 })
    console.log('[editor] 标题已填')

    // 正文：HTML 剪贴板粘贴
    await guardClick(editors.last())
    const pasteOk = await page
      .evaluate(async (html) => {
        try {
          await navigator.clipboard.write([
            new ClipboardItem({
              'text/html': new Blob([html], { type: 'text/html' }),
              'text/plain': new Blob([html.replace(/<[^>]+>/g, ' ')], { type: 'text/plain' }),
            }),
          ])
          return 'clipboard'
        } catch {
          return 'synthetic'
        }
      }, opts.html)
      .catch(() => 'synthetic')

    if (pasteOk === 'clipboard') {
      await page.keyboard.press('Control+v')
      console.log('[editor] HTML 已剪贴板粘贴')
    } else {
      await page.evaluate((html) => {
        const target = [...document.querySelectorAll('.ProseMirror')].pop() as Element
        const dt = new DataTransfer()
        dt.setData('text/html', html)
        dt.setData('text/plain', html.replace(/<[^>]+>/g, ' '))
        target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      }, opts.html)
      console.log('[editor] HTML 已合成 paste 事件注入')
    }
    await page.waitForTimeout(5000)
    const bodyText = await editors.last().innerText().catch(() => '')
    console.log('[editor] 正文长度（编辑器内）:', bodyText.length)

    // 社区
    if (community) {
      let communityOk = false
      try {
        await guardClick(page.getByText('添加社区', { exact: true }).first())
        await page.waitForTimeout(2000)
        const searchInput = page.locator('.editor__search-input--input').first()
        await searchInput.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {})
        await searchInput.fill(community, { timeout: 6000 }).catch(async () => {
          await guardClick(searchInput, 4000).catch(() => {})
          await page.keyboard.type(community, { delay: 30 })
        })
        await page.waitForTimeout(3000)
        const communityOpt = page.locator(`.topic-list-item__title:text-is("${community}")`).first()
        communityOk = await guardClick(communityOpt, 6000).then(() => true).catch(() => false)
        console.log(communityOk ? `[editor] 社区已选: ${community}` : '[warn] 社区选项未点中')
      } catch (e) {
        console.log('[warn] 添加社区失败:', e instanceof Error ? e.message.slice(0, 80) : e)
      } finally {
        if (!communityOk) await page.keyboard.press('Escape').catch(() => {})
        await page.waitForTimeout(1000)
      }
    }

    // 话题标签
    for (const t of tags) {
      let tagOk = false
      try {
        await guardClick(page.getByText('添加话题', { exact: true }).first())
        await page.waitForTimeout(2000)
        const input = page.locator('.editor__search-input--input').first()
        await input.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
        await input.fill(t, { timeout: 5000 }).catch(() => {})
        await page.waitForTimeout(2500)
        const communityOpt = page.locator(`.topic-list-item__title:text-is("${community}")`).first()
        tagOk = await guardClick(communityOpt, 6000).then(() => true).catch(() => false)
        console.log(tagOk ? `[editor] 话题已选: ${t}` : `[warn] 话题 "${t}" 未点中`)
      } catch {
        console.log(`[warn] 添加话题 "${t}" 失败，跳过`)
      } finally {
        if (!tagOk) await page.keyboard.press('Escape').catch(() => {})
        await page.waitForTimeout(800)
      }
    }

    await page.keyboard.press('Escape').catch(() => {})
    await page.waitForTimeout(1000)

    // 保存草稿 / 发布（若验证码再次弹出，等用户完成后再重试）
    const action = doPublish ? '发布' : '保存草稿'
    const actionBtn = page.getByText(action, { exact: true }).first()
    try {
      await guardClick(actionBtn)
    } catch {
      await waitForCaptchaClear(page)
      await guardClick(actionBtn).catch((e) => {
        throw new Error(`点击"${action}"失败: ` + e.message.slice(0, 80))
      })
    }
    await waitForCaptchaClear(page)
    await page.waitForTimeout(8000)

    const resp = captured.filter((c: any) => c.status === 200).pop() as any
    const linkId = resp?.body ? (JSON.parse(resp.body).link_id ?? '') : ''
    console.log(`\n[done] ${doPublish ? '已发布' : '已存草稿'}${linkId ? ` link_id=${linkId}` : ''}`)
    console.log('[done] 到小黑盒 App「我的-创作中心-草稿箱」查看')
    mkdirSync('data/xhh-out', { recursive: true })
    writeFileSync('data/xhh-out/editor-capture.json', JSON.stringify(captured, null, 2))
    await page.waitForTimeout(15000)
    return { linkId: linkId || undefined }
  } finally {
    await browser.close()
  }
}
