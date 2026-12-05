/**
 * 試作：年間推移表（予定 → 実績）（山崎さん 049 だけ。/proto の中なので、ほかの人は「見つかりません」）
 *   /proto/annual?year=2026   全物件を同じ 1月〜12月 の列に並べる（Q: A案）。物件ごとの決算月に「決」の印
 *   /proto/annual.csv         CSV（今の見方で、月ごとに 状態・予定・実績）
 *   金額：すべて税込（台帳×1.1）。見方＝業者への支払い／組合への請求／当社の利幅。合計は 当社が払う分／組合が直接払う分（参考）
 *   予定 … 業者契約台帳（vendor_contracts.months）
 *   実績 … 回覧と台帳のつなぎ（contract_links, status='linked'）の実施月と金額
 *   回覧の記録が始まった月より前は実績が無いので「記録前」（未着の扱いにしない）
 *   過去の実績（勘定奉行）… past_payments（台帳の行につながったもの）を「業者への支払い」の実績として紫色で出す
 *     過去の実績がある台帳の行で、勘定奉行のデータの期間内なのに支払いが無い予定月は「無」
 */
import { Hono } from 'hono'
import { layout } from './layout'
import { jst } from '../lib/notify-log'
import { CONTRACT_TYPES } from './contracts'
import { isTdVendor } from '../lib/contract-link'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const annual = new Hono<{ Bindings: Bindings }>()

const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
const yen = (n: any) => (n === null || n === undefined || n === '' || !isFinite(Number(n))) ? '—' : Math.round(Number(n)).toLocaleString()
const pad2 = (n: number) => String(n).padStart(2, '0')
const no3 = (n: any) => n != null && n !== '' ? String(n).padStart(3, '0') : ''
const short = (n: any) => String(n || '').replace(' 管理組合', '').replace('管理組合', '').trim()
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]

type Contract = {
  id: number; mansion_id: number | null; mansion_number: any; m_no: any; m_name: string | null; mansion_name_raw: string | null
  work_name: string; work_detail: string | null; vendor_name: string | null; contract_type: string
  cost_ex: number | null; billing_ex: number | null; times_per_year: number | null; months: string | null; fiscal_month: number | null
  start_date: string | null
}
type Act = { id: number; application_id: number; contract_id: number; work_month: string; amount: number | null; note: string | null
  application_number: string; invoice_amount: number | null; vendor_name: string | null; td_type: string | null
  mm_vendor: number | null; mm_kumiai: number | null; mm_estimate: number | null; link_n: number
  cost: number | null; billing: number | null; billFromEst: boolean
  past?: boolean; alias?: string | null; voucher_date?: string; summary?: string; pastSrc?: string; kamoku?: string | null; pnote?: string | null }

// 見方（Q3: A）：業者への支払い／組合への請求／当社の利幅。金額はすべて税込（Q2: A。台帳は×1.1）
export type View = 'cost' | 'billing' | 'margin'
const VIEWS: Record<View, { label: string; short: string; icon: string; tip: string }> = {
  cost:    { label: '業者への支払い', short: '支払い', icon: '💴', tip: '業者の金額（台帳の業者の金額×1.1／業者の請求書）' },
  billing: { label: '組合への請求',   short: '請求', icon: '🧾', tip: '管理組合への請求額（台帳の組合請求額×1.1／当社の請求書・元請は組合宛請求書か見積）' },
  margin:  { label: '当社の利幅',     short: '利幅', icon: '📈', tip: '組合への請求 − 業者への支払い（当社元請・委託費内・外注のみ）' },
}
const HAS_MARGIN = (t: string) => t === 'motouke' || t === 'itakunai' || t === 'shitauke'
// 合計を分ける（Q4: A）：組合直接は当社のお金ではないので「参考」として別に
const isKumichoku = (t: string) => t === 'kumichoku'

type Money = { cost: number | null; billing: number | null; margin: number | null }
type CellKind = 'done' | 'extra' | 'plan' | 'now' | 'wait' | 'late' | 'before' | 'pmiss' | 'empty'
type Cell = { kind: CellKind; acts: Act[]; plan: Money | null; act: Money | null; fiscal: boolean; month: number }

function monthsOf(c: Contract): number[] {
  return String(c.months || '').split(',').map((m) => parseInt(m)).filter((m) => m >= 1 && m <= 12)
}
function typeBadge(t: string): string {
  const ct = (CONTRACT_TYPES as any)[t] || CONTRACT_TYPES.unknown
  return `<span class="inline-block text-[10px] px-1 py-px rounded border ${ct.cls}">${esc(ct.label)}</span>`
}
// この年の終わりまでに、台帳の業者がまだ始まっていない（＝前の業者の年）
export const beforeStart = (c: { start_date: string | null }, year: number) => {
  const sy = String(c.start_date || '').slice(0, 4)
  return !!sy && String(year) < sy
}
// 区分ボタン（Q②: A。いくつでも選べる）
export const TYPE_BTNS: [string, string][] = [['motouke', '元請'], ['itakunai', '委託内'], ['shitauke', '外注'], ['kumichoku', '組直'], ['unknown', '不明']]
export const typeKey = (t: any) => (CONTRACT_TYPES as any)[t] ? String(t) : 'unknown'
export const parseTypes = (v: string) => [...new Set(String(v || '').split(',').map((x) => x.trim()).filter((x) => (CONTRACT_TYPES as any)[x]))]
// 業者名を短く（㈱・株式会社などを取る）
const vendorShort = (v: any) => {
  let s = String(v || '').trim()
  for (const w of ['株式会社', '有限会社', '(株)', '（株）', '㈱', '(有)', '（有）', '㈲']) s = s.split(w).join('')
  return s.trim()
}
const tax = (v: number | null | undefined) => v != null && v > 0 ? Math.round(Number(v) * 1.1) : null

// 台帳の1回分の予定額（税込）
function planMoney(c: Contract): Money {
  const cost = tax(c.cost_ex)
  const billing = tax(c.billing_ex)
  const margin = HAS_MARGIN(c.contract_type) && cost != null && billing != null ? billing - cost : null
  return { cost, billing, margin }
}

// 実績1件の「支払い」「請求」：
//   元請 … 支払い＝業者の請求書（利益一覧で直した額があればそれ）、請求＝組合宛請求書（無ければ見積で仮）
//   当社からの請求（業者名が当社）… 請求側の金額／それ以外 … 支払い側の金額
function actSides(a: Act): Act {
  const base = a.amount != null ? Number(a.amount) : a.invoice_amount != null ? Number(a.invoice_amount) : null
  let cost: number | null = null, billing: number | null = null, billFromEst = false
  if (a.td_type === 'motouke') {
    const appCost = a.mm_vendor != null ? Number(a.mm_vendor) : a.invoice_amount != null ? Number(a.invoice_amount) : null
    cost = a.amount != null ? Number(a.amount) : appCost
    const billTotal = a.mm_kumiai != null ? Number(a.mm_kumiai) : a.mm_estimate != null ? Number(a.mm_estimate) : null
    billFromEst = a.mm_kumiai == null && a.mm_estimate != null
    if (billTotal != null) {
      if ((a.link_n || 1) <= 1) billing = billTotal
      else if (appCost && cost != null) billing = Math.round(billTotal * cost / appCost)
    }
  } else if (isTdVendor(a.vendor_name)) {
    billing = base
  } else {
    cost = base
  }
  return { ...a, cost, billing, billFromEst }
}
function sumMoney(as: Act[]): Money {
  const sum = (k: 'cost' | 'billing') => as.every((a) => a[k] != null) ? as.reduce((s, a) => s + (a[k] || 0), 0) : null
  const cost = sum('cost'), billing = sum('billing')
  return { cost, billing, margin: cost != null && billing != null ? billing - cost : null }
}

// 過去の実績の出どころ（見方ごとに分ける：支払い＝勘定奉行、請求＝FRONT INFO）
export const PAST_SRC: Record<string, { label: string; tag: string; bg: string; text: string; tagCls: string; name: string }> = {
  kanjo: { label: '勘定奉行', tag: '奉', bg: 'bg-violet-50', text: 'text-violet-800', tagCls: 'text-violet-500', name: 'text-violet-700' },
  front: { label: 'FRONT INFO', tag: '組', bg: 'bg-teal-50', text: 'text-teal-800', tagCls: 'text-teal-600', name: 'text-teal-700' },
}
const pastSideOf = (v: View) => v === 'cost' ? 'cost' : v === 'billing' ? 'billing' : ''

export async function build(db: D1Database, year: number, view: View = 'cost') {
  const side = pastSideOf(view)
  const contracts = (await db.prepare(`
    SELECT vc.*, m.mansion_number AS m_no, m.name AS m_name
    FROM vendor_contracts vc LEFT JOIN mansions m ON m.id = vc.mansion_id
    WHERE vc.is_active = 1
    ORDER BY COALESCE(m.mansion_number, vc.mansion_number), vc.id
  `).all()).results as any as Contract[]
  const rawActs = (await db.prepare(`
    SELECT cl.id, cl.application_id, cl.contract_id, cl.work_month, cl.amount, cl.note, a.application_number, a.invoice_amount, a.vendor_name, a.td_type,
      mm.vendor_amount AS mm_vendor, mm.kumiai_amount AS mm_kumiai, mm.estimate_amount AS mm_estimate,
      (SELECT COUNT(*) FROM contract_links x WHERE x.application_id = cl.application_id AND x.status = 'linked') AS link_n
    FROM contract_links cl JOIN applications a ON a.id = cl.application_id
    LEFT JOIN motouke_margins mm ON mm.application_id = a.id
    WHERE cl.status = 'linked' AND cl.contract_id IS NOT NULL AND cl.work_month LIKE ?
      AND COALESCE(a.is_test, 0) = 0 AND a.status <> 'withdrawn'
    ORDER BY cl.work_month, cl.id
  `).bind(`${year}-%`).all()).results as any as Act[]
  const acts = rawActs.map(actSides)
  // 過去の実績：支払いの見方＝勘定奉行（当社→業者）、請求の見方＝FRONT INFO（組合→業者）。利幅の見方には出さない
  let pastRange = { mn: '', mx: '' }
  const pastContracts = new Set<number>()
  if (side) try {
    const pr = await db.prepare(`SELECT MIN(work_month) mn, MAX(work_month) mx FROM past_payments WHERE excluded = 0 AND side = ?`).bind(side).first() as any
    pastRange = { mn: pr?.mn || '', mx: pr?.mx || '' }
    const pastRows = (await db.prepare(`
      SELECT p.id, p.contract_id, p.work_month, p.amount, p.prop_alias, p.voucher_date, p.summary, p.vendor, p.source, p.kamoku, p.note
      FROM past_payments p LEFT JOIN past_aliases pa ON pa.alias = p.prop_alias
      WHERE p.excluded = 0 AND p.side = ? AND p.contract_id IS NOT NULL AND p.work_month LIKE ? AND COALESCE(pa.status, '') <> 'none'
      ORDER BY p.work_month, p.id
    `).bind(side, `${year}-%`).all()).results as any[]
    for (const p of pastRows) {
      const amt = Number(p.amount)
      acts.push({ id: -p.id, application_id: 0, contract_id: p.contract_id, work_month: p.work_month, amount: p.amount, note: null,
        application_number: (PAST_SRC[p.source] || PAST_SRC.kanjo).label, invoice_amount: p.amount, vendor_name: p.vendor, td_type: null, mm_vendor: null, mm_kumiai: null, mm_estimate: null, link_n: 1,
        cost: side === 'cost' ? amt : null, billing: side === 'billing' ? amt : null, billFromEst: false,
        past: true, alias: p.prop_alias, voucher_date: p.voucher_date, summary: p.summary, pastSrc: p.source || 'kanjo', kamoku: p.kamoku, pnote: p.note })
    }
    const pc = (await db.prepare(`SELECT DISTINCT contract_id FROM past_payments WHERE excluded = 0 AND side = ? AND contract_id IS NOT NULL`).bind(side).all()).results as any[]
    for (const r of pc) pastContracts.add(Number(r.contract_id))
  } catch (e) { /* 表がまだ無いとき */ }
  // 過去の支払いで、物件は分かったが台帳の行につながらないもの（台帳にない作業の候補）
  let pastMissing: any[] = []
  try {
    pastMissing = ((await db.prepare(`
      SELECT p.prop_alias AS alias, p.source, p.work, p.vendor, p.kamoku, m.mansion_number, m.name AS mansion_name,
        COUNT(*) AS n, SUM(p.amount) AS s, MIN(p.amount) AS amin, MAX(p.amount) AS amax,
        GROUP_CONCAT(DISTINCT CAST(substr(p.work_month, 6, 2) AS INTEGER)) AS months
      FROM past_payments p LEFT JOIN mansions m ON m.id = p.mansion_id LEFT JOIN past_aliases pa ON pa.alias = p.prop_alias
      WHERE p.excluded = 0 AND p.mansion_id IS NOT NULL AND p.contract_id IS NULL AND p.work_month LIKE ? AND COALESCE(pa.status, '') <> 'none'
      GROUP BY p.mansion_id, p.prop_alias, p.source, p.work, p.vendor
      ORDER BY m.mansion_number, p.work
    `).bind(`${year}-%`).all()).results || []) as any[]
  } catch (e) { /* 表がまだ無いとき */ }
  const missing = (await db.prepare(`
    SELECT cl.id, cl.note, a.id AS app_id, a.application_number, a.account_item, a.vendor_name, a.invoice_amount, a.created_at, m.mansion_number, m.name AS mansion_name
    FROM contract_links cl JOIN applications a ON a.id = cl.application_id LEFT JOIN mansions m ON m.id = a.mansion_id
    WHERE cl.status = 'missing' AND COALESCE(a.is_test, 0) = 0 AND a.status <> 'withdrawn'
    ORDER BY a.id DESC
  `).all()).results as any[]
  const first = await db.prepare(`SELECT MIN(created_at) AS mn FROM applications WHERE COALESCE(is_test, 0) = 0`).first() as any
  const dataStart = (jst(first?.mn, 10) || '').slice(0, 7) || '2026-11'
  const nowYm = (jst(new Date().toISOString(), 10) || '').slice(0, 7)
  const [ny, nm] = [parseInt(nowYm.slice(0, 4)), parseInt(nowYm.slice(5, 7))]
  const prevYm = nm === 1 ? `${ny - 1}-12` : `${ny}-${pad2(nm - 1)}`

  const byKey = new Map<string, Act[]>()
  for (const a of acts) { const k = a.contract_id + '|' + a.work_month; const l = byKey.get(k) || []; l.push(a); byKey.set(k, l) }

  const rows = contracts.map((c) => {
    const ms = monthsOf(c)
    const pm = planMoney(c)
    // この業者になった月（台帳の開始日）。これより前は、この行の予定を出さない（前の業者の支払いがあればそれを出す）
    const startYm = String(c.start_date || '').slice(0, 7)
    const cells: Cell[] = MONTHS.map((m) => {
      const ym = `${year}-${pad2(m)}`
      const planned = ms.includes(m)
      const as = byKey.get(c.id + '|' + ym) || []
      const fiscal = c.fiscal_month === m
      const plan = planned ? pm : null
      if (as.length) return { kind: planned ? 'done' : 'extra', acts: as, plan, act: sumMoney(as), fiscal, month: m }
      if (!planned) return { kind: 'empty', acts: [], plan: null, act: null, fiscal, month: m }
      if (startYm && ym < startYm && !pastContracts.has(c.id)) return { kind: 'empty', acts: [], plan: null, act: null, fiscal, month: m }
      let kind: CellKind
      if (ym < dataStart && (!startYm || ym < startYm) && pastContracts.has(c.id) && pastRange.mn && ym >= pastRange.mn && ym <= pastRange.mx) kind = 'pmiss'
      else if (ym < dataStart) kind = 'before'
      else if (ym > nowYm) kind = 'plan'
      else if (ym === nowYm) kind = 'now'
      else if (ym === prevYm) kind = 'wait'
      else kind = 'late'
      return { kind, acts: [], plan, act: null, fiscal, month: m }
    })
    const planCnt = cells.filter((x) => x.plan).length
    const doneCnt = cells.filter((x) => x.kind === 'done').length
    const late = cells.some((x) => x.kind === 'late')
    const extra = cells.some((x) => x.kind === 'extra')
    const pmiss = cells.some((x) => x.kind === 'pmiss')
    const hasPast = cells.some((x) => x.acts.some((a) => a.past))
    // この年に勘定奉行で支払っていた業者（今の台帳の業者と違うときに表に出す）
    const pv = new Map<string, string>()
    for (const x of cells) for (const a of x.acts) if (a.past && a.vendor_name) {
      const n = vendorShort(a.vendor_name)
      const last = pv.get(n)
      if (!last || a.work_month > last) pv.set(n, a.work_month)
    }
    const cur = vendorShort(c.vendor_name)
    const pastVendors = [...pv.entries()].filter(([n]) => n && n !== cur).map(([name, last]) => ({ name, last }))
    // この年の終わりまでに業者が始まっておらず、実績も無い行は出さない
    const hidden = !!startYm && `${year}-12` < startYm && !cells.some((x) => x.acts.length)
    return { c, pm, cells, planCnt, doneCnt, late, extra, pmiss, hasPast, pastVendors, hidden }
  }).filter((r) => !r.hidden)
  return { rows, missing, dataStart, nowYm, pastRange, pastMissing }
}

// 見方ごとの数字
export function isDiff(x: Cell, v: View): boolean {
  if (!x.act || !x.plan) return false
  const a = x.act[v], p = x.plan[v]
  return a != null && p != null && Math.abs(p) > 0 && Math.abs(a - p) / Math.abs(p) > 0.1
}
function rowTotals(r: { cells: Cell[] }, v: View) {
  let plan = 0, planHas = false, act = 0, actHas = false, actPlan = 0, unknown = false
  for (const x of r.cells) {
    if (x.plan && x.plan[v] != null) { plan += x.plan[v] as number; planHas = true }
    if (x.act) {
      if (x.act[v] != null) { act += x.act[v] as number; actHas = true; actPlan += x.plan && x.plan[v] != null ? x.plan[v] as number : 0 }
      else unknown = true
    }
  }
  return { plan: planHas ? plan : null, act: actHas ? act : null, diff: actHas ? act - actPlan : null, unknown }
}

function cellTitle(x: Cell, c: Contract, v: View): string {
  const y = (n: number | null | undefined) => n != null ? yen(n) + '円' : '—'
  const plan = x.plan ? `予定（税込）：業者 ${y(x.plan.cost)}／組合請求 ${y(x.plan.billing)}${x.plan.margin != null ? '／利幅 ' + y(x.plan.margin) : ''}` : ''
  if (x.acts.length) {
    const lines = x.acts.map((a) => a.past ? (a.pastSrc === 'front'
      ? `FRONT INFO ${a.voucher_date}：${a.summary}${a.kamoku ? '（' + a.kamoku + '）' : ''} ${y(a.billing)}（組合が業者に払った額）${a.pnote ? '\n　' + a.pnote : ''}`
      : `勘定奉行 ${a.voucher_date}：${a.summary} ${y(a.cost)}（業者への支払い）`) : `${a.application_number}：業者 ${y(a.cost)}／組合請求 ${y(a.billing)}${a.billFromEst ? '（見積で仮）' : ''}`)
    return `${x.kind === 'done' ? '予定どおり実績あり' : '予定外の月の実績'}\n${lines.join('\n')}${plan ? '\n' + plan : ''}${isDiff(x, v) ? '\n※予定と1割以上の差' : ''}${x.act && x.act[v] == null ? '\n※この見方の金額はまだ分かりません' : ''}`
  }
  const label: Record<string, string> = { pmiss: '（過去の支払いデータの期間内なのに、支払いがありません）', before: '（回覧の記録前）', plan: '', now: '（今月）', wait: '（請求待ち：先月分）', late: '（予定月を過ぎて実績なし）' }
  return `${c.work_name} ${x.month}月 ${plan}${label[x.kind] || ''}${x.plan && x.plan[v] == null ? '\n※台帳にこの見方の金額がありません' : ''}`
}

function cellHtml(x: Cell, c: Contract, v: View): string {
  const fiscal = x.fiscal ? '<span class="absolute top-0 right-0.5 text-[9px] font-bold text-purple-600" title="決算月">決</span>' : ''
  const tag = (t: string, cls: string) => `<span class="absolute top-0 left-0.5 text-[9px] font-bold ${cls}">${t}</span>`
  const wrap = (cls: string, inner: string, extraTag = '') => `<td class="relative px-1 py-0.5 text-right text-[11px] leading-tight whitespace-nowrap tabular-nums border-l border-gray-100 ${cls} ${x.fiscal ? 'ring-1 ring-inset ring-purple-300' : ''}" title="${esc(cellTitle(x, c, v))}">${fiscal}${extraTag}${inner}</td>`
  if (x.kind === 'done' || x.kind === 'extra') {
    const allPast = x.acts.every((a) => a.past)
    const live = x.acts.find((a) => !a.past)
    const link = allPast ? `/proto/past/alias?a=${encodeURIComponent(x.acts[0].alias || '')}` : x.acts.length === 1 ? `/applications/${x.acts[0].application_id}` : `/proto/links/${(live || x.acts[0]).application_id}`
    const val = x.act ? x.act[v] : null
    const est = v !== 'cost' && x.acts.some((a) => a.billFromEst)
    const txt = val != null ? yen(val) : '済'
    const ps = PAST_SRC[x.acts[0].pastSrc || 'kanjo'] || PAST_SRC.kanjo
    const color = allPast ? ps.text : x.kind === 'done' ? (val != null && val < 0 ? 'text-red-600' : 'text-emerald-800') : 'text-amber-800'
    const marks = (x.acts.length > 1 ? tag(x.acts.length + '件', 'text-gray-500') : x.kind === 'extra' ? tag('外', 'text-amber-700') : est ? tag('仮', 'text-gray-500') : allPast ? tag(ps.tag, ps.tagCls) : '')
    const bg = allPast ? (x.kind === 'done' ? ps.bg : ps.bg + ' outline outline-1 -outline-offset-1 outline-amber-400') : x.kind === 'done' ? 'bg-emerald-50' : 'bg-amber-50'
    return wrap(`${bg} ${isDiff(x, v) ? 'outline outline-1 -outline-offset-1 outline-red-400' : ''}`,
      `<a href="${link}" class="font-bold ${color} hover:underline">${txt}</a>`, marks)
  }
  if (x.kind === 'empty') return wrap('', '')
  const p = x.plan ? x.plan[v] : null
  const txt = p != null ? yen(p) : '<span class="text-[10px]">○</span>'
  if (x.kind === 'plan') return wrap('', `<span class="text-gray-400">${txt}</span>`)
  if (x.kind === 'before') return wrap('', `<span class="text-gray-300">${txt}</span>`)
  if (x.kind === 'pmiss') return wrap('bg-gray-50', `<span class="text-gray-400 line-through">${txt}</span>`, tag('無', v === 'billing' ? 'text-teal-600' : 'text-violet-600'))
  if (x.kind === 'now') return wrap('bg-sky-50', `<span class="text-sky-700">${txt}</span>`, tag('今', 'text-sky-700'))
  if (x.kind === 'wait') return wrap('bg-yellow-50', `<span class="text-yellow-700">${txt}</span>`, tag('待', 'text-yellow-700'))
  return wrap('bg-red-50', `<span class="text-red-600 font-semibold">${txt}</span>`, tag('未', 'text-red-600'))
}

annual.get('/', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const nowY = parseInt((jst(new Date().toISOString(), 10) || '2026').slice(0, 4))
  const year = parseInt(c.req.query('year') || '') || nowY
  const q = (c.req.query('q') || '').trim()
  const types = parseTypes(c.req.query('types') || c.req.query('type') || '')
  const flag = c.req.query('flag') || ''
  const view: View = (['cost', 'billing', 'margin'].includes(c.req.query('view') || '') ? c.req.query('view') : 'cost') as View
  const { rows, missing, dataStart, nowYm, pastRange, pastMissing } = await build(db, year, view)
  const pastSide = pastSideOf(view)
  const pastLabel = view === 'billing' ? 'FRONT INFO' : '勘定奉行'
  // 過去の実績（勘定奉行）がある年（年を切り替えるリンク）
  let pastYears: { y: string; n: number }[] = []
  if (pastSide) try { pastYears = ((await db.prepare(`SELECT substr(work_month, 1, 4) AS y, COUNT(*) AS n FROM past_payments WHERE excluded = 0 AND side = ? AND contract_id IS NOT NULL GROUP BY 1 ORDER BY 1`).bind(pastSide).all()).results || []) as any } catch (e) { /* 表がまだ無いとき */ }
  const baseShown = rows.filter((r) => {
    if (flag === 'issue' && !(r.late || r.extra || r.pmiss || r.cells.some((x) => isDiff(x, view)))) return false
    if (flag === 'past' && !r.hasPast) return false
    if (flag === 'late' && !r.late) return false
    if (flag === 'done' && !r.doneCnt) return false
    if (q) {
      const hay = [r.c.m_name, r.c.mansion_name_raw, r.c.work_name, r.c.work_detail, r.c.vendor_name, ...r.pastVendors.map((v) => v.name), no3(r.c.m_no ?? r.c.mansion_number)].join(' ')
      if (!hay.includes(q)) return false
    }
    return true
  })
  const typeCount = new Map<string, number>()
  for (const r of baseShown) typeCount.set(typeKey(r.c.contract_type), (typeCount.get(typeKey(r.c.contract_type)) || 0) + 1)
  const shown = types.length ? baseShown.filter((r) => types.includes(typeKey(r.c.contract_type))) : baseShown
  // 合計（表示中の行）
  const all = shown.flatMap((r) => r.cells)
  const nPlan = all.filter((x) => ['done', 'plan', 'now', 'wait', 'late', 'before', 'pmiss'].includes(x.kind)).length
  const nDone = all.filter((x) => x.kind === 'done' && x.acts.some((a) => !a.past)).length
  const nPast = all.filter((x) => (x.kind === 'done' || x.kind === 'extra') && x.acts.every((a) => a.past)).length
  const nPmiss = all.filter((x) => x.kind === 'pmiss').length
  const nLate = all.filter((x) => x.kind === 'late').length
  const nWait = all.filter((x) => x.kind === 'wait').length
  const nExtra = all.filter((x) => x.kind === 'extra').length
  const nDiff = all.filter((x) => isDiff(x, view)).length
  // 月ごと・グループごとの合計（Q4: A：当社が払う分／組合が直接払う分（参考））
  type G = { planM: number[]; actM: number[]; planHas: boolean[]; actHas: boolean[]; plan: number; act: number; actPlan: number; planAny: boolean; actAny: boolean; doneN: number[]; planN: number[] }
  const newG = (): G => ({ planM: MONTHS.map(() => 0), actM: MONTHS.map(() => 0), planHas: MONTHS.map(() => false), actHas: MONTHS.map(() => false), plan: 0, act: 0, actPlan: 0, planAny: false, actAny: false, doneN: MONTHS.map(() => 0), planN: MONTHS.map(() => 0) })
  const gCo = newG(), gKu = newG()
  for (const r of shown) {
    const g = isKumichoku(r.c.contract_type) ? gKu : gCo
    r.cells.forEach((x, i) => {
      if (x.plan) { g.planN[i]++; if (x.plan[view] != null) { g.planM[i] += x.plan[view] as number; g.planHas[i] = true; g.plan += x.plan[view] as number; g.planAny = true } }
      if (x.act) {
        g.doneN[i]++
        if (x.act[view] != null) { g.actM[i] += x.act[view] as number; g.actHas[i] = true; g.act += x.act[view] as number; g.actAny = true; g.actPlan += x.plan && x.plan[view] != null ? x.plan[view] as number : 0 }
      }
    })
  }
  const viewLabel = VIEWS[view].label

  const qs = (o: Record<string, string>) => {
    const p = new URLSearchParams({ year: String(year), ...(view !== 'cost' ? { view } : {}), ...(q ? { q } : {}), ...(types.length ? { types: types.join(',') } : {}), ...(flag ? { flag } : {}), ...o })
    for (const [k, v] of [...p.entries()]) if (!v) p.delete(k)
    return p.toString()
  }
  const flagBtn = (v: string, label: string) => `<a href="/proto/annual?${qs({ flag: v })}" class="px-2.5 py-1 rounded-full text-xs border whitespace-nowrap ${flag === v ? 'bg-[#396999] text-white border-[#396999]' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}">${label}</a>`
  const card = (label: string, val: string, cls = '') => `<div class="bg-white rounded-xl border border-gray-100 shadow-sm px-4 py-3"><div class="text-xs text-gray-500">${label}</div><div class="text-lg font-bold ${cls}">${val}</div></div>`

  // 物件ごとにまとめる（見出し行）
  let lastM = ''
  const body = shown.map((r) => {
    const mk = String(r.c.mansion_id ?? 'x' + (r.c.mansion_number ?? r.c.mansion_name_raw))
    let head = ''
    if (mk !== lastM) {
      lastM = mk
      head = `<tr class="mansion-head bg-[#E3EEF8] border-t-2 border-[#9DBBD9]"><td colspan="17" class="sticky left-0 px-2 py-1 text-xs font-bold text-[#1F3F66] border-l-4 border-[#396999]"><span class="text-[#396999] mr-1.5 tabular-nums">${no3(r.c.m_no ?? r.c.mansion_number)}</span>${esc(short(r.c.m_name || r.c.mansion_name_raw))}${r.c.fiscal_month ? `<span class="ml-2 text-[11px] font-semibold text-purple-700">決算 ${r.c.fiscal_month}月</span>` : ''}</td></tr>`
    }
    return head + `
      <tr class="border-t border-gray-100 hover:bg-gray-50/50">
        <td class="sticky left-0 z-10 bg-white px-2 py-0.5 text-xs w-[330px] min-w-[330px] max-w-[330px] border-r border-gray-200" title="${esc(r.c.work_name)}・${esc(r.c.vendor_name || '業者未定')}${r.c.work_detail ? '（' + esc(r.c.work_detail) + '）' : ''}${r.pastVendors.length ? '\n' + pastLabel + 'での支払い先（' + year + '年）：' + esc(r.pastVendors.map((v) => v.name + '（〜' + v.last.replace('-', '年') + '月分）').join('、')) + (beforeStart(r.c, year) ? '\n' + esc(String(r.c.start_date || '').slice(0, 7).replace('-', '年')) + '月から：' + esc(r.c.vendor_name || '業者未定') : '\n今の台帳の業者：' + esc(r.c.vendor_name || '業者未定')) : ''}">
          <div class="flex items-center gap-1 whitespace-nowrap overflow-hidden"><a href="/contracts/${r.c.id}" class="font-semibold text-gray-800 hover:underline shrink-0">${esc(r.c.work_name)}</a><span class="shrink-0">${typeBadge(r.c.contract_type)}</span>${r.late ? '<span class="shrink-0 text-[10px] text-red-600 font-bold">未あり</span>' : ''}<span class="text-gray-500 truncate">${r.pastVendors.length ? `<span class="${view === 'billing' ? 'text-teal-700' : 'text-violet-700'} font-semibold">${esc(r.pastVendors.map((v) => v.name).join('・'))}</span>${beforeStart(r.c, year) ? '' : '<span class="text-gray-400 mx-0.5">→</span>'}` : ''}${r.pastVendors.length && beforeStart(r.c, year) ? '' : esc(r.c.vendor_name || '業者未定')}</span></div>
        </td>
        ${r.cells.map((x) => cellHtml(x, r.c, view)).join('')}
        ${(() => {
          const t = rowTotals(r, view)
          const ku = isKumichoku(r.c.contract_type)
          const dash = '<span class="text-gray-300">—</span>'
          return `<td class="px-2 py-0.5 text-center text-xs whitespace-nowrap border-l border-gray-200"><b class="${r.doneCnt >= r.planCnt && r.planCnt ? 'text-emerald-700' : ''}">${r.doneCnt}</b><span class="text-gray-400">/${r.planCnt}</span></td>
        <td class="px-2 py-0.5 text-right text-xs tabular-nums whitespace-nowrap ${ku ? 'text-gray-400' : 'text-gray-600'}">${t.plan != null ? yen(t.plan) : '<span class="text-[10px] text-gray-300" title="台帳に金額がありません">金額なし</span>'}</td>
        <td class="px-2 py-0.5 text-right text-xs tabular-nums whitespace-nowrap font-semibold ${ku ? 'text-gray-500' : ''}" title="${t.unknown ? 'この見方の金額が分からない実績があります' : ''}">${t.act != null ? yen(t.act) + (t.unknown ? '<span class="text-gray-400">+</span>' : '') : (t.unknown ? '<span class="text-gray-400">済</span>' : dash)}</td>
        <td class="px-2 py-0.5 text-right text-xs tabular-nums whitespace-nowrap ${t.diff != null && t.diff < 0 ? 'text-sky-700' : t.diff != null && t.diff > 0 ? 'text-red-600' : 'text-gray-400'}" title="実績 − 実績のあった月の予定（予定外の月は予定0として計算）">${t.diff != null ? (t.diff > 0 ? '+' : '') + yen(t.diff) : dash}</td>`
        })()}
      </tr>`
  }).join('')

  const curY = parseInt(nowYm.slice(0, 4)), curM = parseInt(nowYm.slice(5, 7))
  const chip = (label: string, val: string, cls = '', tip = '') => `<span class="whitespace-nowrap" title="${tip}">${label} <b class="${cls}">${val}</b></span>`
  const content = `
  <div class="max-w-[1800px] mx-auto space-y-1.5">
    <div class="flex items-center gap-x-3 gap-y-1 flex-wrap">
      <h2 class="text-base font-bold text-gray-800 whitespace-nowrap">📅 年間推移表 <span class="text-xs font-normal text-gray-500">予定→実績</span></h2>
      <span class="text-[10px] font-semibold bg-purple-100 text-purple-700 border border-purple-200 px-1.5 py-0.5 rounded-full whitespace-nowrap">試作・山崎さんだけ</span>
      <div class="flex items-center gap-x-3 gap-y-0.5 flex-wrap text-xs text-gray-600 bg-white border border-gray-100 rounded-lg px-2.5 py-1">
        ${chip('行', String(shown.length), '', '台帳の行（表示中）')}
        ${chip('予定', String(nPlan) + '回', '', '予定の回数')}
        ${chip('実績', String(nDone), 'text-emerald-700', '予定どおり実績あり')}
        ${nPast || nPmiss ? chip('過去', String(nPast), view === 'billing' ? 'text-teal-700' : 'text-violet-700', pastLabel + 'の支払い（過去の実績）') + chip('無', String(nPmiss), nPmiss ? (view === 'billing' ? 'text-teal-700' : 'text-violet-700') : '', pastLabel + 'のデータの期間内なのに支払いが無い予定月') : ''}
        ${chip('未着', String(nLate), nLate ? 'text-red-600' : '', '予定月を過ぎて実績なし')}
        ${chip('待ち', String(nWait), nWait ? 'text-yellow-700' : '', '先月の予定（請求はこれから）')}
        ${chip('予定外', String(nExtra), nExtra ? 'text-amber-700' : '', '予定外の月の実績')}
        ${chip('金額差', String(nDiff), nDiff ? 'text-amber-700' : '', '台帳の金額×1.1 と1割以上の差')}
      </div>
      ${pastYears.length ? `<div class="flex items-center gap-1 text-xs ${view === 'billing' ? 'text-teal-700' : 'text-violet-700'}" title="${pastLabel}から取り込んだ過去の支払いがある年（数字は台帳の行につながった件数）">📒 過去の実績（${pastLabel}）：${pastYears.map((p) => `<a href="/proto/annual?${qs({ year: p.y, flag: '' })}" class="px-1.5 py-0.5 rounded border whitespace-nowrap ${String(year) === p.y ? (view === 'billing' ? 'bg-teal-600 text-white border-teal-600' : 'bg-violet-600 text-white border-violet-600') : (view === 'billing' ? 'bg-teal-50 border-teal-200 hover:bg-teal-100' : 'bg-violet-50 border-violet-200 hover:bg-violet-100')}">${p.y}<span class="opacity-70">（${p.n}）</span></a>`).join('')}</div>` : ''}
      <div class="ml-auto flex items-center gap-1.5">
        <a href="/proto/annual?${qs({ year: String(year - 1) })}" class="px-2 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">◀ ${year - 1}</a>
        <span class="px-2.5 py-1 bg-[#396999] text-white rounded-lg text-xs font-bold">${year}年</span>
        <a href="/proto/annual?${qs({ year: String(year + 1) })}" class="px-2 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">${year + 1} ▶</a>
        <a href="/proto/annual.csv?${qs({})}" class="ml-1 text-xs px-2.5 py-1 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50">⬇ CSV</a>
      </div>
    </div>

    <div class="flex items-center gap-1.5 flex-wrap">
      <div class="inline-flex rounded-lg border border-gray-300 overflow-hidden text-xs mr-1" role="group" aria-label="金額の見方">
        ${(Object.keys(VIEWS) as View[]).map((k) => `<a href="/proto/annual?${qs({ view: k === 'cost' ? '' : k })}" title="${esc(VIEWS[k].label + '：' + VIEWS[k].tip)}" class="px-2 py-1 whitespace-nowrap ${view === k ? 'bg-[#396999] text-white font-semibold' : 'bg-white text-gray-600 hover:bg-gray-50'} ${k !== 'cost' ? 'border-l border-gray-300' : ''}">${VIEWS[k].icon} ${VIEWS[k].short}</a>`).join('')}
      </div>
      ${flagBtn('', 'すべて')}${flagBtn('issue', '⚠ 気になる行')}${flagBtn('late', '未着だけ')}${flagBtn('done', '実績がある行')}${pastRange.mn ? flagBtn('past', '📒 過去の実績がある行') : ''}
      <details class="relative">
        <summary class="list-none cursor-pointer px-2.5 py-1 rounded-full text-xs border border-gray-300 bg-white text-gray-600 hover:bg-gray-50 select-none">ⓘ 表の見方</summary>
        <div class="absolute left-0 top-full mt-1 z-40 w-[560px] max-w-[90vw] bg-white border border-gray-200 rounded-lg shadow-lg p-3 text-xs text-gray-600 space-y-2">
          <p>業者契約台帳の実施月を「予定」、回覧と台帳のつなぎで決めた実施月・金額を「実績」として、全物件を同じ1月〜12月の列に並べます。<b>金額はすべて税込</b>（台帳の金額×1.1）。左上のボタンで「業者への支払い」「組合への請求」「当社の利幅」を切り替えます。回覧の記録は ${esc(dataStart.replace('-', '年'))}月から。</p>
          <div class="flex items-center gap-x-3 gap-y-1 flex-wrap">
            <span><span class="text-gray-400 tabular-nums">12,000</span>＝予定額（薄い字）</span>
            <span><span class="px-1 bg-emerald-50 text-emerald-800 font-bold">12,000</span>＝実績（予定どおり）</span>
            <span><span class="px-1 bg-amber-50 text-amber-800 font-bold">12,000</span>＋<b class="text-amber-700">外</b>＝予定外の月の実績</span>
            <span><span class="px-1 outline outline-1 outline-red-400">赤い枠</span>＝予定と1割以上の差</span>
            <span><b class="text-sky-700">今</b>＝今月</span>
            <span><b class="text-yellow-700">待</b>＝先月の予定（請求はこれから）</span>
            <span><b class="text-red-600">未</b>＝予定月を過ぎて実績なし</span>
            <span><span class="text-gray-300">薄い字</span>＝回覧の記録前</span>
            <span><span class="px-1 bg-violet-50 text-violet-800 font-bold">12,000</span>＋<b class="text-violet-500">奉</b>＝過去の実績（勘定奉行：当社が業者に払った額・税込）…「💴 支払い」の見方だけ</span>
            <span><span class="px-1 bg-teal-50 text-teal-800 font-bold">12,000</span>＋<b class="text-teal-600">組</b>＝過去の実績（FRONT INFO：組合の会計から業者に払った額・税込）…「🧾 請求」の見方だけ</span>
            <span><b class="text-violet-600">無</b>＝過去の支払いデータの期間内なのに支払いなし（台帳の開始日より前だけ）</span>
            <span><span class="text-violet-700 font-semibold">吉永ビルサービス</span><span class="text-gray-400">→</span>八幸産業＝その年の途中で業者が替わった（替わる前の年は、その年の業者だけを出します）</span>
            <span>台帳の「開始日」（この業者になった日）より前の予定は出しません（前の業者の支払いがあれば紫で出します）</span>
            <span>右上の「区分」ボタンはいくつでも選べます</span>
            <span><b class="text-gray-500">仮</b>＝組合請求を見積額で仮に計算</span>
            <span><span class="text-gray-400">済</span>＝実績はあるが、この見方の金額は分からない</span>
            <span><span class="text-[10px]">○</span>＝予定はあるが台帳に金額なし</span>
            <span><b class="text-purple-600">決</b>＝決算月</span>
          </div>
          <p class="text-gray-400">右の列：回数＝実績のあった予定月／年間の予定回数、年間予定＝予定額の合計、実績＝実績額の合計、差＝実績 − 実績のあった月の予定（予定外の月は予定0。多いと赤・少ないと青）。下の合計は「当社が払う分」（当社元請・委託費内・外注・区分不明）と「組合が直接払う分（参考）」に分けています。実績のうち、業者からの請求は「支払い」、当社から組合への請求は「請求」の金額です（元請は組合宛請求書、無ければ見積額で仮）。表の下に「台帳にない作業」の一覧があります。${pastRange.mn ? `過去の実績（${pastLabel}）は ${esc(pastRange.mn)}〜${esc(pastRange.mx)} の実施月分。` : ''}<a href="/proto/past" class="text-[#396999] underline">過去の実績の取り込み・確認</a></p>
        </div>
      </details>
      ${missing.length + pastMissing.length ? `<a href="#missingWorks" class="px-2.5 py-1 rounded-full text-xs border border-red-200 bg-red-50 text-red-700 hover:bg-red-100">⚠ 台帳にない作業 ${missing.length + pastMissing.length}件 ↓</a>` : ''}
      <form method="GET" action="/proto/annual" class="ml-auto flex items-center gap-1.5">
        <input type="hidden" name="year" value="${year}">
        ${flag ? `<input type="hidden" name="flag" value="${esc(flag)}">` : ''}
        ${view !== 'cost' ? `<input type="hidden" name="view" value="${view}">` : ''}
        ${types.length ? `<input type="hidden" name="types" value="${esc(types.join(','))}">` : ''}
        <div class="inline-flex items-center gap-1 mr-1" role="group" aria-label="区分で絞り込む" title="押すたびに選ぶ／外す。いくつでも選べます（下の合計も選んだ区分だけ）">
          <span class="text-xs text-gray-500">区分</span>
          ${TYPE_BTNS.map(([k, label]) => {
            const on = types.includes(k)
            const next = on ? types.filter((t) => t !== k) : [...types, k]
            const ct = (CONTRACT_TYPES as any)[k]
            return `<a href="/proto/annual?${qs({ types: next.join(',') })}" class="px-2 py-1 rounded-full text-xs border whitespace-nowrap ${on ? ct.cls + ' font-bold ring-2 ring-[#396999]' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}">${on ? '✓ ' : ''}${label}<span class="ml-0.5 opacity-60">${typeCount.get(k) || 0}</span></a>`
          }).join('')}
          ${types.length ? `<a href="/proto/annual?${qs({ types: '' })}" class="px-1.5 py-1 text-xs text-gray-500 hover:underline">解除</a>` : ''}
        </div>
        <input type="text" name="q" value="${esc(q)}" placeholder="物件・作業・業者" class="w-36 px-2.5 py-1 border border-gray-300 rounded-lg text-xs">
        <button class="px-2.5 py-1 bg-[#396999] text-white rounded-lg text-xs">検索</button>
      </form>
    </div>

    <section id="annualTableWrap" class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-auto" style="max-height: calc(100vh - 140px)">
      <table class="w-full text-sm border-collapse">
        <thead class="bg-gray-50 text-xs text-gray-500 sticky top-0 z-20">
          <tr>
            <th class="sticky left-0 z-30 bg-gray-50 px-2 py-1 text-left border-r border-gray-200">作業・区分・業者 <span class="font-normal text-[10px] text-[#396999]">（${esc(viewLabel)}・税込）</span></th>
            ${MONTHS.map((m) => `<th class="px-1 py-1 text-center w-[68px] border-l border-gray-100 ${year === curY && m === curM ? 'bg-sky-100 text-sky-800' : ''}">${m}月</th>`).join('')}
            <th class="px-2 py-1 text-center whitespace-nowrap border-l border-gray-200" title="実績のあった予定月 / 年間の予定回数">回数</th>
            <th class="px-2 py-1 text-right whitespace-nowrap" title="予定額の合計（税込）">年間予定</th>
            <th class="px-2 py-1 text-right whitespace-nowrap" title="実績額の合計（税込）">実績</th>
            <th class="px-2 py-1 text-right whitespace-nowrap" title="実績 − 実績のあった月の予定">差</th>
          </tr>
        </thead>
        <tbody>${body || '<tr><td colspan="17" class="px-3 py-8 text-center text-gray-400">該当する台帳の行がありません</td></tr>'}</tbody>
        <tfoot class="bg-gray-50 text-xs sticky bottom-0 z-20">
          ${[{ g: gCo, label: '当社が払う分', sub: '当社元請・委託費内・外注', cls: 'text-gray-800', top: 'border-t-2 border-gray-300' }, { g: gKu, label: '組合が直接払う分（参考）', sub: '組合直接', cls: 'text-gray-500', top: 'border-t border-gray-200' }].map((f) => {
            const off = view === 'margin' && f.g === gKu
            const d = f.g.actAny ? f.g.act - f.g.actPlan : null
            return `
          <tr class="${f.top}">
            <td class="sticky left-0 z-30 bg-gray-50 px-2 py-0.5 border-r border-gray-200 whitespace-nowrap"><b class="${f.cls}">${f.label}</b> <span class="text-[10px] text-gray-400">${f.sub}</span><div class="text-[10px] text-gray-400">上：実績／下：予定</div></td>
            ${MONTHS.map((_, i) => `<td class="px-1 py-0.5 text-right leading-tight whitespace-nowrap tabular-nums border-l border-gray-100" title="${f.g.doneN[i]}件の実績／${f.g.planN[i]}件の予定">${off ? '<span class="text-gray-300">—</span>' : `<div class="font-semibold ${f.cls}">${f.g.actHas[i] ? yen(f.g.actM[i]) : '<span class="text-gray-300">—</span>'}</div><div class="text-[10px] text-gray-400">${f.g.planHas[i] ? yen(f.g.planM[i]) : '—'}</div>`}</td>`).join('')}
            <td class="px-2 py-0.5 text-center whitespace-nowrap border-l border-gray-200">${f.g.doneN.reduce((s2, v2) => s2 + v2, 0)}/${f.g.planN.reduce((s2, v2) => s2 + v2, 0)}</td>
            <td class="px-2 py-0.5 text-right tabular-nums whitespace-nowrap text-gray-600">${off || !f.g.planAny ? '—' : yen(f.g.plan)}</td>
            <td class="px-2 py-0.5 text-right tabular-nums whitespace-nowrap font-bold ${f.cls}">${off || !f.g.actAny ? '—' : yen(f.g.act)}</td>
            <td class="px-2 py-0.5 text-right tabular-nums whitespace-nowrap ${d != null && d < 0 ? 'text-sky-700' : d != null && d > 0 ? 'text-red-600' : 'text-gray-400'}">${off || d == null ? '—' : (d > 0 ? '+' : '') + yen(d)}</td>
          </tr>`
          }).join('')}
        </tfoot>
      </table>
    </section>

    <section id="missingWorks" class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden scroll-mt-2">
      <h3 class="px-4 py-2 text-sm font-bold text-gray-700 border-b border-gray-100">⚠ 台帳にない作業（回覧と台帳のつなぎで「台帳にない」にしたもの）<span class="ml-2 text-xs font-normal text-gray-400">台帳に行を足すと、来年の予定になります</span></h3>
      <table class="w-full text-xs">
        <thead class="bg-gray-50 text-gray-500"><tr><th class="px-3 py-1.5 text-left">回覧</th><th class="px-3 py-1.5 text-left">物件</th><th class="px-3 py-1.5 text-left">科目</th><th class="px-3 py-1.5 text-left">業者</th><th class="px-3 py-1.5 text-right">金額</th><th class="px-3 py-1.5 text-left">メモ</th><th class="px-3 py-1.5"></th></tr></thead>
        <tbody class="divide-y divide-gray-50">
          ${missing.map((m: any) => `<tr>
            <td class="px-3 py-1.5"><a href="/applications/${m.app_id}" class="text-[#396999] hover:underline">${esc(m.application_number)}</a><span class="text-gray-400 ml-1">${esc(jst(m.created_at, 10))}</span></td>
            <td class="px-3 py-1.5"><span class="text-gray-400 mr-1">${no3(m.mansion_number)}</span>${esc(short(m.mansion_name))}</td>
            <td class="px-3 py-1.5">${esc(m.account_item || '')}</td>
            <td class="px-3 py-1.5">${esc(m.vendor_name || '')}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${yen(m.invoice_amount)}</td>
            <td class="px-3 py-1.5 text-gray-500">${esc(m.note || '')}</td>
            <td class="px-3 py-1.5 text-right whitespace-nowrap"><a href="/contracts/new" class="px-2 py-0.5 bg-[#EEF4FA] text-[#396999] rounded hover:bg-[#D5E5F2]">台帳に足す</a> <a href="/proto/links/${m.app_id}" class="px-2 py-0.5 border border-gray-300 rounded text-gray-600 hover:bg-gray-50">つなぎ直す</a></td>
          </tr>`).join('') || '<tr><td colspan="7" class="px-3 py-4 text-center text-gray-400">ありません</td></tr>'}
        </tbody>
      </table>
      <h3 class="px-4 py-2 text-sm font-bold text-gray-700 border-y border-gray-100 bg-gray-50/60">📒 過去の支払いで台帳にない作業（${year}年・勘定奉行／FRONT INFO）<span class="ml-2 text-xs font-normal text-gray-400">消火器交換・小修繕など1回だけの工事が多いです。毎年あるものは台帳に足す候補です</span></h3>
      <table class="w-full text-xs">
        <thead class="bg-gray-50 text-gray-500"><tr><th class="px-3 py-1.5 text-left">出どころ</th><th class="px-3 py-1.5 text-left">物件</th><th class="px-3 py-1.5 text-left">作業（支払内容）</th><th class="px-3 py-1.5 text-left">科目</th><th class="px-3 py-1.5 text-left">業者</th><th class="px-3 py-1.5 text-right">件数</th><th class="px-3 py-1.5 text-right">金額</th><th class="px-3 py-1.5 text-left">月</th><th class="px-3 py-1.5"></th></tr></thead>
        <tbody class="divide-y divide-gray-50">
          ${pastMissing.map((m: any) => {
            const src = PAST_SRC[m.source || 'kanjo'] || PAST_SRC.kanjo
            return `<tr>
            <td class="px-3 py-1.5 whitespace-nowrap"><span class="text-[10px] px-1 rounded border ${m.source === 'front' ? 'bg-teal-50 text-teal-700 border-teal-200' : 'bg-violet-50 text-violet-700 border-violet-200'}">${esc(src.label)}</span></td>
            <td class="px-3 py-1.5"><span class="text-gray-400 mr-1">${no3(m.mansion_number)}</span>${esc(short(m.mansion_name))}</td>
            <td class="px-3 py-1.5">${esc(m.work || '')}</td>
            <td class="px-3 py-1.5 text-gray-500">${esc(m.kamoku || '')}</td>
            <td class="px-3 py-1.5">${esc(m.vendor || '')}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${m.n}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${m.amin === m.amax ? yen(m.amin) : yen(m.amin) + '〜' + yen(m.amax)}</td>
            <td class="px-3 py-1.5 text-gray-500">${esc(m.months || '')}月</td>
            <td class="px-3 py-1.5 text-right whitespace-nowrap"><a href="/proto/past/alias?a=${encodeURIComponent(m.alias || '')}" class="px-2 py-0.5 border border-gray-300 rounded text-gray-600 hover:bg-gray-50">台帳の行を選ぶ</a> <a href="/contracts/new" class="px-2 py-0.5 bg-[#EEF4FA] text-[#396999] rounded hover:bg-[#D5E5F2]">台帳に足す</a></td>
          </tr>`
          }).join('') || '<tr><td colspan="9" class="px-3 py-4 text-center text-gray-400">ありません</td></tr>'}
        </tbody>
      </table>
    </section>
    <script>
      (function () {
        var wrap = document.getElementById('annualTableWrap')
        if (!wrap) return
        function fit() {
          var top = wrap.getBoundingClientRect().top + window.scrollY
          var h = window.innerHeight - (top - window.scrollY) - 10
          if (window.innerWidth < 1024) h = window.innerHeight - 90
          wrap.style.maxHeight = Math.max(280, h) + 'px'
        }
        fit()
        window.addEventListener('resize', fit)
      })()
    </script>
  </div>`
  return c.html(layout('年間推移表（試作）', content, user, { compact: true }))
})

export async function annualCsv(c: any): Promise<Response> {
  const nowY = parseInt((jst(new Date().toISOString(), 10) || '2026').slice(0, 4))
  const year = parseInt(c.req.query('year') || '') || nowY
  const view: View = (['cost', 'billing', 'margin'].includes(c.req.query('view') || '') ? c.req.query('view') : 'cost') as View
  const types = parseTypes(c.req.query('types') || c.req.query('type') || '')
  const rows = (await build(c.env.DB, year, view)).rows.filter((r) => !types.length || types.includes(typeKey(r.c.contract_type)))
  const ST: Record<string, string> = { pmiss: '支払いなし(過去)', plan: '予定', now: '今月', wait: '待ち', late: '未', before: '記録前', empty: '', done: '実績', extra: '予定外' }
  const cell = (v: any) => `"${String(v ?? '').split('"').join('""')}"`
  const head = ['物件番号', '物件', '作業', '内訳', '業者', '過去の業者(勘定奉行/FRONT INFO)', '区分', '決算月', '実施月(台帳)', '業者(税抜・1回)', '組合請求(税抜・1回)',
    ...MONTHS.flatMap((m) => [`${m}月 状態`, `${m}月 予定(税込)`, `${m}月 実績(税込)`]), '回数(実績/予定)', '年間予定(税込)', '実績(税込)', '差']
  const lines = rows.map((r) => {
    const t = rowTotals(r, view)
    return [
      no3(r.c.m_no ?? r.c.mansion_number), short(r.c.m_name || r.c.mansion_name_raw), r.c.work_name, r.c.work_detail || '', r.c.vendor_name || '', r.pastVendors.map((v) => `${v.name}(〜${v.last})`).join('・'),
      ((CONTRACT_TYPES as any)[r.c.contract_type] || CONTRACT_TYPES.unknown).label, r.c.fiscal_month ?? '', r.c.months || '', r.c.cost_ex ?? '', r.c.billing_ex ?? '',
      ...r.cells.flatMap((x) => [ST[x.kind] + (x.acts.length && x.acts.every((a) => a.past) ? '(' + (PAST_SRC[x.acts[0].pastSrc || 'kanjo'] || PAST_SRC.kanjo).label + ')' : '') + (isDiff(x, view) ? '(金額差)' : ''), x.plan && x.plan[view] != null ? x.plan[view] : '', x.act ? (x.act[view] != null ? x.act[view] : '不明') : '']),
      `${r.doneCnt}/${r.planCnt}`, t.plan ?? '', t.act ?? '', t.diff ?? '',
    ].map(cell).join(',')
  })
  const csv = '\uFEFF' + [cell(`年間推移表 ${year}年・${VIEWS[view].label}（税込）`), head.map(cell).join(','), ...lines].join('\r\n')
  return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`年間推移表_${year}_${VIEWS[view].label}.csv`)}` } })
}

export default annual
