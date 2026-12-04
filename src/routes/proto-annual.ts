/**
 * 試作：年間推移表（予定 → 実績）（山崎さん 049 だけ。/proto の中なので、ほかの人は「見つかりません」）
 *   /proto/annual?year=2026   全物件を同じ 1月〜12月 の列に並べる（Q: A案）。物件ごとの決算月に「決」の印
 *   /proto/annual.csv         CSV
 *   予定 … 業者契約台帳（vendor_contracts.months）
 *   実績 … 回覧と台帳のつなぎ（contract_links, status='linked'）の実施月と金額
 *   回覧の記録が始まった月より前は実績が無いので「記録前」（未着の扱いにしない）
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
}
type Act = { id: number; application_id: number; contract_id: number; work_month: string; amount: number | null; note: string | null
  application_number: string; invoice_amount: number | null; vendor_name: string | null }

type CellKind = 'done' | 'extra' | 'plan' | 'now' | 'wait' | 'late' | 'before' | 'empty'
type Cell = { kind: CellKind; amount: number | null; diff: boolean; acts: Act[]; expected: number | null; fiscal: boolean; title: string }

function monthsOf(c: Contract): number[] {
  return String(c.months || '').split(',').map((m) => parseInt(m)).filter((m) => m >= 1 && m <= 12)
}
function typeBadge(t: string): string {
  const ct = (CONTRACT_TYPES as any)[t] || CONTRACT_TYPES.unknown
  return `<span class="inline-block text-[10px] px-1 py-px rounded border ${ct.cls}">${esc(ct.label)}</span>`
}
// 実績1件の金額と、くらべる予定額（業者からの請求→業者の金額×1.1／当社からの請求→組合請求額×1.1）
function actAmount(a: Act): number | null { return a.amount != null ? Number(a.amount) : a.invoice_amount != null ? Number(a.invoice_amount) : null }
function actExpected(a: Act, c: Contract): number | null {
  const base = isTdVendor(a.vendor_name) ? c.billing_ex : c.cost_ex
  return base != null && base > 0 ? Math.round(base * 1.1) : null
}

async function build(db: D1Database, year: number) {
  const contracts = (await db.prepare(`
    SELECT vc.*, m.mansion_number AS m_no, m.name AS m_name
    FROM vendor_contracts vc LEFT JOIN mansions m ON m.id = vc.mansion_id
    WHERE vc.is_active = 1
    ORDER BY COALESCE(m.mansion_number, vc.mansion_number), vc.id
  `).all()).results as any as Contract[]
  const acts = (await db.prepare(`
    SELECT cl.id, cl.application_id, cl.contract_id, cl.work_month, cl.amount, cl.note, a.application_number, a.invoice_amount, a.vendor_name
    FROM contract_links cl JOIN applications a ON a.id = cl.application_id
    WHERE cl.status = 'linked' AND cl.contract_id IS NOT NULL AND cl.work_month LIKE ?
      AND COALESCE(a.is_test, 0) = 0 AND a.status <> 'withdrawn'
    ORDER BY cl.work_month, cl.id
  `).bind(`${year}-%`).all()).results as any as Act[]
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
    const cells: Cell[] = MONTHS.map((m) => {
      const ym = `${year}-${pad2(m)}`
      const planned = ms.includes(m)
      const as = byKey.get(c.id + '|' + ym) || []
      const fiscal = c.fiscal_month === m
      if (as.length) {
        const amount = as.reduce((s, a) => s + (actAmount(a) || 0), 0)
        const exps = as.map((a) => actExpected(a, c))
        const expected = exps.every((e) => e != null) ? exps.reduce((s, e) => s + (e || 0), 0) : null
        const diff = expected != null && expected > 0 && Math.abs(amount - expected) / expected > 0.1
        const title = `${planned ? '予定どおり実績あり' : '予定外の月に実績'}：${as.map((a) => a.application_number + ' ' + yen(actAmount(a)) + '円').join('、')}${expected != null ? `（台帳の金額×1.1＝${yen(expected)}円${diff ? '・1割以上の差' : ''}）` : ''}`
        return { kind: planned ? 'done' : 'extra', amount, diff, acts: as, expected, fiscal, title }
      }
      if (!planned) return { kind: 'empty', amount: null, diff: false, acts: [], expected: null, fiscal, title: '' }
      const exp = c.cost_ex ? Math.round(c.cost_ex * 1.1) : null
      const planTitle = `予定：${c.work_name}${exp ? ` 業者 ${yen(exp)}円` : ''}${c.billing_ex ? `／組合請求 ${yen(Math.round(c.billing_ex * 1.1))}円` : ''}（税込）`
      let kind: CellKind
      if (ym < dataStart) kind = 'before'
      else if (ym > nowYm) kind = 'plan'
      else if (ym === nowYm) kind = 'now'
      else if (ym === prevYm) kind = 'wait'
      else kind = 'late'
      const label: Record<string, string> = { before: '（回覧の記録前）', plan: '', now: '（今月）', wait: '（請求待ち：先月分）', late: '（実績がまだありません）' }
      return { kind, amount: null, diff: false, acts: [], expected: exp, fiscal, title: planTitle + label[kind] }
    })
    const planCnt = ms.length
    const doneCnt = cells.filter((x) => x.kind === 'done').length
    const actTotal = cells.reduce((s, x) => s + (x.amount || 0), 0)
    const late = cells.some((x) => x.kind === 'late')
    const extra = cells.some((x) => x.kind === 'extra')
    const diff = cells.some((x) => x.diff)
    return { c, cells, planCnt, doneCnt, actTotal, late, extra, diff }
  })
  return { rows, missing, dataStart, nowYm }
}

function cellHtml(x: Cell): string {
  const fiscal = x.fiscal ? '<span class="absolute top-0 right-0.5 text-[9px] font-bold text-purple-600" title="決算月">決</span>' : ''
  const wrap = (cls: string, inner: string) => `<td class="relative px-1 py-0.5 text-center text-[11px] leading-tight whitespace-nowrap border-l border-gray-100 ${cls} ${x.fiscal ? 'ring-1 ring-inset ring-purple-300' : ''}" title="${esc(x.title)}">${fiscal}${inner}</td>`
  if (x.kind === 'done' || x.kind === 'extra') {
    const link = x.acts.length === 1 ? `/applications/${x.acts[0].application_id}` : `/proto/links/${x.acts[0].application_id}`
    return wrap(x.kind === 'done' ? 'bg-emerald-50' : 'bg-amber-50',
      `<a href="${link}" class="tabular-nums font-semibold ${x.kind === 'done' ? 'text-emerald-800' : 'text-amber-800'} hover:underline">${yen(x.amount)}</a>${x.acts.length > 1 ? `<div class="text-[9px] text-gray-500">${x.acts.length}件</div>` : ''}${x.diff ? '<div class="text-[9px] text-red-600 font-bold">金額差</div>' : ''}${x.kind === 'extra' ? '<div class="text-[9px] text-amber-700">予定外</div>' : ''}`)
  }
  if (x.kind === 'plan') return wrap('', '<span class="text-sky-500">○</span>')
  if (x.kind === 'now') return wrap('bg-sky-50', '<span class="text-sky-700 font-semibold">○今月</span>')
  if (x.kind === 'wait') return wrap('bg-yellow-50', '<span class="text-yellow-700 font-semibold">待ち</span>')
  if (x.kind === 'late') return wrap('bg-red-50', '<span class="text-red-600 font-bold">未</span>')
  if (x.kind === 'before') return wrap('', '<span class="text-gray-300">○</span>')
  return wrap('', '')
}

annual.get('/', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const nowY = parseInt((jst(new Date().toISOString(), 10) || '2026').slice(0, 4))
  const year = parseInt(c.req.query('year') || '') || nowY
  const q = (c.req.query('q') || '').trim()
  const type = c.req.query('type') || ''
  const flag = c.req.query('flag') || ''
  const { rows, missing, dataStart, nowYm } = await build(db, year)
  const shown = rows.filter((r) => {
    if (type && r.c.contract_type !== type) return false
    if (flag === 'issue' && !(r.late || r.extra || r.diff)) return false
    if (flag === 'late' && !r.late) return false
    if (flag === 'done' && !r.doneCnt) return false
    if (q) {
      const hay = [r.c.m_name, r.c.mansion_name_raw, r.c.work_name, r.c.work_detail, r.c.vendor_name, no3(r.c.m_no ?? r.c.mansion_number)].join(' ')
      if (!hay.includes(q)) return false
    }
    return true
  })
  // 合計（表示中の行）
  const all = shown.flatMap((r) => r.cells)
  const nPlan = all.filter((x) => ['done', 'plan', 'now', 'wait', 'late', 'before'].includes(x.kind)).length
  const nDone = all.filter((x) => x.kind === 'done').length
  const nLate = all.filter((x) => x.kind === 'late').length
  const nWait = all.filter((x) => x.kind === 'wait').length
  const nExtra = all.filter((x) => x.kind === 'extra').length
  const nDiff = all.filter((x) => x.diff).length
  const monthSum = MONTHS.map((_, i) => shown.reduce((s, r) => s + (r.cells[i].amount || 0), 0))
  const monthPlan = MONTHS.map((_, i) => shown.filter((r) => ['done', 'plan', 'now', 'wait', 'late', 'before'].includes(r.cells[i].kind)).length)
  const monthDone = MONTHS.map((_, i) => shown.filter((r) => r.cells[i].kind === 'done' || r.cells[i].kind === 'extra').length)

  const qs = (o: Record<string, string>) => {
    const p = new URLSearchParams({ year: String(year), ...(q ? { q } : {}), ...(type ? { type } : {}), ...(flag ? { flag } : {}), ...o })
    for (const [k, v] of [...p.entries()]) if (!v) p.delete(k)
    return p.toString()
  }
  const flagBtn = (v: string, label: string) => `<a href="/proto/annual?${qs({ flag: v })}" class="px-3 py-1.5 rounded-full text-xs border ${flag === v ? 'bg-[#396999] text-white border-[#396999]' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}">${label}</a>`
  const card = (label: string, val: string, cls = '') => `<div class="bg-white rounded-xl border border-gray-100 shadow-sm px-4 py-3"><div class="text-xs text-gray-500">${label}</div><div class="text-lg font-bold ${cls}">${val}</div></div>`

  // 物件ごとにまとめる（見出し行）
  let lastM = ''
  const body = shown.map((r) => {
    const mk = String(r.c.mansion_id ?? 'x' + (r.c.mansion_number ?? r.c.mansion_name_raw))
    let head = ''
    if (mk !== lastM) {
      lastM = mk
      head = `<tr class="bg-gray-100"><td colspan="15" class="sticky left-0 px-2 py-0.5 text-[11px] font-bold text-gray-700"><span class="text-gray-400 mr-1">${no3(r.c.m_no ?? r.c.mansion_number)}</span>${esc(short(r.c.m_name || r.c.mansion_name_raw))}${r.c.fiscal_month ? `<span class="ml-2 text-[11px] font-semibold text-purple-600">決算 ${r.c.fiscal_month}月</span>` : ''}</td></tr>`
    }
    return head + `
      <tr class="border-t border-gray-100 hover:bg-gray-50/50">
        <td class="sticky left-0 z-10 bg-white px-2 py-0.5 text-xs w-[330px] min-w-[330px] max-w-[330px] border-r border-gray-200" title="${esc(r.c.work_name)}・${esc(r.c.vendor_name || '業者未定')}${r.c.work_detail ? '（' + esc(r.c.work_detail) + '）' : ''}">
          <div class="flex items-center gap-1 whitespace-nowrap overflow-hidden"><a href="/contracts/${r.c.id}" class="font-semibold text-gray-800 hover:underline shrink-0">${esc(r.c.work_name)}</a><span class="shrink-0">${typeBadge(r.c.contract_type)}</span>${r.late ? '<span class="shrink-0 text-[10px] text-red-600 font-bold">未あり</span>' : ''}<span class="text-gray-500 truncate">${esc(r.c.vendor_name || '業者未定')}${r.c.work_detail ? `<span class="text-gray-400">・${esc(r.c.work_detail)}</span>` : ''}</span></div>
        </td>
        ${r.cells.map(cellHtml).join('')}
        <td class="px-2 py-0.5 text-center text-xs whitespace-nowrap border-l border-gray-200"><b class="${r.doneCnt >= r.planCnt && r.planCnt ? 'text-emerald-700' : ''}">${r.doneCnt}</b><span class="text-gray-400">/${r.planCnt}</span></td>
        <td class="px-2 py-0.5 text-right text-xs tabular-nums whitespace-nowrap">${r.actTotal ? yen(r.actTotal) : '<span class="text-gray-300">—</span>'}</td>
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
        ${chip('未着', String(nLate), nLate ? 'text-red-600' : '', '予定月を過ぎて実績なし')}
        ${chip('待ち', String(nWait), nWait ? 'text-yellow-700' : '', '先月の予定（請求はこれから）')}
        ${chip('予定外', String(nExtra), nExtra ? 'text-amber-700' : '', '予定外の月の実績')}
        ${chip('金額差', String(nDiff), nDiff ? 'text-amber-700' : '', '台帳の金額×1.1 と1割以上の差')}
      </div>
      <div class="ml-auto flex items-center gap-1.5">
        <a href="/proto/annual?${qs({ year: String(year - 1) })}" class="px-2 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">◀ ${year - 1}</a>
        <span class="px-2.5 py-1 bg-[#396999] text-white rounded-lg text-xs font-bold">${year}年</span>
        <a href="/proto/annual?${qs({ year: String(year + 1) })}" class="px-2 py-1 border border-gray-300 rounded-lg text-xs hover:bg-gray-50">${year + 1} ▶</a>
        <a href="/proto/annual.csv?${qs({})}" class="ml-1 text-xs px-2.5 py-1 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50">⬇ CSV</a>
      </div>
    </div>

    <div class="flex items-center gap-1.5 flex-wrap">
      ${flagBtn('', 'すべて')}${flagBtn('issue', '⚠ 気になる行')}${flagBtn('late', '未着だけ')}${flagBtn('done', '実績がある行')}
      <details class="relative">
        <summary class="list-none cursor-pointer px-2.5 py-1 rounded-full text-xs border border-gray-300 bg-white text-gray-600 hover:bg-gray-50 select-none">ⓘ 見方</summary>
        <div class="absolute left-0 top-full mt-1 z-40 w-[560px] max-w-[90vw] bg-white border border-gray-200 rounded-lg shadow-lg p-3 text-xs text-gray-600 space-y-2">
          <p>業者契約台帳の実施月を「予定（○）」、回覧と台帳のつなぎで決めた実施月・金額を「実績」として、全物件を同じ1月〜12月の列に並べます。回覧の記録は ${esc(dataStart.replace('-', '年'))}月から（それより前の予定は薄い○）。</p>
          <div class="flex items-center gap-x-3 gap-y-1 flex-wrap">
            <span><span class="text-sky-500">○</span> 予定</span>
            <span><span class="px-1 bg-sky-50 text-sky-700">○今月</span></span>
            <span><span class="px-1 bg-yellow-50 text-yellow-700">待ち</span>＝先月の予定（請求はこれから）</span>
            <span><span class="px-1 bg-red-50 text-red-600 font-bold">未</span>＝予定月を過ぎて実績なし</span>
            <span><span class="px-1 bg-emerald-50 text-emerald-800 font-semibold">金額</span>＝実績（予定どおり）</span>
            <span><span class="px-1 bg-amber-50 text-amber-800 font-semibold">金額</span>＝予定外の月の実績</span>
            <span><span class="text-red-600 font-bold">金額差</span>＝台帳の金額×1.1 と1割以上の差</span>
            <span><span class="text-gray-300">○</span>＝回覧の記録前</span>
            <span><span class="text-purple-600 font-bold">決</span>＝決算月</span>
          </div>
          <p class="text-gray-400">実績の金額は、つないだときに入れた金額（無ければ回覧の請求金額・税込）。金額差は、業者からの請求なら業者の金額×1.1、当社からの請求なら組合請求額×1.1 とくらべています。表の下に「台帳にない作業」の一覧があります。</p>
        </div>
      </details>
      ${missing.length ? `<a href="#missingWorks" class="px-2.5 py-1 rounded-full text-xs border border-red-200 bg-red-50 text-red-700 hover:bg-red-100">⚠ 台帳にない作業 ${missing.length}件 ↓</a>` : ''}
      <form method="GET" action="/proto/annual" class="ml-auto flex items-center gap-1.5">
        <input type="hidden" name="year" value="${year}">
        ${flag ? `<input type="hidden" name="flag" value="${esc(flag)}">` : ''}
        <select name="type" onchange="this.form.submit()" class="px-2 py-1 border border-gray-300 rounded-lg text-xs">
          <option value="">区分：すべて</option>
          ${Object.entries(CONTRACT_TYPES).map(([k, v]) => `<option value="${k}" ${type === k ? 'selected' : ''}>${esc((v as any).label)}</option>`).join('')}
        </select>
        <input type="text" name="q" value="${esc(q)}" placeholder="物件・作業・業者" class="w-44 px-2.5 py-1 border border-gray-300 rounded-lg text-xs">
        <button class="px-2.5 py-1 bg-[#396999] text-white rounded-lg text-xs">検索</button>
      </form>
    </div>

    <section id="annualTableWrap" class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-auto" style="max-height: calc(100vh - 140px)">
      <table class="w-full text-sm border-collapse">
        <thead class="bg-gray-50 text-xs text-gray-500 sticky top-0 z-20">
          <tr>
            <th class="sticky left-0 z-30 bg-gray-50 px-2 py-1 text-left border-r border-gray-200">作業・区分・業者</th>
            ${MONTHS.map((m) => `<th class="px-1 py-1 text-center w-[68px] border-l border-gray-100 ${year === curY && m === curM ? 'bg-sky-100 text-sky-800' : ''}">${m}月</th>`).join('')}
            <th class="px-2 py-1 text-center whitespace-nowrap border-l border-gray-200" title="実績のあった予定月 / 年間の予定回数">実績/予定</th>
            <th class="px-2 py-1 text-right whitespace-nowrap" title="実績の合計（税込）">実績計</th>
          </tr>
        </thead>
        <tbody>${body || '<tr><td colspan="15" class="px-3 py-8 text-center text-gray-400">該当する台帳の行がありません</td></tr>'}</tbody>
        <tfoot class="bg-gray-50 text-xs sticky bottom-0 z-20">
          <tr class="border-t-2 border-gray-300">
            <td class="sticky left-0 z-30 bg-gray-50 px-2 py-0.5 font-bold text-gray-700 border-r border-gray-200">月の合計（実績件／予定件）</td>
            ${MONTHS.map((_, i) => `<td class="px-1 py-0.5 text-center leading-tight whitespace-nowrap border-l border-gray-100"><div class="tabular-nums font-semibold">${monthSum[i] ? yen(monthSum[i]) : '—'}</div><div class="text-[10px] text-gray-400">${monthDone[i]}／${monthPlan[i]}</div></td>`).join('')}
            <td class="px-2 py-1.5 text-center border-l border-gray-200">${nDone}/${nPlan}</td>
            <td class="px-2 py-1.5 text-right tabular-nums font-bold">${yen(monthSum.reduce((s, v) => s + v, 0))}</td>
          </tr>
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
  const { rows } = await build(c.env.DB, year)
  const LABEL: Record<string, string> = { plan: '○', now: '○今月', wait: '待ち', late: '未', before: '(記録前)', empty: '' }
  const cell = (v: any) => `"${String(v ?? '').split('"').join('""')}"`
  const head = ['物件番号', '物件', '作業', '内訳', '業者', '区分', '決算月', '実施月(台帳)', '業者(税抜)', '組合請求(税抜)', ...MONTHS.map((m) => `${m}月`), '実績/予定', '実績計(税込)']
  const lines = rows.map((r) => [
    no3(r.c.m_no ?? r.c.mansion_number), short(r.c.m_name || r.c.mansion_name_raw), r.c.work_name, r.c.work_detail || '', r.c.vendor_name || '',
    ((CONTRACT_TYPES as any)[r.c.contract_type] || CONTRACT_TYPES.unknown).label, r.c.fiscal_month ?? '', r.c.months || '', r.c.cost_ex ?? '', r.c.billing_ex ?? '',
    ...r.cells.map((x) => x.kind === 'done' || x.kind === 'extra' ? `${x.amount ?? ''}${x.kind === 'extra' ? '(予定外)' : ''}${x.diff ? '(金額差)' : ''}` : LABEL[x.kind]),
    `${r.doneCnt}/${r.planCnt}`, r.actTotal || '',
  ].map(cell).join(','))
  const csv = '\uFEFF' + [head.map(cell).join(','), ...lines].join('\r\n')
  return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`年間推移表_${year}.csv`)}` } })
}

export default annual
