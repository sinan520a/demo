import { parse } from 'yaml'
import { readFileSync } from 'node:fs'
import type { Category, FeedConfig, SourceConfig } from './types.ts'

const DEFAULTS = {
  fetch: { concurrency: 4, timeoutMs: 20000, retryFailed: true },
  dedup: { bigramThreshold: 0.6, windowHours: 72, seenRetentionDays: 14 },
}

const CATEGORIES: Category[] = ['anime', 'manga', 'game', 'novel', 'general']

export class ConfigError extends Error {}

function normalizeSource(raw: Record<string, unknown>): SourceConfig {
  const key = String(raw.key ?? '')
  if (!key) throw new ConfigError(`source missing key: ${JSON.stringify(raw)}`)
  const type = raw.type === 'api' ? 'api' : 'rss'
  if (type === 'rss' && !raw.url) throw new ConfigError(`rss source "${key}" missing url`)
  if (type === 'api' && !raw.api) throw new ConfigError(`api source "${key}" missing api`)
  const category = CATEGORIES.includes(raw.category as Category)
    ? (raw.category as Category)
    : 'general'
  return {
    key,
    name: String(raw.name ?? key),
    type,
    url: raw.url ? String(raw.url) : undefined,
    api: raw.api ? String(raw.api) : undefined,
    category,
    lang: raw.lang ? String(raw.lang) : undefined,
    weight: typeof raw.weight === 'number' ? raw.weight : 1,
    maxItems: typeof raw.maxItems === 'number' ? raw.maxItems : 15,
    enabled: raw.enabled !== false,
    ciOnly: raw.ciOnly === true,
  }
}

export function loadConfig(path: string): FeedConfig {
  const text = readFileSync(path, 'utf8')
  const doc = (parse(text) ?? {}) as Record<string, unknown>
  const rawSources = Array.isArray(doc.sources) ? (doc.sources as Record<string, unknown>[]) : []
  if (rawSources.length === 0) throw new ConfigError(`no sources defined in ${path}`)
  const sources = rawSources.map(normalizeSource)
  return {
    sources,
    fetch: { ...DEFAULTS.fetch, ...(doc.fetch ?? {}) },
    dedup: { ...DEFAULTS.dedup, ...(doc.dedup ?? {}) },
  }
}
