import Parser from 'rss-parser'
import { canonicalUrl, titleHash, urlHash } from '../dedup.ts'
import type { ContentBlock, NewsItem, SourceConfig } from '../types.ts'

const UA = 'acg-daily-bot/0.1 (+https://github.com; RSS reader)'

const IMG_RE = /<img\b[^>]*>/gi
const MAX_CONTENT_CHARS = 4000

function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
}

function imgSrc(tag: string): { url: string; alt: string } | null {
  const src = /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1]
  if (!src) return null
  const alt = /\balt=["']([^"']*)["']/i.exec(tag)?.[1] ?? ''
  return { url: src.trim(), alt }
}

function isJunkImage(url: string, tag: string): boolean {
  if (url.startsWith('data:')) return true
  if (/\.svg(\?|$)/i.test(url)) return true
  if (/\b(width|height)\s*[:=]\s*["']?\d{1,2}\b/i.test(tag)) return true
  if (/pixel|spacer|blank\.gif|1x1|avatar|logo|icon/i.test(url)) return true
  return false
}

function normalizeImgUrl(u: string): string {
  let url = u
  if (url.startsWith('//')) url = 'https:' + url
  if (url.startsWith('http://')) url = 'https://' + url.slice(7)
  return url
}

/** 把 RSS 正文 HTML 切成语义文本块与图片块，保留图文顺序 */
export function htmlToBlocks(html: string, maxChars = MAX_CONTENT_CHARS): ContentBlock[] {
  const blocks: ContentBlock[] = []
  let last = 0
  let used = 0
  for (const m of html.matchAll(IMG_RE)) {
    const text = decodeEntities(stripHtml(html.slice(last, m.index)))
    if (text) {
      const t = text.slice(0, Math.max(0, maxChars - used))
      if (t) blocks.push({ type: 'text', text: t })
      used += t.length
    }
    const im = imgSrc(m[0])
    if (im && !isJunkImage(im.url, m[0]) && used < maxChars) {
      blocks.push({ type: 'image', url: normalizeImgUrl(im.url), alt: im.alt || undefined })
    }
    last = (m.index ?? 0) + m[0].length
    if (used >= maxChars) return blocks
  }
  const tail = decodeEntities(stripHtml(html.slice(last)))
  if (tail) {
    const t = tail.slice(0, Math.max(0, maxChars - used))
    if (t) blocks.push({ type: 'text', text: t })
  }
  return blocks
}

function blocksSummary(blocks: ContentBlock[]): { summary: string; cover?: string; imageCount: number } {
  const firstText = blocks.find((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
  const firstImg = blocks.find((b): b is Extract<ContentBlock, { type: 'image' }> => b.type === 'image')
  const imageCount = blocks.filter((b) => b.type === 'image').length
  return {
    summary: (firstText?.text ?? '').slice(0, 300),
    cover: firstImg?.url,
    imageCount,
  }
}

interface RssEntryExtra {
  enclosure?: { url?: string; type?: string }
  'media:content'?: { $?: { url?: string; type?: string } } | Array<{ $?: { url?: string; type?: string } }>
  'content:encoded'?: string
}

export async function fetchRss(cfg: SourceConfig, timeoutMs: number): Promise<NewsItem[]> {
  if (!cfg.url) throw new Error(`rss source "${cfg.key}" has no url`)
  const parser: Parser<{}, RssEntryExtra> = new Parser({
    timeout: timeoutMs,
    headers: {
      'User-Agent': UA,
      Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
    },
    customFields: { item: ['enclosure', 'media:content', 'content:encoded'] },
  })
  const feed = await parser.parseURL(cfg.url)
  const now = new Date().toISOString()
  const max = cfg.maxItems ?? 15

  const items: NewsItem[] = []
  for (const entry of feed.items.slice(0, max)) {
    const title = (entry.title ?? '').trim()
    const url = (entry.link ?? entry.guid ?? '').trim()
    if (!title || !url) continue
    const publishedAt = entry.isoDate ?? (entry.pubDate ? new Date(entry.pubDate).toISOString() : now)

    const rawHtml = entry.content ?? entry['content:encoded'] ?? ''
    let blocks = htmlToBlocks(String(rawHtml))

    // 正文没图时，看 enclosure / media:content 是否有图
    if (!blocks.some((b) => b.type === 'image')) {
      const enc = entry.enclosure?.url
      const media = Array.isArray(entry['media:content'])
        ? entry['media:content'][0]?.$?.url
        : entry['media:content']?.$?.url
      const img = [enc, media].find((u) => u && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(u))
      if (img) blocks.push({ type: 'image', url: normalizeImgUrl(img) })
    }

    const { summary, cover, imageCount } = blocksSummary(blocks)
    const fallbackSummary = stripHtml(entry.contentSnippet ?? '').slice(0, 300)
    items.push({
      id: urlHash(url) || titleHash(title),
      title,
      url: canonicalUrl(url),
      summary: summary || fallbackSummary || undefined,
      cover,
      blocks: blocks.length > 0 ? blocks : undefined,
      imageCount: imageCount || undefined,
      source: cfg.key,
      sourceName: cfg.name,
      category: cfg.category ?? 'general',
      lang: cfg.lang,
      weight: cfg.weight ?? 1,
      publishedAt: Number.isNaN(Date.parse(publishedAt)) ? now : publishedAt,
      fetchedAt: now,
    })
  }
  return items
}
