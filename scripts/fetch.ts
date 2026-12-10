import { loadConfig } from '../src/config.ts'
import { dedupItems, titleHash, urlHash } from '../src/dedup.ts'
import { runSources } from '../src/sources/index.ts'
import { mergeHealth, pruneSeen, readDay, readSeen, writeDay, writeSeen } from '../src/store.ts'
import type { DayFile } from '../src/types.ts'

function shanghaiDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

interface CliArgs {
  config: string
  dataDir: string
  dry: boolean
  source?: string
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { config: 'feeds.yml', dataDir: 'data', dry: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--config') args.config = argv[++i]
    else if (a === '--data-dir') args.dataDir = argv[++i]
    else if (a === '--dry') args.dry = true
    else if (a === '--source') args.source = argv[++i]
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/fetch.ts [--config feeds.yml] [--data-dir data] [--source key] [--dry]')
      process.exit(0)
    } else {
      console.error(`unknown arg: ${a}`)
      process.exit(1)
    }
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const config = loadConfig(args.config)
  const date = shanghaiDate()

  console.log(`[fetch] date=${date} sources=${config.sources.filter((s) => s.enabled).length}${args.source ? ` (only: ${args.source})` : ''}`)

  const { health, items, skipped } = await runSources(config, args.source)

  const okCount = health.filter((h) => h.ok).length
  console.log(`[fetch] sources ok=${okCount}/${health.length}`)
  if (skipped.length > 0) console.log(`[fetch] ciOnly skipped (local): ${skipped.join(', ')}`)

  const day: DayFile = readDay(args.dataDir, date) ?? { date, generatedAt: '', items: [], sources: [] }
  const seen = readSeen(args.dataDir)
  const pruned = pruneSeen(seen, config.dedup.seenRetentionDays)

  // 全部抓到的条目都计入 seen，后续运行不再重复处理
  for (const it of items) {
    seen[urlHash(it.url)] ??= date
    seen[titleHash(it.title)] ??= date
  }

  const incoming = items.filter((it) => {
    const known = day.items.some((d) => d.id === it.id)
    return !known
  })
  const { items: fresh, report } = dedupItems(incoming, day.items, config.dedup)

  const totalImages = fresh.reduce((n, it) => n + (it.imageCount ?? 0), 0)
  day.items.push(...fresh)
  day.sources = mergeHealth(day.sources, health)
  day.generatedAt = new Date().toISOString()

  console.log('\nsource report:')
  for (const h of health.sort((a, b) => a.source.localeCompare(b.source))) {
    const flag = h.ok ? 'OK ' : 'ERR'
    const extra = h.error ? ` error=${h.error}` : ''
    console.log(`  [${flag}] ${h.source.padEnd(18)} count=${String(h.count).padStart(3)} ${h.durationMs}ms${extra}`)
  }
  console.log(
    `\n[fetch] fetched=${items.length} new=${fresh.length} (dupUrl=${report.seenUrl} dupTitle=${report.seenTitle} clustered=${report.clustered}) images=${totalImages} seenPruned=${pruned}`,
  )
  console.log(`[fetch] day total items=${day.items.length}`)

  if (args.dry) {
    console.log('[fetch] dry-run, nothing written')
    return
  }
  writeDay(args.dataDir, day)
  writeSeen(args.dataDir, seen)
  console.log(`[fetch] written ${args.dataDir}/items/${date}.json + seen.json`)
}

main().catch((e) => {
  console.error('[fetch] fatal:', e)
  process.exit(1)
})
