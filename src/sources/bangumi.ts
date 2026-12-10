import { hashString } from '../dedup.ts'
import type { NewsItem, SourceConfig } from '../types.ts'

/** Bangumi 开放 API：https://github.com/bangumi/api */
const API = 'https://api.bgm.tv/calendar'

const UA = 'sinan/acg-daily/0.1 (https://github.com/sinan)'

interface BgmSubject {
  id: number
  url?: string
  name: string
  name_cn?: string
  summary?: string
  images?: { large?: string; common?: string; medium?: string; small?: string }
  air_date?: string
  rating?: { score?: number }
}

interface BgmDay {
  weekday: { id: number; cn: string }
  items: BgmSubject[]
}

/** 北京时间今天是星期几（Bangumi: 1=周一 … 7=周日） */
function bgmWeekdayToday(): number {
  const dow = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'short' }).format(new Date())
  return { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[dow] ?? 1
}

export async function fetchBangumiCalendar(cfg: SourceConfig, timeoutMs: number): Promise<NewsItem[]> {
  const res = await fetch(API, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const days = (await res.json()) as BgmDay[]
  const today = days.find((d) => d.weekday.id === bgmWeekdayToday())
  if (!today) throw new Error('calendar response missing today')

  const now = new Date().toISOString()
  const max = cfg.maxItems ?? 40
  return today.items.slice(0, max).map((s) => {
    const title = s.name_cn?.trim() || s.name.trim()
    const cover = s.images?.large || s.images?.common || s.images?.medium || s.images?.small
    const score = s.rating?.score
    const summary = s.summary?.trim().slice(0, 200)
    return {
      id: hashString(`bgm:${s.id}`),
      title,
      url: `https://bgm.tv/subject/${s.id}`,
      summary: summary || undefined,
      cover,
      blocks: [
        ...(cover ? [{ type: 'image' as const, url: cover, alt: title }] : []),
        ...(summary ? [{ type: 'text' as const, text: summary }] : []),
      ],
      imageCount: cover ? 1 : undefined,
      source: cfg.key,
      sourceName: cfg.name,
      category: 'anime' as const,
      lang: cfg.lang,
      weight: cfg.weight ?? 0.6,
      hotValue: typeof score === 'number' && score > 0 ? score : undefined,
      publishedAt: now,
      fetchedAt: now,
    }
  })
}
