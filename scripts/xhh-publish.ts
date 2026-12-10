import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { loadSession, extractHeyboxId, saveSession } from '../src/xhh/session.ts'
import { resolveSelection, uploadImage, createPost, type ImgBlock } from '../src/xhh/publish.ts'
import { probeImage } from '../src/xhh/images.ts'
import { parseDigest, escHtml } from '../src/xhh/digest.ts'

/**
 * 发布日报到小黑盒（草稿默认，--publish 才正式发布）。
 *
 * 用法：
 *   node scripts/xhh-publish.ts [日期] --community 动漫 --tag ACG日报 [--publish]
 *
 * 流程：解析日报 → 解析分区/话题（精确名称）→ 逐图转存 COS →
 *       提交文章（html 块 + img 元数据块，link_tag=11）
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UPLOAD_CACHE = 'data/xhh-out/upload-cache.json'
const REQUEST_GAP_MS = 3000 // 写请求之间的节流间隔（平台风控敏感）

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface CacheEntry {
  url: string
  width: number | null
  height: number | null
  thumb?: string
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
  writeFileSync(UPLOAD_CACHE, JSON.stringify(cache, null, 2), 'utf8')
}

interface DigestAsset {
  html: string
  imageUrls: string[]
}

/** 日报 → 文章 HTML（外链图用占位符，上传后替换为 CDN 地址） */
function digestToHtml(mainTitle: string, digest: ReturnType<typeof parseDigest>): DigestAsset {
  const imageUrls: string[] = []
  const parts: string[] = []

  parts.push(`<p><b>${escHtml(digest.subtitle)}</b></p>`)
  parts.push(`<p>${escHtml(digest.lead)}</p>`)

  for (const sec of digest.sections) {
    parts.push(`<p><b>【${escHtml(sec.title)}】</b></p>`)
    for (const it of sec.items) {
      parts.push(`<p><b>${it.num}. ${escHtml(it.title)}</b></p>`)
      for (const p of it.paras) parts.push(`<p>${escHtml(p)}</p>`)
      for (const im of it.images) {
        imageUrls.push(im.url)
        // 仅当图片标签独立成段时才保留 img 标签（编辑器要求）
        parts.push(`<img src="__IMG_${imageUrls.length - 1}__" />`)
      }
    }
  }
  parts.push(`<p>${escHtml(digest.closing)}</p>`)
  return { html: parts.join('\n'), imageUrls }
}

function plainTextOf(digest: ReturnType<typeof parseDigest>): string {
  return (
    [digest.subtitle, digest.lead, digest.closing].join('\n') +
    digest.sections.flatMap((s) => s.items.flatMap((it) => [it.title, ...it.paras])).join('\n')
  )
}

async function main() {
  const args = process.argv.slice(2)
  // --wait-min N：启动前等待 N 分钟（用于风控冷却后的延迟重试）
  const waitIdx = args.indexOf('--wait-min')
  if (waitIdx >= 0) {
    const min = Number(args[waitIdx + 1] ?? 0)
    if (min > 0) {
      console.log(`[wait] cooling down ${min} min...`)
      await sleep(min * 60_000)
    }
  }
  const date = (args.find((a) => DATE_RE.test(a)) ??
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())) as string
  const doPublish = args.includes('--publish')
  const community = args.find((a, i) => args[i - 1] === '--community') ?? '动漫'
  const tags = args.filter((a, i) => args[i - 1] === '--tag')

  const session = loadSession()
  if (!session.heyboxId) {
    session.heyboxId = extractHeyboxId(session)
    if (session.heyboxId) saveSession(session)
  }
  console.log(`[auth] heybox_id=${session.heyboxId ?? '(未知)'}，会话 cookie ${session.cookies.length} 个`)

  // 解析日报
  const md = readFileSync(`content/digests/${date}.md`, 'utf8')
  const digest = parseDigest(md)
  const { html, imageUrls } = digestToHtml(digest.mainTitle, digest)
  const title = digest.mainTitle.slice(0, 30)
  if (!title) throw new Error('日报标题解析失败，请检查 markdown 格式')
  console.log(`[post] "${title}" | 分区=${community} | 话题=${tags.join(',')} | 外链图 ${imageUrls.length} 张`)

  // 分区解析（精确名称）
  let topicId: string | undefined
  try {
    const sel = await resolveSelection(session, 'topic', community)
    topicId = sel.topicId
    console.log(`[post] 分区 "${community}" -> topic_id=${topicId}`)
  } catch (e) {
    console.log(`[warn] 分区解析失败：${e instanceof Error ? e.message : e}（将不带分区提交）`)
  }

  // 话题标签解析（不存在则跳过，不阻塞发布）
  const hashtags: string[] = []
  for (const t of tags.slice(0, 5)) {
    try {
      const sel = await resolveSelection(session, 'hashtag', t)
      if (sel.name) hashtags.push(sel.name)
      console.log(`[post] 话题 "${t}" OK`)
    } catch {
      console.log(`[warn] 话题 "${t}" 不存在，跳过`)
    }
  }

  // 图片转存（带缓存：同源图不重复上传，节省风控额度）
  const cache = loadCache()
  const imgBlocks: ImgBlock[] = []
  let finalHtml = html
  for (let i = 0; i < imageUrls.length; i++) {
    const url = imageUrls[i]
    const cached = cache[url]
    if (cached) {
      finalHtml = finalHtml.replace(`__IMG_${i}__`, cached.url)
      imgBlocks.push({ type: 'img', url: cached.url, width: cached.width, height: cached.height })
      console.log(`[img ${i + 1}/${imageUrls.length}] (cached) ${cached.url.slice(0, 70)}`)
      continue
    }
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const buf = Buffer.from(await r.arrayBuffer())
      const meta = probeImage(buf) ?? { width: 0, height: 0, mime: 'image/jpeg' }
      const mime = (r.headers.get('content-type')?.split(';')[0] ?? meta.mime).trim() || meta.mime
      const name = `digest-${date}-${i}.${mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg'}`
      await sleep(REQUEST_GAP_MS)
      const up = await uploadImage(session, name, buf, mime, meta.width, meta.height)
      finalHtml = finalHtml.replace(`__IMG_${i}__`, up.url)
      imgBlocks.push({ type: 'img', url: up.url, width: meta.width || null, height: meta.height || null })
      cache[url] = { url: up.url, width: meta.width || null, height: meta.height || null, thumb: up.thumb }
      saveCache(cache)
      console.log(`[img ${i + 1}/${imageUrls.length}] ${up.url.slice(0, 70)}`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.log(`[img ${i + 1}/${imageUrls.length}] 失败(${msg})，移除该图`)
      finalHtml = finalHtml.replace(`<img src="__IMG_${i}__" />`, '')
    }
  }

  // 提交（发布前留出节流间隔）
  await sleep(REQUEST_GAP_MS * 2)

  // 提交
  const result = await createPost(session, {
    title,
    html: finalHtml,
    imgBlocks,
    plainText: plainTextOf(digest),
    topicIds: topicId,
    hashtags: hashtags.length ? hashtags : undefined,
    draft: !doPublish,
  })
  console.log(`\n[done] ${result.isDraft ? '已存入草稿箱' : '已正式发布'}${result.linkId ? ` link_id=${result.linkId}` : ''}`)
  console.log(`[done] 请到小黑盒 App/网页创作者中心查看与进一步编辑`)
}

main().catch((e) => {
  console.error('[xhh-publish] fatal:', e)
  process.exit(1)
})
