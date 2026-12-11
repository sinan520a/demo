import { readFileSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright'
import { parseDigest, digestToArticleHtml, escHtml } from '../src/xhh/digest.ts'
import { loadSession, extractHeyboxId, saveSession } from '../src/xhh/session.ts'
import { uploadImage } from '../src/xhh/publish.ts'
import { probeImage } from '../src/xhh/images.ts'

/**
 * 网页编辑器发布（Playwright 驱动真实客户端，规避签名协议变更）：
 * 发布文章 → 剪贴板粘贴 HTML（保留排版+内联已转存图）→ 添加社区 → 保存草稿
 *
 * 用法：node scripts/xhh-editor-publish.ts [日期] [--community 动漫] [--tag 动漫资讯] [--publish]
 */

const UPLOAD_CACHE = 'data/xhh-out/upload-cache.json'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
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
  writeFileSync(UPLOAD_CACHE, JSON.stringify(cache, null, 2))
}

/** 尺寸闸门：缩略图/小图（<400×250）不上传 */
const MIN_W = 400
const MIN_H = 250

function imgUsable(w: number | null, h: number | null): boolean {
  if (w === null || h === null) return true // 探测失败不拦截
  if (w === 0 || h === 0) return false
  return w >= MIN_W && h >= MIN_H
}

/** 逐图上传到小黑盒图床（带缓存与节流；小图直接跳过） */
async function ensureCdnImages(urls: string[], session: any): Promise<Map<string, string>> {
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
          cache[u] = { url: '', width: meta.width, height: meta.height } // 标记已判定，避免重复下载
          saveCache(cache)
          continue
        }
        const mime = (r.headers.get('content-type')?.split(';')[0] ?? meta.mime).trim() || meta.mime
        const name = `digest-${Date.now()}-${map.size}.${mime.includes('png') ? 'png' : 'jpg'}`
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

async function main() {
  const args = process.argv.slice(2)
  const date = (args.find((a) => DATE_RE.test(a)) ??
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())) as string
  const doPublish = args.includes('--publish')
  const community = args.find((a, i) => args[i - 1] === '--community') ?? '动漫'
  const tags = args.filter((a, i) => args[i - 1] === '--tag').slice(0, 5)

  // 解析日报 + 图片全部转存到 CDN（未缓存的先上传）
  const md = readFileSync(`content/digests/${date}.md`, 'utf8')
  const digest = parseDigest(md)
  const { html: rawHtml, imageUrls } = digestToArticleHtml(digest)
  const session = JSON.parse(readFileSync('.xhh-session.json', 'utf8'))
  if (!session.heyboxId) {
    session.heyboxId = extractHeyboxId(session)
    if (session.heyboxId) saveSession(session)
  }
  const cdnMap = await ensureCdnImages(imageUrls, session)
  let finalHtml = rawHtml
  let imgOk = 0
  for (let i = 0; i < imageUrls.length; i++) {
    const cdn = cdnMap.get(imageUrls[i])
    if (cdn) {
      finalHtml = finalHtml.replace(`__IMG_${i}__`, cdn)
      imgOk++
    } else {
      finalHtml = finalHtml.replace(`<img src="__IMG_${i}__" />`, '')
    }
  }
  console.log(`[editor] "${digest.mainTitle.slice(0, 30)}" | 图片 ${imgOk}/${imageUrls.length} 张已就绪`)

  const browser = await chromium.launch({ headless: false, channel: 'msedge' })
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  await context.addCookies(session.cookies.map((c: any) => ({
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

  // 进入编辑器
  await page.goto('https://www.xiaoheihe.cn/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {})
  await page.waitForTimeout(4000)
  await page.getByText('发布内容', { exact: false }).first().click({ timeout: 8000 }).catch((e) => {
    throw new Error('找不到"发布内容"入口: ' + e.message.slice(0, 80))
  })
  await page.waitForTimeout(5000)
  await page.getByText('发布文章', { exact: true }).first().click({ timeout: 8000 }).catch(() => {})
  await page.waitForTimeout(2000)
  console.log('[editor] url:', page.url())

  // 标题
  const editors = page.locator('.ProseMirror')
  await editors.first().click({ timeout: 8000 })
  await page.keyboard.type(digest.mainTitle.slice(0, 30), { delay: 10 })
  console.log('[editor] 标题已填')

  // 正文：HTML 剪贴板粘贴
  await editors.last().click({ timeout: 8000 })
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
    }, finalHtml)
    .catch(() => 'synthetic')

  if (pasteOk === 'clipboard') {
    await page.keyboard.press('Control+v')
    console.log('[editor] HTML 已剪贴板粘贴')
  } else {
    // 降级：合成 paste 事件
    await page.evaluate((html) => {
      const target = [...document.querySelectorAll('.ProseMirror')].pop() as Element
      const dt = new DataTransfer()
      dt.setData('text/html', html)
      dt.setData('text/plain', html.replace(/<[^>]+>/g, ' '))
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, finalHtml)
    console.log('[editor] HTML 已合成 paste 事件注入')
  }
  await page.waitForTimeout(5000)
  const bodyText = await editors.last().innerText().catch(() => '')
  console.log('[editor] 正文长度（编辑器内）:', bodyText.length)

  // 社区
  let communityOk = false
  try {
    await page.getByText('添加社区', { exact: true }).first().click({ timeout: 8000 })
    await page.waitForTimeout(2000)
    const searchInput = page.locator('.editor__search-input--input').first()
    await searchInput.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {})
    await searchInput.fill(community, { timeout: 6000 }).catch(async () => {
      await searchInput.click({ timeout: 4000 }).catch(() => {})
      await page.keyboard.type(community, { delay: 30 })
    })
    await page.waitForTimeout(3000)
    // 弹层结构：.editor-model__topic-list-item > .topic-list-item__title（精确名称匹配）
    communityOk = await page
      .locator(`.topic-list-item__title:text-is("${community}")`)
      .first()
      .click({ timeout: 6000 })
      .then(() => true)
      .catch(() => false)
    console.log(communityOk ? `[editor] 社区已选: ${community}` : '[warn] 社区选项未点中')
  } catch (e) {
    console.log('[warn] 添加社区失败:', e instanceof Error ? e.message.slice(0, 80) : e)
  } finally {
    if (!communityOk) await page.keyboard.press('Escape').catch(() => {})
    await page.waitForTimeout(1000)
  }

  // 话题标签
  for (const t of tags) {
    let tagOk = false
    try {
      await page.getByText('添加话题', { exact: true }).first().click({ timeout: 6000 })
      await page.waitForTimeout(2000)
      const input = page.locator('.editor__search-input--input').first()
      await input.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      await input.fill(t, { timeout: 5000 }).catch(() => {})
      await page.waitForTimeout(2500)
      tagOk = await page
        .locator(`.topic-list-item__title:text-is("${t}")`)
        .first()
        .click({ timeout: 5000 })
        .then(() => true)
        .catch(() => false)
      console.log(tagOk ? `[editor] 话题已选: ${t}` : `[warn] 话题 "${t}" 未点中`)
    } catch {
      console.log(`[warn] 添加话题 "${t}" 失败，跳过`)
    } finally {
      if (!tagOk) await page.keyboard.press('Escape').catch(() => {})
      await page.waitForTimeout(800)
    }
  }

  // 关闭可能残留的弹层
  await page.keyboard.press('Escape').catch(() => {})
  await page.waitForTimeout(1000)
  await page.screenshot({ path: 'C:/Users/sinan/AppData/Local/Temp/opencode/shots/editor-final.png' })

  // 保存草稿 / 发布
  const action = doPublish ? '发布' : '保存草稿'
  await page.getByText(action, { exact: true }).first().click({ timeout: 8000 }).catch((e) => {
    throw new Error(`点击"${action}"失败: ` + e.message.slice(0, 80))
  })
  await page.waitForTimeout(8000)

  const resp = captured.filter((c: any) => c.status === 200).pop() as any
  const linkId = resp?.body ? (JSON.parse(resp.body).link_id ?? '') : ''
  console.log(`\n[done] ${doPublish ? '已发布' : '已存草稿'}${linkId ? ` link_id=${linkId}` : ''}`)
  console.log('[done] 到小黑盒 App「我的-创作中心-草稿箱」查看排版效果')
  writeFileSync('data/xhh-out/editor-capture.json', JSON.stringify(captured, null, 2))
  await page.waitForTimeout(15000)
  await browser.close()
}

main().catch((e) => {
  console.error('[xhh-editor-publish] fatal:', e)
  process.exit(1)
})
