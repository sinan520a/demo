import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { htmlToBlocks } from '../src/sources/rss.ts'
import { parseDigest } from '../src/xhh/digest.ts'
import { bigramSimilarity, bigrams, normalizeTitle } from '../src/dedup.ts'
import type { DayFile, NewsItem } from '../src/types.ts'

/**
 * AI 日报生成（JSON 结构化输出版）：
 * 1. 预处理：去重、来源配额、新鲜度排序、原文补图
 * 2. LLM 输出严格 JSON（选题+翻译），markdown 由代码渲染（格式恒定可解析）
 * 3. 输出到 content/digests/YYYY-MM-DD.md
 *
 * 环境变量：LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
 */

// ---------- 选稿 ----------

interface Candidate {
  title: string
  url: string
  source: string
  category: string
  lang?: string
  summary?: string
  cover?: string
  /** 全部可用图片（含 cover，最多 4 张） */
  images: string[]
  hotValue?: number
  weight: number
  publishedAt: string
}

/** 每来源配额：放宽抓取上限，把"选哪些"交给 LLM 按热度/新鲜度决策 */
const SOURCE_QUOTA: Record<string, number> = {
  'ann-news': 10,
  'ann-all': 4,
  animecorner: 8,
  animeherald: 5,
  'mal-news': 6,
  'crunchyroll-news': 6,
  'google-anime-news': 5,
  anitrendz: 5,
  'natalie-comic': 8,
  animeanime: 6,
  '4gamer': 8,
  automaton: 8,
  'inside-games': 8,
  'bangumi-calendar': 12,
  'bilibili-hot': 10,
  'bilibili-popular': 8,
  'bilibili-ranking': 6,
  'weibo-hot': 10,
}

const ACG_HINT = /动漫|动画|漫画|番剧|声优|轻小说|gal|二次元|手办|cos|游戏|steam|switch|ps5|xbox|原神|崩坏|明日方舟|米哈游|任天堂|索尼|fate|ova|剧场版| season|anime|manga|light novel/i

/** 提取条目全部可用图片（blocks 里的图 + cover，去重，最多 4 张） */
function imagesOf(it: NewsItem): string[] {
  const urls: string[] = []
  const push = (u?: string) => {
    if (u && !urls.includes(u)) urls.push(u)
  }
  for (const b of it.blocks ?? []) {
    if (b.type !== 'text' && typeof b.url === 'string') push(b.url)
  }
  push(it.cover)
  return urls.slice(0, 4)
}

export function selectCandidates(items: NewsItem[]): Candidate[] {
  const bySource = new Map<string, NewsItem[]>()
  for (const it of items) {
    if (it.dupOf) continue
    const list = bySource.get(it.source) ?? []
    list.push(it)
    bySource.set(it.source, list)
  }

  const out: Candidate[] = []
  for (const [source, list] of bySource) {
    const quota = SOURCE_QUOTA[source] ?? 5
    const needFilter = source.startsWith('bilibili-') || source === 'weibo-hot'
    const pool = needFilter ? list.filter((i) => ACG_HINT.test(i.title)) : list
    const sorted = [...pool].sort((a, b) => {
      const recency = (x: NewsItem) => {
        const ageH = (Date.now() - Date.parse(x.publishedAt)) / 3_600_000
        return ageH <= 24 ? 1 : ageH <= 48 ? 0.5 : 0
      }
      return (
        recency(b) - recency(a) ||
        b.weight * 1000 + Math.min(b.hotValue ?? 0, 5_000_000) / 5000 -
          (a.weight * 1000 + Math.min(a.hotValue ?? 0, 5_000_000) / 5000)
      )
    })
    for (const it of sorted.slice(0, quota)) {
      out.push({
        title: it.title,
        url: it.url,
        source: it.source,
        category: it.category,
        lang: it.lang,
        summary: it.summary?.slice(0, 300),
        cover: it.cover,
        images: imagesOf(it),
        hotValue: it.hotValue,
        weight: it.weight,
        publishedAt: it.publishedAt,
      })
    }
  }
  return out
}

// ---------- 原文补图 ----------

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 仅这些源做原文补图（真实文章页，排除搜索页/话题页/代理源） */
const ENRICHABLE = new Set([
  'animecorner', 'animeherald', 'mal-news', 'natalie-comic', 'animeanime',
  '4gamer', 'automaton', 'inside-games', 'ann-news', 'ann-all', 'anitrendz',
])

const JUNK_IMG_RE = /logo|icon|avatar|banner|facebook|twitter|analytics|pixel|spacer|1x1|noimage|\/ad[_s]|\/ads\/|common\/|\/assets\/|sprite|badge|ranking|footer|header_|nav_|button|emoji|stamp/i

/** 图片不足 2 张的重点条目抓原文页补图（best-effort；≥2 篇共用的 URL 判为站点公共图丢弃） */
async function enrichImages(candidates: Candidate[], maxFetch = 30): Promise<number> {
  const need = candidates
    .filter((c) => c.images.length < 2 && ENRICHABLE.has(c.source))
    .sort((a, b) => b.weight - a.weight || (b.hotValue ?? 0) - (a.hotValue ?? 0))
    .slice(0, maxFetch)
  let added = 0
  let active = 0
  const results = new Map<string, string[]>()
  const urlRefCount = new Map<string, number>() // URL 出现在几篇文章里
  await new Promise<void>((resolve) => {
    for (const c of need) {
      active++
      fetch(c.url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*' },
        signal: AbortSignal.timeout(12000),
      })
        .then(async (r) => {
          if (r.ok) {
            const html = await r.text()
            let imgs = [...html.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1])
            imgs = imgs
              .map((u) => {
                try {
                  return new URL(u, c.url).toString() // 相对路径解析
                } catch {
                  return ''
                }
              })
              .filter((u) => u && !JUNK_IMG_RE.test(u))
            const unique = [...new Set(imgs)].filter((u) => !c.images.includes(u)).slice(0, 3)
            if (unique.length > 0) {
              results.set(c.url, unique)
              for (const u of unique) urlRefCount.set(u, (urlRefCount.get(u) ?? 0) + 1)
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          active--
          if (active === 0) resolve()
        })
    }
    if (need.length === 0) resolve()
  })
  // 站点公共图（≥2 篇共用）剔除
  for (const [url, urls] of results) {
    const kept = urls.filter((u) => (urlRefCount.get(u) ?? 0) < 2)
    if (kept.length > 0) results.set(url, kept)
    else results.delete(url)
  }
  for (const c of candidates) {
    const extra = results.get(c.url)
    if (extra) {
      c.images = [...c.images, ...extra].slice(0, 4)
      added += extra.length
    }
  }
  return added
}

// ---------- LLM（JSON 输出） ----------

interface LlmItem {
  title: string
  text: string
  images: string[]
  sources: string[]
}
interface LlmSection {
  title: string
  items: LlmItem[]
}
interface LlmDigest {
  subtitle: string
  lead: string
  sections: LlmSection[]
}

const SYSTEM_PROMPT = `你是《ACG 日报》的编辑。从素材中挑选当天最热门、最受关注的新闻，翻译整理成中文日报。

输出必须是合法 JSON（无注释、无多余文本），结构如下：
{
  "subtitle": "吸引人的副标题（15-30字）",
  "lead": "今日看点，2-3 句客观概述",
  "sections": [
    { "title": "板块名，如 动画资讯", "items": [
      { "title": "新闻标题（15-30字，中文）", "text": "1-3 句客观事实陈述（谁宣布了什么、何时发售、关键数据）", "images": ["素材里的图片URL，原样复制"], "sources": ["素材里的原文链接"] }
    ]}
  ]
}

硬性规则：
1. 每个板块 3-4 条重点新闻（宁缺毋滥）；板块示例：动画资讯 / 漫画·轻小说 / 游戏业界 / 今日放送 / 社区热议，按素材灵活取舍
2. 优先选择素材"图片"字段有图片的条目，重要内容即使无图也可选用
3. 每条的 images 字段从该条素材"图片"字段里原样复制全部可用 URL
4. 优先选今天（24 小时内）发布、热度最高的内容；忽略与 ACG/游戏文化无关的条目
5. 语气客观、简洁、信息密度高；禁止玩梗、调侃、主观评价、互动语
6. 外语内容翻译成自然流畅的中文，作品名用通行译名或原名
7. 不要结尾总结；正文以最后一条新闻结束
8. images/sources 里的 URL 必须原样取自素材，禁止编造`

function buildUserPrompt(date: string, candidates: Candidate[]): string {
  const lines: string[] = [`今天是 ${date}。以下是今日抓取的素材（标注新鲜度与热度）：`, '']
  for (const c of candidates) {
    const age = Math.max(0, Math.round((Date.now() - Date.parse(c.publishedAt)) / 3_600_000))
    const imgList = c.images.length ? c.images.join(' | ') : '（无图）'
    lines.push(
      [
        `- 标题: ${c.title}`,
        `  来源: ${c.source}${c.lang ? `(${c.lang})` : ''} | ${age}小时前${c.hotValue ? ` | 热度: ${c.hotValue}` : ''}`,
        c.summary ? `  摘要: ${c.summary}` : null,
        `  图片: ${imgList}`,
        `  链接: ${c.url}`,
      ]
        .filter(Boolean)
        .join('\n'),
    )
  }
  lines.push('', '请按 JSON 结构输出本期日报。')
  return lines.join('\n')
}

/** 宽容 JSON 提取（容忍代码围栏/前后杂文） */
function extractJson(text: string): any {
  const direct = text.trim()
  try {
    return JSON.parse(direct)
  } catch {}
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(direct)
  if (fence) {
    try {
      return JSON.parse(fence[1].trim())
    } catch {}
  }
  const first = direct.indexOf('{')
  const last = direct.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(direct.slice(first, last + 1))
    } catch {}
  }
  throw new Error('LLM 输出不是合法 JSON')
}

async function callLLM(userPrompt: string, jsonMode: boolean): Promise<any> {
  const baseUrl = process.env.LLM_BASE_URL ?? 'https://api.openai.com/v1'
  const apiKey = process.env.LLM_API_KEY
  const model = process.env.LLM_MODEL ?? 'gpt-4o-mini'
  if (!apiKey) throw new Error('LLM_API_KEY 未设置')

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.5,
      max_tokens: 16000,
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    }),
    signal: AbortSignal.timeout(600_000),
  })
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    throw new Error(`LLM HTTP ${res.status}: ${t.slice(0, 300)}`)
  }
  const j: any = await res.json()
  const content = j.choices?.[0]?.message?.content
  if (!content) throw new Error(`LLM 返回为空: ${JSON.stringify(j).slice(0, 300)}`)
  return extractJson(content)
}

/** 校验过滤 LLM 输出：URL 必须来自素材；跨天标题查重；昨日已用图片剔除；当日图片去重 */
function sanitizeDigest(
  raw: any,
  allowedImages: Set<string>,
  allowedUrls: Set<string>,
  prev: PrevDigest | null,
): LlmDigest {
  if (!raw || !Array.isArray(raw.sections)) throw new Error('JSON 结构缺 sections')
  const sections: LlmSection[] = []
  const usedImages = new Set<string>() // 当日跨条目去重
  let dupTitles = 0
  let dupImages = 0
  for (const s of raw.sections) {
    if (!s?.title || !Array.isArray(s.items)) continue
    const items: LlmItem[] = []
    for (const it of s.items) {
      if (!it?.title || !it?.text) continue
      const title = String(it.title).trim().slice(0, 60)
      const text = String(it.text).trim()
      // 跨天标题查重：与昨日报道过的事件重复则丢弃
      if (similarToPrev(title, prev)) {
        dupTitles++
        console.log(`[gen] 跨天查重丢弃(标题相似): "${title.slice(0, 40)}"`)
        continue
      }
      // 作品级查重：昨日报过的作品，今天任何相关新闻一律丢弃
      if (prev?.workNames.length) {
        const hit = prev.workNames.find((w) => title.includes(w) || text.includes(w))
        if (hit) {
          dupTitles++
          console.log(`[gen] 跨天查重丢弃(作品「${hit}」已报道): "${title.slice(0, 40)}"`)
          continue
        }
      }
      let images = (Array.isArray(it.images) ? (it.images as unknown[]) : [])
        .map((u) => String(u))
        .filter((u: string) => allowedImages.has(u) || allowedUrls.has(u))
        .slice(0, 4)
      images = images.filter((u: string) => {
        if (prev?.images.has(u)) {
          dupImages++
          return false
        }
        if (usedImages.has(u)) return false // 当日条目间重复
        return true
      })
      images.forEach((u) => usedImages.add(u))
      items.push({
        title,
        text: String(it.text).trim(),
        images,
        sources: (Array.isArray(it.sources) ? (it.sources as unknown[]) : [])
          .map((u) => String(u))
          .filter((u: string) => allowedUrls.has(u) || allowedImages.has(u))
          .slice(0, 3),
      })
    }
    if (items.length > 0) sections.push({ title: String(s.title).trim(), items })
  }
  if (dupTitles > 0 || dupImages > 0) {
    console.log(`[gen] 查重统计: 丢弃重复标题 ${dupTitles} 条、昨日用图 ${dupImages} 张`)
  }
  if (sections.length === 0) throw new Error('JSON 无有效板块（可能全部与昨日重复）')
  return {
    subtitle: String(raw.subtitle ?? '').trim().slice(0, 50),
    lead: String(raw.lead ?? '').trim(),
    sections,
  }
}

// ---------- markdown 渲染（格式由代码控制，恒定可解析） ----------

function renderDigestMd(date: string, issue: number, d: LlmDigest): string {
  const lines: string[] = []
  lines.push(`《ACG日报》第 ${issue} 期 · ${date}`)
  if (d.subtitle) lines.push(`副标题：${d.subtitle}`)
  lines.push('')
  lines.push('今日看点：')
  lines.push(d.lead)
  lines.push('')
  let n = 0
  for (const s of d.sections) {
    lines.push(`## ${s.title}`)
    lines.push('')
    for (const it of s.items) {
      n++
      lines.push(`**${n}. ${it.title}**`)
      lines.push(it.text)
      for (const img of it.images) lines.push(`![](${img})`)
      if (it.sources.length > 0) {
        lines.push(`来源：${it.sources.map((u) => `[原文链接](${u})`).join('、')}`)
      }
      lines.push('')
    }
    lines.push('')
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

// ---------- 跨天查重 ----------

function prevDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

interface PrevDigest {
  titles: string[]
  texts: string[]
  titleGrams: Set<string>[]
  images: Set<string>
  /** 昨日报道过的作品名（含去"的"前缀变体），任何相关新闻一律排除 */
  workNames: string[]
}

/** 从标题/正文提取《》「」『』内作品名，并生成去"的"前缀变体 */
function extractWorkNames(titles: string[], texts: string[]): string[] {
  const names = new Set<string>()
  const corpus = [...titles, ...texts]
  const re = /[《「『]([^《》「」『』]{2,24})[》」』]/g
  for (const t of corpus) {
    for (const m of t.matchAll(re)) {
      const n = m[1].trim()
      if (!n || /^(第|Season|剧场版|TV|new|the)/i.test(n)) continue
      names.add(n)
      const de = n.split(/的|之/)[0]
      if (de && de.length >= 3) names.add(de)
    }
  }
  return [...names]
}

/** 载入上一天日报（标题+图片），用于选材查重 */
function loadPrevDigest(date: string): PrevDigest | null {
  const p = join('content', 'digests', `${prevDay(date)}.md`)
  if (!existsSync(p)) return null
  try {
    const d = parseDigest(readFileSync(p, 'utf8'))
    const titles = d.sections.flatMap((s) => s.items.map((i) => i.title))
    const texts = d.sections.flatMap((s) => s.items.map((i) => i.paras.join(' ')))
    return {
      titles,
      texts,
      titleGrams: titles.map((t) => bigrams(normalizeTitle(t))),
      images: new Set(d.sections.flatMap((s) => s.items.flatMap((i) => i.images.map((x) => x.url)))),
      workNames: extractWorkNames(titles, texts),
    }
  } catch {
    return null
  }
}

/** 与昨日任一标题的二元组相似度是否超阈 */
function similarToPrev(title: string, prev: PrevDigest | null, threshold = 0.55): boolean {
  if (!prev) return false
  const g = bigrams(normalizeTitle(title))
  return prev.titleGrams.some((pg) => bigramSimilarity(g, pg) >= threshold)
}

// ---------- 主流程 ----------

function shanghaiDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

async function main() {
  const args = process.argv.slice(2)
  const date = args[0] ?? shanghaiDate()
  const dataDir = args[1] ?? 'data'
  // 期号：显式传入 > 同日重生成沿用原期号 > 按已有文件数自动递增
  let issueNum = Number(args[2] ?? 0)
  if (!issueNum) {
    const existing = join('content', 'digests', `${date}.md`)
    if (existsSync(existing)) {
      const fm = /^issue:\s*(\d+)/m.exec(readFileSync(existing, 'utf8'))
      issueNum = fm ? Number(fm[1]) : 1
    } else {
      try {
        const files = readdirSync(join('content', 'digests')).filter((f) => f.endsWith('.md'))
        issueNum = files.length + 1
      } catch {
        issueNum = 1
      }
    }
  }

  const dayPath = join(dataDir, 'items', `${date}.json`)
  if (!existsSync(dayPath)) throw new Error(`无数据文件: ${dayPath}`)
  const day = JSON.parse(readFileSync(dayPath, 'utf8')) as DayFile

  const candidates = selectCandidates(day.items)
  console.log(`[gen] date=${date} items=${day.items.length} candidates=${candidates.length}`)

  const added = await enrichImages(candidates)
  console.log(`[gen] enriched images: +${added}`)

  const prev = loadPrevDigest(date)
  if (prev) {
    console.log(`[gen] 跨天查重：昨日 ${prev.titles.length} 条标题、${prev.images.size} 张图`)
  }

  let prompt = buildUserPrompt(date, candidates)
  if (prev && prev.titles.length > 0) {
    prompt +=
      '\n\n【绝对禁令】昨日日报已报道以下内容。这些作品/事件的一切新闻今天一律禁止选用——包括后续进展、新发售日期、新预告、衍生消息，无论多重要都不要选，改选完全未报道过的新作品/新事件：\n' +
      prev.titles.map((t) => `- ${t}`).join('\n')
    if (prev.workNames.length > 0) {
      prompt +=
        '\n以下作品名已出现在昨天的日报中，选材时遇到这些作品（含外文原名，如日文/英文标题中的同一作品）的任何新闻直接跳过：\n' +
        prev.workNames.map((w) => `「${w}」`).join(' ')
    }
  }
  writeFileSync('data/last-prompt.md', prompt, 'utf8')

  const allowedImages = new Set(candidates.flatMap((c) => c.images))
  const allowedUrls = new Set(candidates.map((c) => c.url))

  // JSON 模式失败自动降级重试
  let digest: LlmDigest
  try {
    digest = sanitizeDigest(await callLLM(prompt, true), allowedImages, allowedUrls, prev)
  } catch (e) {
    console.log(`[warn] JSON 模式失败（${e instanceof Error ? e.message : e}），重试纯文本模式`)
    digest = sanitizeDigest(await callLLM(prompt, false), allowedImages, allowedUrls, prev)
  }
  let totalItems = digest.sections.reduce((n, s) => n + s.items.length, 0)
  let totalImgs = digest.sections.reduce((n, s) => n + s.items.reduce((m, i) => m + i.images.length, 0), 0)
  console.log(`[gen] sections=${digest.sections.length} items=${totalItems} images=${totalImgs}`)

  const md = renderDigestMd(date, issueNum, digest)
  mkdirSync('content/digests', { recursive: true })
  const outPath = join('content', 'digests', `${date}.md`)
  writeFileSync(outPath, `---\ndate: ${date}\nissue: ${issueNum}\nstatus: draft\n---\n\n${md}`, 'utf8')
  console.log(`[gen] written ${outPath} (${md.length} chars)`)
}

main().catch((e) => {
  console.error('[gen] fatal:', e)
  process.exit(1)
})
