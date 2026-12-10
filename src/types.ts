export type Category = 'anime' | 'manga' | 'game' | 'novel' | 'general'

export interface SourceConfig {
  key: string
  name: string
  type: 'rss' | 'api'
  url?: string
  api?: string
  category?: Category
  lang?: string
  weight?: number
  maxItems?: number
  enabled?: boolean
  /** 仅在 CI（GitHub Actions）环境抓取：本地网络被墙/被 WAF 的源 */
  ciOnly?: boolean
}

export interface FetchOptions {
  concurrency: number
  timeoutMs: number
  retryFailed: boolean
}

export interface DedupOptions {
  bigramThreshold: number
  windowHours: number
  seenRetentionDays: number
}

export interface FeedConfig {
  sources: SourceConfig[]
  fetch: FetchOptions
  dedup: DedupOptions
}

/** 正文内容块：文本/图片交错，与小黑盒 link.text 文本块结构对齐 */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string; alt?: string }

export interface NewsItem {
  id: string
  title: string
  url: string
  summary?: string
  /** 首图（第一张正文的图或视频封面） */
  cover?: string
  /** 正文分块：图文交错；无正文的条目为空 */
  blocks?: ContentBlock[]
  imageCount?: number
  source: string
  sourceName: string
  category: Category
  lang?: string
  weight: number
  hotValue?: number
  publishedAt: string
  fetchedAt: string
  dupOf?: string
  dupCount?: number
}

export interface SourceHealth {
  source: string
  ok: boolean
  count: number
  error?: string
  durationMs: number
  retried?: boolean
}

export interface DayFile {
  date: string
  generatedAt: string
  sources: SourceHealth[]
  items: NewsItem[]
}
