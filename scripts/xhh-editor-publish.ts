import { readFileSync } from 'node:fs'
import { parseDigest, digestToArticleHtml } from '../src/xhh/digest.ts'
import { loadSession, extractHeyboxId, saveSession } from '../src/xhh/session.ts'
import { ensureCdnImages, publishViaEditor } from '../src/xhh/editor-flow.ts'

/**
 * 日报 → 小黑盒草稿/发布。
 *
 * 用法：node scripts/xhh-editor-publish.ts [日期] [--community 动漫] [--tag 动漫资讯] [--publish]
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

async function main() {
  const args = process.argv.slice(2)
  const date = (args.find((a) => DATE_RE.test(a)) ??
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())) as string
  const doPublish = args.includes('--publish')
  const community = args.find((a, i) => args[i - 1] === '--community') ?? '动漫'
  const tags = args.filter((a, i) => args[i - 1] === '--tag').slice(0, 5)

  // 解析日报 + 图片全部转存到 CDN
  const md = readFileSync(`content/digests/${date}.md`, 'utf8')
  const digest = parseDigest(md)
  const { html: rawHtml, imageUrls } = digestToArticleHtml(digest)
  const session = loadSession()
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

  await publishViaEditor(session, {
    title: digest.mainTitle.slice(0, 30),
    html: finalHtml,
    community,
    tags: tags.length ? tags : undefined,
    publish: doPublish,
  })
}

main().catch((e) => {
  console.error('[xhh-editor-publish] fatal:', e)
  process.exit(1)
})
