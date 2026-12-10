import { hashString } from '../dedup.ts'
import type { NewsItem, SourceConfig } from '../types.ts'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

interface WeiboHotEntry {
  word: string
  num?: number
  realpos?: number
  label_name?: string
  category?: string
  is_ad?: number
}

export async function fetchWeiboHot(cfg: SourceConfig, timeoutMs: number): Promise<NewsItem[]> {
  const res = await fetch('https://weibo.com/ajax/side/hotSearch', {
    headers: {
      'User-Agent': UA,
      Referer: 'https://weibo.com/',
      Accept: 'application/json, text/plain, */*',
      'Client-Version': 'v2.42.0',
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const j: any = await res.json()
  if (j.ok !== 1 || !j.data?.realtime) throw new Error(`weibo ok=${j.ok}`)

  const now = new Date().toISOString()
  const max = cfg.maxItems ?? 30

  const items: NewsItem[] = []
  for (const e of (j.data.realtime as WeiboHotEntry[]).slice(0, max)) {
    const title = (e.word ?? '').trim()
    if (!title || e.is_ad === 1) continue
    items.push({
      id: hashString(`weibo-hot:${title}`),
      title,
      url: `https://s.weibo.com/weibo?q=${encodeURIComponent('#' + title + '#')}`,
      source: cfg.key,
      sourceName: cfg.name,
      category: cfg.category ?? 'general',
      lang: cfg.lang,
      weight: cfg.weight ?? 1,
      hotValue: e.num ?? undefined,
      publishedAt: now,
      fetchedAt: now,
    })
  }
  return items
}
