/**
 * 試作画面（山崎さん 049 本人だけ。ほかの人・プレビュー中は「見つかりません」）
 *   /proto/motouke        元請の利益一覧（業者請求額・当社見積額・管理組合宛請求額・差額・利益率）
 *   /proto/motouke.csv    CSV
 *   /proto/motouke/:id    金額を確かめて直す
 *   POST /proto/motouke/read  まだ読んでいない見積書・管理組合宛請求書を今すぐ読む
 *   承認画面などほかの画面には何も出さない（試作のあいだは裏で記録するだけ）
 */
import { Hono } from 'hono'
import { getSessionUser, getSessionIdFromCookie } from '../lib/auth'
import { layout } from './layout'
import { isProtoUser } from '../lib/proto-access'
import { jst } from '../lib/notify-log'
import { ocrConfigured } from '../lib/invoice-amount'
import links from './proto-links'
import annual, { annualCsv } from './proto-annual'
import past from './proto-past'
import bukken, { bukkenCsv } from './proto-bukken'
import { MOTOUKE_TARGET_WHERE, readMotoukeMargins, readMotoukeOne, countMotoukeUnread, saveMotoukeManual, resetMotoukeField, effectiveFile } from '../lib/motouke-margin'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const proto = new Hono<{ Bindings: Bindings }>()

const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
const yen = (n: any) => (n === null || n === undefined || n === '' || !isFinite(Number(n))) ? '—' : Math.round(Number(n)).toLocaleString()
const STATUS_JA: Record<string, string> = { circulating: '回覧中', on_hold: '保留中', returned: '差し戻し', completed: '完了', rejected: '否決', withdrawn: '取り下げ' }

proto.use('*', async (c, next) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  if (!isProtoUser(user)) return c.notFound()
  c.set('user' as any, user)
  await next()
})

function runInBackground(c: any, task: () => Promise<any>): void {
  const p = (async () => { try { await task() } catch (e) { console.error('[proto] background', e) } })()
  try { c.executionCtx.waitUntil(p) } catch { /* ローカル等 */ }
}

type Row = {
  id: number; application_number: string; status: string; created_at: string; title: string; account_item: string | null
  vendor_name: string | null; mansion_name: string | null; mansion_number: any; applicant: string | null
  vendor: number | null; vendorManual: boolean; estimate: number | null; estSt: string | null; kumiai: number | null; kSt: string | null
  sell: number | null; sellFrom: 'kumiai' | 'estimate' | null; profit: number | null; rate: number | null
  estAttId: number | null; kAttId: number | null; inv1AttId: number | null; bApp: { id: number; status: string } | null; note: string | null
  estAlt: string | null; kAlt: string | null; estErr: string | null; kErr: string | null
  flags: string[]
}

async function loadRows(db: D1Database): Promise<Row[]> {
  const rs = (await db.prepare(`
    SELECT a.id, a.application_number, a.status, a.created_at, a.title, a.account_item, a.vendor_name, a.invoice_amount,
      m.name AS mansion_name, m.mansion_number, u.name AS applicant,
      mm.vendor_amount, mm.vendor_amount_status, mm.estimate_amount, mm.estimate_status, mm.kumiai_amount, mm.kumiai_status, mm.note,
      (SELECT t.id FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'estimate' ORDER BY t.id DESC LIMIT 1) AS est_att,
      (SELECT t.file_key FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'estimate' ORDER BY t.id DESC LIMIT 1) AS est_fkey,
      (SELECT t.file_key FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'kumiai_invoice' ORDER BY t.id DESC LIMIT 1) AS k_fkey,
      mm.estimate_alt_key, mm.estimate_alt_name, mm.estimate_alt_src, mm.kumiai_alt_key, mm.kumiai_alt_name, mm.kumiai_alt_src, mm.estimate_error, mm.kumiai_error,
      (SELECT t.id FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'kumiai_invoice' ORDER BY t.id DESC LIMIT 1) AS k_att,
      (SELECT t.id FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1' ORDER BY t.id DESC LIMIT 1) AS inv1_att,
      (SELECT b.id FROM applications b WHERE b.original_application_id = a.id AND b.payment_target = 'kumiai' ORDER BY b.id DESC LIMIT 1) AS b_id,
      (SELECT b.status FROM applications b WHERE b.original_application_id = a.id AND b.payment_target = 'kumiai' ORDER BY b.id DESC LIMIT 1) AS b_status
    FROM applications a
    LEFT JOIN mansions m ON m.id = a.mansion_id
    LEFT JOIN users u ON u.id = a.applicant_id
    LEFT JOIN motouke_margins mm ON mm.application_id = a.id
    WHERE ${MOTOUKE_TARGET_WHERE}
    ORDER BY a.id DESC
  `).all()).results as any[]
  return rs.map((r) => {
    const vendor = r.vendor_amount != null ? Number(r.vendor_amount) : (r.invoice_amount != null ? Number(r.invoice_amount) : null)
    const estimate = r.estimate_amount != null ? Number(r.estimate_amount) : null
    const kumiai = r.kumiai_amount != null ? Number(r.kumiai_amount) : null
    const sell = kumiai != null ? kumiai : estimate
    const sellFrom = kumiai != null ? 'kumiai' : estimate != null ? 'estimate' : null
    const profit = sell != null && vendor != null ? sell - vendor : null
    const rate = profit != null && sell ? profit / sell * 100 : null
    const flags: string[] = []
    if (profit != null && profit < 0) flags.push('赤字')
    if (profit === 0) flags.push('利幅なし')
    if (estimate != null && kumiai != null && estimate !== kumiai) flags.push('見積と請求が違う')
    if (!r.est_att) flags.push('見積書なし')
    if (r.estimate_status === 'failed' || r.kumiai_status === 'failed') flags.push('読み取れず')
    return {
      id: r.id, application_number: r.application_number, status: r.status, created_at: r.created_at, title: r.title, account_item: r.account_item,
      vendor_name: r.vendor_name, mansion_name: r.mansion_name, mansion_number: r.mansion_number, applicant: r.applicant,
      vendor, vendorManual: r.vendor_amount != null, estimate, estSt: r.estimate_status, kumiai, kSt: r.kumiai_status,
      sell, sellFrom: sellFrom as any, profit, rate,
      estAttId: r.est_att, kAttId: r.k_att, inv1AttId: r.inv1_att, bApp: r.b_id ? { id: r.b_id, status: r.b_status } : null, note: r.note, flags,
      estAlt: effectiveFile(r.est_fkey, null, r.estimate_alt_key, r.estimate_alt_name, r.estimate_alt_src).alt ? (r.estimate_alt_name || '読み取り用PDF') : null,
      kAlt: effectiveFile(r.k_fkey, null, r.kumiai_alt_key, r.kumiai_alt_name, r.kumiai_alt_src).alt ? (r.kumiai_alt_name || '読み取り用PDF') : null,
      estErr: r.estimate_error || null, kErr: r.kumiai_error || null,
    }
  })
}

function shortMansion(n: any): string {
  return String(n || '').replace(' 管理組合', '').replace('管理組合', '').trim()
}

function amtCell(v: number | null, st: string | null, hasFile: boolean): string {
  if (v != null) {
    const mark = st === 'manual' ? '<span class="ml-0.5 text-[10px] text-amber-600" title="手で入力">✏️</span>' : ''
    return `<span class="tabular-nums">${yen(v)}</span>${mark}`
  }
  if (!hasFile) return '<span class="text-gray-300" title="ファイルがまだありません">ー</span>'
  if (st === 'reading') return '<span class="text-[11px] text-gray-400">読取中…</span>'
  if (st === 'failed') return '<span class="text-[11px] text-red-500" title="読み取れませんでした。「確かめる・直す」で金額を入れるか、Excelなどのときは PDF にしたものを付けてください">読めず</span>'
  return '<span class="text-[11px] text-gray-400">未読</span>'
}


// 見積書・管理組合宛請求書が Excel などで読めないとき：PDFにしたものを「読み取り用」に付ける（申請の添付はそのまま）
const ALT_KINDS: Record<string, { label: string; attType: string }> = {
  estimate: { label: '当社の見積書', attType: 'estimate' },
  kumiai: { label: '管理組合宛の請求書', attType: 'kumiai_invoice' },
}
function altSection(r: Row): string {
  const box = (kind: 'estimate' | 'kumiai') => {
    const k = ALT_KINDS[kind]
    const hasFile = kind === 'estimate' ? !!r.estAttId : !!r.kAttId
    const alt = kind === 'estimate' ? r.estAlt : r.kAlt
    const err = kind === 'estimate' ? r.estErr : r.kErr
    if (!hasFile) return `<div class="border border-gray-200 rounded-lg p-3 text-xs text-gray-400">${k.label}：申請にまだ添付がありません</div>`
    return `
      <div class="border ${err && !alt ? 'border-red-200 bg-red-50' : 'border-gray-200'} rounded-lg p-3 space-y-2">
        <div class="text-sm font-semibold text-gray-700">${k.label}</div>
        ${err && !alt ? `<p class="text-xs text-red-600">⚠ ${esc(err)}</p>` : ''}
        ${alt ? `
        <div class="flex items-center gap-2 flex-wrap text-xs">
          <span class="text-gray-600">📎 読み取り用：</span>
          <a href="/proto/motouke/${r.id}/alt/${kind}" target="_blank" class="text-[#396999] hover:underline break-all">${esc(alt)}</a>
          <form method="POST" action="/proto/motouke/${r.id}/alt/${kind}/delete" onsubmit="return confirm('読み取り用PDFを外しますか？（申請の添付はそのままです）')">
            <button class="px-2 py-0.5 bg-red-50 text-red-600 rounded hover:bg-red-100">✕ 外す</button>
          </form>
        </div>` : ''}
        <form method="POST" action="/proto/motouke/${r.id}/alt/${kind}" enctype="multipart/form-data" class="flex items-center gap-2 flex-wrap">
          <input type="file" name="file" accept=".pdf,application/pdf,image/*" required class="text-xs">
          <button class="text-xs px-3 py-1.5 bg-[#396999] text-white rounded-lg hover:bg-[#2E5580] whitespace-nowrap">📎 ${alt ? '付け直して読み取る' : '付けて読み取る'}</button>
        </form>
      </div>`
  }
  return `
    <section class="bg-white rounded-xl border border-gray-100 shadow-sm p-5 space-y-3">
      <div>
        <h3 class="text-sm font-bold text-gray-700">📎 Excel などで読み取れないとき</h3>
        <p class="text-xs text-gray-500 mt-0.5">申請に付いている見積書・請求書が Excel などで読めないときは、PDF にしたものをここに付けると、そちらから金額を読み取ります。申請の添付ファイルは変わりません（この画面の中だけで使います）。</p>
      </div>
      <div class="grid md:grid-cols-2 gap-3">${box('estimate')}${box('kumiai')}</div>
    </section>`
}

// ============================================================
// 一覧
// ============================================================
proto.get('/motouke', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  // 開いたついでに、まだ読んでいない分を裏で少し読む
  runInBackground(c, () => readMotoukeMargins(c.env, 3))
  const all = await loadRows(db)
  const q = (c.req.query('q') || '').trim()
  const flag = c.req.query('flag') || ''
  const rows = all.filter((r) => {
    if (q) {
      const hay = [r.application_number, r.mansion_name, r.vendor_name, r.account_item, r.title, r.applicant, String(r.mansion_number ?? '')].join(' ')
      if (!hay.includes(q)) return false
    }
    if (flag === 'issue' && !r.flags.length) return false
    if (flag === 'loss' && !(r.profit != null && r.profit <= 0)) return false
    if (flag === 'nosell' && r.sell != null) return false
    return true
  })
  const unread = await countMotoukeUnread(db)
  const sum = (f: (r: Row) => number | null) => rows.reduce((s, r) => s + (f(r) ?? 0), 0)
  const priced = rows.filter((r) => r.profit != null)
  const tVendor = priced.reduce((s, r) => s + (r.vendor || 0), 0)
  const tSell = priced.reduce((s, r) => s + (r.sell || 0), 0)
  const tProfit = priced.reduce((s, r) => s + (r.profit || 0), 0)
  const tRate = tSell ? tProfit / tSell * 100 : null

  // 傾向：業者別・科目別
  const group = (key: (r: Row) => string) => {
    const m = new Map<string, { n: number; vendor: number; sell: number; profit: number }>()
    for (const r of priced) {
      const k = key(r) || '（なし）'
      const g = m.get(k) || { n: 0, vendor: 0, sell: 0, profit: 0 }
      g.n++; g.vendor += r.vendor || 0; g.sell += r.sell || 0; g.profit += r.profit || 0
      m.set(k, g)
    }
    return [...m.entries()].sort((a, b) => b[1].profit - a[1].profit)
  }
  const groupTable = (title: string, list: [string, { n: number; vendor: number; sell: number; profit: number }][]) => `
    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
      <h3 class="px-4 py-2 text-sm font-bold text-gray-700 border-b border-gray-100">${title}</h3>
      <div class="max-h-72 overflow-y-auto">
      <table class="w-full text-xs">
        <thead class="bg-gray-50 text-gray-500 sticky top-0"><tr><th class="px-3 py-1.5 text-left">名前</th><th class="px-2 py-1.5 text-right">件数</th><th class="px-2 py-1.5 text-right">業者請求</th><th class="px-2 py-1.5 text-right">組合請求</th><th class="px-2 py-1.5 text-right">差額</th><th class="px-3 py-1.5 text-right">利益率</th></tr></thead>
        <tbody class="divide-y divide-gray-50">
          ${list.map(([k, g]) => `<tr><td class="px-3 py-1.5 truncate max-w-[220px]" title="${esc(k)}">${esc(k)}</td><td class="px-2 py-1.5 text-right">${g.n}</td><td class="px-2 py-1.5 text-right tabular-nums">${yen(g.vendor)}</td><td class="px-2 py-1.5 text-right tabular-nums">${yen(g.sell)}</td><td class="px-2 py-1.5 text-right tabular-nums ${g.profit < 0 ? 'text-red-600 font-bold' : ''}">${yen(g.profit)}</td><td class="px-3 py-1.5 text-right tabular-nums">${g.sell ? (g.profit / g.sell * 100).toFixed(1) + '%' : '—'}</td></tr>`).join('') || '<tr><td colspan="6" class="px-3 py-4 text-center text-gray-400">まだありません</td></tr>'}
        </tbody>
      </table></div>
    </section>`

  const flagBtn = (v: string, label: string) => `<a href="/proto/motouke?${new URLSearchParams({ ...(q ? { q } : {}), ...(v ? { flag: v } : {}) }).toString()}" class="px-3 py-1.5 rounded-full text-xs border ${flag === v ? 'bg-[#396999] text-white border-[#396999]' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}">${label}</a>`
  const msg = c.req.query('read') != null ? `<div class="bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm rounded-lg px-4 py-2">🤖 ${esc(c.req.query('read'))}件 読み取りました（残り ${unread}件）</div>`
    : c.req.query('saved') ? '<div class="bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm rounded-lg px-4 py-2">✅ 保存しました</div>' : ''

  const content = `
  <div class="max-w-screen-2xl mx-auto space-y-4">
    <div class="flex items-start justify-between gap-3 flex-wrap">
      <div>
        <h2 class="text-xl font-bold text-gray-800">💹 元請の利益一覧 <span class="ml-2 align-middle text-[11px] font-semibold bg-purple-100 text-purple-700 border border-purple-200 px-2 py-0.5 rounded-full">試作・山崎さんだけに表示</span></h2>
        <p class="text-sm text-gray-500 mt-1">元請の回覧ごとに「業者の請求額」「当社の見積額」「管理組合宛の請求額」を並べ、差額（利益）と利益率を出します。金額はAIが請求書・見積書から読み取ったもので、開いて直せます。</p>
      </div>
      <div class="flex items-center gap-2">
        ${unread ? `<form method="POST" action="/proto/motouke/read"><button class="text-sm px-3 py-2 bg-[#EEF4FA] text-[#396999] border border-[#AECBE5] rounded-lg font-semibold hover:bg-[#D5E5F2]">🤖 未読 ${unread}件を読み取る</button></form>` : '<span class="text-xs text-gray-400">未読なし</span>'}
        <a href="/proto/motouke.csv" class="text-sm px-3 py-2 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50">⬇ CSV</a>
      </div>
    </div>
    ${msg}
    ${!ocrConfigured(c.env) ? '<div class="bg-amber-50 border border-amber-200 text-amber-800 text-sm rounded-lg px-4 py-2">読み取りの設定（OCR_API_URL / OCR_TOKEN）が無いため、AIの読み取りは動きません。</div>' : ''}

    <div class="grid grid-cols-2 md:grid-cols-5 gap-3">
      <div class="bg-white rounded-xl border border-gray-100 shadow-sm px-4 py-3"><div class="text-xs text-gray-500">件数（金額がそろった件数）</div><div class="text-lg font-bold">${rows.length}<span class="text-sm text-gray-400 ml-1">（${priced.length}）</span></div></div>
      <div class="bg-white rounded-xl border border-gray-100 shadow-sm px-4 py-3"><div class="text-xs text-gray-500">業者の請求額 計</div><div class="text-lg font-bold tabular-nums">${yen(tVendor)}<span class="text-xs text-gray-400 ml-0.5">円</span></div></div>
      <div class="bg-white rounded-xl border border-gray-100 shadow-sm px-4 py-3"><div class="text-xs text-gray-500">組合への請求額 計</div><div class="text-lg font-bold tabular-nums">${yen(tSell)}<span class="text-xs text-gray-400 ml-0.5">円</span></div></div>
      <div class="bg-white rounded-xl border border-gray-100 shadow-sm px-4 py-3"><div class="text-xs text-gray-500">差額（利益）計</div><div class="text-lg font-bold tabular-nums ${tProfit < 0 ? 'text-red-600' : 'text-emerald-700'}">${yen(tProfit)}<span class="text-xs text-gray-400 ml-0.5">円</span></div></div>
      <div class="bg-white rounded-xl border border-gray-100 shadow-sm px-4 py-3"><div class="text-xs text-gray-500">利益率（全体）</div><div class="text-lg font-bold">${tRate != null ? tRate.toFixed(1) + '%' : '—'}</div></div>
    </div>

    <div class="flex items-center gap-2 flex-wrap">
      <form method="GET" action="/proto/motouke" class="flex items-center gap-2">
        ${flag ? `<input type="hidden" name="flag" value="${esc(flag)}">` : ''}
        <input type="text" name="q" value="${esc(q)}" placeholder="物件・業者・科目・申請番号で検索" class="w-72 px-3 py-1.5 border border-gray-300 rounded-lg text-sm">
        <button class="px-3 py-1.5 bg-[#396999] text-white rounded-lg text-sm">検索</button>
      </form>
      ${flagBtn('', 'すべて')}${flagBtn('issue', '⚠ 要確認だけ')}${flagBtn('loss', '赤字・利幅なし')}${flagBtn('nosell', '組合請求額が未入力')}
    </div>

    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-x-auto">
      <table class="w-full text-sm" data-colresize="proto-motouke">
        <thead class="bg-gray-50 text-xs text-gray-500">
          <tr>
            <th class="px-3 py-2 text-left">申請</th>
            <th class="px-3 py-2 text-left">物件</th>
            <th class="px-3 py-2 text-left">業者</th>
            <th class="px-3 py-2 text-left">科目</th>
            <th class="px-3 py-2 text-right" title="業者の請求書（請求書①）の金額・税込">業者請求</th>
            <th class="px-3 py-2 text-right" title="当社の見積書の金額・税込">当社見積</th>
            <th class="px-3 py-2 text-right" title="管理組合宛の請求書の金額・税込。まだ無いときは見積額で仮計算">組合請求</th>
            <th class="px-3 py-2 text-right">差額</th>
            <th class="px-3 py-2 text-right">利益率</th>
            <th class="px-3 py-2 text-left">確認</th>
            <th class="px-3 py-2"></th>
          </tr>
        </thead>
        <tbody class="divide-y divide-gray-100">
          ${rows.map((r) => `
          <tr class="${r.profit != null && r.profit < 0 ? 'bg-red-50' : ''} align-top">
            <td class="px-3 py-2 whitespace-nowrap"><a href="/applications/${r.id}" class="text-[#396999] hover:underline">${esc(r.application_number)}</a><div class="text-[11px] text-gray-400">${esc(jst(r.created_at, 10))}・${esc(STATUS_JA[r.status] || r.status)}${r.bApp ? '・B ' + esc(STATUS_JA[r.bApp.status] || r.bApp.status) : ''}</div></td>
            <td class="px-3 py-2"><span class="text-gray-400 text-xs mr-1">${r.mansion_number != null ? String(r.mansion_number).padStart(3, '0') : ''}</span>${esc(shortMansion(r.mansion_name))}</td>
            <td class="px-3 py-2 max-w-[180px] truncate" title="${esc(r.vendor_name)}">${esc(r.vendor_name || '—')}</td>
            <td class="px-3 py-2 text-xs text-gray-600">${esc(r.account_item || '—')}</td>
            <td class="px-3 py-2 text-right whitespace-nowrap">${amtCell(r.vendor, r.vendorManual ? 'manual' : null, true)}</td>
            <td class="px-3 py-2 text-right whitespace-nowrap">${amtCell(r.estimate, r.estSt, !!r.estAttId)}${r.estAlt ? '<span class="ml-0.5 text-[10px]" title="PDFにしたもの（読み取り用）から読みました">📎</span>' : ''}</td>
            <td class="px-3 py-2 text-right whitespace-nowrap">${r.kumiai != null ? amtCell(r.kumiai, r.kSt, true) : r.estimate != null ? `<span class="text-[11px] text-gray-400" title="管理組合宛の請求書がまだ無い（読めていない）ので、見積額で仮計算しています">（見積で仮）</span>` : amtCell(null, r.kSt, !!r.kAttId)}</td>
            <td class="px-3 py-2 text-right whitespace-nowrap tabular-nums font-semibold ${r.profit != null && r.profit < 0 ? 'text-red-600' : ''}">${r.profit != null ? yen(r.profit) : '—'}${r.sellFrom === 'estimate' ? '<span class="text-[10px] text-gray-400 ml-0.5">仮</span>' : ''}</td>
            <td class="px-3 py-2 text-right whitespace-nowrap tabular-nums">${r.rate != null ? r.rate.toFixed(1) + '%' : '—'}</td>
            <td class="px-3 py-2 text-[11px]">${r.flags.map((f) => `<span class="inline-block mr-1 mb-0.5 px-1.5 py-0.5 rounded ${f === '赤字' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-800'}">${esc(f)}</span>`).join('')}${r.note ? `<div class="text-gray-500 truncate max-w-[160px]" title="${esc(r.note)}">📝 ${esc(r.note)}</div>` : ''}</td>
            <td class="px-3 py-2 text-right"><a href="/proto/motouke/${r.id}" class="text-xs px-2 py-1 bg-[#EEF4FA] text-[#396999] rounded hover:bg-[#D5E5F2] whitespace-nowrap">確かめる・直す</a></td>
          </tr>`).join('') || '<tr><td colspan="11" class="px-3 py-8 text-center text-gray-400">該当する元請の回覧がありません</td></tr>'}
        </tbody>
      </table>
    </section>

    <div class="grid md:grid-cols-2 gap-4">
      ${groupTable('業者別（差額の大きい順）', group((r) => r.vendor_name || ''))}
      ${groupTable('科目別（差額の大きい順）', group((r) => r.account_item || ''))}
    </div>
    <p class="text-xs text-gray-400">※ 金額はすべて税込。差額＝組合への請求額 − 業者の請求額。組合宛の請求書がまだ無いときは見積額で仮計算（「仮」）。取り下げ・テスト申請・再申請前の古い申請は含みません。集計は金額がそろった分だけです。</p>
  </div>`
  return c.html(layout('元請の利益一覧（試作）', content, user))
})

// ============================================================
// CSV
// ============================================================
proto.get('/motouke.csv', async (c) => {
  const rows = await loadRows(c.env.DB)
  const head = ['申請番号', '申請日', '状態', '物件番号', '物件', '業者', '科目', '業者請求額(税込)', '当社見積額(税込)', '組合請求額(税込)', '差額', '利益率(%)', '組合請求額が仮(見積)', '確認', 'メモ']
  const cell = (v: any) => `"${String(v ?? '').split('"').join('""')}"`
  const lines = rows.map((r) => [
    r.application_number, jst(r.created_at, 10), STATUS_JA[r.status] || r.status, r.mansion_number ?? '', shortMansion(r.mansion_name), r.vendor_name || '', r.account_item || '',
    r.vendor ?? '', r.estimate ?? '', r.kumiai ?? '', r.profit ?? '', r.rate != null ? r.rate.toFixed(1) : '', r.sellFrom === 'estimate' ? '仮' : '', r.flags.join(' / '), r.note || '',
  ].map(cell).join(','))
  const csv = '\uFEFF' + [head.map(cell).join(','), ...lines].join('\r\n')
  return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('元請利益一覧_' + jst(new Date().toISOString(), 10) + '.csv')}` } })
})

// 今すぐ読む
proto.post('/motouke/read', async (c) => {
  const n = await readMotoukeMargins(c.env, 6)
  return c.redirect(`/proto/motouke?read=${n}`)
})

// ============================================================
// 1件：確かめる・直す
// ============================================================
proto.get('/motouke/:id', async (c) => {
  const user = (c as any).get('user')
  const id = parseInt(c.req.param('id')) || 0
  const r = (await loadRows(c.env.DB)).find((x) => x.id === id)
  if (!r) return c.notFound()
  const mm = await c.env.DB.prepare('SELECT * FROM motouke_margins WHERE application_id = ?').bind(id).first() as any
  const appRow = await c.env.DB.prepare('SELECT invoice_amount FROM applications WHERE id = ?').bind(id).first() as any
  const fileBtn = (attId: number | null, label: string) => attId
    ? `<a href="/applications/files/${attId}" target="_blank" class="text-xs px-2 py-1 bg-[#EEF4FA] text-[#396999] rounded hover:bg-[#D5E5F2] whitespace-nowrap">📄 ${label}を開く</a>`
    : `<span class="text-xs text-gray-400">${label}はまだありません</span>`
  const field = (name: string, label: string, val: number | null, hint: string, extra: string) => `
    <div class="border border-gray-200 rounded-lg p-3 space-y-1.5">
      <div class="flex items-center justify-between gap-2"><label class="text-sm font-semibold text-gray-700">${label}<span class="text-xs text-gray-400 ml-1">（税込）</span></label>${extra}</div>
      <div class="flex items-center gap-2">
        <input type="text" name="${name}" inputmode="numeric" value="${val != null ? Number(val).toLocaleString() : ''}" class="amt-input w-44 px-3 py-2 border border-gray-300 rounded-lg text-sm text-right" placeholder="空欄＝AIで読む">
        <span class="text-sm text-gray-400">円</span>
        <input type="hidden" name="${name}_orig" value="${val != null ? Number(val) : ''}">
      </div>
      <p class="text-[11px] text-gray-400">${hint}</p>
    </div>`
  const stJa = (st: any, err: any) => st === 'manual' ? '手で入力した金額' : st === 'ok' ? 'AIが読み取った金額' : st === 'failed' ? '読み取れませんでした' + (err ? '（' + esc(err) + '）' : '') : st === 'reading' ? '読み取り中' : 'まだ読み取っていません'
  const content = `
  <div class="max-w-3xl mx-auto space-y-4">
    <a href="/proto/motouke" class="text-sm text-gray-500 hover:underline">← 元請の利益一覧へ</a>
    ${c.req.query('alt') === 'read' ? '<div class="bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm rounded-lg px-4 py-2">📎 PDFを付けて読み取りました。金額を確かめてください。</div>'
      : c.req.query('alt') === 'later' ? '<div class="bg-amber-50 border border-amber-200 text-amber-800 text-sm rounded-lg px-4 py-2">📎 PDFを付けました。読み取りはこのあと裏で行います（少しして開き直してください）。</div>'
      : c.req.query('alt') === 'removed' ? '<div class="bg-gray-50 border border-gray-200 text-gray-700 text-sm rounded-lg px-4 py-2">読み取り用PDFを外しました。</div>'
      : c.req.query('alt') === 'bad' ? '<div class="bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg px-4 py-2">PDF・画像（10MBまで）を選んでください。</div>' : ''}
    <div class="bg-white rounded-xl border border-gray-100 shadow-sm p-5 space-y-4">
      <div>
        <h2 class="text-lg font-bold text-gray-800">${esc(r.application_number)} <span class="text-sm font-normal text-gray-500">${esc(STATUS_JA[r.status] || r.status)}</span></h2>
        <p class="text-sm text-gray-600">${esc(shortMansion(r.mansion_name))}　／　${esc(r.vendor_name || '業者不明')}　／　${esc(r.account_item || '科目なし')}　／　申請者 ${esc(r.applicant || '')}</p>
        <a href="/applications/${r.id}" class="text-xs text-[#396999] hover:underline">申請の詳細を開く →</a>
      </div>
      <form method="POST" action="/proto/motouke/${r.id}" class="space-y-3">
        ${field('vendor', '業者の請求額', r.vendor, mm?.vendor_amount != null ? `手で入力した金額です（申請の請求金額は ${yen(appRow?.invoice_amount)}円）。空にすると申請の請求金額に戻ります。` : '申請の請求金額（請求書①の読み取り）を使っています。違うときだけ直してください（申請の金額は変わりません）。', fileBtn(r.inv1AttId, '業者の請求書'))}
        ${field('estimate', '当社の見積額', r.estimate, stJa(r.estSt, mm?.estimate_error) + '。空にして保存するとAIでもう一度読みます。', fileBtn(r.estAttId, '見積書'))}
        ${field('kumiai', '管理組合宛の請求額', r.kumiai, stJa(r.kSt, mm?.kumiai_error) + '。空にして保存するとAIでもう一度読みます。', fileBtn(r.kAttId, '管理組合宛請求書'))}
        <div>
          <label class="text-sm font-semibold text-gray-700">メモ</label>
          <input type="text" name="note" maxlength="200" value="${esc(r.note || '')}" class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm" placeholder="例）値引きあり、追加工事分を含む など">
          <input type="hidden" name="note_orig" value="${esc(r.note || '')}">
        </div>
        <div class="bg-gray-50 rounded-lg px-4 py-3 text-sm flex gap-6 flex-wrap">
          <span>差額：<b class="${r.profit != null && r.profit < 0 ? 'text-red-600' : ''}">${r.profit != null ? yen(r.profit) + '円' : '—'}</b>${r.sellFrom === 'estimate' ? '<span class="text-xs text-gray-400">（見積額で仮計算）</span>' : ''}</span>
          <span>利益率：<b>${r.rate != null ? r.rate.toFixed(1) + '%' : '—'}</b></span>
        </div>
        <div class="flex gap-3">
          <a href="/proto/motouke" class="flex-1 text-center px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm">戻る</a>
          <button class="flex-[2] px-4 py-2 bg-[#396999] hover:bg-[#2E5580] text-white rounded-lg text-sm font-semibold">💾 保存</button>
        </div>
      </form>
    </div>
    ${altSection(r)}
    <script>
      document.querySelectorAll('.amt-input').forEach(function (el) {
        el.addEventListener('input', function () {
          var d = ''
          var s = String(el.value || '')
          for (var i = 0; i < s.length; i++) {
            var ch = s.charAt(i)
            var code = s.charCodeAt(i)
            if (code >= 65296 && code <= 65305) ch = String.fromCharCode(code - 65248)
            if (ch >= '0' && ch <= '9') d += ch
          }
          el.value = d ? Number(d).toLocaleString() : ''
        })
      })
    </script>
  </div>`
  return c.html(layout('元請の利益一覧（試作）', content, user))
})


// 読み取り用PDFを付ける → すぐ読む
proto.post('/motouke/:id/alt/:kind', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  const kind = c.req.param('kind')
  const k = ALT_KINDS[kind]
  if (!k) return c.notFound()
  const db = c.env.DB
  const exists = await db.prepare(`SELECT a.id FROM applications a WHERE a.id = ? AND ${MOTOUKE_TARGET_WHERE}`).bind(id).first()
  if (!exists) return c.notFound()
  const att = await db.prepare('SELECT file_key FROM attachments WHERE application_id = ? AND file_type = ? ORDER BY id DESC LIMIT 1').bind(id, k.attType).first() as any
  if (!att?.file_key) return c.redirect(`/proto/motouke/${id}?alt=bad`)
  const body = await c.req.parseBody() as any
  const f = body.file
  const name = String(f?.name || '')
  const ext = (name.split('.').pop() || '').toLowerCase()
  if (!f || typeof f !== 'object' || !f.size || f.size > 10 * 1024 * 1024 || !['pdf', 'jpg', 'jpeg', 'png', 'webp'].includes(ext)) {
    return c.redirect(`/proto/motouke/${id}?alt=bad`)
  }
  const key = `proto/motouke/${id}/${kind}-${Date.now()}.${ext}`
  await c.env.R2.put(key, await f.arrayBuffer(), { httpMetadata: { contentType: ext === 'pdf' ? 'application/pdf' : (f.type || 'application/octet-stream') } })
  await db.prepare('INSERT OR IGNORE INTO motouke_margins (application_id) VALUES (?)').bind(id).run()
  // 付けたら、そのPDFから読み直す（手で入れた金額も読み直しにする）
  await db.prepare(`UPDATE motouke_margins SET ${kind}_alt_key = ?, ${kind}_alt_name = ?, ${kind}_alt_src = ?,
      ${kind}_amount = NULL, ${kind}_status = NULL, ${kind}_key = NULL, ${kind}_error = NULL, updated_by = ?, updated_at = datetime('now')
    WHERE application_id = ?`).bind(key, name.slice(0, 200), att.file_key, (c as any).get('user')?.real_uid || null, id).run()
  let ok = false
  if (ocrConfigured(c.env)) {
    try {
      await readMotoukeOne(c.env, id, kind as any)
      const st = await db.prepare(`SELECT ${kind}_status AS st FROM motouke_margins WHERE application_id = ?`).bind(id).first() as any
      ok = st?.st === 'ok' || st?.st === 'failed'
    } catch (e) { console.error('[proto] alt read', e) }
  }
  return c.redirect(`/proto/motouke/${id}?alt=${ok ? 'read' : 'later'}`)
})

// 読み取り用PDFを見る
proto.get('/motouke/:id/alt/:kind', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  const kind = c.req.param('kind')
  if (!ALT_KINDS[kind]) return c.notFound()
  const mm = await c.env.DB.prepare(`SELECT ${kind}_alt_key AS k, ${kind}_alt_name AS n FROM motouke_margins WHERE application_id = ?`).bind(id).first() as any
  if (!mm?.k) return c.notFound()
  const obj = await c.env.R2.get(mm.k)
  if (!obj) return c.notFound()
  return new Response(obj.body, { headers: {
    'Content-Type': obj.httpMetadata?.contentType || 'application/pdf',
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(mm.n || 'file.pdf')}`,
  } })
})

// 読み取り用PDFを外す（申請の添付から読み直す）
proto.post('/motouke/:id/alt/:kind/delete', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  const kind = c.req.param('kind')
  if (!ALT_KINDS[kind]) return c.notFound()
  const db = c.env.DB
  const mm = await db.prepare(`SELECT ${kind}_alt_key AS k FROM motouke_margins WHERE application_id = ?`).bind(id).first() as any
  if (mm?.k) { try { await c.env.R2.delete(mm.k) } catch (e) { console.error('[proto] alt delete', e) } }
  await db.prepare(`UPDATE motouke_margins SET ${kind}_alt_key = NULL, ${kind}_alt_name = NULL, ${kind}_alt_src = NULL,
      ${kind}_amount = NULL, ${kind}_status = NULL, ${kind}_key = NULL, ${kind}_error = NULL, updated_at = datetime('now')
    WHERE application_id = ?`).bind(id).run()
  return c.redirect(`/proto/motouke/${id}?alt=removed`)
})

proto.post('/motouke/:id', async (c) => {
  const user = (c as any).get('user')
  const id = parseInt(c.req.param('id')) || 0
  const exists = await c.env.DB.prepare(`SELECT a.id FROM applications a WHERE a.id = ? AND ${MOTOUKE_TARGET_WHERE}`).bind(id).first()
  if (!exists) return c.notFound()
  const body = await c.req.parseBody() as any
  const num = (v: any) => {
    const s = String(v ?? '')
    let d = ''
    for (let i = 0; i < s.length; i++) {
      let ch = s.charAt(i)
      const code = s.charCodeAt(i)
      if (code >= 65296 && code <= 65305) ch = String.fromCharCode(code - 65248)
      if (ch >= '0' && ch <= '9') d += ch
    }
    const n = d ? parseInt(d) : 0
    return n > 0 ? n : null
  }
  const vals = { vendor: num(body.vendor), estimate: num(body.estimate), kumiai: num(body.kumiai), note: String(body.note || '').trim().slice(0, 200) || null }
  const changed = {
    vendor: String(vals.vendor ?? '') !== String(num(body.vendor_orig) ?? ''),
    estimate: String(vals.estimate ?? '') !== String(num(body.estimate_orig) ?? ''),
    kumiai: String(vals.kumiai ?? '') !== String(num(body.kumiai_orig) ?? ''),
    note: (vals.note || '') !== String(body.note_orig || '').trim(),
  }
  // 業者請求額：申請の請求金額と同じなら「直していない」扱い
  if (changed.vendor && vals.vendor != null) {
    const a = await c.env.DB.prepare('SELECT invoice_amount FROM applications WHERE id = ?').bind(id).first() as any
    if (a?.invoice_amount != null && Number(a.invoice_amount) === vals.vendor) vals.vendor = null
  }
  await saveMotoukeManual(c.env.DB, id, user.real_uid || user.uid, vals, changed)
  // 空にした見積額・組合請求額は、裏で読み直す
  if ((changed.estimate && vals.estimate == null) || (changed.kumiai && vals.kumiai == null)) runInBackground(c, () => readMotoukeMargins(c.env, 2))
  return c.redirect('/proto/motouke?saved=1')
})

// 回覧と台帳のつなぎ（同じ「山崎さんだけ」の入口の中）
proto.route('/links', links)
// 年間推移表（予定→実績）
proto.get('/annual.csv', (c) => annualCsv(c))
proto.route('/annual', annual)
// 過去の実績（勘定奉行）
proto.route('/past', past)
// 物件ごとの年間計画（物件が主役の見方）
proto.get('/bukken.csv', (c) => bukkenCsv(c))
proto.route('/bukken', bukken)

export { resetMotoukeField }
export default proto
