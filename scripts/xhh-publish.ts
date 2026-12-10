import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadSession, sessionFresh, saveSession } from '../src/xhh/session.ts'
import { restoreLogin } from '../src/xhh/client.ts'
import { createPost, topicSelectionSearch, uploadImage } from '../src/xhh/publish.ts'
import { parseDigest } from '../src/xhh/digest.ts'

/**
 * 发布日报到小黑盒：
 * 1. 读会话（需先 xhh-login 扫码登录）
 * 2. 解析日报 markdown → XHH 文章 HTML
 * 3. 外链图片逐张转存小黑盒图床（COS）
 * 4. 以文章（link_tag=11）发草稿；--publish 才正式发布
 *
 * 用法：
 *   node scripts/xhh-publish.ts [日期] --community 动漫 --tag ACG日报 --tag 动漫资讯 [--publish]
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** 日报 → 小黑盒文章 HTML（图文混排，段落短小贴近社区阅读习惯） */
function digestToHtml(d: ReturnType<typeof parseDigest>): { title: string; html: string; imageUrls: string[] } {
  const imageUrls: string[] = []
  const parts: string[] = []

  parts.push(`<p><b>${esc(d.subtitle)}</b></p>`)
  parts.push(`<p>${esc(d.lead)}</p>`)

  for (const sec of d.sections) {
    parts.push(`<p><b>【${esc(sec.title)}】</b></p>`)
    for (const it of sec.items) {
      parts.push(`<p><b>${it.num}. ${esc(it.title)}</b></p>`)
      for (const p of it.paras) parts.push(`<p>${esc(p)}</p>`)
      for (const im of it.images) {
        imageUrls.push(im.url)
        // 占位：转存后替换为 XHH CDN 地址
        parts.push(`<img src="__XHH_IMG_${imageUrls.length - 1}__" />`)
      }
    }
  }
  parts.push(`<p>${esc(d.closing)}</p>`)
  return { title: `${d.mainTitle}`.slice(0, 30), html: parts.join('\n'), imageUrls }
}

async function main() {
  const args = process.argv.slice(2)
  const date = (args.find((a) => DATE_RE.test(a)) ??
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())) as string
  const doPublish = args.includes('--publish')
  const tags = args.filter((a, i) => args[i - 1] === '--tag')
  const community = (args.find((a, i) => args[i - 1] === '--community') ?? '动漫') as string

  const session = loadSession()
  if (!sessionFresh(session)) console.log('[warn] 会话 cookie 可能已过期，若失败请重新 xhh-login')
  if (!session.heyboxId) {
    try {
      const me = await restoreLogin(session)
      const id = me?.account_detail?.userid ?? me?.profile?.heybox_id
      if (id) {
        session.heyboxId = String(id)
        saveSession(session)
        console.log(`[auth] heybox_id = ${id}（已回写会话文件）`)
      }
    } catch (e) {
      console.log(`[warn] restore_login 失败：${e instanceof Error ? e.message : e}`)
    }
  }

  // 解析日报
  const md = readFileSync(join('content', 'digests', `${date}.md`), 'utf8')
  const digest = parseDigest(md)
  const { title, html, imageUrls } = digestToHtml(digest)
  console.log(`[post] "${title}" | 分区=${community} | 话题标签=${tags.join(',')} | 外链图 ${imageUrls.length} 张`)

  // 查分区 id
  let topicId: string | undefined
  try {
    const sel = await topicSelectionSearch(community, session)
    const hit = (sel?.topic_selection ?? sel?.topics ?? sel ?? []).find?.(
      (t: { name?: string }) => String(t?.name ?? '') === community,
    )
    topicId = hit?.topic_id ? String(hit.topic_id) : (sel?.topic_selection?.[0]?.topic_id ? String(sel.topic_selection[0].topic_id) : undefined)
    console.log(`[post] 分区 "${community}" -> topic_id=${topicId ?? '未找到，稍后需要修正'}`)
  } catch (e) {
    console.log(`[warn] 分区查询失败（${e instanceof Error ? e.message : e}），将不带分区 dry-run`)
  }

  if (!doPublish && !topicId) {
    // dry-run：不上传不提交，仅落盘 payload 供检查
    const payload = { title, topic_ids: topicId ? [topicId] : [], hashtags: tags, draft: true, htmlPreview: html.slice(0, 500), imageUrls }
    mkdirSync('data/xhh-out', { recursive: true })
    writeFileSync(`data/xhh-out/${date}-payload.json`, JSON.stringify(payload, null, 2), 'utf8')
    console.log(`[dry-run] payload 已写入 data/xhh-out/${date}-payload.json（未联网写操作）`)
    return
  }

  // 转存图片
  let finalHtml = html
  for (let i = 0; i < imageUrls.length; i++) {
    const url = imageUrls[i]
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const buf = Buffer.from(await r.arrayBuffer())
      const mime = r.headers.get('content-type')?.split(';')[0] ?? 'image/jpeg'
      const name = `digest-${date}-${i}.${mime.includes('png') ? 'png' : 'jpg'}`
      const up = await uploadImage(session, name, buf, mime)
      finalHtml = finalHtml.replace(`__XHH_IMG_${i}__`, up.previewUrl)
      console.log(`[img ${i + 1}/${imageUrls.length}] ${url.slice(0, 60)} -> ${up.previewUrl.slice(0, 60)}`)
    } catch (e) {
      console.log(`[img ${i + 1}/${imageUrls.length}] 转存失败，替换为来源链接：${e instanceof Error ? e.message : e}`)
      finalHtml = finalHtml.replace(`__XHH_IMG_${i}__`, '')
    }
  }

  // 发草稿 / 发布
  const result = await createPost(session, {
    title,
    body: finalHtml,
    topicIds: topicId ? [topicId] : [],
    hashtags: tags.length ? tags : ['ACG日报'],
    rich: true,
    draft: !doPublish,
  })
  console.log(`[done] ${doPublish ? '已发布' : '已存草稿'}: ${JSON.stringify(result).slice(0, 300)}`)
}

main().catch((e) => {
  console.error('[xhh-publish] fatal:', e)
  process.exit(1)
})
