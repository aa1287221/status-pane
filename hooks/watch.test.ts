import { describe, expect, test } from 'claude-code/testing'

import { EXPECTED_TEXT, FILES, HUB_COMMIT, REF_NOW_MS } from './watch.fixtures'
import { FILES as SYNC_FILES } from './sync.fixtures'
import { boot, hintText, makeSnap, mountPane } from './fixture'
import type { World } from './fixture'
import { dw, tailText } from './model'
import { layoutTree, paneLayout } from './pane'
import type { Snap, WatchData } from './state'
import { FAKE_ELS, cardTitled, findOverflow, paneParts, renderTree } from './tree'
import type { Node } from './tree'
import { KINDS, readSideFile } from './sidefile'
import type { SideIo, SideResult } from './sidefile'
import { WATCH_MISSING, watchAges, watchHint, watchLines, watchOf } from './watch'
import type { WatchLine } from './watch'

const DIR = '/tmp/claude-side'
const NOW_SEC = REF_NOW_MS / 1000

const ioOver = (files: Record<string, string>): SideIo => ({
  exists: async p => p in files,
  readBytes: async p => {
    const f = files[p]
    if (f === undefined) throw new Error('ENOENT')
    return new TextEncoder().encode(f)
  },
})

const read = (name: string, now = REF_NOW_MS): Promise<SideResult> => {
  const files = Object.fromEntries(Object.entries(FILES).map(([k, v]) => [`${DIR}/${k}`, v]))
  return readSideFile(ioOver(files), `${DIR}/${name}`, now)
}

/** The whole pipeline for one file: the file reader, then the sync-watch data rules. */
const outcome = async (file: string, now = REF_NOW_MS) => {
  const r = await read(file, now)
  if (r.verdict !== 'ok') return { verdict: String(r.verdict), why: r.text, v: null as WatchData | null }
  const w = watchOf(r, now / 1000)
  return w.ok ? { verdict: 'ok', why: '', v: w.v } : { verdict: 'malformed', why: w.why, v: null }
}

type Case = {
  case: string; file: string; sha256: string; verdict: string; violation?: string; rule?: string; why: string
  counts?: { incoming: number; outgoing: number; conflicts: number; mergeable: number; not_backed_up: number } | null
  stops?: string[] | null; oldest_at?: string | null; checked_at?: string | null
}
type Boundary = { file: string; now: string; verdict: string; violation?: string; rule?: string; why: string }
const EXPECTED = JSON.parse(EXPECTED_TEXT) as { reference: { now: string }; cases: Case[]; boundaries: Boundary[] }

const sha256 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

const stampSec = (iso: string) => Date.parse(iso) / 1000

/** A complete reader value with the given parts; everything else is the valid-mixed file. */
const watchValue = (over: Partial<WatchData> = {}): WatchData => ({
  remote: 'abcdef012',
  incoming: { files: 0, commits: 0, hosts: [], names: [] },
  outgoing: { files: 0, oldestSec: null, names: [] },
  both: { mergeable: 0, conflicts: 0, names: [] },
  unsynced: { foreign: 0, deleted: 0, names: [] },
  stops: [],
  checkedSec: stampSec('2026-10-10T11:50:00Z'),
  observedAtSec: stampSec('2026-10-10T11:59:30Z'),
  ...over,
})

const MIXED = watchValue({
  incoming: { files: 3, commits: 2, hosts: ['HOST-A'], names: ['global/settings.json', 'projects/-project-demo/memory/a.md', 'projects/-project-demo/memory/b.md'] },
  outgoing: { files: 5, oldestSec: stampSec('2026-10-07T08:00:00Z'), names: ['global/rules/x.md', 'global/settings.json', 'projects/-project-demo/memory/a.md', 'projects/-project-demo/memory/c.md', 'scripts/tool.py'] },
  both: { mergeable: 1, conflicts: 1, names: ['global/settings.json', 'projects/-project-demo/memory/a.md'] },
  unsynced: { foreign: 1, deleted: 0, names: ['projects/-project-demo/memory/z.md'] },
  stops: ['review-hold'],
})

/** The SYNC row's own file, read and ok: the card draws only when the commit reading is there. */
const SYNC_OK: Snap['sync'] = { ok: true, v: { branch: 'sync-data-v2', upstream: 'origin/sync-data-v2', ahead: 0, behind: 3, lastPushSec: null, lastFetchSec: null, observedAtSec: NOW_SEC } }

const withWatch = (watch: Snap['watch'], rows: Record<string, boolean> = {}, sync: Snap['sync'] = SYNC_OK) => {
  const base = makeSnap()
  return makeSnap({ toggles: { enabled: true, rows: { ...base.toggles.rows, sync: true, ...rows } }, watch, sync })
}

const texts = (lines: WatchLine[]) => lines.map(l => l.text)

// ---- the hub fixtures, read through the real reader ----

describe('sync-watch: hub fixtures', () => {
  test('the copies are the hub bytes: every listed file has the sha256 its entry lists', async () => {
    expect(HUB_COMMIT).toMatch(/^[0-9a-f]{7,40}$/)
    expect(Object.keys(FILES).sort()).toEqual(EXPECTED.cases.map(c => c.file).sort())
    for (const c of EXPECTED.cases) expect(await sha256(FILES[c.file]!)).toBe(c.sha256)
  })

  test('every case gets the listed outcome, and a malformed data rule is named by its path', async () => {
    expect(EXPECTED.cases.length).toBe(34)
    for (const c of EXPECTED.cases) {
      const got = await outcome(c.file)
      expect(got.verdict, c.case).toBe(c.verdict)
      if (c.verdict === 'malformed' && c.violation?.startsWith('data.')) expect(got.why, c.case).toContain(c.violation)
    }
  })

  test('every boundary gets the listed outcome', async () => {
    for (const b of EXPECTED.boundaries) {
      const got = await outcome(b.file, Date.parse(b.now))
      expect(got.verdict, b.why).toBe(b.verdict)
    }
  })

  test('the ok cases carry exactly the listed counts, stops, oldest and checked_at', async () => {
    for (const c of EXPECTED.cases) {
      if (c.verdict !== 'ok') continue
      if (!c.counts) throw new Error(`${c.case}: an ok case without counts`)
      const got = await outcome(c.file)
      expect(got.v, c.case).not.toBeNull()
      const v = got.v!
      expect(v.incoming.files, c.case).toBe(c.counts.incoming)
      expect(v.outgoing.files, c.case).toBe(c.counts.outgoing)
      expect(v.both.conflicts, c.case).toBe(c.counts.conflicts)
      expect(v.both.mergeable, c.case).toBe(c.counts.mergeable)
      expect(v.unsynced.foreign + v.unsynced.deleted, c.case).toBe(c.counts.not_backed_up)
      expect(v.stops, c.case).toEqual(c.stops)
      expect(v.outgoing.oldestSec, c.case).toBe(c.oldest_at === null ? null : stampSec(c.oldest_at!))
      expect(v.checkedSec, c.case).toBe(stampSec(c.checked_at!))
    }
  })

  test('the stale file shows no value: its count of 99 is not drawn anywhere', async () => {
    const got = await outcome('sync-watch.stale-hour.json')
    expect(got.verdict).toBe('stale')
    expect(got.v).toBeNull()
    const fresh = await outcome('sync-watch.stale-hour.json', REF_NOW_MS - 2 * 3_600_000)
    expect(texts(watchLines(fresh.v!, NOW_SEC)).join('')).toMatch(/99/)
    const snap = withWatch({ ok: false, why: got.why })
    expect(cardText(snap, 89)).not.toMatch(/99/)
  })
})

describe('sync-watch: the reader rules that the file reader does not give', () => {
  test('a missing file is WATCH_MISSING, not a fault', () => {
    const r: SideResult = { verdict: 'missing', text: 'n/a（缺檔）', reason: '缺檔' }
    expect(watchOf(r, NOW_SEC)).toEqual({ ok: false, why: WATCH_MISSING })
  })

  test('the kind is registered: local, TTL 3600 seconds, no final TTL', () => {
    expect(KINDS['sync-watch']).toMatchObject({ cls: 'local', ttlSec: 3600, finalTtlSec: null })
  })

  test('both.names is not order-checked: a conflict that sorts after a mergeable name is still ok', () => {
    const conflictFirst = ['projects/-project-demo/memory/z.md', 'projects/-project-demo/memory/a.md']
    const r: SideResult = {
      verdict: 'ok', kind: 'sync-watch', producer: { id: 'fixture', host: 'HOST-A' }, station: null, runId: null,
      observedAtSec: stampSec('2026-10-10T11:59:30Z'), ageSec: 30,
      data: {
        remote: 'abcdef012',
        incoming: { files: 0, commits: 0, hosts: [], names: [] },
        outgoing: { files: 0, oldest_at: null, names: [] },
        both: { mergeable: 1, conflicts: 1, names: conflictFirst },
        unsynced: { foreign: 0, deleted: 0, names: [] },
        stops: [],
        checked_at: '2026-10-10T11:50:00Z',
      },
    }
    const w = watchOf(r, NOW_SEC)
    expect(w.ok).toBe(true)
    if (w.ok) expect(w.v.both.names).toEqual(conflictFirst)
  })
})

// ---- the card's lines ----

describe('sync-watch: card lines', () => {
  test('the rows of the mixed case: counts, first names as the last two segments, colors', () => {
    const lines = watchLines(MIXED, NOW_SEC)
    expect(texts(lines)).toEqual([
      '收 3 檔（HOST-A）  global/settings.json, memory/a.md, memory/b.md',
      '送 5 檔（最舊 3 天）  rules/x.md, global/settings.json, memory/a.md',
      '衝突 1  global/settings.json',
      '可合併 1  memory/a.md',
      '不會備份 1  memory/z.md',
      '已停：有檔案待審',
    ])
    const tone = (prefix: string) => lines.find(l => l.text.startsWith(prefix))!.tone
    expect(tone('衝突')).toBe('red')
    expect(tone('不會備份')).toBe('yellow')
    expect(tone('已停')).toBe('red')
    expect(tone('收')).toBe('plain')
  })

  test('zero everywhere is one line, 檔案都一致; a stop alone is still drawn', () => {
    expect(texts(watchLines(watchValue(), NOW_SEC))).toEqual(['檔案都一致'])
    expect(texts(watchLines(watchValue({ stops: ['backup-failed'] }), NOW_SEC))).toEqual(['已停：上次備份失敗'])
    expect(texts(watchLines(watchValue({ stops: ['secret-blocked', 'shared-sync-failed', 'unresolved-hold'] }), NOW_SEC))).toEqual(['已停：祕密檢查擋住備份、共用同步失敗、待審檔還沒處理完'])
  })

  test('an outgoing age under a day reads 不到 1 天, and no oldest_at means no age', () => {
    const young = watchValue({ outgoing: { files: 1, oldestSec: NOW_SEC - 3600, names: ['scripts/tool.py'] } })
    expect(texts(watchLines(young, NOW_SEC))[0]).toBe('送 1 檔（最舊 不到 1 天）  scripts/tool.py')
    const none = watchValue({ outgoing: { files: 2, oldestSec: null, names: [] } })
    expect(texts(watchLines(none, NOW_SEC))[0]).toBe('送 2 檔')
  })

  test('a long name is drawn as its last two segments; the layout cuts the row to the card', () => {
    const long = watchValue({ incoming: { files: 1, commits: 1, hosts: [], names: ['projects/-project-demo/memory/' + 'x'.repeat(150) + '.md'] } })
    const line = watchLines(long, NOW_SEC)[0]!.text
    expect(line.startsWith('收 1 檔  memory/')).toBe(true)
  })

  test('names that share a tail are drawn with the segments that tell them apart', () => {
    const same = watchValue({ outgoing: { files: 3, oldestSec: NOW_SEC - 3 * 86_400, names: [
      'projects/-project-alpha/memory/MEMORY.md', 'projects/-project-beta/memory/MEMORY.md', 'projects/-project-gamma/memory/MEMORY.md',
    ] } })
    expect(texts(watchLines(same, NOW_SEC))[0]).toBe(
      '送 3 檔（最舊 3 天）  -project-alpha/memory/MEMORY.md, -project-beta/memory/MEMORY.md, -project-gamma/memory/MEMORY.md',
    )
  })

  test('the reader strips bidi controls from a name it draws', () => {
    const v = watchValue({ incoming: { files: 1, commits: 1, hosts: [], names: ['scripts/\u202etool.py'] } })
    expect(texts(watchLines(v, NOW_SEC))[0]).toBe('收 1 檔  scripts/tool.py')
  })
})

// ---- the tail hint ----

describe('sync-watch: the tail hint', () => {
  test('the mixed case reads SYNC 收3 送5 衝突1 已停 (stop drawn after the counts)', () => {
    expect(watchHint(MIXED, NOW_SEC)).toBe('SYNC 收3 送5 衝突1 已停')
  })

  test('each trigger alone draws its hint', () => {
    expect(watchHint(watchValue({ incoming: { files: 2, commits: 1, hosts: [], names: [] } }), NOW_SEC)).toBe('SYNC 收2')
    expect(watchHint(watchValue({ both: { mergeable: 0, conflicts: 1, names: ['scripts/a.py'] } }), NOW_SEC)).toBe('SYNC 衝突1')
    expect(watchHint(watchValue({ stops: ['secret-blocked'] }), NOW_SEC)).toBe('SYNC 已停')
    const old = watchValue({ outgoing: { files: 4, oldestSec: NOW_SEC - 86_401, names: [] } })
    expect(watchHint(old, NOW_SEC)).toBe('SYNC 送4')
  })

  test('the 24 hours are not over at exactly 86400 seconds, and are over one second later', () => {
    const at = (age: number) => watchValue({ outgoing: { files: 4, oldestSec: NOW_SEC - age, names: [] } })
    expect(watchHint(at(86_400), NOW_SEC)).toBeNull()
    expect(watchHint(at(86_401), NOW_SEC)).toBe('SYNC 送4')
  })

  test('none of the triggers: no hint, even when the file is ahead of the last commit', () => {
    const quiet = watchValue({ outgoing: { files: 5, oldestSec: NOW_SEC - 3600, names: [] }, both: { mergeable: 2, conflicts: 0, names: [] } })
    expect(watchHint(quiet, NOW_SEC)).toBeNull()
    expect(watchHint(watchValue(), NOW_SEC)).toBeNull()
    expect(watchHint(watchValue({ outgoing: { files: 0, oldestSec: null, names: [] } }), NOW_SEC)).toBeNull()
  })

  test('with the file read, the tail carries the file hint instead of the commit hint', () => {
    const commitOnly = withWatch(undefined, {}, { ok: true, v: { branch: 'sync-data-v2', upstream: 'origin/sync-data-v2', ahead: 2, behind: 0, lastPushSec: null, lastFetchSec: null, observedAtSec: NOW_SEC } })
    expect(tailText(commitOnly, REF_NOW_MS, 0)).toContain('SYNC +2 PUSH')
    const quiet = withWatch({ ok: true, v: watchValue() }, {}, commitOnly.sync)
    expect(tailText(quiet, REF_NOW_MS, 0)).not.toContain('SYNC')
    const fileHint = withWatch({ ok: true, v: MIXED }, {}, commitOnly.sync)
    expect(tailText(fileHint, REF_NOW_MS, 0)!.startsWith('SYNC 收3 送5 衝突1')).toBe(true)
  })

  test('the tail is trimmed by the cells it takes, two for each Chinese character', () => {
    const big = watchValue({
      incoming: { files: 5000, commits: 1, hosts: [], names: [] }, outgoing: { files: 5000, oldestSec: NOW_SEC, names: [] },
      both: { mergeable: 0, conflicts: 5000, names: [] }, stops: ['review-hold'],
    })
    const tail = tailText(withWatch({ ok: true, v: big }), REF_NOW_MS, 0)!
    expect(tail.startsWith('SYNC 收999+ 送999+ 衝突999+ 已停 · ')).toBe(true)
    expect(dw(tail)).toBeLessThanOrEqual(48)
  })

  test('without the file the old commit hint stays, and the sync row switches all of it off', () => {
    const sync = { ok: true as const, v: { branch: 'sync-data-v2', upstream: 'origin/sync-data-v2', ahead: 0, behind: 3, lastPushSec: null, lastFetchSec: null, observedAtSec: NOW_SEC } }
    expect(tailText(withWatch({ ok: false, why: WATCH_MISSING }, {}, sync), REF_NOW_MS, 0)).toContain('SYNC -3 PULL')
    expect(tailText(withWatch({ ok: true, v: MIXED }, { sync: false }, sync), REF_NOW_MS, 0)).not.toContain('SYNC')
  })
})

// ---- the card ----

const cardText = (snap: Snap, columns: number): string => {
  const parts = paneParts(layoutTree(paneLayout(snap, { columns, nowMs: REF_NOW_MS, tzMin: 0, raster: true, cpuHist: [] }), FAKE_ELS) as unknown as Node, columns)
  return cardTitled(parts, 'SYNC')!.raw.join('\n')
}

describe('sync-watch: the card', () => {
  test('a missing file draws the SYNC card exactly as it draws without the field', () => {
    const plain = cardText(makeSnap({ sync: SYNC_OK }), 89)
    const missing = cardText(withWatch({ ok: false, why: WATCH_MISSING }), 89)
    expect(missing).toBe(plain)
  })

  test('another n/a adds one dim line with the reader text, and is not drawn as a value', () => {
    const body = cardText(withWatch({ ok: false, why: 'n/a（過期 2 小時）' }), 89)
    expect(body.replace(/\s+/g, '')).toContain('檔案比對n/a（過期2小時）')
  })

  test('the rows follow the sync rows and nothing else moves', () => {
    const body = cardText(withWatch({ ok: true, v: MIXED }), 89)
    expect(body).toContain('收 3 檔（HOST-A）')
    expect(body).toContain('衝突 1')
    expect(body).toContain('已停：有檔案待審')
  })

  test('the comparison shows its own age, above its rows, whatever the commit reader says', () => {
    const v = { ...MIXED, observedAtSec: NOW_SEC - 50 * 60, checkedSec: NOW_SEC - 50 * 60 }
    for (const sync of [SYNC_OK, { ok: false, why: 'n/a（過期 21 分鐘）' } as Snap['sync']]) {
      const body = cardText(makeSnap({ sync, watch: { ok: true, v } }), 89)
      expect(body).toContain('檔案比對 50m ago')
      expect(body.indexOf('檔案比對 50m ago')).toBeLessThan(body.indexOf('收 3 檔'))
    }
  })

  test('a reused result also names the age of the last full comparison', () => {
    const at = (observed: number, checked: number) => watchAges(watchValue({ observedAtSec: NOW_SEC - observed, checkedSec: NOW_SEC - checked }), NOW_SEC)
    expect(at(30, 30)).toEqual(['檔案比對 30s ago'])
    expect(at(30, 89)).toEqual(['檔案比對 30s ago'])
    expect(at(30, 90)).toEqual(['檔案比對 30s ago', '完整比對 1m ago'])
    expect(at(30, 19_830)).toEqual(['檔案比對 30s ago', '完整比對 5h30m ago'])
    expect(at(-200, -200)).toEqual(['檔案比對 0s ago'])
  })

  test('both ages stay readable at every width', () => {
    const v = { ...MIXED, observedAtSec: NOW_SEC - 59 * 60, checkedSec: NOW_SEC - 19_830 }
    for (let columns = 22; columns <= 122; columns++) {
      const body = cardText(withWatch({ ok: true, v }), columns)
      expect(body, `width ${columns}`).toContain('檔案比對 59m')
      expect(body, `width ${columns}`).toContain('完整比對 5h30m')
    }
  })

  test('a row of the card is one that fits the card at every width', () => {
    for (const columns of [22, 40, 60, 89, 122]) {
      const tree = layoutTree(paneLayout(withWatch({ ok: true, v: MIXED }), { columns, nowMs: REF_NOW_MS, tzMin: 0, raster: true, cpuHist: [] }), FAKE_ELS) as unknown as Node
      expect(findOverflow(tree, columns), `width ${columns}`).toEqual([])
      expect(Math.max(...renderTree(tree, columns).map(dw)), `width ${columns}`).toBeLessThanOrEqual(columns - 2)
    }
  })
})

describe('sync-watch: the card at every width from 22 to 122', () => {
  const FIRST = 22
  const LAST = 122
  const HALVES: [number, number][] = [[FIRST, 72], [73, LAST]]
  const SCENARIOS: [string, Snap['watch']][] = [
    ['the mixed case', { ok: true, v: MIXED }],
    ['a long name and a long stop list', { ok: true, v: watchValue({ outgoing: { files: 9, oldestSec: stampSec('2026-10-01T00:00:00Z'), names: ['projects/-project-demo/memory/' + 'y'.repeat(150) + '.md'] }, stops: ['review-hold', 'unresolved-hold', 'backup-failed', 'secret-blocked', 'shared-sync-failed'] }) }],
    ['in sync', { ok: true, v: watchValue() }],
    ['another n/a, read in full', { ok: false, why: 'n/a（收集失敗：固定文字，從未成功）' }],
  ]
  for (const [name, watch] of SCENARIOS) {
    for (const [lo, hi] of HALVES) {
      test(`${name}, widths ${lo} to ${hi}: nothing passes its room, every frame is whole, the SYNC card spans the pane`, { timeoutMs: 15_000 }, () => {
        for (let columns = lo; columns <= hi; columns++) {
          const at = `${name} at bodyColumns ${columns}`
          const tree = layoutTree(paneLayout(withWatch(watch), { columns, nowMs: REF_NOW_MS, tzMin: 0, raster: true, cpuHist: [] }), FAKE_ELS) as unknown as Node
          expect(findOverflow(tree, columns), at).toEqual([])
          const parts = paneParts(tree, columns)
          for (const c of parts.cards) {
            expect(c.raw.every(l => dw(l) === c.width), `${at}: a line of ${c.title || 'header'} is not ${c.width} cells`).toBe(true)
          }
          const card = cardTitled(parts, 'SYNC')
          expect(card, `${at}: no SYNC card`).toBeDefined()
          expect(card!.width, `${at}: the SYNC card spans the pane`).toBe(columns - 2)
        }
      })
    }
  }
})

// ---- the row through the engine: the collect path, the error count and the tail ----

describe('sync-watch: the row through the engine', () => {
  const ROWS = '/root/.claude/cc-statusline-rows.json'
  const SIDE = '/tmp/claude-side/sync-watch.json'
  const SYNC_FILE = '/tmp/claude-side/sync-status.json'
  const behind = SYNC_FILES['sync-status.behind3.json']!

  /** The cards and the rendered text of one draw of the pane at 89 columns. */
  const drawn = async ($: Parameters<typeof mountPane>[0]) => {
    const ui = await mountPane($, 89)
    const tree = await ui.drawn()
    await ui.unmount()
    return { parts: paneParts(tree, 89), text: renderTree(tree, 89).join('\n') }
  }

  /** The commit reading is there (behind 3) and the watch file is `file`; none when null. */
  const serving = (file: string | null) => (w: World) => {
    w.now = REF_NOW_MS
    w.files.delete(ROWS)
    w.files.set(SYNC_FILE, behind)
    if (file !== null) w.files.set(SIDE, file)
  }

  const BASE = 0
  /** The SYSTEM card's error count of one draw. */
  const errorsOf = async ($: Parameters<typeof mountPane>[0]) => {
    const { text } = await drawn($)
    return { text, errors: Number(/(\d+) errors?\b/.exec(text)?.[1] ?? 0) }
  }

  test('no file: no extra row, no error, the commit hint stays in the tail', async ($, on) => {
    await boot($, on, serving(null))
    const { text, errors } = await errorsOf($)
    expect(text).not.toContain('檔案比對')
    expect(errors).toBe(BASE)
    expect(await hintText($)).toMatch(/^\? for shortcuts\|SYNC -3 PULL/)
  })

  test('a fresh valid file: its rows under the card, the file hint in the tail, no error', async ($, on) => {
    await boot($, on, serving(FILES['sync-watch.valid-mixed.json']!))
    const { text, errors } = await errorsOf($)
    expect(text).toContain('收 3 檔')
    expect(text).toContain('衝突 1')
    expect(errors).toBe(BASE)
    expect(await hintText($)).toMatch(/^\? for shortcuts\|SYNC 收3 送5 衝突1 已停/)
  })

  test('a stale file: the reason under the card, no error, the commit hint back in the tail', async ($, on) => {
    await boot($, on, serving(FILES['sync-watch.stale-hour.json']!))
    const { text, errors } = await errorsOf($)
    expect(text.replace(/\s/g, '')).toMatch(/檔案比對n\/a（過期/)
    expect(errors).toBe(BASE)
    expect(await hintText($)).toMatch(/SYNC -3 PULL/)
  })

  test('a fresh failed file: the reason under the card and one error', async ($, on) => {
    await boot($, on, serving(FILES['sync-watch.failed.json']!))
    const { text, errors } = await errorsOf($)
    expect(text.replace(/\s/g, '')).toContain('檔案比對n/a（收集失敗：remoteunreachable')
    expect(errors).toBe(BASE + 1)
  })

  test('a fresh file with a count written 3.0: the reason names the field, one error', async ($, on) => {
    await boot($, on, serving(FILES['sync-watch.count-float.json']!))
    const { text, errors } = await errorsOf($)
    expect(text).toContain('data.incoming.files')
    expect(errors).toBe(BASE + 1)
  })

  test('with "sync": false the watch file is never read', async ($, on) => {
    const { world } = await boot($, on, w => {
      serving(FILES['sync-watch.valid-mixed.json']!)(w)
      w.files.set(ROWS, '{"sync":false}')
    })
    const { text } = await errorsOf($)
    expect(text).not.toContain('收 3 檔')
    expect(world.reads).not.toContain(SIDE)
  })
})
