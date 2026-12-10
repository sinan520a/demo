import { hashString } from '../dedup.ts'
import type { ContentBlock, NewsItem, SourceConfig } from '../types.ts'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

async function getJson(url: string, timeoutMs: number): Promise<any> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const j = await res.json()
  if (j.code !== 0) throw new Error(`bili code=${j.code} ${j.message ?? ''}`)
  return j.data
}

function toItem(cfg: SourceConfig, now: string): (x: any, i: number) => NewsItem | null {
  return (x: any, _i: number): NewsItem | null => {
    const title = String(x.title ?? x.keyword ?? '').trim()
    if (!title) return null
    const url =
      x.bvid
        ? `https://www.bilibili.com/video/${x.bvid}`
        : `https://search.bilibili.com/all?keyword=${encodeURIComponent(title)}`
    const view = x?.stat?.view
    const pic = typeof x.pic === 'string' ? x.pic.replace(/^\/\//, 'https://').replace(/^http:/, 'https:') : undefined
    const desc = x.description ? String(x.description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''
    const blocks: ContentBlock[] = []
    if (pic) blocks.push({ type: 'image', url: pic, alt: title })
    if (desc) blocks.push({ type: 'text', text: desc.slice(0, 400) })
    return {
      id: hashString(`${cfg.key}:${canonicalBiliUrl(url)}`),
      title,
      url,
      summary: desc ? desc.slice(0, 300) : undefined,
      cover: pic,
      blocks: blocks.length > 0 ? blocks : undefined,
      imageCount: pic ? 1 : undefined,
      source: cfg.key,
      sourceName: cfg.name,
      category: cfg.category ?? 'general',
      lang: cfg.lang,
      weight: cfg.weight ?? 1,
      hotValue: typeof view === 'number' ? view : typeof x.score === 'number' ? x.score : undefined,
      publishedAt: x.pubdate ? new Date(x.pubdate * 1000).toISOString() : now,
      fetchedAt: now,
    }
  }
}

function canonicalBiliUrl(u: string): string {
  // 排行/热门里同视频可能带不同参数，只保留 bvid
  const m = u.match(/bilibili\.com\/video\/(BV\w+)/)
  return m ? `https://www.bilibili.com/video/${m[1]}` : u
}

export async function fetchBilibili(cfg: SourceConfig, timeoutMs: number): Promise<NewsItem[]> {
  const now = new Date().toISOString()
  const max = cfg.maxItems ?? 20

  if (cfg.api === 'bilibili-hot') {
    const data = await getJson(`https://app.bilibili.com/x/v2/search/trending/ranking?limit=${max}`, timeoutMs)
    const list: any[] = data?.list ?? []
    return list.slice(0, max).map(toItem(cfg, now)).filter((x): x is NewsItem => x !== null)
  }

  if (cfg.api === 'bilibili-popular') {
    const ps = 20
    const pages = Math.ceil(max / ps)
    const list: any[] = []
    for (let pn = 1; pn <= pages; pn++) {
      const data = await getJson(`https://api.bilibili.com/x/web-interface/popular?ps=${ps}&pn=${pn}`, timeoutMs)
      list.push(...(data?.list ?? []))
    }
    return list.slice(0, max).map(toItem(cfg, now)).filter((x): x is NewsItem => x !== null)
  }

  if (cfg.api === 'bilibili-ranking') {
    const data = await getJson('https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all', timeoutMs)
    const list: any[] = data?.list ?? []
    return list.slice(0, max).map(toItem(cfg, now)).filter((x): x is NewsItem => x !== null)
  }

  throw new Error(`unknown bilibili api: ${cfg.api}`)
}
