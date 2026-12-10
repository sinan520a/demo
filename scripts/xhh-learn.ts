import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { generalSearch } from '../src/xhh/client.ts'

/**
 * 小黑盒日报类文章学习（Playwright 版）：
 * 搜索接口直接调 API（可用），详情用真浏览器加载分享页并截获 link/tree 响应，
 * 绕开 API 直连的 JS-challenge 风控。样本落盘支持断点续采。
 */

const DATA_DIR = 'data/xhh-samples'
const SEARCH_TERMS = ['日报', '每日资讯', '新闻速递', '动漫资讯', '游戏资讯']
const KEYWORD_FILTER = /日报|每日|资讯|新闻|速递|快讯|情报站|早报|晚报/
const TOP_N = 20
const SEARCH_DELAY_MS = 3000
const PAGE_DELAY_MS = 4000
const PAGE_TIMEOUT_MS = 30000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const stripTags = (s: unknown) => String(s ?? '').replace(/<\/?[a-z_]+>/gi, '')

interface XhhBlock {
  type?: string
  text?: string
  url?: string
  [k: string]: unknown
}

interface Sample {
  linkId: number
  title: string
  author: string
  authorLevel: number
  createdAt: number
  linkTag: number
  commentNum: number
  likeNum: number
  favourCount: number
  hashtags: string[]
  topicTags: string[]
  blocks: XhhBlock[]
  textLen: number
}

async function main() {
  mkdirSync(DATA_DIR, { recursive: true })
  const statePath = join(DATA_DIR, 'daily-samples.json')
  const samples: Sample[] = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : []
  const seen = new Set(samples.map((s) => s.linkId))

  // ---------- 1. 搜索发现（API 可用） ----------
  const candidates: any[] = []
  for (const term of SEARCH_TERMS) {
    try {
      const res = await generalSearch(term, { limit: 20 })
      const links = ((res?.items ?? []) as any[])
        .filter((it) => it?.type === 'link' && it?.info)
        .map((it) => it.info)
        .filter((l) => l.linkid && KEYWORD_FILTER.test(stripTags(l.title)))
      console.log(`[search] "${term}": ${links.length} matched`)
      candidates.push(...links)
    } catch (e) {
      console.log(`[warn] search "${term}" failed: ${e instanceof Error ? e.message : e}`)
    }
    await sleep(SEARCH_DELAY_MS)
  }
  const ranked = candidates
    .filter((l) => !seen.has(l.linkid))
    .map((l) => ({ l, score: (l.comment_num ?? 0) + (l.link_award_num ?? 0) * 3 }))
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_N)
  console.log(`[plan] unique=${candidates.filter((l) => !seen.has(l.linkid)).length}, fetching ${ranked.length}`)

  // ---------- 2. 浏览器抓详情 ----------
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
  })

  for (const { l } of ranked) {
    const linkId = l.linkid
    const page = await context.newPage()
    let treeJson: any = null
    const handler = async (resp: import('playwright').Response) => {
      if (!treeJson && resp.url().includes('/bbs/app/link/tree')) {
        try {
          const j = await resp.json()
          if (j?.status === 'ok' && j?.result?.link?.body) treeJson = j.result
        } catch {}
      }
    }
    page.on('response', handler)
    try {
      await page.goto(`https://www.xiaoheihe.cn/app/bbs/link/${linkId}`, {
        waitUntil: 'domcontentloaded',
        timeout: PAGE_TIMEOUT_MS,
      })
      // 等页面自己发出 link/tree 请求
      for (let i = 0; i < 30 && !treeJson; i++) await page.waitForTimeout(1000)
      if (!treeJson) throw new Error('link/tree response not captured')
      const body = treeJson.link.body
      const blocks: XhhBlock[] = (() => {
        try {
          const arr = JSON.parse(body.text ?? '[]')
          return Array.isArray(arr) ? arr : []
        } catch {
          return []
        }
      })()
      samples.push({
        linkId,
        title: stripTags(l.title ?? body.title),
        author: String(body.user?.username ?? l.user?.username ?? ''),
        authorLevel: Number(l.user?.level_info?.level ?? 0),
        createdAt: Number(l.create_at ?? body.create_time ?? 0),
        linkTag: Number(l.link_tag ?? 0),
        commentNum: Number(l.comment_num ?? treeJson.link.stats?.comment_num ?? 0),
        likeNum: Number(l.link_award_num ?? 0),
        favourCount: Number(treeJson.link.stats?.favour_count ?? 0),
        hashtags: (l.hashtags ?? []).map((h: any) => String(h.name ?? '')),
        topicTags: (l.topics ?? []).map((x: any) => String(x.name ?? '')),
        blocks,
        textLen: blocks.reduce((n, b) => n + (b.type === 'text' ? (b.text?.length ?? 0) : 0), 0),
      })
      seen.add(linkId)
      writeFileSync(statePath, JSON.stringify(samples, null, 2), 'utf8')
      console.log(
        `[ok] ${linkId} "${stripTags(l.title).slice(0, 30)}" blocks=${blocks.length} textLen=${samples[samples.length - 1].textLen}`,
      )
    } catch (e) {
      console.log(`[warn] ${linkId} failed: ${e instanceof Error ? e.message : e}`)
    } finally {
      await page.close()
      await sleep(PAGE_DELAY_MS)
    }
  }
  await browser.close()

  writeFileSync(statePath, JSON.stringify(samples, null, 2), 'utf8')
  console.log(`\n[saved] ${samples.length} samples -> ${statePath}`)

  const analysis = analyze(samples)
  writeFileSync(join(DATA_DIR, 'daily-analysis.json'), JSON.stringify(analysis, null, 2), 'utf8')
  printSummary(analysis)
}

function analyze(samples: Sample[]) {
  const total = samples.length
  const byTag: Record<string, number> = {}
  const titleLens: number[] = []
  let withEmoji = 0
  const emojiRe = /\[cube_[^\]]+\]/g
  const emojiTest = /\[cube_[^\]]+\]/
  const emojiKinds = new Map<string, number>()
  const paraLens: number[] = []
  const imgCounts: number[] = []
  const blockSequences: string[] = []
  const textBeforeFirstImg: number[] = []
  const hashtagCounts: number[] = []
  const topicTagCounts: number[] = []
  const numberingRe = /(^|\n)\s*(?:[①②③④⑤⑥⑦⑧⑨⑩]|[0-9]{1,2}[\.、\)）]|[一二三四五六七八九十][、\.])\s*/
  const numberedSamples: number[] = []
  const dividerSamples: number[] = []

  for (const s of samples) {
    byTag[String(s.linkTag)] = (byTag[String(s.linkTag)] ?? 0) + 1
    titleLens.push(s.title.length)
    if (emojiTest.test(s.title)) withEmoji++
    for (const m of s.title.matchAll(emojiRe)) emojiKinds.set(m[0], (emojiKinds.get(m[0]) ?? 0) + 1)
    hashtagCounts.push(s.hashtags.length)
    topicTagCounts.push(s.topicTags.length)
    imgCounts.push(s.blocks.filter((b) => b.type !== 'text').length)

    const seq: string[] = []
    let textBeforeImg = 0
    let seenImg = false
    const fullText: string[] = []
    for (const b of s.blocks) {
      const isText = b.type === 'text' || (!b.type && b.text)
      seq.push(isText ? 'T' : 'I')
      if (isText) {
        const t = b.text ?? ''
        fullText.push(t)
        paraLens.push(t.length)
        if (!seenImg) textBeforeImg += t.length
        for (const m of t.matchAll(emojiRe)) emojiKinds.set(m[0], (emojiKinds.get(m[0]) ?? 0) + 1)
      } else seenImg = true
    }
    blockSequences.push(seq.join(''))
    textBeforeFirstImg.push(textBeforeImg)
    const joined = fullText.join('\n')
    const numbered = (joined.match(new RegExp(numberingRe.source, 'g')) ?? []).length
    if (numbered >= 3) numberedSamples.push(numbered)
    if (/[-—=~＝·•]{5,}|\n{4,}/.test(joined)) dividerSamples.push(1)
  }

  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0)
  const median = (a: number[]) => {
    if (!a.length) return 0
    const s = [...a].sort((x, y) => x - y)
    return s[Math.floor(s.length / 2)]
  }
  const pct = (a: number[], p: number) => {
    if (!a.length) return 0
    const s = [...a].sort((x, y) => x - y)
    return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]
  }

  return {
    total,
    byTag,
    title: {
      avgLen: avg(titleLens),
      minLen: titleLens.length ? Math.min(...titleLens) : 0,
      maxLen: titleLens.length ? Math.max(...titleLens) : 0,
      withEmoji,
    },
    paragraphs: { avgLen: avg(paraLens), medianLen: median(paraLens), p90Len: pct(paraLens, 0.9), count: paraLens.length },
    images: { avgCount: avg(imgCounts), medianCount: median(imgCounts), maxCount: imgCounts.length ? Math.max(...imgCounts) : 0 },
    textBeforeFirstImg: { avg: avg(textBeforeFirstImg), median: median(textBeforeFirstImg) },
    emojiTop: [...emojiKinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15),
    sequencePatterns: countPatterns(blockSequences),
    hashtags: { avg: avg(hashtagCounts), max: hashtagCounts.length ? Math.max(...hashtagCounts) : 0 },
    topicTags: { avg: avg(topicTagCounts), max: topicTagCounts.length ? Math.max(...topicTagCounts) : 0 },
    structure: { numberedLists: numberedSamples.length, dividerSamples: dividerSamples.length },
    engagement: { avgComments: avg(samples.map((s) => s.commentNum)), avgLikes: avg(samples.map((s) => s.likeNum)) },
    blockTypeKinds: [...new Set(samples.flatMap((s) => s.blocks.map((b) => b.type ?? (b.text ? 'text' : 'unknown'))))],
    sampleTitles: samples.slice(0, 15).map((s) => ({ id: s.linkId, title: s.title, tag: s.linkTag })),
  }
}

function countPatterns(seqs: string[]): { pattern: string; count: number }[] {
  const m = new Map<string, number>()
  for (const s of seqs) m.set(s, (m.get(s) ?? 0) + 1)
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([pattern, count]) => ({ pattern, count }))
}

function printSummary(a: ReturnType<typeof analyze>) {
  console.log('\n===== 日报类文章排版统计 =====')
  console.log(`样本: ${a.total} | 类型分布(11=文章 27=图文): ${JSON.stringify(a.byTag)}`)
  console.log(`标题: 平均 ${a.title.avgLen} 字 (${a.title.minLen}-${a.title.maxLen})，带表情 ${a.title.withEmoji}/${a.total}`)
  console.log(`段落: 平均 ${a.paragraphs.avgLen} 字，中位 ${a.paragraphs.medianLen}，P90 ${a.paragraphs.p90Len}，共 ${a.paragraphs.count} 段`)
  console.log(`图片: 平均 ${a.images.avgCount} 张，中位 ${a.images.medianCount}，最多 ${a.images.maxCount}`)
  console.log(`首图前文字: 平均 ${a.textBeforeFirstImg.avg} 字，中位 ${a.textBeforeFirstImg.median}`)
  console.log(`序号列表结构: ${a.structure.numberedLists}/${a.total} 篇；分隔线: ${a.structure.dividerSamples}/${a.total} 篇`)
  console.log(`话题标签: 平均 ${a.topicTags.avg} (最多 ${a.topicTags.max})；hashtag: 平均 ${a.hashtags.avg} (最多 ${a.hashtags.max})`)
  console.log(`块类型: ${a.blockTypeKinds.join(', ')}`)
  console.log(`高频表情: ${a.emojiTop.slice(0, 8).map(([k, v]) => `${k}×${v}`).join(' ')}`)
  console.log(`图文序列 (T=文 I=图):`)
  for (const p of a.sequencePatterns.slice(0, 8)) console.log(`  ${p.pattern.length > 50 ? p.pattern.slice(0, 50) + '…' : p.pattern}  ×${p.count}`)
  console.log(`互动: 平均评论 ${a.engagement.avgComments}，平均点赞 ${a.engagement.avgLikes}`)
  console.log(`样本标题:`)
  for (const t of a.sampleTitles) console.log(`  [${t.tag}] ${t.title.slice(0, 40)}`)
}

main().catch((e) => {
  console.error('[xhh-learn] fatal:', e)
  process.exit(1)
})
