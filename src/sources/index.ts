import { fetchBangumiCalendar } from './bangumi.ts'
import { fetchBilibili } from './bilibili.ts'
import { fetchRss } from './rss.ts'
import { fetchWeiboHot } from './weibo.ts'
import type { FeedConfig, NewsItem, SourceConfig, SourceHealth } from '../types.ts'

export function isCI(): boolean {
  return process.env.GITHUB_ACTIONS === 'true' || process.env.CI === 'true'
}

async function fetchOne(cfg: SourceConfig, timeoutMs: number): Promise<NewsItem[]> {
  if (cfg.type === 'rss') return fetchRss(cfg, timeoutMs)
  if (cfg.api?.startsWith('bilibili-')) return fetchBilibili(cfg, timeoutMs)
  if (cfg.api === 'weibo-hot') return fetchWeiboHot(cfg, timeoutMs)
  if (cfg.api === 'bangumi-calendar') return fetchBangumiCalendar(cfg, timeoutMs)
  throw new Error(`unknown source type: ${cfg.type}/${cfg.api ?? ''}`)
}

async function runPool<T, R>(
  tasks: T[],
  limit: number,
  fn: (t: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(tasks.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const i = next++
      results[i] = await fn(tasks[i]).then(
        (v): PromiseSettledResult<R> => ({ status: 'fulfilled', value: v }),
        (e): PromiseSettledResult<R> => ({ status: 'rejected', reason: e }),
      )
    }
  })
  await Promise.all(workers)
  return results
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export interface RunResult {
  health: SourceHealth[]
  items: NewsItem[]
  skipped: string[]
}

export async function runSources(config: FeedConfig, only?: string): Promise<RunResult> {
  const enabled = config.sources.filter((s) => s.enabled && (!only || s.key === only))
  const ci = isCI()
  // 本地被墙/被 WAF 的源仅在 CI 抓取
  const skipped = enabled.filter((s) => s.ciOnly && !ci).map((s) => s.key)
  const active = enabled.filter((s) => ci || !s.ciOnly)
  const { concurrency, timeoutMs, retryFailed } = config.fetch

  const timed = async (cfg: SourceConfig, retried: boolean): Promise<SourceHealth & { items: NewsItem[] }> => {
    const start = Date.now()
    try {
      const items = await fetchOne(cfg, timeoutMs)
      return { source: cfg.key, ok: true, count: items.length, durationMs: Date.now() - start, retried, items }
    } catch (e) {
      return {
        source: cfg.key,
        ok: false,
        count: 0,
        error: errMessage(e),
        durationMs: Date.now() - start,
        retried,
        items: [],
      }
    }
  }

  const first = await runPool(active, concurrency, (cfg) => timed(cfg, false))
  const health = first.map((r) =>
    r.status === 'fulfilled'
      ? ({ source: r.value.source, ok: r.value.ok, count: r.value.count, error: r.value.error, durationMs: r.value.durationMs } as SourceHealth)
      : ({ source: 'unknown', ok: false, count: 0, error: errMessage(r.reason), durationMs: 0 } as SourceHealth),
  )
  const items = first.flatMap((r) => (r.status === 'fulfilled' ? r.value.items : []))

  if (retryFailed) {
    const failedIdx = first
      .map((r, i) => (r.status === 'fulfilled' && !r.value.ok ? i : -1))
      .filter((i) => i >= 0)
    if (failedIdx.length > 0) {
      const retries = await runPool(
        failedIdx,
        1, // 串行补捞，降低风控压力
        (i) => timed(active[i], true),
      )
      for (const r of retries) {
        if (r.status !== 'fulfilled') continue
        items.push(...r.value.items)
        const h = health.find((h) => h.source === r.value.source)
        if (h) {
          h.ok = r.value.ok
          h.count = r.value.count
          h.error = r.value.error
          h.durationMs = r.value.durationMs
          h.retried = true
        }
      }
    }
  }

  return { health, items, skipped }
}
