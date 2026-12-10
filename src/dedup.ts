import type { DedupOptions, NewsItem } from './types.ts'

export function hashString(s: string): string {
  let h1 = 5381
  let h2 = 52711
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = ((h1 << 5) + h1 + c) >>> 0
    h2 = ((h2 << 5) + h2 + c) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

const URL_JUNK_PARAMS = /^(utm_|spm|from_?|share_|ck|ref|scene|td_source)/i

export function canonicalUrl(raw: string): string {
  try {
    const u = new URL(raw)
    u.hash = ''
    u.protocol = u.protocol.toLowerCase()
    u.hostname = u.hostname.toLowerCase()
    u.search = new URLSearchParams(
      [...u.searchParams.entries()].filter(([k]) => !URL_JUNK_PARAMS.test(k)),
    ).toString()
    const href = u.toString()
    return href.endsWith('/') && u.pathname !== '/' ? href.slice(0, -1) : href
  } catch {
    return raw.trim()
  }
}

export function normalizeTitle(t: string): string {
  return t
    .toLowerCase()
    .replace(/[【】\[\]「」『』《》〈〉"'“”‘’!！?？。．.，,、;；:：~～\s\-_—–·・|｜/\\()（）【】]+/g, ' ')
    .trim()
}

export function titleHash(title: string): string {
  return hashString(normalizeTitle(title))
}

export function urlHash(url: string): string {
  return hashString(canonicalUrl(url))
}

export function bigrams(s: string): Set<string> {
  const n = new Set<string>()
  for (let i = 0; i < s.length - 1; i++) n.add(s.slice(i, i + 2))
  return n
}

export function bigramSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const g of a) if (b.has(g)) inter++
  return inter / (a.size + b.size - inter)
}

function hoursBetween(aIso: string, bIso: string): number {
  const a = Date.parse(aIso)
  const b = Date.parse(bIso)
  if (Number.isNaN(a) || Number.isNaN(b)) return Infinity
  return Math.abs(a - b) / 3_600_000
}

export interface DedupReport {
  seenUrl: number
  seenTitle: number
  clustered: number
}

/**
 * 去重：URL 精确、标题精确，再对同窗口条目做二元组相似度归并。
 * 重复项保留在结果里并标记 dupOf，不丢弃数据。
 */
export function dedupItems(
  incoming: NewsItem[],
  existing: NewsItem[],
  opts: DedupOptions,
): { items: NewsItem[]; report: DedupReport } {
  const report: DedupReport = { seenUrl: 0, seenTitle: 0, clustered: 0 }

  const urlSeen = new Set<string>()
  const titleSeen = new Set<string>()
  for (const it of existing) {
    urlSeen.add(urlHash(it.url))
    titleSeen.add(titleHash(it.title))
  }

  const fresh: NewsItem[] = []
  for (const it of incoming) {
    const uh = urlHash(it.url)
    const th = titleHash(it.title)
    if (urlSeen.has(uh)) {
      report.seenUrl++
      continue
    }
    if (titleSeen.has(th)) {
      report.seenTitle++
      continue
    }
    urlSeen.add(uh)
    titleSeen.add(th)
    fresh.push(it)
  }

  const candidates = [...existing, ...fresh].filter((i) => !i.dupOf)
  candidates.sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt))
  const grams = candidates.map((c) => bigrams(normalizeTitle(c.title)))

  for (const it of fresh) {
    const gi = bigrams(normalizeTitle(it.title))
    for (let j = 0; j < candidates.length; j++) {
      const rep = candidates[j]
      if (rep.id === it.id || rep.dupOf) continue
      if (hoursBetween(rep.publishedAt, it.publishedAt) > opts.windowHours) continue
      const sim = bigramSimilarity(gi, grams[j])
      if (sim >= opts.bigramThreshold) {
        it.dupOf = rep.id
        report.clustered++
        break
      }
    }
  }

  const byId = new Map(candidates.map((c) => [c.id, c]))
  for (const it of fresh) {
    if (!it.dupOf) continue
    let rep = byId.get(it.dupOf)
    if (!rep) continue
    while (rep.dupOf) rep = byId.get(rep.dupOf) ?? rep
    it.dupOf = rep.id
    rep.dupCount = (rep.dupCount ?? 1) + 1
    rep.weight = Math.round((rep.weight + it.weight * 0.5) * 1000) / 1000
  }

  return { items: fresh, report }
}
