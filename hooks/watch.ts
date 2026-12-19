// The SYNC card's file watch and its tail hint: the reader side of kind sync-watch (SCHEMA.md section 9, ticket #303).
// Pure: no I/O, no clock. Imports nothing from model.ts or pane.ts, so both can import this file.

import type { Res, WatchData } from './state'
import { SKEW_SEC, ageText, parseStamp } from './sidefile'
import type { SideResult } from './sidefile'

/** The reader text for no file: the expected state (no session has run the producer yet), so the card adds nothing. */
export const WATCH_MISSING = 'n/a（缺檔）'

const MAX_NAMES = 8
const NAME_MAX_CP = 160
const HOSTS_MAX = 8
/** Each stop the contract names, and the words the card shows for it. */
const STOP_TEXT: Record<string, string> = {
  'review-hold': '有檔案待審',
  'unresolved-hold': '待審檔還沒處理完',
  'backup-failed': '上次備份失敗',
  'secret-blocked': '祕密檢查擋住備份',
  'shared-sync-failed': '共用同步失敗',
}
const STOP_VALUES = Object.keys(STOP_TEXT)
const REMOTE_RE = /^[0-9a-f]{9}$/
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
// Cc plus U+2028 and U+2029: the characters SCHEMA.md section 2 rule 5 keeps out of a name
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const DAY_SEC = 86_400
/** A name list shows at most this many names on its row. */
const SHOWN = 3
/** Counts above this are drawn as `999+`, as the commit hint does. */
const HINT_MAX = 999

type Fail = { ok: false; why: string }
const fail = (path: string): Fail => ({ ok: false, why: `n/a（格式錯誤：data.${path} 缺少或格式不合）` })
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const cps = (s: string): number => Array.from(s).length

/** Code point order, the order SCHEMA.md section 9 names (not UTF-16, which splits the astral planes differently). */
const cmpCodePoints = (a: string, b: string): number => {
  const x = Array.from(a, c => c.codePointAt(0)!)
  const y = Array.from(b, c => c.codePointAt(0)!)
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!
  return x.length - y.length
}

const section = (parent: Record<string, unknown>, key: string): Res<Record<string, unknown>> =>
  isObj(parent[key]) ? { ok: true, v: parent[key] as Record<string, unknown> } : fail(key)

/** A stamp that is a real moment and not later than min(now, observed_at) plus the skew; null when it is not. */
const clockStamp = (v: unknown, nowSec: number, observedSec: number): number | null => {
  const sec = parseStamp(v)
  return sec === null || sec > Math.min(nowSec, observedSec) + SKEW_SEC ? null : sec
}

/** A names list: at most 8 and no more than its count, each 1 to 160 code points without controls; `sorted` lists are strictly in code point order (both.names is not, SCHEMA.md section 9). */
const namesOf = (obj: Record<string, unknown>, key: string, cap: number, path: string, sorted = true): Res<string[]> => {
  const v = obj[key]
  if (!Array.isArray(v) || v.length > MAX_NAMES || v.length > cap) return fail(`${path}.${key}`)
  for (const n of v) {
    if (typeof n !== 'string' || cps(n) < 1 || cps(n) > NAME_MAX_CP || CONTROL_RE.test(n)) return fail(`${path}.${key}`)
  }
  for (let i = 1; sorted && i < v.length; i++) {
    if (cmpCodePoints(v[i - 1] as string, v[i] as string) >= 0) return fail(`${path}.${key}`)
  }
  return { ok: true, v: v as string[] }
}

/** The file watch's data from a judged side file; a data rule violation is n/a with the first field named (table order, SCHEMA.md section 9). */
export const watchOf = (r: SideResult, nowSec: number): Res<WatchData> => {
  if (r.verdict === 'missing') return { ok: false, why: WATCH_MISSING }
  if (r.verdict !== 'ok') return { ok: false, why: r.text }
  const d = r.data
  const observed = r.observedAtSec
  if (typeof d.remote !== 'string' || !REMOTE_RE.test(d.remote)) return fail('remote')

  // the count literals were checked by the file reader before this point (SCHEMA.md 9: literal first)
  const inc = section(d, 'incoming')
  if (!inc.ok) return inc
  if (!isCount(inc.v.files)) return fail('incoming.files')
  if (!isCount(inc.v.commits)) return fail('incoming.commits')
  const hosts = inc.v.hosts
  if (!Array.isArray(hosts) || hosts.length > HOSTS_MAX || hosts.some(h => typeof h !== 'string' || !LABEL_RE.test(h))) return fail('incoming.hosts')
  const incNames = namesOf(inc.v, 'names', inc.v.files, 'incoming')
  if (!incNames.ok) return incNames

  const out = section(d, 'outgoing')
  if (!out.ok) return out
  if (!isCount(out.v.files)) return fail('outgoing.files')
  let oldestSec: number | null = null
  if (out.v.oldest_at !== null) {
    oldestSec = clockStamp(out.v.oldest_at, nowSec, observed)
    if (oldestSec === null) return fail('outgoing.oldest_at')
  }
  if ((out.v.files === 0) !== (out.v.oldest_at === null)) return fail('outgoing.oldest_at')
  const outNames = namesOf(out.v, 'names', out.v.files, 'outgoing')
  if (!outNames.ok) return outNames

  const both = section(d, 'both')
  if (!both.ok) return both
  if (!isCount(both.v.mergeable)) return fail('both.mergeable')
  if (!isCount(both.v.conflicts)) return fail('both.conflicts')
  const bothNames = namesOf(both.v, 'names', both.v.mergeable + both.v.conflicts, 'both', false)
  if (!bothNames.ok) return bothNames

  const unsynced = section(d, 'unsynced')
  if (!unsynced.ok) return unsynced
  if (!isCount(unsynced.v.foreign)) return fail('unsynced.foreign')
  if (!isCount(unsynced.v.deleted)) return fail('unsynced.deleted')
  const unsyncedNames = namesOf(unsynced.v, 'names', unsynced.v.foreign + unsynced.v.deleted, 'unsynced')
  if (!unsyncedNames.ok) return unsyncedNames

  const stops = d.stops
  if (!Array.isArray(stops) || stops.some(s => typeof s !== 'string' || !STOP_VALUES.includes(s)) || new Set(stops).size !== stops.length) return fail('stops')

  const checked = clockStamp(d.checked_at, nowSec, observed)
  if (checked === null) return fail('checked_at')

  return {
    ok: true,
    v: {
      remote: d.remote,
      incoming: { files: inc.v.files as number, commits: inc.v.commits as number, hosts: hosts as string[], names: incNames.v },
      outgoing: { files: out.v.files as number, oldestSec, names: outNames.v },
      both: { mergeable: both.v.mergeable as number, conflicts: both.v.conflicts as number, names: bothNames.v },
      unsynced: { foreign: unsynced.v.foreign as number, deleted: unsynced.v.deleted as number, names: unsyncedNames.v },
      stops: stops as string[],
      checkedSec: checked,
      observedAtSec: observed,
    },
  }
}

/** One row of the card: its text and tone (red for a conflict or a stop, yellow for what is not backed up). */
export type WatchLine = { text: string; tone: 'plain' | 'red' | 'yellow' }

/** The shortest tail of each repo path that differs from the others in the list, at least the last two segments. */
export const shortNames = (list: string[]): string[] => {
  const segs = list.map(p => p.replace(BIDI_RE, '').split('/').filter(Boolean))
  const tail = (s: string[], n: number): string => s.slice(-n).join('/')
  return segs.map((s, i) => {
    let n = Math.min(2, s.length)
    while (n < s.length && segs.some((o, j) => j !== i && tail(o, n) === tail(s, n))) n++
    return tail(s, n)
  })
}

const nameSuffix = (list: string[]): string => (list.length > 0 ? `  ${shortNames(list.slice(0, SHOWN)).join(', ')}` : '')

/** `1 天` from a whole day; under a day, or a stamp not yet past, is 不到 1 天. */
const ageDays = (sec: number, nowSec: number): string => {
  const days = Math.floor((nowSec - sec) / DAY_SEC)
  return days < 1 ? '不到 1 天' : `${days} 天`
}

/** The age of the comparison; a reused result (nothing changed since) adds the last full comparison, on a row of its own so a narrow card keeps it. */
export const watchAges = (v: WatchData, nowSec: number): string[] => [
  `檔案比對 ${ageText(nowSec - v.observedAtSec)} ago`,
  ...(v.observedAtSec - v.checkedSec >= 60 ? [`完整比對 ${ageText(nowSec - v.checkedSec)} ago`] : []),
]

/** The rows under the SYNC card: one per count that is not zero, the stops, or one line when everything is 0. */
export const watchLines = (v: WatchData, nowSec: number): WatchLine[] => {
  const lines: WatchLine[] = []
  const notBacked = v.unsynced.foreign + v.unsynced.deleted
  if (v.incoming.files > 0) {
    const hosts = v.incoming.hosts.length > 0 ? `（${v.incoming.hosts.join(', ')}）` : ''
    lines.push({ text: `收 ${v.incoming.files} 檔${hosts}${nameSuffix(v.incoming.names)}`, tone: 'plain' })
  }
  if (v.outgoing.files > 0) {
    const age = v.outgoing.oldestSec === null ? '' : `（最舊 ${ageDays(v.outgoing.oldestSec, nowSec)}）`
    lines.push({ text: `送 ${v.outgoing.files} 檔${age}${nameSuffix(v.outgoing.names)}`, tone: 'plain' })
  }
  // conflicts are listed first in both.names, so the first `conflicts` names are the conflicting ones
  const c = v.both.conflicts
  if (c > 0) lines.push({ text: `衝突 ${c}${nameSuffix(v.both.names.slice(0, c))}`, tone: 'red' })
  if (v.both.mergeable > 0) lines.push({ text: `可合併 ${v.both.mergeable}${nameSuffix(v.both.names.slice(c))}`, tone: 'plain' })
  if (notBacked > 0) lines.push({ text: `不會備份 ${notBacked}${nameSuffix(v.unsynced.names)}`, tone: 'yellow' })
  if (v.stops.length > 0) lines.push({ text: `已停：${v.stops.map(s => STOP_TEXT[s] ?? s).join('、')}`, tone: 'red' })
  return lines.length > 0 ? lines : [{ text: '檔案都一致', tone: 'plain' }]
}

const shown = (n: number): string => (n > HINT_MAX ? `${HINT_MAX}+` : String(n))

/** The tail segment, only when a trigger holds: a conflict, something to pull, a stop, or something to push that is over a day old. */
export const watchHint = (v: WatchData, nowSec: number): string | null => {
  const oldToPush = v.outgoing.oldestSec !== null && nowSec - v.outgoing.oldestSec > DAY_SEC
  if (v.incoming.files === 0 && v.both.conflicts === 0 && v.stops.length === 0 && !oldToPush) return null
  const parts: string[] = []
  if (v.incoming.files > 0) parts.push(`收${shown(v.incoming.files)}`)
  if (v.outgoing.files > 0) parts.push(`送${shown(v.outgoing.files)}`)
  if (v.both.conflicts > 0) parts.push(`衝突${shown(v.both.conflicts)}`)
  if (v.stops.length > 0) parts.push('已停')
  return `SYNC ${parts.join(' ')}`
}
