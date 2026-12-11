import { readFileSync } from 'node:fs'
import { mdToArticleHtml } from '../src/xhh/markdown.ts'
import { loadSession, extractHeyboxId, saveSession } from '../src/xhh/session.ts'
import { ensureCdnImages, publishViaEditor } from '../src/xhh/editor-flow.ts'

/**
 * 任意 markdown 文章 → 小黑盒草稿/发布（只写不发爬取，独立于日报流程）。
 *
 * 用法：
 *   node scripts/xhh-publish-md.ts <文章.md> [--community 动漫] [--tag 话题] [--title 自定义标题] [--publish]
 *
 * markdown 支持一级标题（作文章标题）、## 板块、**粗体**、图片（自动转存小黑盒图床）。
 * 外链图片自动上传 COS 替换；小于 400×250 的缩略图自动过滤。
 */

function main() {
  const args = process.argv.slice(2)
  const file = args.find((a) => !a.startsWith('--') && !/^\d{4}-\d{2}-\d{2}$/.test(a))
  if (!file) {
    console.error('用法: node scripts/xhh-publish-md.ts <文章.md> [--community 动漫] [--tag x] [--title 标题] [--publish]')
    process.exit(1)
  }
  const doPublish = args.includes('--publish')
  const community = args.find((a, i) => args[i - 1] === '--community')
  const tags = args.filter((a, i) => args[i - 1] === '--tag').slice(0, 5)
  const customTitle = args.find((a, i) => args[i - 1] === '--title')

  const md = readFileSync(file, 'utf8')
  const { title, html, imageUrls } = mdToArticleHtml(md, customTitle)
  console.log(`[md] "${title}" | 图 ${imageUrls.length} 张`)

  const session = loadSession()
  if (!session.heyboxId) {
    session.heyboxId = extractHeyboxId(session)
    if (session.heyboxId) saveSession(session)
  }

  const run = async () => {
    const cdnMap = await ensureCdnImages(imageUrls, session)
    let finalHtml = html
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
    console.log(`[md] 图片就绪 ${imgOk}/${imageUrls.length}`)

    const result = await publishViaEditor(session, {
      title,
      html: finalHtml,
      community,
      tags: tags.length ? tags : undefined,
      publish: doPublish,
    })
    console.log(`[md] link_id=${result.linkId ?? '(未捕获，请到草稿箱确认)'}`)
  }

  run().catch((e) => {
    console.error('[xhh-publish-md] fatal:', e)
    process.exit(1)
  })
}

main()
