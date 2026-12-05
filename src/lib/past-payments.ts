// ============================================================
// 試作：過去の支払い（勘定奉行の取引明細）
//   摘要「物件の略称　作業　業者」を分けて、略称 → マンション、作業 → 業者契約台帳の行 に結びつける
//   金額は勘定奉行の金額そのまま（税込）。実施月＝伝票日付の月＋month_offset（ふつうは前の月）
// ============================================================
import { scoreOne, type LinkApp, type LinkContract } from './contract-link'

// 略称の頭の文字（山崎さんから教えてもらった対応）。長いものから先に見る
export const BRANDS: [string, string][] = [
  ['HT', 'ハイタウン'], ['SP', 'ステーションプラザ'], ['GH', 'ガーデンホーム'], ['GG', 'グレイスガーデン'],
  ['MH', 'マリーナハウス'], ['SV', 'スカイビュー'], ['B', 'ベルサイユ'], ['S', 'シティオ'], ['R', 'リシェ'],
]
// 略称の中の言葉（推定）
const WORDS: [string, string][] = [['SV', 'スカイビュー'], ['PF', 'パークフロント']]

export type PastRowIn = { sheet?: string; date: string; acc?: string; sub?: string; no?: string; summary: string; debit?: number; credit?: number; dept?: string }

const FW_SPACE = String.fromCharCode(0x3000)

function toHalf(src: string): string {
  let s = ''
  for (let i = 0; i < src.length; i++) {
    const code = src.charCodeAt(i)
    s += code >= 0xFF01 && code <= 0xFF5E ? String.fromCharCode(code - 0xFEE0) : src.charAt(i)
  }
  return s
}

// 名前をくらべやすく（全角→半角、大文字、空白・№・管理組合を取る、ローマ数字→数字、－→ー）
export function normMansion(v: any): string {
  let s = toHalf(String(v ?? '')).toUpperCase()
  for (const w of ['管理組合', '組合']) s = s.split(w).join('')
  const rep: [string, string][] = [['Ⅰ', '1'], ['Ⅱ', '2'], ['Ⅲ', '3'], ['Ⅳ', '4'], ['Ⅴ', '5'], ['№', ''], ['NO.', ''], ['-', 'ー'], ['‐', 'ー'], ['―', 'ー'], [' ', ''], [FW_SPACE, ''], ['・', ''], ['.', '']]
  for (const [a, b] of rep) s = s.split(a).join(b)
  return s
}

// 摘要を分ける
export function parseSummary(summary: string): { alias: string; work: string; vendor: string } {
  const raw = String(summary || '').trim()
  let parts = raw.split(FW_SPACE).map((p) => p.trim()).filter(Boolean)
  if (parts.length < 2) parts = raw.split(' ').map((p) => p.trim()).filter(Boolean)
  let alias = parts[0] || '', work = '', vendor = ''
  if (parts.length >= 3) { vendor = parts[parts.length - 1]; work = parts.slice(1, -1).join(' ') }
  else if (parts.length === 2) vendor = parts[1]
  // 「R新横浜PF（ガラス）」→ 略称「R新横浜PF」作業「ガラス」
  for (const [o, cl] of [['（', '）'], ['(', ')']]) {
    const i = alias.indexOf(o)
    if (i > 0 && alias.endsWith(cl)) {
      const inner = alias.slice(i + 1, -1).trim()
      alias = alias.slice(0, i).trim()
      if (inner) work = work ? work + ' ' + inner : inner
    }
  }
  return { alias, work, vendor }
}

// 略称 → 正式な名前の候補（ブランド名＋残り）
export function expandAlias(alias: string): { brand: string; rest: string; full: string } {
  const a = toHalf(alias).trim()
  let brand = '', rest = a
  for (const [k, v] of BRANDS) {
    if (a.toUpperCase().startsWith(k) && a.length > k.length) {
      const next = a.charAt(k.length)
      // 次の文字も英大文字なら別の略称（例：SP と S）。BRANDS は長い順なので、ここに来るのは日本語か数字が続くとき
      if (next >= 'A' && next <= 'Z') continue
      brand = v; rest = a.slice(k.length); break
    }
  }
  let r = rest
  for (const [k, v] of WORDS) r = r.split(k).join(v)
  return { brand, rest: r, full: brand + r }
}

type M = { id: number; mansion_number: number | null; name: string }

function lastDigit(s: string): string {
  const ch = s.charAt(s.length - 1)
  return ch >= '0' && ch <= '9' ? ch : ''
}

// 名前を「正式な書き方」にそろえる（略称の頭の文字はブランド名に、PF・SV は言葉に、№・NO は取る）
//   本番の物件名（ハイタウン多摩川№2）と、略称で入っている物件名（HT多摩川Ｎｏ２）のどちらでもくらべられるように
export function canonName(v: any): { brand: string; full: string } {
  let s = normMansion(v)
  // 「NO」のすぐ後が数字なら取る（Ｎｏ２ → 2）
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (s.charAt(i) === 'N' && s.charAt(i + 1) === 'O') {
      const n = s.charAt(i + 2)
      if (n >= '0' && n <= '9') { i += 1; continue }
    }
    out += s.charAt(i)
  }
  s = out
  let brand = ''
  for (const [k, full] of BRANDS) {
    if (s.startsWith(k) && s.length > k.length) {
      const next = s.charAt(k.length)
      if (next >= 'A' && next <= 'Z') continue
      brand = full; s = full + s.slice(k.length); break
    }
  }
  if (!brand) for (const [, full] of BRANDS) if (s.startsWith(full)) { brand = full; break }
  const head = brand ? s.slice(0, brand.length) : ''
  let rest = s.slice(head.length)
  for (const [k, w] of WORDS) rest = rest.split(k).join(w)
  return { brand, full: head + rest }
}

// 略称からマンションを当てる。auto＝名前がそのまま一致、guess＝推定、unknown＝分からない
export function guessMansion(alias: string, mansions: M[]): { mansion_id: number | null; status: 'auto' | 'guess' | 'unknown' } {
  const ms = mansions.filter((m) => (m.mansion_number ?? 0) < 900).map((m) => ({ m, cn: canonName(m.name).full }))
  const a = canonName(alias)
  const exact = ms.filter((x) => x.cn === a.full)
  if (exact.length === 1) return { mansion_id: exact[0].m.id, status: 'auto' }
  const rest = a.full.slice(a.brand.length)
  if (!rest) return { mansion_id: null, status: 'unknown' }
  const d = lastDigit(rest)
  const core = d ? rest.slice(0, -1) : rest
  // 日本語の部分（英字・数字以外）が名前に入っているもの
  let jp = ''
  for (let i = 0; i < core.length; i++) { const ch = core.charAt(i); if (!((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9'))) jp += ch }
  if (!jp) return { mansion_id: null, status: 'unknown' }
  const cand = ms.filter((x) => {
    if (a.brand && !x.cn.startsWith(a.brand)) return false
    if (!x.cn.includes(jp)) return false
    const ld = lastDigit(x.cn)
    return d ? ld === d : (ld === '' || ld === '1')
  }).sort((x, y) => x.cn.length - y.cn.length)
  if (!cand.length) return { mansion_id: null, status: 'unknown' }
  return { mansion_id: cand[0].m.id, status: 'guess' }
}

export function addMonths(ym: string, n: number): string {
  let y = parseInt(ym.slice(0, 4)), m = parseInt(ym.slice(5, 7)) + n
  while (m <= 0) { m += 12; y -= 1 }
  while (m > 12) { m -= 12; y += 1 }
  return `${y}-${String(m).padStart(2, '0')}`
}

// 台帳の行を当てる（回覧と台帳のつなぎと同じ点数づけ。業者は入れ替わっていることがあるので、作業＋月、金額＋月でも決める）
export function matchContract(row: { voucher_date: string; work: string | null; vendor: string | null; amount: number; prop_alias: string | null; mansion_id: number }, contracts: LinkContract[]): { contract_id: number | null; score: number | null } {
  const app: LinkApp = {
    id: 0, mansion_id: row.mansion_id, account_item: row.work || '', title: '', remarks: '',
    vendor_name: row.vendor, invoice_amount: row.amount, payment_target: 'kumiai', td_type: null,
    created_at: row.voucher_date + 'T03:00:00Z',
  }
  const daily = String(row.work || '').includes('日常')
  const cs = contracts.filter((c) => c.mansion_id === row.mansion_id)
    // 日常清掃は、台帳の作業名に「日常」があるときだけ
    .filter((c) => !daily || c.work_name.includes('日常'))
    .map((c) => scoreOne(app, c)).sort((a, b) => b.score - a.score)
  if (!cs.length) return { contract_id: null, score: null }
  const top = cs[0], second = cs[1]?.score ?? 0
  // 業者は入れ替わっていることがあるので、作業＋金額（1割以内）、作業＋同じ業者、金額ぴったり＋月 のどれかで決める
  const ok = (top.work === true && (top.amount === 'exact' || top.amount === 'near'))
    || (top.work === true && top.vendor === 'same')
    || (top.work !== false && top.amount === 'exact' && top.month)
  if (ok && top.score - second >= 15) return { contract_id: top.c.id, score: top.score }
  return { contract_id: null, score: top.score }
}

async function loadContracts(db: D1Database): Promise<LinkContract[]> {
  return (await db.prepare(`SELECT id, mansion_id, work_name, work_detail, vendor_name, contract_type, cost_ex, billing_ex, old_cost_ex, old_billing_ex, times_per_year, months, check_status
    FROM vendor_contracts WHERE is_active = 1 AND mansion_id IS NOT NULL`).all()).results as any
}

async function runBatch(db: D1Database, stmts: D1PreparedStatement[]) {
  for (let i = 0; i < stmts.length; i += 80) await db.batch(stmts.slice(i, i + 80))
}

// 略称の結びつけを行に反映し、手で決めていない行の台帳の行を当て直す
export async function rematch(db: D1Database, where: string, binds: any[] = []): Promise<number> {
  await db.prepare(`UPDATE past_payments SET mansion_id = (SELECT pa.mansion_id FROM past_aliases pa WHERE pa.alias = past_payments.prop_alias AND pa.status IN ('auto','guess','confirmed'))
    WHERE ${where}`).bind(...binds).run()
  const rows = (await db.prepare(`SELECT id, voucher_date, work, vendor, amount, prop_alias, mansion_id, match_mode, source, kamoku, work_month FROM past_payments WHERE ${where}`).bind(...binds).all()).results as any[]
  const contracts = await loadContracts(db)
  const stmts: D1PreparedStatement[] = []
  for (const r of rows) {
    if (r.match_mode === 'manual') continue
    if (r.mansion_id == null) { stmts.push(db.prepare(`UPDATE past_payments SET contract_id = NULL, match_mode = 'none', match_score = NULL WHERE id = ?`).bind(r.id)); continue }
    const m = r.source === 'front' ? matchFront(r, contracts) : matchContract(r, contracts)
    stmts.push(db.prepare(`UPDATE past_payments SET contract_id = ?, match_mode = ?, match_score = ? WHERE id = ?`).bind(m.contract_id, m.contract_id ? 'auto' : 'none', m.score, r.id))
  }
  await runBatch(db, stmts)
  return stmts.length
}

// 取り込み
export async function importPast(db: D1Database, input: { file_name: string; month_offset: number; rows: PastRowIn[]; user_id: number }) {
  const offset = input.month_offset === 0 ? 0 : -1
  const rows = input.rows.filter((r) => r && r.date && r.summary && String(r.date).length >= 10)
  const seen = new Map<string, number>()
  const prepared = rows.map((r) => {
    const amount = Math.round((Number(r.debit) || 0) - (Number(r.credit) || 0))
    const date = String(r.date).slice(0, 10)
    const summary = String(r.summary).trim()
    const base = [date, String(r.no || ''), summary, amount].join('|')
    const sk = (r.sheet || '') + '|' + base
    const n = (seen.get(sk) || 0) + 1
    seen.set(sk, n)
    const p = parseSummary(summary)
    return { key: base + '|' + n, date, amount, summary, r, p, ym: addMonths(date.slice(0, 7), offset) }
  }).filter((x) => x.amount !== 0)

  const sheets = [...new Set(rows.map((r) => r.sheet || '').filter(Boolean))].join(',')
  const batch = await db.prepare(`INSERT INTO past_import_batches (file_name, sheet_names, month_offset, row_count, created_by) VALUES (?, ?, ?, ?, ?)`)
    .bind(input.file_name.slice(0, 200), sheets.slice(0, 500), offset, prepared.length, input.user_id).run()
  const batchId = Number(batch.meta.last_row_id)

  const exists = new Set<string>()
  for (let i = 0; i < prepared.length; i += 80) {
    const keys = prepared.slice(i, i + 80).map((x) => x.key)
    const rs = (await db.prepare(`SELECT row_key FROM past_payments WHERE row_key IN (${keys.map(() => '?').join(',')})`).bind(...keys).all()).results as any[]
    for (const k of rs) exists.add(k.row_key)
  }
  const fresh = prepared.filter((x) => !exists.has(x.key))
  await runBatch(db, fresh.map((x) => db.prepare(`INSERT OR IGNORE INTO past_payments
      (batch_id, row_key, voucher_date, voucher_no, account_code, sub_code, dept, summary, prop_alias, work, vendor, amount, work_month)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(batchId, x.key, x.date, x.r.no || null, x.r.acc || null, x.r.sub || null, x.r.dept || null, x.summary, x.p.alias || null, x.p.work || null, x.p.vendor || null, x.amount, x.ym)))
  const total = fresh.reduce((s, x) => s + x.amount, 0)
  await db.prepare(`UPDATE past_import_batches SET added_count = ?, total_amount = ? WHERE id = ?`).bind(fresh.length, total, batchId).run()

  // 新しい略称を自動で当てる
  const aliases = [...new Set(fresh.map((x) => x.p.alias).filter(Boolean))]
  if (aliases.length) {
    const known = new Set<string>()
    for (let i = 0; i < aliases.length; i += 80) {
      const part = aliases.slice(i, i + 80)
      const rs = (await db.prepare(`SELECT alias FROM past_aliases WHERE alias IN (${part.map(() => '?').join(',')})`).bind(...part).all()).results as any[]
      for (const k of rs) known.add(k.alias)
    }
    const mansions = (await db.prepare(`SELECT id, mansion_number, name FROM mansions`).all()).results as any as M[]
    await runBatch(db, aliases.filter((a) => !known.has(a)).map((a) => {
      const g = guessMansion(a, mansions)
      return db.prepare(`INSERT OR IGNORE INTO past_aliases (alias, mansion_id, status) VALUES (?, ?, ?)`).bind(a, g.mansion_id, g.status)
    }))
  }
  await rematch(db, 'batch_id = ?', [batchId])
  return { batchId, sent: prepared.length, added: fresh.length, skipped: prepared.length - fresh.length, total }
}

// ============================================================
// FRONT INFO（会計情報 > 債権債務 > 支払一覧）：組合の会計から業者に払った分
//   金額は組合が払った額（税込）。年間推移表では「組合への請求」の見方に出す（side='billing'）
//   実施月＝支払内容の「(N月分)」。無ければ仕訳日の月
// ============================================================
export type FrontRowIn = { no: string; name?: string; date: string; seiri?: string; kubun?: string; naiyo: string; vendor?: string; kaikei?: string; kamoku?: string; amount: number; biko?: string }

function digitsBack(s: string, end: number): { v: string; start: number } {
  let i = end
  while (i > 0) { const ch = s.charAt(i - 1); if (ch >= '0' && ch <= '9') i--; else break }
  return { v: s.slice(i, end), start: i }
}

// 支払内容から実施月（例：「共用特別清掃(12月分)」を 2026/02 に計上 → 2025-12）
export function frontWorkMonth(naiyo: string, journalYm: string): string {
  const t = toHalf(String(naiyo || ''))
  let at = t.indexOf('月分')
  if (at < 0) { const a = t.indexOf('月)'); at = a >= 0 ? a : t.indexOf('月）') }
  if (at < 0) return journalYm
  const m = digitsBack(t, at)
  const mon = parseInt(m.v)
  if (!(mon >= 1 && mon <= 12)) return journalYm
  if (t.charAt(m.start - 1) === '年') {
    const y = digitsBack(t, m.start - 1)
    let yy = parseInt(y.v)
    if (yy > 0 && yy < 100) yy += 2000
    if (yy >= 2000) return `${yy}-${String(mon).padStart(2, '0')}`
  }
  const jy = parseInt(journalYm.slice(0, 4)), jm = parseInt(journalYm.slice(5, 7))
  let best = '', bestD = 99
  for (const y of [jy - 1, jy, jy + 1]) {
    const d = Math.abs((y * 12 + mon) - (jy * 12 + jm))
    if (d < bestD) { bestD = d; best = `${y}-${String(mon).padStart(2, '0')}` }
  }
  return best
}

// 支払内容から「(N月分)」などを取った作業名
export function frontWorkName(naiyo: string): string {
  let t = String(naiyo || '').trim()
  for (const [o, cl] of [['(', ')'], ['（', '）']]) {
    const i = t.lastIndexOf(o)
    if (i > 0 && t.endsWith(cl)) {
      const inner = t.slice(i + 1, -1)
      if (inner.includes('月')) t = t.slice(0, i).trim()
    }
  }
  return t
}

// FRONT INFO の作業の言葉 → 台帳の作業名に入っている言葉（上から順に最初に当たったものだけを見る）
const FRONT_WORK: [string, string[]][] = [
  ['ガラス', ['ガラス']], ['貯水槽', ['貯水槽']], ['受水槽', ['貯水槽']], ['連結送水', ['連結送水']],
  ['消防', ['消防']], ['消火', ['消防']], ['防災', ['消防']],
  ['排水管', ['排水管']], ['雑排水', ['排水管']], ['洗管', ['排水管']],
  // 台帳では増圧ポンプの点検を「給排水設備点検」にまとめていることが多い
  ['増圧', ['増圧', 'ポンプ', '給排水', '給水']], ['ポンプ', ['増圧', 'ポンプ', '給排水', '給水']],
  ['給排水', ['給排水', '排水設備']], ['給水', ['給排水', '給水', '増圧']], ['衛生設備', ['給排水', '排水設備']],
  ['日常清掃', ['日常']], ['特別清掃', ['定期清掃']], ['定期清掃', ['定期清掃']], ['清掃', ['定期清掃']],
]
// 1回だけの工事・修理（台帳の作業にはつながない → 「台帳にない作業」）
const ONE_OFF_WORDS = ['交換', '修理', '補修', '取替', '取り替', '取付', '取り付', '立会']
const ONE_OFF_KAMOKU = ['修繕']
function frontWork(text: string, workName: string): boolean | null {
  for (const [k, ledger] of FRONT_WORK) if (text.includes(k)) return ledger.some((w) => workName.includes(w))
  return null
}

function monthsOfC(c: any): number[] {
  return String(c.months || '').split(',').map((m) => parseInt(m)).filter((m) => m >= 1 && m <= 12)
}

// FRONT INFO の1行 → 台帳の行（作業＋（金額 か 実施月）、または 金額ぴったり＋実施月）
//   金額は 組合請求額・前の組合請求額・業者の金額・前の業者の金額（どれも×1.1）とくらべる
export function matchFront(row: { work: string | null; kamoku: string | null; vendor: string | null; amount: number; mansion_id: number; work_month: string }, contracts: LinkContract[]): { contract_id: number | null; score: number | null } {
  const cs = contracts.filter((c) => c.mansion_id === row.mansion_id)
  if (!cs.length) return { contract_id: null, score: null }
  const text = [row.work, row.kamoku].filter(Boolean).join(' ')
  if (ONE_OFF_WORDS.some((w) => String(row.work || '').includes(w)) || ONE_OFF_KAMOKU.some((w) => String(row.kamoku || '').includes(w))) return { contract_id: null, score: 0 }
  const mon = parseInt(row.work_month.slice(5, 7))
  const scored = cs.map((c: any) => {
    const work = frontWork(text, String(c.work_name || ''))
    const vals = [c.billing_ex, c.old_billing_ex, c.cost_ex, c.old_cost_ex].filter((v: any) => v != null && v > 0).map((v: number) => Math.round(v * 1.1))
    let amount: 'exact' | 'near' | null = null
    for (const v of vals) { const d = Math.abs(row.amount - v) / v; if (d <= 0.02) { amount = 'exact'; break } if (d <= 0.1) amount = 'near' }
    const monthOk = monthsOfC(c).includes(mon)
    let score = 0
    if (work === true) score += 40
    if (work === false) score -= 20
    if (amount === 'exact') score += 30
    if (amount === 'near') score += 10
    if (monthOk) score += 20
    return { c, score, work, amount, monthOk }
  }).sort((a, b) => b.score - a.score)
  const top = scored[0], second = scored[1]?.score ?? -99
  const ok = (top.work === true && (top.amount != null || top.monthOk)) || (top.work !== false && top.amount === 'exact' && top.monthOk)
  if (ok && top.score - second >= 15) return { contract_id: top.c.id, score: Math.max(0, Math.min(100, top.score + 10)) }
  return { contract_id: null, score: Math.max(0, top.score) }
}

export async function importFront(db: D1Database, input: { file_name: string; rows: FrontRowIn[]; user_id: number }) {
  const rows = input.rows.filter((r) => r && r.no && r.date && String(r.date).length >= 10 && Number(r.amount) && r.kubun !== '仕訳')
  const seen = new Map<string, number>()
  const prepared = rows.map((r) => {
    const no = String(parseInt(String(r.no)) || r.no)
    const no3 = no.padStart(3, '0')
    const date = String(r.date).slice(0, 10)
    const amount = Math.round(Number(r.amount))
    const base = ['front', no3, date, String(r.seiri || ''), String(r.naiyo || ''), amount].join('|')
    const n = (seen.get(base) || 0) + 1
    seen.set(base, n)
    const note = [r.biko || '', r.kaikei && r.kaikei !== '管理費会計' ? r.kaikei : ''].filter(Boolean).join('／') || null
    return { key: base + '|' + n, no, no3, alias: `${no3} ${String(r.name || '').trim()}`.trim(), date, amount, r, note,
      ym: frontWorkMonth(String(r.naiyo || ''), date.slice(0, 7)), work: frontWorkName(String(r.naiyo || '')) }
  })
  const batch = await db.prepare(`INSERT INTO past_import_batches (file_name, sheet_names, month_offset, row_count, created_by, kind) VALUES (?, ?, 0, ?, ?, 'front')`)
    .bind(input.file_name.slice(0, 200), '明細', prepared.length, input.user_id).run()
  const batchId = Number(batch.meta.last_row_id)
  const exists = new Set<string>()
  for (let i = 0; i < prepared.length; i += 80) {
    const keys = prepared.slice(i, i + 80).map((x) => x.key)
    const rs = (await db.prepare(`SELECT row_key FROM past_payments WHERE row_key IN (${keys.map(() => '?').join(',')})`).bind(...keys).all()).results as any[]
    for (const k of rs) exists.add(k.row_key)
  }
  const fresh = prepared.filter((x) => !exists.has(x.key))
  await runBatch(db, fresh.map((x) => db.prepare(`INSERT OR IGNORE INTO past_payments
      (batch_id, row_key, voucher_date, voucher_no, summary, prop_alias, work, vendor, amount, work_month, source, side, mansion_no, note, kamoku)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'front', 'billing', ?, ?, ?)`)
    .bind(batchId, x.key, x.date, x.r.seiri != null ? String(x.r.seiri) : null, String(x.r.naiyo || ''), x.alias, x.work || null, x.r.vendor || null, x.amount, x.ym, x.no3, x.note, x.r.kamoku || null)))
  const total = fresh.reduce((s2, x) => s2 + x.amount, 0)
  await db.prepare(`UPDATE past_import_batches SET added_count = ?, total_amount = ? WHERE id = ?`).bind(fresh.length, total, batchId).run()
  // 物件No → マンション（番号で決まるので「自動（一致）」）
  const aliases = [...new Map(fresh.map((x) => [x.alias, x.no])).entries()]
  if (aliases.length) {
    const ms = (await db.prepare(`SELECT id, mansion_number FROM mansions WHERE mansion_number IS NOT NULL`).all()).results as any[]
    const byNo = new Map(ms.map((m) => [String(m.mansion_number), m.id]))
    await runBatch(db, aliases.map(([a, no]) => {
      const mid = byNo.get(no) ?? null
      return db.prepare(`INSERT OR IGNORE INTO past_aliases (alias, mansion_id, status) VALUES (?, ?, ?)`).bind(a, mid, mid ? 'auto' : 'unknown')
    }))
  }
  await rematch(db, 'batch_id = ?', [batchId])
  return { batchId, sent: prepared.length, added: fresh.length, skipped: prepared.length - fresh.length, total }
}
