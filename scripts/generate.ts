import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DayFile, NewsItem } from '../src/types.ts'

/**
 * AI 日报生成：
 * 1. 预处理：去重、按来源配额选稿（避免单源垄断）、保留图片线索
 * 2. 调用 OpenAI 兼容 LLM 生成中文日报草稿（markdown）
 * 3. 输出到 content/digests/YYYY-MM-DD.md
 *
 * 环境变量：
 *   LLM_BASE_URL  默认 https://api.openai.com/v1
 *   LLM_API_KEY   必填
 *   LLM_MODEL     默认 gpt-4o-mini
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
  hotValue?: number
  weight: number
  imageCount?: number
}

/** 每来源配额：海外资讯源多给，热搜类少给（很多非 ACG） */
const SOURCE_QUOTA: Record<string, number> = {
  'ann-news': 8,
  'ann-all': 3,
  animecorner: 5,
  animeherald: 3,
  'mal-news': 4,
  'crunchyroll-news': 4,
  'google-anime-news': 3,
  anitrendz: 3,
  'natalie-comic': 5,
  animeanime: 4,
  '4gamer': 6,
  automaton: 5,
  'inside-games': 5,
  'bangumi-calendar': 12, // 今日放送全量
  'bilibili-hot': 10,
  'bilibili-popular': 6,
  'bilibili-ranking': 5,
  'weibo-hot': 10,
}

const ACG_HINT = /动漫|动画|漫画|番剧|声优|轻小说|gal|二次元|手办|cos|游戏|steam|switch|ps5|xbox|原神|崩坏|明日方舟|米哈游|任天堂|索尼|fate|ova|剧场版| season|anime|manga|light novel/i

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
    // 热搜/热门类先做 ACG 关键词粗筛，资讯类直接按权重+热度取
    const needFilter = source.startsWith('bilibili-') || source === 'weibo-hot'
    const pool = needFilter ? list.filter((i) => ACG_HINT.test(i.title)) : list
    const sorted = [...pool].sort((a, b) => {
      const ha = a.hotValue ?? 0
      const hb = b.hotValue ?? 0
      return b.weight * 1000 + Math.min(hb, 5_000_000) / 5000 - (a.weight * 1000 + Math.min(ha, 5_000_000) / 5000)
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
        hotValue: it.hotValue,
        weight: it.weight,
        imageCount: it.imageCount,
      })
    }
  }
  return out
}

// ---------- LLM ----------

const SYSTEM_PROMPT = `你是《ACG 日报》的编辑，为中文 ACG 社区撰写每日资讯日报。

要求：
1. 全文中文（原文外语资讯需翻译成自然流畅的中文，作品名可用通行译名或原名）
2. 从提供的素材中筛选真正值得读者关注的内容，忽略与 ACG/游戏文化无关的条目
3. 结构：
   - 开头一段 2-3 句的"今日看点"总结（客观概述当天大事）
   - 正文按板块组织（如：动画资讯 / 漫画·轻小说 / 游戏业界 / 今日放送 / 社区热议），板块按当天内容有无灵活增减
   - 每条新闻 1-3 句客观陈述事实：谁宣布了什么、何时发售、关键数据。重要新闻可以多写
   - 段首用序号或加粗小标题
4. 语气：客观、简洁、信息密度高。禁止玩梗、调侃、主观评价、"怎么看"式互动语
5. 每条新闻后附原文链接（markdown 链接，正文用"来源"或域名短标注）
6. 如素材中有图片链接（cover 字段），在对应新闻段落下方以 markdown 图片语法插入，仅插入与该新闻直接相关的
7. 标题格式严格为：一行《ACG日报》第 N 期 · YYYY-MM-DD，下一行"副标题：xxx"（不加粗、不用**），今日看点另起一段
8. 正文以最后一条新闻结束：不要写结尾总结段、不要互动引导
9. 分区标题用 markdown 二级标题（##），如 ## 动画资讯
10. 输出纯 markdown，不要代码块包裹`

function buildUserPrompt(date: string, candidates: Candidate[]): string {
  const lines: string[] = [`今天是 ${date}。以下是今日抓取的素材（已去重，按来源配额选取）：`, '']
  for (const c of candidates) {
    const parts = [
      `- 标题: ${c.title}`,
      `  来源: ${c.source}${c.lang ? `(${c.lang})` : ''} | 分类: ${c.category}${c.hotValue ? ` | 热度: ${c.hotValue}` : ''}`,
      c.summary ? `  摘要: ${c.summary}` : null,
      c.cover ? `  图片: ${c.cover}` : null,
      `  链接: ${c.url}`,
    ].filter(Boolean)
    lines.push(parts.join('\n'))
  }
  lines.push('', '请生成本期 ACG 日报。')
  return lines.join('\n')
}

async function callLLM(userPrompt: string): Promise<string> {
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
      temperature: 0.7,
      max_tokens: 16000,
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
  return content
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

  const outDir = 'content/digests'
  const dayPath = join(dataDir, 'items', `${date}.json`)
  if (!existsSync(dayPath)) throw new Error(`无数据文件: ${dayPath}`)
  const day = JSON.parse(readFileSync(dayPath, 'utf8')) as DayFile

  const candidates = selectCandidates(day.items)
  console.log(`[gen] date=${date} items=${day.items.length} candidates=${candidates.length}`)

  const prompt = buildUserPrompt(date, candidates)
  writeFileSync('data/last-prompt.md', prompt, 'utf8') // 存档便于调试

  const content = await callLLM(prompt)
  const final = content.replace(/《ACG 日报》第\s*N\s*期/, `《ACG 日报》第 ${issueNum} 期`)

  mkdirSync(outDir, { recursive: true })
  const outPath = join(outDir, `${date}.md`)
  writeFileSync(outPath, `---\ndate: ${date}\nissue: ${issueNum}\nstatus: draft\n---\n\n${final}\n`, 'utf8')
  console.log(`[gen] written ${outPath} (${final.length} chars)`)
}

main().catch((e) => {
  console.error('[gen] fatal:', e)
  process.exit(1)
})
