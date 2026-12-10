import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DayFile, SourceHealth } from './types.ts'

export function dayPath(dataDir: string, date: string): string {
  return join(dataDir, 'items', `${date}.json`)
}

export function readDay(dataDir: string, date: string): DayFile | null {
  const p = dayPath(dataDir, date)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as DayFile
  } catch {
    return null
  }
}

export function writeDay(dataDir: string, day: DayFile): void {
  mkdirSync(join(dataDir, 'items'), { recursive: true })
  writeFileSync(dayPath(dataDir, day.date), JSON.stringify(day, null, 2) + '\n', 'utf8')
}

export function readSeen(dataDir: string): Record<string, string> {
  const p = join(dataDir, 'seen.json')
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, string>
  } catch {
    return {}
  }
}

export function writeSeen(dataDir: string, seen: Record<string, string>): void {
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'seen.json'), JSON.stringify(seen, null, 2) + '\n', 'utf8')
}

export function pruneSeen(seen: Record<string, string>, retentionDays: number): number {
  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - retentionDays)
  const cut = cutoff.toISOString().slice(0, 10)
  let removed = 0
  for (const [k, v] of Object.entries(seen)) {
    if (v < cut) {
      delete seen[k]
      removed++
    }
  }
  return removed
}

export function mergeHealth(existing: SourceHealth[] | undefined, fresh: SourceHealth[]): SourceHealth[] {
  const bySource = new Map<string, SourceHealth>()
  for (const h of existing ?? []) bySource.set(h.source, h)
  for (const h of fresh) bySource.set(h.source, h)
  return [...bySource.values()]
}
