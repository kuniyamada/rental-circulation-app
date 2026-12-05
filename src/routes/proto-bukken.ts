/**
 * 試作：物件ごとの年間計画（山崎さん 049 だけ。/proto の中なので、ほかの人は「見つかりません」）
 *   /proto/bukken?year=2026        物件一覧（1物件1行）。状態・区分・担当・物件名/業者で絞り込み。並び替え。CSV
 *   /proto/bukken/:mansionId       物件の詳細（作業ごとの1〜12月・支払額・回覧との照合・台帳にない作業）
 *   /proto/bukken.csv              一覧のCSV（今の絞り込みのまま）
 *   使う人：1.本橋さん 2.フロント 3.上司（Q③）。予算（予算書）とのくらべは今後（Q②）。今は業者契約台帳の金額を「予定」とする
 *   中身は年間推移表と同じ（proto-annual の build）を「支払い」「請求」の両方で作って合わせる（ボタンで切り替えない）
 */
import { Hono } from 'hono'
import { layout } from './layout'
import { jst } from '../lib/notify-log'
import { CONTRACT_TYPES } from './contracts'
import { build, isDiff, TYPE_BTNS, typeKey, parseTypes, PAST_SRC, beforeStart } from './proto-annual'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const bukken = new Hono<{ Bindings: Bindings }>()

const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
const yen = (n: any) => (n === null || n === undefined || n === '' || !isFinite(Number(n))) ? '—' : Math.round(Number(n)).toLocaleString()
const no3 = (n: any) => n != null && n !== '' ? String(n).padStart(3, '0') : ''
const short = (n: any) => String(n || '').replace(' 管理組合', '').replace('管理組合', '').trim()
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
const HAS_MARGIN = (t: string) => t === 'motouke' || t === 'itakunai' || t === 'shitauke'
const sumN = (xs: (number | null | undefined)[]): number | null => { let s = 0, has = false; for (const v of xs) if (v != null && isFinite(Number(v))) { s += Number(v); has = true } return has ? s : null }
const STATUS_JA: Record<string, string> = { circulating: '回覧中', on_hold: '保留中', returned: '差し戻し', completed: '完了', rejected: '否決' }

// 2つの見方の状態を合わせるときの強さ（強い方を使う）
const RANK: Record<string, number> = { empty: 0, before: 1, plan: 2, now: 3, wait: 4, pmiss: 5, late: 6, extra: 7, done: 8 }
// 物件の「月のマス」で見せる強さ（問題があるものを優先）
const STRIP_RANK: Record<string, number> = { empty: 0, before: 1, plan: 2, done: 3, extra: 3, now: 4, wait: 5, pmiss: 6, late: 7 }

type MCell = { kind: string; acts: any[]; plan: any; cost: number | null; billing: number | null; fiscal: boolean; month: number; diff: boolean }
type MRow = {
  c: any; cells: MCell[]; pastVendors: { name: string; last: string }[]
  planCnt: number; doneCnt: number; late: number; wait: number; extra: number; pmiss: number; diff: number
  planCost: number | null; planBill: number | null; planMargin: number | null; actCost: number | null; actBill: number | null; actMargin: number | null
}
type Prop = {
  key: string; mid: number | null; no: any; name: string; front: string; fiscal: number | null; rows: MRow[]
  planCnt: number; doneCnt: number; late: number; wait: number; check: number
  planCost: number | null; planBill: number | null; planMargin: number | null; actCost: number | null; actBill: number | null; actMargin: number | null
  strip: { kind: string; done: number; tips: string[] }[]; status: 'late' | 'check' | 'ok' | 'none'
}

const STATUS: Record<string, { icon: string; label: string; cls: string; tip: string }> = {
  late:  { icon: '🔴', label: '未着あり', cls: 'bg-red-50 text-red-700 border-red-200', tip: '予定の月を過ぎても、請求（実績）が来ていない作業があります' },
  check: { icon: '🟡', label: '要確認', cls: 'bg-amber-50 text-amber-800 border-amber-200', tip: '金額が予定と1割以上ちがう・予定にない月の実績・過去のデータの期間に支払いがない、のどれかがあります' },
  ok:    { icon: '🟢', label: '予定どおり', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', tip: '実績があり、問題は見つかっていません' },
  none:  { icon: '⚪', label: '実績なし', cls: 'bg-gray-50 text-gray-500 border-gray-200', tip: 'この年はまだ実績がありません（回覧の記録前・過去のデータなし）' },
}
// （物件一覧の作業の行でも detailCell を使う）
const KIND_LABEL: Record<string, string> = { done: '済', extra: '予定外の月の実績', late: '未着（予定の月を過ぎて実績なし）', wait: '請求待ち（先月分）', now: '今月', plan: '予定', before: '予定（回覧の記録前）', pmiss: '過去のデータの期間なのに支払いなし', empty: '' }

async function buildMerged(db: D1Database, year: number) {
  const [a, b] = await Promise.all([build(db, year, 'cost'), build(db, year, 'billing')])
  const A = new Map<number, any>(a.rows.map((r: any) => [r.c.id, r]))
  const B = new Map<number, any>(b.rows.map((r: any) => [r.c.id, r]))
  const ids = [...new Set([...A.keys(), ...B.keys()])]
  const rows: MRow[] = ids.map((id) => {
    const ra = A.get(id), rb = B.get(id)
    const c = (ra || rb).c
    const cells: MCell[] = MONTHS.map((m, i) => {
      const x = ra?.cells[i], y = rb?.cells[i]
      const seen = new Set<number>()
      const acts: any[] = []
      for (const t of [...(x?.acts || []), ...(y?.acts || [])]) if (!seen.has(t.id)) { seen.add(t.id); acts.push(t) }
      const plan = x?.plan || y?.plan || null
      let kind: string
      if (acts.length) kind = (x?.kind === 'done' || y?.kind === 'done') ? 'done' : 'extra'
      else { const ka = x?.kind || 'empty', kb = y?.kind || 'empty'; kind = (RANK[ka] ?? 0) >= (RANK[kb] ?? 0) ? ka : kb }
      return {
        kind, acts, plan, cost: x?.act ? x.act.cost : null, billing: y?.act ? y.act.billing : null,
        fiscal: !!(x || y)?.fiscal, month: m, diff: (x ? isDiff(x, 'cost') : false) || (y ? isDiff(y, 'billing') : false),
      }
    })
    const pv = new Map<string, string>()
    for (const v of [...(ra?.pastVendors || []), ...(rb?.pastVendors || [])]) { const l = pv.get(v.name); if (!l || v.last > l) pv.set(v.name, v.last) }
    const withActs = cells.filter((x) => x.acts.length)
    return {
      c, cells, pastVendors: [...pv.entries()].map(([name, last]) => ({ name, last })),
      planCnt: cells.filter((x) => x.plan).length, doneCnt: cells.filter((x) => x.kind === 'done').length,
      late: cells.filter((x) => x.kind === 'late').length, wait: cells.filter((x) => x.kind === 'wait').length,
      extra: cells.filter((x) => x.kind === 'extra').length, pmiss: cells.filter((x) => x.kind === 'pmiss').length, diff: cells.filter((x) => x.diff).length,
      planCost: sumN(cells.map((x) => x.plan?.cost)), planBill: sumN(cells.map((x) => x.plan?.billing)), planMargin: sumN(cells.map((x) => x.plan?.margin)),
      actCost: sumN(withActs.map((x) => x.cost)), actBill: sumN(withActs.map((x) => x.billing)),
      actMargin: HAS_MARGIN(c.contract_type) ? sumN(withActs.map((x) => x.cost != null && x.billing != null ? x.billing - x.cost : null)) : null,
    }
  })
  const num = (v: any) => { const n = Number(v); return isFinite(n) && v != null ? n : 99999 }
  rows.sort((p, q) => (num(p.c.m_no ?? p.c.mansion_number) - num(q.c.m_no ?? q.c.mansion_number)) || p.c.id - q.c.id)
  return { rows, dataStart: a.dataStart, nowYm: a.nowYm, pastMissing: a.pastMissing as any[] }
}

function makeProps(rows: MRow[], fronts: Map<number, string>): Prop[] {
  const map = new Map<string, Prop>()
  for (const r of rows) {
    const key = r.c.mansion_id != null ? String(r.c.mansion_id) : 'x' + (r.c.mansion_number ?? r.c.mansion_name_raw)
    let p = map.get(key)
    if (!p) {
      p = { key, mid: r.c.mansion_id ?? null, no: r.c.m_no ?? r.c.mansion_number, name: short(r.c.m_name || r.c.mansion_name_raw), front: r.c.mansion_id != null ? (fronts.get(Number(r.c.mansion_id)) || '') : '',
        fiscal: null, rows: [], planCnt: 0, doneCnt: 0, late: 0, wait: 0, check: 0, planCost: null, planBill: null, planMargin: null, actCost: null, actBill: null, actMargin: null, strip: [], status: 'none' }
      map.set(key, p)
    }
    if (p.fiscal == null && r.c.fiscal_month) p.fiscal = Number(r.c.fiscal_month)
    p.rows.push(r)
  }
  for (const p of map.values()) {
    const R = p.rows
    p.planCnt = R.reduce((s, r) => s + r.planCnt, 0)
    p.doneCnt = R.reduce((s, r) => s + r.doneCnt, 0)
    p.late = R.reduce((s, r) => s + r.late, 0)
    p.wait = R.reduce((s, r) => s + r.wait, 0)
    p.check = R.reduce((s, r) => s + r.diff + r.extra + r.pmiss, 0)
    p.planCost = sumN(R.map((r) => r.planCost)); p.planBill = sumN(R.map((r) => r.planBill)); p.planMargin = sumN(R.map((r) => r.planMargin))
    p.actCost = sumN(R.map((r) => r.actCost)); p.actBill = sumN(R.map((r) => r.actBill)); p.actMargin = sumN(R.map((r) => r.actMargin))
    p.strip = MONTHS.map((_, i) => {
      let kind = 'empty', done = 0
      const tips: string[] = []
      for (const r of R) {
        const x = r.cells[i]
        if ((STRIP_RANK[x.kind] ?? 0) > (STRIP_RANK[kind] ?? 0)) kind = x.kind
        if (x.kind === 'done' || x.kind === 'extra') done++
        if (x.kind !== 'empty') tips.push(`${r.c.work_name}：${KIND_LABEL[x.kind] || ''}`)
      }
      return { kind, done, tips }
    })
    p.status = p.late ? 'late' : p.check ? 'check' : p.doneCnt ? 'ok' : 'none'
  }
  return [...map.values()]
}

async function loadFronts(db: D1Database): Promise<Map<number, string>> {
  const rs = (await db.prepare(`SELECT m.id, u.name FROM mansions m LEFT JOIN users u ON u.id = m.front_user_id`).all()).results as any[]
  return new Map(rs.map((r) => [Number(r.id), String(r.name || '')]))
}

// 一覧の絞り込み（区分は行ごと、ほかは物件ごと）
function filterProps(all: MRow[], fronts: Map<number, string>, f: { types: string[]; front: string; q: string; st: string }) {
  const rows = f.types.length ? all.filter((r) => f.types.includes(typeKey(r.c.contract_type))) : all
  let props = makeProps(rows, fronts)
  if (f.front) props = props.filter((p) => (f.front === '(なし)' ? !p.front : p.front === f.front))
  if (f.q) props = props.filter((p) => {
    const hay = [no3(p.no), p.name, ...p.rows.flatMap((r) => [r.c.work_name, r.c.work_detail, r.c.vendor_name, ...r.pastVendors.map((v) => v.name)])].join(' ')
    return hay.includes(f.q)
  })
  const counts: Record<string, number> = { all: props.length, late: 0, check: 0, ok: 0, none: 0 }
  for (const p of props) counts[p.status]++
  if (f.st) props = props.filter((p) => p.status === f.st)
  return { props, counts }
}

function readFilters(c: any) {
  const nowY = parseInt((jst(new Date().toISOString(), 10) || '2026').slice(0, 4))
  return {
    year: parseInt(c.req.query('year') || '') || nowY,
    types: parseTypes(c.req.query('types') || ''),
    front: (c.req.query('front') || '').trim(),
    q: (c.req.query('q') || '').trim(),
    st: ['late', 'check', 'ok', 'none'].includes(c.req.query('st') || '') ? String(c.req.query('st')) : '',
    sort: c.req.query('sort') === 'issue' ? 'issue' : 'no',
  }
}

const typeChip = (t: string, n?: number) => {
  const ct = (CONTRACT_TYPES as any)[t] || CONTRACT_TYPES.unknown
  const label = (TYPE_BTNS.find(([k]) => k === t) || [t, ct.label])[1]
  return `<span class="inline-block text-[10px] px-1 py-px rounded border whitespace-nowrap ${ct.cls}" title="${esc(ct.label)}${n != null ? '：' + n + '件' : ''}">${esc(label)}${n != null && n > 1 ? `<b class="ml-0.5">${n}</b>` : ''}</span>`
}
// 物件一覧の月のマス
function stripCell(s: { kind: string; done: number; tips: string[] }, m: number, fiscal: number | null): string {
  const MARK: Record<string, [string, string]> = {
    done: ['✓', 'bg-emerald-100 text-emerald-800'], extra: ['✓', 'bg-amber-100 text-amber-800'], late: ['未', 'bg-red-500 text-white font-bold'],
    wait: ['待', 'bg-yellow-100 text-yellow-800'], now: ['今', 'bg-sky-100 text-sky-800'], plan: ['○', 'bg-gray-50 text-gray-400'],
    before: ['·', 'bg-gray-50 text-gray-300'], pmiss: ['無', 'bg-gray-200 text-gray-500'], empty: ['', 'bg-white'],
  }
  const [t, cls] = MARK[s.kind] || MARK.empty
  const tip = `${m}月${fiscal === m ? '（決算月）' : ''}${s.tips.length ? '\n' + s.tips.join('\n') : ''}`
  return `<span title="${esc(tip)}" class="inline-block w-[18px] h-[18px] text-[10px] leading-[18px] text-center rounded-sm border ${fiscal === m ? 'border-purple-400' : 'border-gray-100'} ${cls}">${t}</span>`
}
const money2 = (act: number | null, plan: number | null) =>
  `<div class="font-semibold tabular-nums ${act == null ? 'text-gray-300' : 'text-gray-800'}">${act == null ? '—' : yen(act)}</div><div class="text-[10px] text-gray-400 tabular-nums">予定 ${plan == null ? '—' : yen(plan)}</div>`

bukken.get('/', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const f = readFilters(c)
  const [{ rows, dataStart }, fronts] = await Promise.all([buildMerged(db, f.year), loadFronts(db)])
  const { props: list0, counts } = filterProps(rows, fronts, f)
  const props = f.sort === 'issue'
    ? [...list0].sort((a, b) => (b.late - a.late) || (b.check - a.check) || (Number(a.no) || 0) - (Number(b.no) || 0))
    : list0
  // 担当の選択肢（絞り込み前の全物件から）
  const allFronts = [...new Set(makeProps(rows, fronts).map((p) => p.front))].sort((a, b) => a.localeCompare(b, 'ja'))
  const qs = (o: Record<string, string>) => {
    const p = new URLSearchParams({ year: String(f.year), ...(f.types.length ? { types: f.types.join(',') } : {}), ...(f.front ? { front: f.front } : {}), ...(f.q ? { q: f.q } : {}), ...(f.st ? { st: f.st } : {}), ...(f.sort !== 'no' ? { sort: f.sort } : {}), ...o })
    for (const [k, v] of [...p.entries()]) if (!v) p.delete(k)
    return p.toString()
  }
  const stBtn = (k: string, label: string, n: number) => `<a href="/proto/bukken?${qs({ st: k })}" title="${esc(k ? STATUS[k].tip : '')}" class="px-2.5 py-1 rounded-full text-xs border whitespace-nowrap ${f.st === k ? 'bg-[#396999] text-white border-[#396999]' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'}">${label} <b>${n}</b></a>`
  const tot = {
    planCnt: props.reduce((s, p) => s + p.planCnt, 0), doneCnt: props.reduce((s, p) => s + p.doneCnt, 0),
    planCost: sumN(props.map((p) => p.planCost)), actCost: sumN(props.map((p) => p.actCost)),
    planBill: sumN(props.map((p) => p.planBill)), actBill: sumN(props.map((p) => p.actBill)),
  }
  const nowYm = (jst(new Date().toISOString(), 10) || '').slice(0, 7)
  const curY = parseInt(nowYm.slice(0, 4)), curM = parseInt(nowYm.slice(5, 7))

  const body = props.map((p, pi) => {
    const k = 'p' + pi
    const href = p.mid != null ? `/proto/bukken/${p.mid}?year=${f.year}` : ''
    const types = new Map<string, number>()
    for (const r of p.rows) types.set(typeKey(r.c.contract_type), (types.get(typeKey(r.c.contract_type)) || 0) + 1)
    const st = STATUS[p.status]
    const head = `<tr class="bk-head bg-[#E3EEF8] border-t-2 border-[#9DBBD9] cursor-pointer hover:bg-[#D5E5F2]" data-k="${k}" onclick="BK.toggle(this)" title="押すと、この物件の作業をたたむ／開く">
      <td class="sticky left-0 z-10 bg-[#E3EEF8] px-2 py-1 whitespace-nowrap border-r border-[#C9DCEC] border-l-4 border-l-[#396999]">
        <span class="bk-arrow inline-block w-3 text-[#396999] text-[10px]">▼</span><span class="text-[#396999] text-xs tabular-nums mr-1">${no3(p.no)}</span><span class="font-bold text-[#1F3F66]">${esc(p.name)}</span>
        ${p.fiscal ? `<span class="ml-1 text-[10px] font-semibold text-purple-700">決算${p.fiscal}月</span>` : ''}
        ${href ? `<a href="${href}" onclick="event.stopPropagation()" class="ml-2 text-[11px] text-[#396999] hover:underline" title="回覧との照合・台帳にない作業も見る">詳細 ›</a>` : ''}
      </td>
      <td class="px-2 py-1"><div class="flex gap-0.5 flex-wrap max-w-[200px]">${[...types.entries()].sort((a, b) => b[1] - a[1]).map(([t, n]) => typeChip(t, n)).join('')}</div></td>
      ${p.strip.map((sx, i) => `<td class="px-0 py-1 text-center">${stripCell(sx, i + 1, p.fiscal)}</td>`).join('')}
      <td class="px-2 py-1 text-center text-xs whitespace-nowrap tabular-nums"><b class="${p.planCnt && p.doneCnt >= p.planCnt ? 'text-emerald-700' : ''}">${p.doneCnt}</b><span class="text-gray-400">/${p.planCnt}</span></td>
      <td class="px-2 py-1 text-right text-xs whitespace-nowrap">${money2(p.actCost, p.planCost)}</td>
      <td class="px-2 py-1 text-right text-xs whitespace-nowrap">${money2(p.actBill, p.planBill)}</td>
      <td class="px-2 py-1 whitespace-nowrap"><span class="text-[11px] px-1.5 py-0.5 rounded-full border ${st.cls}" title="${esc(st.tip)}">${st.icon} ${st.label}${p.status === 'late' ? ' ' + p.late : p.status === 'check' ? ' ' + p.check : ''}</span></td>
    </tr>`
    const works = p.rows.map((r) => {
      const before = beforeStart(r.c, f.year)
      const vendor = r.pastVendors.length
        ? `<span class="text-violet-700 font-semibold">${esc(r.pastVendors.map((v) => v.name).join('・'))}</span>${before ? '' : `<span class="text-gray-400 mx-0.5">→</span>${esc(r.c.vendor_name || '業者未定')}`}`
        : esc(r.c.vendor_name || '業者未定')
      const rs = r.late ? STATUS.late : (r.diff + r.extra + r.pmiss) ? STATUS.check : r.doneCnt ? STATUS.ok : STATUS.none
      return `<tr class="bk-work border-t border-gray-100 hover:bg-gray-50/60" data-p="${k}">
      <td class="sticky left-0 z-10 bg-white pl-7 pr-2 py-0.5 whitespace-nowrap border-r border-gray-100 text-xs" title="${esc(r.c.work_name)}${r.c.work_detail ? '（' + esc(r.c.work_detail) + '）' : ''}"><a href="/contracts/${r.c.id}" class="text-gray-800 hover:underline">${esc(r.c.work_name)}</a></td>
      <td class="px-2 py-0.5 text-xs whitespace-nowrap max-w-[220px] truncate" title="${r.c.start_date ? esc(String(r.c.start_date).slice(0, 7).replace('-', '年')) + '月から：' + esc(r.c.vendor_name || '業者未定') : ''}">${typeChip(typeKey(r.c.contract_type))} <span class="text-gray-600">${vendor}</span></td>
      ${r.cells.map((x) => detailCell(x, true)).join('')}
      <td class="px-2 py-0.5 text-center text-xs whitespace-nowrap tabular-nums"><b class="${r.planCnt && r.doneCnt >= r.planCnt ? 'text-emerald-700' : ''}">${r.doneCnt}</b><span class="text-gray-400">/${r.planCnt}</span></td>
      <td class="px-2 py-0.5 text-right text-xs whitespace-nowrap">${money2(r.actCost, r.planCost)}</td>
      <td class="px-2 py-0.5 text-right text-xs whitespace-nowrap">${money2(r.actBill, r.planBill)}</td>
      <td class="px-2 py-0.5 whitespace-nowrap"><span class="text-[10px] px-1 py-px rounded-full border ${rs.cls}" title="${esc(rs.tip)}">${rs.icon} ${rs.label}</span></td>
    </tr>`
    }).join('')
    return head + works
  }).join('')

  const content = `
  <div class="max-w-[1500px] mx-auto space-y-2">
    <div class="flex items-center gap-2 flex-wrap">
      <h2 class="text-base font-bold text-gray-800 whitespace-nowrap">🏠 物件ごとの年間計画</h2>
      <span class="text-[10px] font-semibold bg-purple-100 text-purple-700 border border-purple-200 px-1.5 py-0.5 rounded-full whitespace-nowrap">試作・山崎さんだけ</span>
      <a href="/proto/annual?year=${f.year}" class="text-xs px-2.5 py-1 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50" title="台帳の行ごとに、金額で細かく見る">📅 細かく見る（年間推移表）</a>
      <div class="ml-auto flex items-center gap-1.5">
        <a href="/proto/bukken?${qs({ year: String(f.year - 1) })}" class="px-2 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">◀ ${f.year - 1}</a>
        <span class="px-2.5 py-1 bg-[#396999] text-white rounded-lg text-xs font-bold">${f.year}年</span>
        <a href="/proto/bukken?${qs({ year: String(f.year + 1) })}" class="px-2 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">${f.year + 1} ▶</a>
        <a href="/proto/bukken.csv?${qs({})}" class="ml-1 text-xs px-2.5 py-1 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50">⬇ CSV</a>
      </div>
    </div>

    <div class="flex items-center gap-1.5 flex-wrap">
      ${stBtn('', 'すべて', counts.all)}${stBtn('late', '🔴 未着あり', counts.late)}${stBtn('check', '🟡 要確認', counts.check)}${stBtn('ok', '🟢 予定どおり', counts.ok)}${stBtn('none', '⚪ 実績なし', counts.none)}
      <span class="mx-1 text-gray-300">|</span>
      <span class="text-xs text-gray-500">区分</span>
      ${TYPE_BTNS.map(([k, label]) => {
        const on = f.types.includes(k)
        const next = on ? f.types.filter((t) => t !== k) : [...f.types, k]
        const ct = (CONTRACT_TYPES as any)[k]
        return `<a href="/proto/bukken?${qs({ types: next.join(',') })}" title="押すたびに選ぶ／外す（いくつでも選べます）" class="px-2 py-1 rounded-full text-xs border whitespace-nowrap ${on ? ct.cls + ' font-bold ring-2 ring-[#396999]' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}">${on ? '✓ ' : ''}${label}</a>`
      }).join('')}
      ${f.types.length ? `<a href="/proto/bukken?${qs({ types: '' })}" class="px-1 text-xs text-gray-500 hover:underline">解除</a>` : ''}
      <form method="GET" action="/proto/bukken" class="ml-auto flex items-center gap-1.5">
        <input type="hidden" name="year" value="${f.year}">
        ${f.types.length ? `<input type="hidden" name="types" value="${esc(f.types.join(','))}">` : ''}
        ${f.st ? `<input type="hidden" name="st" value="${esc(f.st)}">` : ''}
        <select name="front" onchange="this.form.submit()" class="px-2 py-1 border border-gray-300 rounded-lg text-xs" title="担当フロント">
          <option value="">担当：すべて</option>
          ${allFronts.map((n) => `<option value="${esc(n || '(なし)')}" ${f.front === (n || '(なし)') ? 'selected' : ''}>${esc(n || '（担当なし）')}</option>`).join('')}
        </select>
        <select name="sort" onchange="this.form.submit()" class="px-2 py-1 border border-gray-300 rounded-lg text-xs">
          <option value="no" ${f.sort === 'no' ? 'selected' : ''}>物件番号の順</option>
          <option value="issue" ${f.sort === 'issue' ? 'selected' : ''}>気になる物件を上に</option>
        </select>
        <input type="text" name="q" value="${esc(f.q)}" placeholder="物件・業者・作業" class="w-36 px-2.5 py-1 border border-gray-300 rounded-lg text-xs">
        <button class="px-2.5 py-1 bg-[#396999] text-white rounded-lg text-xs">検索</button>
      </form>
    </div>

    <div class="flex items-center gap-x-3 gap-y-1 flex-wrap text-[11px] text-gray-500 bg-white border border-gray-100 rounded-lg px-3 py-1.5">
      <button type="button" onclick="BK.all(true)" class="px-2 py-0.5 border border-gray-300 rounded bg-white text-gray-700 hover:bg-gray-50">▼ すべて開く</button>
      <button type="button" onclick="BK.all(false)" class="px-2 py-0.5 border border-gray-300 rounded bg-white text-gray-700 hover:bg-gray-50">▶ すべてたたむ</button>
      <span class="text-gray-400">（青い物件の行を押すと、その物件だけたためます）</span>
      <span class="font-semibold text-gray-600 ml-2">月のマス：</span>
      <span><span class="inline-block w-4 text-center rounded-sm bg-emerald-100 text-emerald-800">✓</span> 済</span>
      <span><span class="inline-block w-4 text-center rounded-sm bg-red-500 text-white font-bold">未</span> 予定の月を過ぎて未着</span>
      <span><span class="inline-block w-4 text-center rounded-sm bg-yellow-100 text-yellow-800">待</span> 先月分（請求待ち）</span>
      <span><span class="inline-block w-4 text-center rounded-sm bg-gray-50 text-gray-400">○</span> 予定</span>
      <span><span class="inline-block w-4 text-center rounded-sm bg-gray-50 text-gray-300">·</span> 予定（回覧の記録前）</span>
      <span><span class="inline-block w-4 text-center rounded-sm bg-gray-200 text-gray-500">無</span> 過去のデータの期間に支払いなし</span>
      <span><span class="inline-block w-4 h-3 align-middle rounded-sm border border-purple-400"></span> 決算月</span>
      <span class="ml-auto">金額は税込。<b>業者への支払額</b>＝業者が受け取る額、<b>組合の支払額</b>＝管理組合が払う額（元請・委託内は当社へ、組直は業者へ）。予定＝業者契約台帳の金額。回覧の記録は ${esc(dataStart.replace('-', '年'))}月から</span>
    </div>

    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-auto" style="max-height: calc(100vh - 210px)">
      <table class="w-full text-sm border-collapse">
        <thead class="bg-gray-50 text-[11px] text-gray-500 sticky top-0 z-20">
          <tr>
            <th class="sticky left-0 z-30 bg-gray-50 px-2 py-1.5 text-left whitespace-nowrap">物件 ／ 作業</th>
            <th class="px-2 py-1.5 text-left whitespace-nowrap">区分 ／ 業者</th>
            ${MONTHS.map((m) => `<th class="px-0 py-1.5 text-center w-8 ${f.year === curY && m === curM ? 'text-sky-700 font-bold bg-sky-50' : ''}">${m}月</th>`).join('')}
            <th class="px-2 py-1.5 text-center whitespace-nowrap" title="実績のあった回数／予定の回数">済/予定</th>
            <th class="px-2 py-1.5 text-right whitespace-nowrap" title="業者が受け取る額（税込）。上：実績、下：予定">業者への支払額</th>
            <th class="px-2 py-1.5 text-right whitespace-nowrap" title="管理組合が払う額（税込）。上：実績、下：予定">組合の支払額</th>
            <th class="px-2 py-1.5 text-left">状態</th>
          </tr>
        </thead>
        <tbody>${body || '<tr><td colspan="18" class="px-3 py-8 text-center text-gray-400">該当する物件がありません</td></tr>'}</tbody>
        <tfoot class="bg-gray-50 text-xs sticky bottom-0 z-20 border-t-2 border-gray-300">
          <tr>
            <td class="sticky left-0 z-30 bg-gray-50 px-2 py-1 font-bold text-gray-700 whitespace-nowrap">合計 <span class="font-normal text-gray-500">${props.length}物件</span></td>
            <td colspan="13"></td>
            <td class="px-2 py-1 text-center tabular-nums whitespace-nowrap"><b>${tot.doneCnt}</b><span class="text-gray-400">/${tot.planCnt}</span></td>
            <td class="px-2 py-1 text-right whitespace-nowrap">${money2(tot.actCost, tot.planCost)}</td>
            <td class="px-2 py-1 text-right whitespace-nowrap">${money2(tot.actBill, tot.planBill)}</td>
            <td></td>
          </tr>
        </tfoot>
      </table>
    </section>
    <script>
      window.BK = {
        set: function (head, open) {
          var k = head.getAttribute('data-k')
          var rows = document.querySelectorAll('tr.bk-work')
          for (var i = 0; i < rows.length; i++) if (rows[i].getAttribute('data-p') === k) rows[i].style.display = open ? '' : 'none'
          var a = head.querySelector('.bk-arrow')
          if (a) a.textContent = open ? '▼' : '▶'
          head.setAttribute('data-open', open ? '1' : '0')
        },
        toggle: function (head) { this.set(head, head.getAttribute('data-open') === '0') },
        all: function (open) {
          var hs = document.querySelectorAll('tr.bk-head')
          for (var i = 0; i < hs.length; i++) this.set(hs[i], open)
        }
      }
    </script>
  </div>`
  return c.html(layout('物件ごとの年間計画（試作）', content, user, { compact: true }))
})

// 物件の詳細
function detailCell(x: MCell, small = false): string {
  const allPast = x.acts.length > 0 && x.acts.every((a) => a.past)
  const src = allPast ? (PAST_SRC[x.acts[0].pastSrc || 'kanjo'] || PAST_SRC.kanjo) : null
  const MARK: Record<string, [string, string]> = {
    done: ['✓', allPast ? `${src!.bg} ${src!.text}` : 'bg-emerald-100 text-emerald-800'], extra: ['外', 'bg-amber-100 text-amber-800'],
    late: ['未', 'bg-red-500 text-white font-bold'], wait: ['待', 'bg-yellow-100 text-yellow-800'], now: ['今', 'bg-sky-100 text-sky-800'],
    plan: ['○', 'text-gray-400'], before: ['·', 'text-gray-300'], pmiss: ['無', 'bg-gray-200 text-gray-500'], empty: ['', ''],
  }
  const [t, cls] = MARK[x.kind] || MARK.empty
  const y = (n: any) => n != null ? yen(n) + '円' : '—'
  const lines: string[] = [`${x.month}月${x.fiscal ? '（決算月）' : ''}${x.kind !== 'empty' ? '：' + (KIND_LABEL[x.kind] || '') : ''}`]
  for (const a of x.acts) {
    if (a.past) lines.push(a.pastSrc === 'front' ? `FRONT INFO ${a.voucher_date}：${a.summary} ${y(a.billing)}（組合が業者に払った額）` : `勘定奉行 ${a.voucher_date}：${a.summary} ${y(a.cost)}（当社が業者に払った額）`)
    else lines.push(`${a.application_number}：業者 ${y(a.cost)}／組合 ${y(a.billing)}`)
  }
  if (x.plan) lines.push(`予定：業者 ${y(x.plan.cost)}／組合 ${y(x.plan.billing)}`)
  if (x.diff) lines.push('※予定と1割以上の差')
  const first = x.acts.find((a) => !a.past) || x.acts[0]
  const href = first ? (first.past ? `/proto/past/alias?a=${encodeURIComponent(first.alias || '')}` : `/applications/${first.application_id}`) : ''
  const inner = href ? `<a href="${href}" class="block hover:underline">${t}</a>` : t
  return `<td class="px-0.5 py-0.5 text-center border-l border-gray-100" title="${esc(lines.join('\n'))}"><div class="mx-auto ${small ? 'w-6 h-5 leading-5 text-[11px]' : 'w-7 h-6 leading-6 text-xs'} rounded ${cls} ${x.fiscal ? 'ring-1 ring-purple-400' : ''} ${x.diff ? 'outline outline-1 outline-red-400' : ''}">${inner}</div></td>`
}

bukken.get('/:id', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const id = parseInt(c.req.param('id')) || 0
  const f = readFilters(c)
  const year = f.year
  const m = await db.prepare(`SELECT m.id, m.mansion_number, m.name, u.name AS front FROM mansions m LEFT JOIN users u ON u.id = m.front_user_id WHERE m.id = ?`).bind(id).first() as any
  if (!m) return c.notFound()
  const { rows: all, pastMissing } = await buildMerged(db, year)
  const rows = all.filter((r) => Number(r.c.mansion_id) === id)
  const p = makeProps(rows, new Map([[id, String(m.front || '')]]))[0]
  const fiscal = rows.find((r) => r.c.fiscal_month)?.c.fiscal_month
  // この物件の請求回覧（その年に回覧したもの。テスト・取り下げ・再申請前・元請Bは除く）
  const from = `${year - 1}-12-31 15:00:00`, to = `${year}-12-31 15:00:00`
  const apps = ((await db.prepare(`
    SELECT a.id, a.application_number, a.status, a.created_at, a.account_item, a.vendor_name, a.invoice_amount,
      (SELECT GROUP_CONCAT(COALESCE(vc.work_name, '') || '|' || COALESCE(cl.work_month, '') || '|' || cl.status, ';')
         FROM contract_links cl LEFT JOIN vendor_contracts vc ON vc.id = cl.contract_id WHERE cl.application_id = a.id) AS links
    FROM applications a
    WHERE a.mansion_id = ? AND COALESCE(a.is_test, 0) = 0 AND a.status <> 'withdrawn' AND a.created_at >= ? AND a.created_at < ?
      AND NOT EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = a.id AND s.payment_target = a.payment_target AND COALESCE(s.td_type, '') = COALESCE(a.td_type, ''))
      AND NOT (a.payment_target = 'kumiai' AND EXISTS (SELECT 1 FROM applications o WHERE o.id = a.original_application_id AND o.td_type = 'motouke'))
    ORDER BY a.id DESC
  `).bind(id, from, to).all()).results || []) as any[]
  const pm = pastMissing.filter((x) => String(x.mansion_number) === String(m.mansion_number))
  const nowYm = (jst(new Date().toISOString(), 10) || '').slice(0, 7)
  const curY = parseInt(nowYm.slice(0, 4)), curM = parseInt(nowYm.slice(5, 7))
  const name = short(m.name)
  const st = p ? STATUS[p.status] : STATUS.none
  const card = (label: string, main: string, sub: string, tip = '') => `<div class="bg-white rounded-xl border border-gray-100 shadow-sm px-4 py-2.5" title="${esc(tip)}"><div class="text-xs text-gray-500">${label}</div><div class="text-lg font-bold text-gray-800 tabular-nums">${main}</div><div class="text-[11px] text-gray-400 tabular-nums">${sub}</div></div>`

  const workRows = rows.map((r) => {
    const t = typeKey(r.c.contract_type)
    const before = beforeStart(r.c, year)
    const vendor = r.pastVendors.length
      ? `<span class="text-violet-700 font-semibold">${esc(r.pastVendors.map((v) => v.name).join('・'))}</span>${before ? '' : `<span class="text-gray-400 mx-0.5">→</span>${esc(r.c.vendor_name || '業者未定')}`}`
      : esc(r.c.vendor_name || '業者未定')
    const rs = r.late ? STATUS.late : (r.diff + r.extra + r.pmiss) ? STATUS.check : r.doneCnt ? STATUS.ok : STATUS.none
    return `<tr class="border-t border-gray-100 hover:bg-gray-50/60">
      <td class="sticky left-0 z-10 bg-white px-2 py-1 border-r border-gray-100 whitespace-nowrap" title="${esc(r.c.work_name)}${r.c.work_detail ? '（' + esc(r.c.work_detail) + '）' : ''}"><a href="/contracts/${r.c.id}" class="font-semibold text-gray-800 hover:underline">${esc(r.c.work_name)}</a></td>
      <td class="px-2 py-1">${typeChip(t)}</td>
      <td class="px-2 py-1 text-xs text-gray-600 whitespace-nowrap max-w-[220px] truncate" title="${r.c.start_date ? esc(String(r.c.start_date).slice(0, 7).replace('-', '年')) + '月から：' + esc(r.c.vendor_name || '業者未定') : ''}">${vendor}</td>
      ${r.cells.map((x) => detailCell(x)).join('')}
      <td class="px-2 py-1 text-center text-xs whitespace-nowrap tabular-nums border-l border-gray-200"><b class="${r.planCnt && r.doneCnt >= r.planCnt ? 'text-emerald-700' : ''}">${r.doneCnt}</b><span class="text-gray-400">/${r.planCnt}</span></td>
      <td class="px-2 py-1 text-right text-xs whitespace-nowrap">${money2(r.actCost, r.planCost)}</td>
      <td class="px-2 py-1 text-right text-xs whitespace-nowrap">${money2(r.actBill, r.planBill)}</td>
      <td class="px-2 py-1 text-right text-xs whitespace-nowrap">${HAS_MARGIN(r.c.contract_type) ? money2(r.actMargin, r.planMargin) : '<span class="text-[10px] text-gray-300" title="組合直接・区分不明は当社のもうけなし">—</span>'}</td>
      <td class="px-2 py-1 whitespace-nowrap"><span class="text-[11px] px-1.5 py-0.5 rounded-full border ${rs.cls}" title="${esc(rs.tip)}">${rs.icon} ${rs.label}</span></td>
    </tr>`
  }).join('')

  const linkCell = (a: any) => {
    if (!a.links) return `<a href="/proto/links/${a.id}" class="px-2 py-0.5 rounded border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 whitespace-nowrap">未処理 → つなぐ</a>`
    return String(a.links).split(';').map((s: string) => {
      const [w, ym, stt] = s.split('|')
      if (stt === 'linked') return `<span class="text-emerald-700 whitespace-nowrap">✓ ${esc(w)} ${esc(ym.replace('-', '年'))}月</span>`
      if (stt === 'missing') return '<span class="text-red-600 whitespace-nowrap">台帳にない</span>'
      return '<span class="text-gray-400 whitespace-nowrap">対象外</span>'
    }).join('<br>') + ` <a href="/proto/links/${a.id}" class="ml-1 text-[11px] text-gray-400 hover:underline">直す</a>`
  }

  const content = `
  <div class="max-w-[1500px] mx-auto space-y-2">
    <div class="flex items-center gap-2 flex-wrap">
      <a href="/proto/bukken?year=${year}" class="text-xs text-[#396999] hover:underline">‹ 物件ごとの年間計画</a>
      <h2 class="text-base font-bold text-gray-800"><span class="text-gray-400 mr-1 tabular-nums">${no3(m.mansion_number)}</span>${esc(name)}</h2>
      ${fiscal ? `<span class="text-xs font-semibold text-purple-700">決算 ${fiscal}月</span>` : ''}
      <span class="text-xs text-gray-600">担当：${esc(m.front || '—')}</span>
      <span class="text-[11px] px-1.5 py-0.5 rounded-full border ${st.cls}" title="${esc(st.tip)}">${st.icon} ${st.label}</span>
      <div class="ml-auto flex items-center gap-1.5">
        <a href="/proto/annual?year=${year}&q=${encodeURIComponent(name)}" class="text-xs px-2.5 py-1 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50">📅 年間推移表で見る</a>
        <a href="/contracts?q=${encodeURIComponent(name)}" class="text-xs px-2.5 py-1 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50">📒 業者契約台帳</a>
        <a href="/proto/bukken/${id}?year=${year - 1}" class="px-2 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">◀ ${year - 1}</a>
        <span class="px-2.5 py-1 bg-[#396999] text-white rounded-lg text-xs font-bold">${year}年</span>
        <a href="/proto/bukken/${id}?year=${year + 1}" class="px-2 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">${year + 1} ▶</a>
      </div>
    </div>

    <div class="grid grid-cols-2 md:grid-cols-4 gap-2">
      ${card('予定の回数', p ? `${p.doneCnt} / ${p.planCnt} 回` : '—', p ? `未着 ${p.late}・請求待ち ${p.wait}・要確認 ${p.check}` : '業者契約台帳に行がありません', '実績のあった回数／予定の回数')}
      ${card('業者への支払額（実績）', p && p.actCost != null ? yen(p.actCost) + '円' : '—', p ? `予定 ${p.planCost != null ? yen(p.planCost) + '円' : '—'}` : '', '業者が受け取る額（税込）')}
      ${card('組合の支払額（実績）', p && p.actBill != null ? yen(p.actBill) + '円' : '—', p ? `予定 ${p.planBill != null ? yen(p.planBill) + '円' : '—'}` : '', '管理組合が払う額（税込）')}
      ${card('当社のもうけ（実績）', p && p.actMargin != null ? yen(p.actMargin) + '円' : '—', p ? `予定 ${p.planMargin != null ? yen(p.planMargin) + '円' : '—'}` : '', '組合の支払額 − 業者への支払額（元請・委託内・外注のみ）')}
    </div>

    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-auto">
      <h3 class="px-3 py-1.5 text-sm font-bold text-gray-700 border-b border-gray-100">作業ごとの年間計画 <span class="ml-2 text-[11px] font-normal text-gray-400">✓ を押すとその請求回覧（過去の実績は取り込んだデータ）が開きます。マスにマウスを乗せると金額が出ます</span></h3>
      <table class="w-full text-sm border-collapse">
        <thead class="bg-gray-50 text-[11px] text-gray-500">
          <tr>
            <th class="sticky left-0 z-20 bg-gray-50 px-2 py-1.5 text-left">作業</th><th class="px-2 py-1.5 text-left">区分</th><th class="px-2 py-1.5 text-left">業者</th>
            ${MONTHS.map((mm) => `<th class="px-0.5 py-1.5 text-center w-9 border-l border-gray-100 ${year === curY && mm === curM ? 'bg-sky-100 text-sky-800' : ''} ${fiscal === mm ? 'text-purple-700' : ''}">${mm}月</th>`).join('')}
            <th class="px-2 py-1.5 text-center border-l border-gray-200">済/予定</th>
            <th class="px-2 py-1.5 text-right whitespace-nowrap" title="業者が受け取る額（税込）">業者への支払額</th>
            <th class="px-2 py-1.5 text-right whitespace-nowrap" title="管理組合が払う額（税込）">組合の支払額</th>
            <th class="px-2 py-1.5 text-right whitespace-nowrap" title="組合の支払額 − 業者への支払額">当社のもうけ</th>
            <th class="px-2 py-1.5 text-left">状態</th>
          </tr>
        </thead>
        <tbody>${workRows || '<tr><td colspan="20" class="px-3 py-6 text-center text-gray-400">この年に表示する作業がありません（業者契約台帳に行が無いか、まだ業者が始まっていません）</td></tr>'}</tbody>
      </table>
      <div class="px-3 py-1.5 flex items-center gap-x-3 gap-y-1 flex-wrap text-[11px] text-gray-500 border-t border-gray-100">
        <span><span class="inline-block w-5 text-center rounded bg-emerald-100 text-emerald-800">✓</span> 済（請求回覧）</span>
        <span><span class="inline-block w-5 text-center rounded bg-violet-50 text-violet-800">✓</span> 済（勘定奉行）</span>
        <span><span class="inline-block w-5 text-center rounded bg-teal-50 text-teal-800">✓</span> 済（FRONT INFO）</span>
        <span><span class="inline-block w-5 text-center rounded bg-amber-100 text-amber-800">外</span> 予定にない月の実績</span>
        <span><span class="inline-block w-5 text-center rounded bg-red-500 text-white font-bold">未</span> 未着</span>
        <span><span class="inline-block w-5 text-center rounded bg-yellow-100 text-yellow-800">待</span> 請求待ち</span>
        <span><span class="inline-block w-5 text-center rounded text-gray-400">○</span> 予定</span>
        <span><span class="inline-block w-5 text-center rounded text-gray-300">·</span> 予定（記録前）</span>
        <span><span class="inline-block w-5 text-center rounded bg-gray-200 text-gray-500">無</span> 支払いなし</span>
        <span><span class="inline-block w-5 h-3 align-middle rounded outline outline-1 outline-red-400"></span> 金額が予定と1割以上ちがう</span>
      </div>
    </section>

    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
      <h3 class="px-3 py-1.5 text-sm font-bold text-gray-700 border-b border-gray-100">🧾 この物件の請求回覧（${year}年） <span class="ml-2 text-[11px] font-normal text-gray-400">業者契約台帳の作業とつながっているかを照らし合わせます</span></h3>
      <table class="w-full text-xs">
        <thead class="bg-gray-50 text-gray-500"><tr><th class="px-3 py-1.5 text-left">回覧</th><th class="px-3 py-1.5 text-left">回覧日</th><th class="px-3 py-1.5 text-left">科目</th><th class="px-3 py-1.5 text-left">業者</th><th class="px-3 py-1.5 text-right">請求金額</th><th class="px-3 py-1.5 text-left">状態</th><th class="px-3 py-1.5 text-left">台帳とのつながり</th></tr></thead>
        <tbody class="divide-y divide-gray-50">
          ${apps.map((a) => `<tr>
            <td class="px-3 py-1.5 whitespace-nowrap"><a href="/applications/${a.id}" class="text-[#396999] hover:underline">${esc(a.application_number)}</a></td>
            <td class="px-3 py-1.5 whitespace-nowrap text-gray-500">${esc(jst(a.created_at, 10))}</td>
            <td class="px-3 py-1.5">${esc(a.account_item || '')}</td>
            <td class="px-3 py-1.5">${esc(a.vendor_name || '')}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${yen(a.invoice_amount)}</td>
            <td class="px-3 py-1.5 whitespace-nowrap">${esc(STATUS_JA[a.status] || a.status)}</td>
            <td class="px-3 py-1.5">${linkCell(a)}</td>
          </tr>`).join('') || '<tr><td colspan="7" class="px-3 py-4 text-center text-gray-400">この年の請求回覧はありません</td></tr>'}
        </tbody>
      </table>
    </section>

    ${pm.length ? `<section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
      <h3 class="px-3 py-1.5 text-sm font-bold text-gray-700 border-b border-gray-100">📒 過去の支払いで台帳にない作業（${year}年） <span class="ml-2 text-[11px] font-normal text-gray-400">毎年あるものは、台帳に足す候補です</span></h3>
      <table class="w-full text-xs">
        <thead class="bg-gray-50 text-gray-500"><tr><th class="px-3 py-1.5 text-left">出どころ</th><th class="px-3 py-1.5 text-left">作業（支払内容）</th><th class="px-3 py-1.5 text-left">科目</th><th class="px-3 py-1.5 text-left">業者</th><th class="px-3 py-1.5 text-right">件数</th><th class="px-3 py-1.5 text-right">金額</th><th class="px-3 py-1.5 text-left">月</th><th></th></tr></thead>
        <tbody class="divide-y divide-gray-50">
          ${pm.map((x) => `<tr>
            <td class="px-3 py-1.5"><span class="text-[10px] px-1 rounded border ${x.source === 'front' ? 'bg-teal-50 text-teal-700 border-teal-200' : 'bg-violet-50 text-violet-700 border-violet-200'}">${esc((PAST_SRC[x.source || 'kanjo'] || PAST_SRC.kanjo).label)}</span></td>
            <td class="px-3 py-1.5">${esc(x.work || '')}</td><td class="px-3 py-1.5 text-gray-500">${esc(x.kamoku || '')}</td><td class="px-3 py-1.5">${esc(x.vendor || '')}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${x.n}</td><td class="px-3 py-1.5 text-right tabular-nums">${x.amin === x.amax ? yen(x.amin) : yen(x.amin) + '〜' + yen(x.amax)}</td>
            <td class="px-3 py-1.5 text-gray-500">${esc(x.months || '')}月</td>
            <td class="px-3 py-1.5 text-right whitespace-nowrap"><a href="/proto/past/alias?a=${encodeURIComponent(x.alias || '')}" class="px-2 py-0.5 border border-gray-300 rounded text-gray-600 hover:bg-gray-50">台帳の行を選ぶ</a></td>
          </tr>`).join('')}
        </tbody>
      </table>
    </section>` : ''}
  </div>`
  return c.html(layout('物件ごとの年間計画（試作）', content, user, { compact: true }))
})

export async function bukkenCsv(c: any): Promise<Response> {
  const f = readFilters(c)
  const [{ rows }, fronts] = await Promise.all([buildMerged(c.env.DB, f.year), loadFronts(c.env.DB)])
  const { props } = filterProps(rows, fronts, f)
  const cell = (v: any) => `"${String(v ?? '').split('"').join('""')}"`
  const head = ['物件番号', '物件', '担当', '決算月', '区分', '予定の回数', '済の回数', '未着', '請求待ち', '要確認', '状態',
    '業者への支払額 予定(税込)', '業者への支払額 実績(税込)', '組合の支払額 予定(税込)', '組合の支払額 実績(税込)', '当社のもうけ 予定(税込)', '当社のもうけ 実績(税込)',
    ...MONTHS.map((m) => `${m}月`)]
  const MK: Record<string, string> = { done: '済', extra: '済(予定外)', late: '未', wait: '待', now: '今', plan: '予定', before: '記録前', pmiss: '無', empty: '' }
  const lines = props.map((p) => {
    const types = new Map<string, number>()
    for (const r of p.rows) types.set(typeKey(r.c.contract_type), (types.get(typeKey(r.c.contract_type)) || 0) + 1)
    return [no3(p.no), p.name, p.front, p.fiscal ?? '',
      [...types.entries()].map(([t, n]) => `${((CONTRACT_TYPES as any)[t] || CONTRACT_TYPES.unknown).label}${n}`).join('・'),
      p.planCnt, p.doneCnt, p.late, p.wait, p.check, STATUS[p.status].label,
      p.planCost ?? '', p.actCost ?? '', p.planBill ?? '', p.actBill ?? '', p.planMargin ?? '', p.actMargin ?? '',
      ...p.strip.map((s) => MK[s.kind] || ''),
    ].map(cell).join(',')
  })
  const csv = '\uFEFF' + [cell(`物件ごとの年間計画 ${f.year}年（税込）`), head.map(cell).join(','), ...lines].join('\r\n')
  return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`物件ごとの年間計画_${f.year}.csv`)}` } })
}

export default bukken
