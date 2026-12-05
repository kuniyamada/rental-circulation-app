/**
 * 業者契約台帳（物件 × 作業 × 業者 × 金額 × 回数 × 実施月）
 *   - 吉永BS・桜総合の代替業者Excelを取り込んだものから開始（scripts/import_contracts.py）
 *   - 金額はすべて税抜・1回あたり。税込と利幅は画面で自動計算
 *   - 見る・直すのは 業務管理課・管理者のみ（プレビュー中は見るだけ）
 */
import { Hono } from 'hono'
import { getSessionUser, getSessionIdFromCookie } from '../lib/auth'
import { layout } from './layout'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const contracts = new Hono<{ Bindings: Bindings }>()

export const CONTRACT_TYPES: Record<string, { label: string; cls: string; billLabel: string; hint: string }> = {
  motouke:   { label: '当社元請', cls: 'bg-orange-100 text-orange-800 border-orange-200', billLabel: '組合への請求額', hint: '当社が業者に払い、管理組合へ請求する' },
  itakunai:  { label: '委託費内', cls: 'bg-sky-100 text-sky-800 border-sky-200',          billLabel: '委託費内の割当額', hint: '管理委託費の中で当社が業者に払う' },
  shitauke:  { label: '外注・下請', cls: 'bg-violet-100 text-violet-800 border-violet-200', billLabel: '組合への請求額', hint: '当社が受けて業者に外注する' },
  kumichoku: { label: '組合直接', cls: 'bg-gray-100 text-gray-700 border-gray-200',       billLabel: '組合の支払額（参考）', hint: '業者が管理組合へ直接請求する（当社の利幅なし）' },
  unknown:   { label: '区分不明', cls: 'bg-red-100 text-red-700 border-red-200',          billLabel: '組合への請求額', hint: '区分を決めてください' },
}
// 物件名の末尾の「管理組合」を外す（「〜駐車場 組合」など、管理組合で終わらない名前はそのまま）
function listName(v: any): string {
  const s = String(v || '').trim()
  for (const w of [' 管理組合', '　管理組合', '管理組合']) if (s.endsWith(w) && s.length > w.length) return s.slice(0, -w.length).trim()
  return s
}
const SOURCES: Record<string, string> = { yoshinaga: '吉永BS', sakura: '桜総合', manual: '手入力' }
const HAS_MARGIN = (t: string) => t === 'motouke' || t === 'itakunai' || t === 'shitauke'

function esc(v: any): string {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
}
function yen(n: any): string {
  if (n === null || n === undefined || n === '') return '—'
  const v = Math.round(Number(n))
  if (!isFinite(v)) return '—'
  const neg = v < 0
  const s = String(Math.abs(v))
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ','
    out += s[i]
  }
  return (neg ? '-' : '') + out
}
const withTax = (n: any) => (n === null || n === undefined) ? null : Number(n) + Math.floor(Number(n) / 10)
function monthsOf(s: any): number[] {
  return String(s || '').split(',').map((x) => parseInt(x, 10)).filter((x) => x >= 1 && x <= 12)
}
function marginOf(r: any): { per: number | null; year: number | null } {
  if (!HAS_MARGIN(r.contract_type) || r.cost_ex == null || r.billing_ex == null) return { per: null, year: null }
  const per = Number(r.billing_ex) - Number(r.cost_ex)
  const times = Number(r.times_per_year) || monthsOf(r.months).length || 0
  return { per, year: times ? per * times : null }
}
function typeBadge(t: string): string {
  const d = CONTRACT_TYPES[t] || CONTRACT_TYPES.unknown
  return `<span class="inline-block whitespace-nowrap text-[11px] px-1.5 py-0.5 rounded border ${d.cls}">${d.label}</span>`
}
function monthDots(months: number[], fiscal?: any): string {
  let h = '<div class="flex gap-px">'
  for (let m = 1; m <= 12; m++) {
    const on = months.includes(m)
    const isFiscal = Number(fiscal) === m
    h += `<span title="${m}月${isFiscal ? '（決算月）' : ''}" class="w-4 h-4 text-[9px] leading-4 text-center rounded-sm ${on ? 'bg-[#396999] text-white font-bold' : 'bg-gray-100 text-gray-400'} ${isFiscal ? 'ring-1 ring-red-400' : ''}">${m}</span>`
  }
  return h + '</div>'
}
function canEdit(user: any): boolean {
  return !user.preview_role && !user.preview_user
}

contracts.use('*', async (c, next) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  if (user.role !== 'operations' && !user.is_admin) return c.redirect('/')
  c.set('user' as any, user)
  await next()
})

// ============================================================
// 一覧
// ============================================================
contracts.get('/', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const f = {
    source: c.req.query('source') || '',
    type: c.req.query('type') || '',
    status: c.req.query('status') || '',
    q: (c.req.query('q') || '').trim(),
    issue: c.req.query('issue') || '',
  }
  const where: string[] = ['vc.is_active = 1']
  const params: any[] = []
  if (f.source) { where.push('vc.source = ?'); params.push(f.source) }
  if (f.type) { where.push('vc.contract_type = ?'); params.push(f.type) }
  if (f.status) { where.push('vc.check_status = ?'); params.push(f.status) }
  if (f.issue === 'nomargin') where.push("vc.contract_type IN ('motouke','itakunai','shitauke') AND vc.cost_ex IS NOT NULL AND vc.billing_ex IS NOT NULL AND vc.billing_ex <= vc.cost_ex")
  if (f.issue === 'notes') where.push("vc.import_notes IS NOT NULL AND vc.import_notes != ''")
  if (f.q) {
    where.push('(m.name LIKE ? OR vc.mansion_name_raw LIKE ? OR vc.vendor_name LIKE ? OR vc.work_name LIKE ? OR CAST(vc.mansion_number AS TEXT) = ?)')
    params.push(`%${f.q}%`, `%${f.q}%`, `%${f.q}%`, `%${f.q}%`, f.q)
  }
  const rows = ((await db.prepare(`
    SELECT vc.*, m.name AS mansion_name
    FROM vendor_contracts vc LEFT JOIN mansions m ON m.id = vc.mansion_id
    WHERE ${where.join(' AND ')}
    ORDER BY vc.mansion_number, vc.source, vc.work_name, vc.id
  `).bind(...params).all()).results || []) as any[]

  // 集計（絞り込みに関係なく全体）
  const all = ((await db.prepare('SELECT contract_type, cost_ex, billing_ex, times_per_year, months, check_status, import_notes FROM vendor_contracts WHERE is_active = 1').all()).results || []) as any[]
  const total = all.length
  const todo = all.filter((r) => r.check_status !== 'ok').length
  const motouke = all.filter((r) => r.contract_type === 'motouke')
  const motoukeYear = motouke.reduce((s, r) => s + (marginOf(r).year || 0), 0)
  const motoukeSales = motouke.reduce((s, r) => s + (Number(r.billing_ex) || 0) * (Number(r.times_per_year) || monthsOf(r.months).length || 0), 0)
  const noMargin = all.filter((r) => { const m = marginOf(r); return m.per !== null && m.per <= 0 }).length
  const withNotes = all.filter((r) => r.import_notes).length

  const sel = (name: string, cur: string, opts: [string, string][]) =>
    `<select name="${name}" onchange="this.form.submit()" class="border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white">${opts.map(([v, l]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`).join('')}</select>`

  let lastMansion: any = null
  const body = rows.map((r) => {
    const first = r.mansion_number !== lastMansion
    lastMansion = r.mansion_number
    const mg = marginOf(r)
    const months = monthsOf(r.months)
    const notes = String(r.import_notes || '').split('\n').filter(Boolean)
    const mFull = r.mansion_name || r.mansion_name_raw || ''
    // 一覧では末尾の「管理組合」だけ外す（列を広く使うため。詳細画面・CSVは正式名のまま）
    const mName = listName(mFull)
    return `<tr class="contract-row border-t ${first ? 'border-gray-300' : 'border-gray-100'} hover:bg-blue-50 cursor-pointer" onclick="location.href='/contracts/${r.id}'">
      <td class="px-2 py-1.5 text-gray-500 text-xs whitespace-nowrap align-top">${first ? esc(r.mansion_number) : ''}</td>
      <td class="px-2 py-1.5 align-top whitespace-nowrap ${first ? 'font-semibold text-gray-800' : 'text-gray-300'}"${first && mFull !== mName ? ` title="${esc(mFull)}"` : ''}>${first ? esc(mName) : '〃'}</td>
      <td class="px-2 py-1.5 align-top"><div class="text-gray-800">${esc(r.work_name)}</div>${r.work_detail ? `<div class="text-[11px] text-gray-400 truncate max-w-[180px]" title="${esc(r.work_detail)}">${esc(r.work_detail)}</div>` : ''}</td>
      <td class="px-2 py-1.5 align-top text-gray-700 whitespace-nowrap max-w-[150px] truncate" title="${esc(r.vendor_name)}">${esc(r.vendor_name || '—')}</td>
      <td class="px-2 py-1.5 align-top">${typeBadge(r.contract_type)}<div class="text-[10px] text-gray-400 mt-0.5">${SOURCES[r.source] || ''}</div></td>
      <td class="px-2 py-1.5 align-top text-right tabular-nums whitespace-nowrap">${yen(r.cost_ex)}</td>
      <td class="px-2 py-1.5 align-top text-right tabular-nums whitespace-nowrap">${yen(r.billing_ex)}</td>
      <td class="px-2 py-1.5 align-top text-right tabular-nums whitespace-nowrap font-semibold ${mg.per === null ? 'text-gray-300' : mg.per <= 0 ? 'text-red-600 bg-red-50' : 'text-emerald-700'}">${mg.per === null ? '—' : yen(mg.per)}</td>
      <td class="px-2 py-1.5 align-top text-center tabular-nums">${esc(r.times_per_year ?? '—')}</td>
      <td class="px-2 py-1.5 align-top text-right tabular-nums whitespace-nowrap ${mg.year === null ? 'text-gray-300' : mg.year <= 0 ? 'text-red-600' : 'text-emerald-700'}">${mg.year === null ? '—' : yen(mg.year)}</td>
      <td class="px-2 py-1.5 align-top">${monthDots(months, r.fiscal_month)}</td>
      <td class="px-2 py-1.5 align-top whitespace-nowrap">${r.check_status === 'ok'
        ? '<span class="text-[11px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">✓ 確認済</span>'
        : `<span class="text-[11px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800" title="${esc(notes.join('\n'))}">要確認${notes.length ? ` ${notes.length}` : ''}</span>`}</td>
    </tr>`
  }).join('')

  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as any).toString()
  const content = `
  <div class="space-y-4">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <p class="text-xs text-gray-500">物件ごとの「作業・業者・金額・回数・実施月」の一覧です。金額は<b>税抜・1回あたり</b>。利幅は自動で計算します。</p>
      </div>
      <div class="flex gap-2">
        <a href="/contracts/export.csv${qs ? '?' + qs : ''}" class="px-3 py-1.5 text-sm border border-gray-300 rounded-md bg-white hover:bg-gray-50">⬇ Excel用(CSV)</a>
        ${canEdit(user) ? '<a href="/contracts/new" class="px-3 py-1.5 text-sm rounded-md bg-[#396999] text-white hover:bg-[#2E5580]">＋ 契約を追加</a>' : ''}
      </div>
    </div>

    <section id="contract-summary" class="grid grid-cols-2 md:grid-cols-5 gap-2">
      <a href="/contracts" class="bg-white border border-gray-100 rounded-xl p-3 shadow-sm hover:border-[#396999]"><div class="text-[11px] text-gray-500">登録件数</div><div class="text-xl font-bold text-gray-800">${total}<span class="text-xs font-normal ml-1">件</span></div></a>
      <a href="/contracts?status=todo" class="bg-white border border-amber-200 rounded-xl p-3 shadow-sm hover:border-amber-400"><div class="text-[11px] text-amber-700">要確認（未チェック）</div><div class="text-xl font-bold text-amber-700">${todo}<span class="text-xs font-normal ml-1">件</span></div><div class="text-[10px] text-gray-400">うちExcelに問題あり ${withNotes}件</div></a>
      <a href="/contracts?issue=nomargin" class="bg-white border border-red-200 rounded-xl p-3 shadow-sm hover:border-red-400"><div class="text-[11px] text-red-600">利幅なし・赤字</div><div class="text-xl font-bold text-red-600">${noMargin}<span class="text-xs font-normal ml-1">件</span></div></a>
      <a href="/contracts?type=motouke" class="bg-white border border-orange-200 rounded-xl p-3 shadow-sm hover:border-orange-400"><div class="text-[11px] text-orange-700">当社元請</div><div class="text-xl font-bold text-orange-700">${motouke.length}<span class="text-xs font-normal ml-1">件</span></div><div class="text-[10px] text-gray-400">年間請求 ${yen(motoukeSales)}円</div></a>
      <div class="bg-white border border-emerald-200 rounded-xl p-3 shadow-sm"><div class="text-[11px] text-emerald-700">元請の年間利幅（税抜）</div><div class="text-xl font-bold text-emerald-700">${yen(motoukeYear)}<span class="text-xs font-normal ml-1">円</span></div><div class="text-[10px] text-gray-400">${motoukeSales ? '利益率 ' + Math.round(motoukeYear / motoukeSales * 100) + '%' : ''}</div></div>
    </section>

    <form method="GET" id="contract-filter" class="bg-white border border-gray-100 rounded-xl p-3 shadow-sm flex flex-wrap items-center gap-2">
      <input type="text" name="q" value="${esc(f.q)}" placeholder="物件名・物件No・業者・作業で検索" class="border border-gray-300 rounded-md px-2 py-1.5 text-sm w-64">
      ${sel('source', f.source, [['', '元の業者：すべて'], ['yoshinaga', '吉永BSの代替'], ['sakura', '桜総合の代替'], ['manual', '手入力']])}
      ${sel('type', f.type, [['', '区分：すべて'], ...Object.entries(CONTRACT_TYPES).map(([k, v]) => [k, v.label] as [string, string])])}
      ${sel('status', f.status, [['', '確認：すべて'], ['todo', '要確認のみ'], ['ok', '確認済のみ']])}
      ${sel('issue', f.issue, [['', '問題：すべて'], ['notes', 'Excelに問題あり'], ['nomargin', '利幅なし・赤字']])}
      <button class="px-3 py-1.5 text-sm rounded-md bg-gray-700 text-white">検索</button>
      ${qs ? '<a href="/contracts" class="text-xs text-gray-500 underline">条件をクリア</a>' : ''}
      <span class="ml-auto text-xs text-gray-500">${rows.length}件表示</span>
    </form>

    <div class="bg-white rounded-xl shadow-sm border border-gray-100 overflow-x-auto">
      <table id="contract-table" class="w-full text-sm" data-colresize="contracts">
        <thead class="bg-gray-50 text-[11px] text-gray-500">
          <tr>
            <th class="px-2 py-2 text-left">No</th><th class="px-2 py-2 text-left">物件</th><th class="px-2 py-2 text-left">作業</th>
            <th class="px-2 py-2 text-left">新業者</th><th class="px-2 py-2 text-left">区分</th>
            <th class="px-2 py-2 text-right">業者金額</th><th class="px-2 py-2 text-right">組合請求等</th>
            <th class="px-2 py-2 text-right">利幅/回</th><th class="px-2 py-2">回/年</th><th class="px-2 py-2 text-right">年間利幅</th>
            <th class="px-2 py-2 text-left">実施月 <span class="font-normal">(赤枠=決算月)</span></th><th class="px-2 py-2 text-left">確認</th>
          </tr>
        </thead>
        <tbody>${body || '<tr><td colspan="12" class="px-4 py-10 text-center text-gray-400">該当する契約はありません</td></tr>'}</tbody>
      </table>
    </div>
  </div>`
  return c.html(layout('業者契約台帳', content, user))
})

// ============================================================
// CSV（Excelで開ける形）
// ============================================================
contracts.get('/export.csv', async (c) => {
  const rows = ((await c.env.DB.prepare(`
    SELECT vc.*, m.name AS mansion_name FROM vendor_contracts vc LEFT JOIN mansions m ON m.id = vc.mansion_id
    WHERE vc.is_active = 1 ORDER BY vc.mansion_number, vc.source, vc.work_name, vc.id
  `).all()).results || []) as any[]
  const cell = (v: any) => {
    const s = String(v ?? '')
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
  }
  const head = ['物件No', '物件名', '作業', '内訳', '新業者', '区分', '業者金額(税抜)', '組合請求等(税抜)', '業者金額(税込)', '組合請求等(税込)', '利幅/回', '回数/年', '年間利幅', '実施月', '決算月', '開始日', '元の業者', '確認', 'Excelの問題点', 'メモ']
  const lines = rows.map((r) => {
    const mg = marginOf(r)
    return [r.mansion_number, r.mansion_name || r.mansion_name_raw, r.work_name, r.work_detail, r.vendor_name,
      (CONTRACT_TYPES[r.contract_type] || CONTRACT_TYPES.unknown).label, r.cost_ex, r.billing_ex, withTax(r.cost_ex), withTax(r.billing_ex),
      mg.per, r.times_per_year, mg.year, monthsOf(r.months).map((m) => m + '月').join('・'), r.fiscal_month ? r.fiscal_month + '月' : '',
      r.start_date, SOURCES[r.source] || '', r.check_status === 'ok' ? '確認済' : '要確認', r.import_notes, r.note].map(cell).join(',')
  })
  const csv = '\uFEFF' + [head.join(','), ...lines].join('\r\n')
  const d = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)
  return new Response(csv, { headers: {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('業者契約台帳_' + d + '.csv')}`,
  } })
})

// ============================================================
// 詳細・編集
// ============================================================
async function renderForm(c: any, id: number | null) {
  const user = c.get('user')
  const db = c.env.DB
  let r: any = { contract_type: 'motouke', months: '', check_status: 'todo', source: 'manual' }
  if (id) {
    r = await db.prepare('SELECT vc.*, m.name AS mansion_name FROM vendor_contracts vc LEFT JOIN mansions m ON m.id = vc.mansion_id WHERE vc.id = ? AND vc.is_active = 1').bind(id).first()
    if (!r) return c.redirect('/contracts')
  }
  const mansions = ((await db.prepare('SELECT id, mansion_number, name FROM mansions WHERE is_active = 1 ORDER BY mansion_number').all()).results || []) as any[]
  const vendors = ((await db.prepare("SELECT DISTINCT vendor_name FROM vendor_contracts WHERE vendor_name IS NOT NULL AND vendor_name != '' AND is_active = 1 ORDER BY vendor_name").all()).results || []) as any[]
  const works = ((await db.prepare("SELECT DISTINCT work_name FROM vendor_contracts WHERE is_active = 1 ORDER BY work_name").all()).results || []) as any[]
  const logs = id ? (((await db.prepare('SELECT * FROM vendor_contract_logs WHERE contract_id = ? ORDER BY id DESC LIMIT 30').bind(id).all()).results || []) as any[]) : []
  const siblings = id && r.mansion_id ? (((await db.prepare('SELECT * FROM vendor_contracts WHERE mansion_id = ? AND id != ? AND is_active = 1 ORDER BY work_name').bind(r.mansion_id, id).all()).results || []) as any[]) : []
  const months = monthsOf(r.months)
  const notes = String(r.import_notes || '').split('\n').filter(Boolean)
  const editable = canEdit(user)
  const dis = editable ? '' : 'disabled'
  const inp = 'border border-gray-300 rounded-md px-2 py-1.5 text-sm w-full disabled:bg-gray-50'
  const typeInfo = CONTRACT_TYPES[r.contract_type] || CONTRACT_TYPES.unknown

  const content = `
  <div class="max-w-5xl space-y-4">
    <div class="flex items-center justify-between gap-2">
      <div>
        <a href="/contracts" class="text-xs text-[#396999] hover:underline">← 業者契約台帳</a>
        <h1 class="text-xl font-bold text-gray-800 mt-1">${id ? `${esc(r.mansion_number)} ${esc(r.mansion_name || r.mansion_name_raw)} ／ ${esc(r.work_name)}` : '契約を追加'}</h1>
      </div>
      ${id ? `<div>${r.check_status === 'ok'
        ? `<span class="text-sm px-2 py-1 rounded bg-emerald-100 text-emerald-800">✓ 確認済</span>`
        : '<span class="text-sm px-2 py-1 rounded bg-amber-100 text-amber-800">要確認</span>'}</div>` : ''}
    </div>

    ${notes.length ? `
    <section id="contract-import-notes" class="bg-amber-50 border border-amber-200 rounded-xl p-3">
      <p class="text-sm font-semibold text-amber-800">⚠ 串岡さんのExcelで見つかった問題点（${notes.length}件）</p>
      <ul class="list-disc ml-5 mt-1 text-sm text-amber-900 space-y-0.5">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
      <p class="text-[11px] text-amber-700 mt-1">直したら下の「保存して確認済にする」を押してください。（元：${esc(r.source_file || '')} ${esc(r.source_sheet || '')} ${r.source_row ? r.source_row + '行目' : ''}）</p>
    </section>` : (id && r.source_file ? `<p class="text-[11px] text-gray-400">元：${esc(r.source_file)} ${esc(r.source_sheet || '')} ${r.source_row ? r.source_row + '行目' : ''}</p>` : '')}

    <form method="POST" action="${id ? `/contracts/${id}` : '/contracts/new'}" id="contract-form" class="bg-white rounded-xl shadow-sm border border-gray-100 p-4 space-y-4">
      <div class="grid md:grid-cols-3 gap-3">
        <label class="block"><span class="text-xs text-gray-500">物件</span>
          <select name="mansion_id" required ${dis} class="${inp}">
            <option value="">選んでください</option>
            ${mansions.map((m) => `<option value="${m.id}" ${Number(r.mansion_id) === Number(m.id) ? 'selected' : ''}>${esc(m.mansion_number)} ${esc(m.name)}</option>`).join('')}
          </select>
          ${r.mansion_name_raw ? `<span class="text-[10px] text-gray-400">Excel上の名前：${esc(r.mansion_name_raw)}</span>` : ''}
        </label>
        <label class="block"><span class="text-xs text-gray-500">作業</span>
          <input name="work_name" required list="work-list" value="${esc(r.work_name)}" ${dis} class="${inp}">
          <datalist id="work-list">${works.map((w) => `<option value="${esc(w.work_name)}">`).join('')}</datalist>
        </label>
        <label class="block"><span class="text-xs text-gray-500">内訳（照明清掃・ガラス清掃 など）</span>
          <input name="work_detail" value="${esc(r.work_detail)}" ${dis} class="${inp}">
        </label>
        <label class="block"><span class="text-xs text-gray-500">新業者</span>
          <input name="vendor_name" list="vendor-list" value="${esc(r.vendor_name)}" ${dis} class="${inp}">
          <datalist id="vendor-list">${vendors.map((v) => `<option value="${esc(v.vendor_name)}">`).join('')}</datalist>
        </label>
        <label class="block"><span class="text-xs text-gray-500">区分</span>
          <select name="contract_type" id="contract-type" ${dis} class="${inp}">
            ${Object.entries(CONTRACT_TYPES).map(([k, v]) => `<option value="${k}" data-bill="${esc(v.billLabel)}" data-hint="${esc(v.hint)}" ${k === r.contract_type ? 'selected' : ''}>${v.label}</option>`).join('')}
          </select>
          <span id="type-hint" class="text-[10px] text-gray-400">${esc(typeInfo.hint)}</span>
        </label>
        <label class="block"><span class="text-xs text-gray-500">この業者になった日</span>
          <input type="date" name="start_date" value="${esc(r.start_date)}" ${dis} class="${inp}">
        </label>
      </div>

      <div class="grid md:grid-cols-4 gap-3 bg-gray-50 rounded-lg p-3">
        <label class="block"><span class="text-xs text-gray-500">新業者の金額（税抜・1回）</span>
          <input name="cost_ex" id="cost-ex" inputmode="numeric" value="${r.cost_ex ?? ''}" ${dis} class="${inp} text-right">
          <span class="text-[10px] text-gray-400">税込 <b id="cost-in">${yen(withTax(r.cost_ex))}</b> 円</span>
        </label>
        <label class="block"><span class="text-xs text-gray-500" id="bill-label">${esc(typeInfo.billLabel)}（税抜・1回）</span>
          <input name="billing_ex" id="billing-ex" inputmode="numeric" value="${r.billing_ex ?? ''}" ${dis} class="${inp} text-right">
          <span class="text-[10px] text-gray-400">税込 <b id="billing-in">${yen(withTax(r.billing_ex))}</b> 円</span>
        </label>
        <div><span class="text-xs text-gray-500">利幅（1回）</span><div id="margin-per" class="text-2xl font-bold tabular-nums">—</div><div id="margin-rate" class="text-[10px] text-gray-400"></div></div>
        <div><span class="text-xs text-gray-500">年間の利幅</span><div id="margin-year" class="text-2xl font-bold tabular-nums">—</div><div id="sales-year" class="text-[10px] text-gray-400"></div></div>
      </div>
      ${r.old_cost_ex != null || r.old_billing_ex != null || r.monthly_fee_ex != null ? `<p class="text-[11px] text-gray-500 -mt-2">参考（以前）：${r.old_cost_ex != null ? `旧業者の金額 ${yen(r.old_cost_ex)}円　` : ''}${r.old_billing_ex != null ? `旧・組合請求額 ${yen(r.old_billing_ex)}円　` : ''}${r.monthly_fee_ex != null ? `委託費月額 ${yen(r.monthly_fee_ex)}円` : ''}（税抜）</p>` : ''}

      <div class="grid md:grid-cols-4 gap-3 items-start">
        <div class="md:col-span-3"><span class="text-xs text-gray-500">実施月（押して選ぶ）</span>
          <div id="month-picker" class="flex flex-wrap gap-1 mt-1">
            ${Array.from({ length: 12 }, (_, i) => i + 1).map((m) => `<label class="cursor-pointer"><input type="checkbox" name="months" value="${m}" ${months.includes(m) ? 'checked' : ''} ${dis} class="peer sr-only month-cb"><span class="block w-10 text-center py-1 text-sm rounded border border-gray-300 peer-checked:bg-[#396999] peer-checked:text-white peer-checked:border-[#396999]">${m}月</span></label>`).join('')}
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2">
          <label class="block"><span class="text-xs text-gray-500">回数/年</span>
            <input name="times_per_year" id="times" inputmode="numeric" value="${r.times_per_year ?? ''}" ${dis} class="${inp} text-right">
            <span id="times-warn" class="text-[10px] text-red-600"></span>
          </label>
          <label class="block"><span class="text-xs text-gray-500">決算月</span>
            <select name="fiscal_month" ${dis} class="${inp}"><option value="">—</option>${Array.from({ length: 12 }, (_, i) => i + 1).map((m) => `<option value="${m}" ${Number(r.fiscal_month) === m ? 'selected' : ''}>${m}月</option>`).join('')}</select>
          </label>
        </div>
      </div>

      <label class="block"><span class="text-xs text-gray-500">メモ</span>
        <textarea name="note" rows="2" ${dis} class="${inp}">${esc(r.note)}</textarea>
      </label>

      ${editable ? `
      <div class="flex flex-wrap items-center gap-2 pt-2 border-t">
        <button type="submit" name="after" value="ok" class="px-4 py-2 rounded-md bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700">✓ 保存して確認済にする</button>
        <button type="submit" name="after" value="keep" class="px-4 py-2 rounded-md bg-[#396999] text-white text-sm hover:bg-[#2E5580]">保存（${id && r.check_status === 'ok' ? '確認済のまま' : '要確認のまま'}）</button>
        ${id && r.check_status === 'ok' ? '<button type="submit" name="after" value="todo" class="px-3 py-2 rounded-md border border-amber-300 text-amber-800 text-sm hover:bg-amber-50">保存して要確認に戻す</button>' : ''}
        <a href="/contracts" class="text-sm text-gray-500 underline ml-2">やめる</a>
        ${id ? `<button type="submit" formaction="/contracts/${id}/delete" onclick="return confirm('この契約を台帳から消しますか？')" class="ml-auto text-xs text-red-600 underline">この契約を消す</button>` : ''}
      </div>` : '<p class="text-xs text-gray-500">プレビュー中は見るだけです。</p>'}
    </form>

    ${siblings.length ? `
    <section id="contract-siblings" class="bg-white rounded-xl shadow-sm border border-gray-100 p-4">
      <h2 class="text-sm font-semibold text-gray-700 mb-2">同じ物件のほかの契約</h2>
      <table class="w-full text-sm"><tbody>
      ${siblings.map((s) => { const mg = marginOf(s); return `<tr class="border-t border-gray-100 hover:bg-blue-50 cursor-pointer" onclick="location.href='/contracts/${s.id}'">
        <td class="py-1.5 pr-2">${esc(s.work_name)}</td><td class="pr-2 text-gray-600">${esc(s.vendor_name || '—')}</td><td class="pr-2">${typeBadge(s.contract_type)}</td>
        <td class="pr-2 text-right tabular-nums">${yen(s.cost_ex)}</td><td class="pr-2 text-right tabular-nums">${yen(s.billing_ex)}</td>
        <td class="pr-2 text-right tabular-nums ${mg.per !== null && mg.per <= 0 ? 'text-red-600' : 'text-emerald-700'}">${mg.per === null ? '—' : yen(mg.per)}</td>
        <td>${monthDots(monthsOf(s.months), s.fiscal_month)}</td></tr>` }).join('')}
      </tbody></table>
    </section>` : ''}

    ${logs.length ? `
    <section id="contract-logs" class="bg-white rounded-xl shadow-sm border border-gray-100 p-4">
      <h2 class="text-sm font-semibold text-gray-700 mb-2">変更履歴</h2>
      <ul class="text-xs space-y-1.5">${logs.map((l) => `<li class="border-l-2 border-gray-200 pl-2"><span class="text-gray-400">${esc(jstStr(l.created_at))}</span> <b>${esc(l.user_name || '')}</b> ${esc(LOG_LABEL[l.action] || l.action)}${l.changes ? `<div class="text-gray-600 whitespace-pre-line">${esc(l.changes)}</div>` : ''}</li>`).join('')}</ul>
    </section>` : ''}
  </div>
  <script>
  (function () {
    function num(id) {
      var el = document.getElementById(id); if (!el) return null;
      var v = String(el.value).split(',').join('').split('円').join('').trim();
      if (v === '') return null;
      var x = parseInt(v, 10); return isNaN(x) ? null : x;
    }
    function yen(n) {
      if (n === null) return '—';
      var neg = n < 0, s = String(Math.abs(n)), out = '';
      for (var i = 0; i < s.length; i++) { if (i > 0 && (s.length - i) % 3 === 0) out += ','; out += s.charAt(i); }
      return (neg ? '-' : '') + out;
    }
    function tax(n) { return n === null ? null : n + Math.floor(n / 10); }
    function calc() {
      var cost = num('cost-ex'), bill = num('billing-ex'), times = num('times');
      var sel = document.getElementById('contract-type');
      var opt = sel.options[sel.selectedIndex];
      var type = sel.value;
      document.getElementById('bill-label').textContent = opt.getAttribute('data-bill') + '（税抜・1回）';
      document.getElementById('type-hint').textContent = opt.getAttribute('data-hint');
      document.getElementById('cost-in').textContent = yen(tax(cost));
      document.getElementById('billing-in').textContent = yen(tax(bill));
      var per = document.getElementById('margin-per'), yr = document.getElementById('margin-year');
      var rate = document.getElementById('margin-rate'), sales = document.getElementById('sales-year');
      var hasMargin = type === 'motouke' || type === 'itakunai' || type === 'shitauke';
      if (!hasMargin || cost === null || bill === null) {
        per.textContent = '—'; yr.textContent = '—'; per.className = yr.className = 'text-2xl font-bold tabular-nums text-gray-300';
        rate.textContent = hasMargin ? '' : '組合直接のため当社の利幅はありません'; sales.textContent = '';
      } else {
        var m = bill - cost, color = m <= 0 ? ' text-red-600' : ' text-emerald-700';
        per.textContent = yen(m) + '円'; per.className = 'text-2xl font-bold tabular-nums' + color;
        rate.textContent = bill ? '利益率 ' + Math.round(m / bill * 100) + '%' + (m <= 0 ? '　⚠ 利幅がありません' : '') : '';
        if (times) { yr.textContent = yen(m * times) + '円'; sales.textContent = '年間請求 ' + yen(bill * times) + '円（' + times + '回）'; }
        else { yr.textContent = '—'; sales.textContent = '回数を入れると計算します'; }
        yr.className = 'text-2xl font-bold tabular-nums' + color;
      }
      var checked = document.querySelectorAll('.month-cb:checked').length;
      var warn = document.getElementById('times-warn');
      warn.textContent = (checked && times !== null && checked !== times) ? '実施月は' + checked + 'か所です' : '';
    }
    var form = document.getElementById('contract-form');
    form.addEventListener('input', calc);
    form.addEventListener('change', function (e) {
      if (e.target && e.target.classList && e.target.classList.contains('month-cb')) {
        var n = document.querySelectorAll('.month-cb:checked').length;
        if (n) document.getElementById('times').value = n;
      }
      calc();
    });
    calc();
  })();
  </script>`
  return c.html(layout(id ? '業者契約台帳（詳細）' : '業者契約台帳（追加）', content, user))
}

const LOG_LABEL: Record<string, string> = { create: '追加しました', update: '変更しました', check: '確認済にしました', uncheck: '要確認に戻しました', delete: '消しました' }
function jstStr(utc: any): string {
  if (!utc) return ''
  const d = new Date(String(utc).replace(' ', 'T') + 'Z')
  if (isNaN(d.getTime())) return String(utc)
  const j = new Date(d.getTime() + 9 * 3600 * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${j.getUTCFullYear()}/${p(j.getUTCMonth() + 1)}/${p(j.getUTCDate())} ${p(j.getUTCHours())}:${p(j.getUTCMinutes())}`
}

contracts.get('/new', (c) => renderForm(c, null))
contracts.get('/:id{[0-9]+}', (c) => renderForm(c, parseInt(c.req.param('id'))))

// フォームの値 → 保存する値
async function readForm(c: any) {
  const b = await c.req.parseBody({ all: true }) as any
  const int = (v: any) => {
    const s = String(v ?? '').replace(/[,円\s]/g, '').replace(/[０-９]/g, (d: string) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    if (s === '') return null
    const n = parseInt(s, 10)
    return isNaN(n) ? null : n
  }
  const str = (v: any) => { const s = String(v ?? '').trim(); return s === '' ? null : s }
  const ms = ([] as any[]).concat(b.months || []).map((x) => parseInt(x, 10)).filter((x) => x >= 1 && x <= 12).sort((a, z) => a - z)
  const type = CONTRACT_TYPES[String(b.contract_type)] ? String(b.contract_type) : 'unknown'
  return {
    after: String(b.after || 'keep'),
    vals: {
      mansion_id: int(b.mansion_id),
      work_name: str(b.work_name) || '（作業名なし）',
      work_detail: str(b.work_detail),
      vendor_name: str(b.vendor_name),
      contract_type: type,
      cost_ex: int(b.cost_ex),
      billing_ex: int(b.billing_ex),
      times_per_year: int(b.times_per_year) ?? (ms.length || null),
      months: ms.length ? ms.join(',') : null,
      fiscal_month: int(b.fiscal_month),
      start_date: str(b.start_date),
      note: str(b.note),
    } as Record<string, any>,
  }
}
const FIELD_LABEL: Record<string, string> = {
  mansion_id: '物件', work_name: '作業', work_detail: '内訳', vendor_name: '新業者', contract_type: '区分',
  cost_ex: '業者金額', billing_ex: '組合請求等', times_per_year: '回数', months: '実施月', fiscal_month: '決算月', start_date: '開始日', note: 'メモ',
}
function showVal(k: string, v: any): string {
  if (v === null || v === undefined || v === '') return '（空）'
  if (k === 'contract_type') return (CONTRACT_TYPES[v] || CONTRACT_TYPES.unknown).label
  if (k === 'cost_ex' || k === 'billing_ex') return yen(v) + '円'
  if (k === 'months') return monthsOf(v).map((m) => m + '月').join('・')
  if (k === 'fiscal_month') return v + '月'
  return String(v)
}
async function mansionNumber(db: D1Database, id: any): Promise<any> {
  if (!id) return null
  const m = await db.prepare('SELECT mansion_number FROM mansions WHERE id = ?').bind(id).first() as any
  return m ? m.mansion_number : null
}

contracts.post('/new', async (c) => {
  const user = (c as any).get('user')
  if (!canEdit(user)) return c.redirect('/contracts')
  const db = c.env.DB
  const { after, vals } = await readForm(c)
  const mno = await mansionNumber(db, vals.mansion_id)
  const keys = Object.keys(vals)
  const res = await db.prepare(`INSERT INTO vendor_contracts (${keys.join(', ')}, mansion_number, source, check_status, checked_by, checked_at, created_by, updated_by)
    VALUES (${keys.map(() => '?').join(', ')}, ?, 'manual', ?, ?, ${after === 'ok' ? "datetime('now')" : 'NULL'}, ?, ?)`)
    .bind(...keys.map((k) => vals[k]), mno, after === 'ok' ? 'ok' : 'todo', after === 'ok' ? user.uid : null, user.uid, user.uid).run()
  const id = res.meta.last_row_id
  await db.prepare('INSERT INTO vendor_contract_logs (contract_id, user_id, user_name, action) VALUES (?, ?, ?, ?)').bind(id, user.uid, user.name, 'create').run()
  return c.redirect(`/contracts/${id}`)
})

contracts.post('/:id{[0-9]+}', async (c) => {
  const user = (c as any).get('user')
  const id = parseInt(c.req.param('id'))
  if (!canEdit(user)) return c.redirect(`/contracts/${id}`)
  const db = c.env.DB
  const cur = await db.prepare('SELECT * FROM vendor_contracts WHERE id = ? AND is_active = 1').bind(id).first() as any
  if (!cur) return c.redirect('/contracts')
  const { after, vals } = await readForm(c)
  const changes: string[] = []
  for (const k of Object.keys(vals)) {
    const a = cur[k] ?? null, b = vals[k] ?? null
    if (String(a ?? '') !== String(b ?? '')) changes.push(`${FIELD_LABEL[k] || k}: ${showVal(k, a)} → ${showVal(k, b)}`)
  }
  const mno = await mansionNumber(db, vals.mansion_id)
  const keys = Object.keys(vals)
  let statusSql = ''
  const sp: any[] = []
  if (after === 'ok' && cur.check_status !== 'ok') { statusSql = ", check_status = 'ok', checked_by = ?, checked_at = datetime('now')"; sp.push(user.uid) }
  if (after === 'todo' && cur.check_status === 'ok') { statusSql = ", check_status = 'todo', checked_by = NULL, checked_at = NULL" }
  if (changes.length || statusSql) {
    await db.prepare(`UPDATE vendor_contracts SET ${keys.map((k) => `${k} = ?`).join(', ')}, mansion_number = ?, updated_by = ?, updated_at = datetime('now')${statusSql} WHERE id = ?`)
      .bind(...keys.map((k) => vals[k]), mno, user.uid, ...sp, id).run()
  }
  if (changes.length) await db.prepare('INSERT INTO vendor_contract_logs (contract_id, user_id, user_name, action, changes) VALUES (?, ?, ?, ?, ?)').bind(id, user.uid, user.name, 'update', changes.join('\n')).run()
  if (statusSql) await db.prepare('INSERT INTO vendor_contract_logs (contract_id, user_id, user_name, action) VALUES (?, ?, ?, ?)').bind(id, user.uid, user.name, after === 'ok' ? 'check' : 'uncheck').run()
  // 確認済にしたら、一覧の続き（次の要確認）へ戻れるように一覧へ
  if (after === 'ok') {
    const next = await db.prepare("SELECT id FROM vendor_contracts WHERE is_active = 1 AND check_status != 'ok' AND (mansion_number > ? OR (mansion_number = ? AND id > ?)) ORDER BY mansion_number, id LIMIT 1").bind(cur.mansion_number ?? 0, cur.mansion_number ?? 0, id).first() as any
    return c.redirect(next ? `/contracts/${next.id}` : '/contracts?status=todo')
  }
  return c.redirect(`/contracts/${id}`)
})

contracts.post('/:id{[0-9]+}/delete', async (c) => {
  const user = (c as any).get('user')
  const id = parseInt(c.req.param('id'))
  if (!canEdit(user)) return c.redirect(`/contracts/${id}`)
  await c.env.DB.prepare("UPDATE vendor_contracts SET is_active = 0, updated_by = ?, updated_at = datetime('now') WHERE id = ?").bind(user.uid, id).run()
  await c.env.DB.prepare('INSERT INTO vendor_contract_logs (contract_id, user_id, user_name, action) VALUES (?, ?, ?, ?)').bind(id, user.uid, user.name, 'delete').run()
  return c.redirect('/contracts')
})

export default contracts
