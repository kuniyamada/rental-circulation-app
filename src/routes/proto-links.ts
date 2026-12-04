/**
 * 試作：回覧と業者契約台帳をつなぐ（山崎さん 049 だけ。/proto の中なので、ほかの人は「見つかりません」）
 *   /proto/links            一覧（未処理・つないだ・対象外・台帳にない）。強い候補は「これでOK」で1回でつなげる
 *   /proto/links/:id        1件：台帳の候補を見比べて、つなぐ／対象外／台帳にない を決める（複数行もつなげる）
 *   POST /proto/links/bulk  強い候補（60点以上で、2番目と差があるもの）をまとめてつなぐ
 *   つないだ結果（contract_links）は、次の段階の年間推移表（予定→実績）の「実績」になる
 */
import { Hono } from 'hono'
import { layout } from './layout'
import { jst } from '../lib/notify-log'
import { CONTRACT_TYPES } from './contracts'
import { scoreCandidates, candLevel, outOfScopeHint, defaultMonth, type LinkApp, type LinkContract, type Cand } from '../lib/contract-link'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const links = new Hono<{ Bindings: Bindings }>()

const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
const yen = (n: any) => (n === null || n === undefined || n === '' || !isFinite(Number(n))) ? '—' : Math.round(Number(n)).toLocaleString()
const STATUS_JA: Record<string, string> = { circulating: '回覧中', on_hold: '保留中', returned: '差し戻し', completed: '完了', rejected: '否決' }
const short = (n: any) => String(n || '').replace(' 管理組合', '').replace('管理組合', '').trim()
const no3 = (n: any) => n != null && n !== '' ? String(n).padStart(3, '0') : ''

type App = LinkApp & { application_number: string; status: string; mansion_number: any; mansion_name: string | null; applicant: string | null; inv1: number | null }
type LinkRow = { id: number; application_id: number; contract_id: number | null; status: string; work_month: string | null; amount: number | null; score: number | null; note: string | null }

// 対象：台帳にある物件の回覧（テスト・取り下げ・再申請前の古いもの・元請B（Aで見る）を除く）
async function loadApps(db: D1Database, id?: number): Promise<App[]> {
  return (await db.prepare(`
    SELECT a.id, a.application_number, a.status, a.mansion_id, a.account_item, a.title, a.remarks, a.vendor_name, a.invoice_amount,
      a.payment_target, a.td_type, a.created_at, m.mansion_number, m.name AS mansion_name, u.name AS applicant,
      (SELECT t.id FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1' ORDER BY t.id DESC LIMIT 1) AS inv1
    FROM applications a
    LEFT JOIN mansions m ON m.id = a.mansion_id
    LEFT JOIN users u ON u.id = a.applicant_id
    WHERE COALESCE(a.is_test, 0) = 0 AND a.status <> 'withdrawn'
      ${id ? 'AND a.id = ?' : ''}
      AND NOT EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = a.id AND s.payment_target = a.payment_target AND COALESCE(s.td_type, '') = COALESCE(a.td_type, ''))
      AND NOT (a.payment_target = 'kumiai' AND EXISTS (SELECT 1 FROM applications o WHERE o.id = a.original_application_id AND o.td_type = 'motouke'))
      AND a.mansion_id IN (SELECT mansion_id FROM vendor_contracts WHERE is_active = 1 AND mansion_id IS NOT NULL)
    ORDER BY a.id DESC
  `).bind(...(id ? [id] : [])).all()).results as any[]
}
async function loadContracts(db: D1Database, mansionId?: number): Promise<LinkContract[]> {
  return (await db.prepare(`SELECT id, mansion_id, work_name, work_detail, vendor_name, contract_type, cost_ex, billing_ex, times_per_year, months, check_status
    FROM vendor_contracts WHERE is_active = 1 AND mansion_id IS NOT NULL ${mansionId ? 'AND mansion_id = ?' : ''} ORDER BY id`).bind(...(mansionId ? [mansionId] : [])).all()).results as any[]
}
async function loadLinks(db: D1Database, appId?: number): Promise<LinkRow[]> {
  return (await db.prepare(`SELECT * FROM contract_links ${appId ? 'WHERE application_id = ?' : ''} ORDER BY id`).bind(...(appId ? [appId] : [])).all()).results as any[]
}

type State = 'linked' | 'out' | 'missing' | 'strong' | 'weak' | 'none'
function stateOf(ls: LinkRow[], top: Cand | undefined): State {
  if (ls.some((l) => l.status === 'linked')) return 'linked'
  if (ls.some((l) => l.status === 'missing')) return 'missing'
  if (ls.some((l) => l.status === 'out')) return 'out'
  return candLevel(top?.score)
}
const STATE_LABEL: Record<State, { label: string; cls: string }> = {
  strong:  { label: '候補あり（強）', cls: 'bg-emerald-100 text-emerald-800' },
  weak:    { label: '候補あり（弱）', cls: 'bg-amber-100 text-amber-800' },
  none:    { label: '候補なし', cls: 'bg-gray-100 text-gray-600' },
  linked:  { label: '✅ つないだ', cls: 'bg-[#D5E5F2] text-[#2E5580]' },
  out:     { label: '対象外', cls: 'bg-gray-100 text-gray-500' },
  missing: { label: '⚠ 台帳にない', cls: 'bg-red-100 text-red-700' },
}

function typeBadge(t: string): string {
  const ct = (CONTRACT_TYPES as any)[t] || CONTRACT_TYPES.unknown
  return `<span class="inline-block text-[10px] px-1.5 py-0.5 rounded border ${ct.cls}">${esc(ct.label)}</span>`
}
function contractLine(c: LinkContract): string {
  return `${esc(c.work_name)}${c.work_detail ? `<span class="text-gray-400">（${esc(c.work_detail)}）</span>` : ''}・${esc(c.vendor_name || '業者未定')} ${typeBadge(c.contract_type)}`
}
function reasons(x: Cand, app: App): string {
  const tag = (ok: boolean | null, text: string) => `<span class="inline-block mr-1 mb-0.5 px-1.5 py-0.5 rounded text-[10px] ${ok === true ? 'bg-emerald-50 text-emerald-700' : ok === false ? 'bg-red-50 text-red-600' : 'bg-gray-50 text-gray-400'}">${ok === true ? '◯' : ok === false ? '✕' : '－'} ${text}</span>`
  const amt = x.expected
    ? `金額 ${x.side === 'billing' ? '組合請求' : '業者'}×1.1＝${yen(x.expected)}${app.invoice_amount ? ' / 回覧 ' + yen(app.invoice_amount) : ''}`
    : `金額（台帳に${x.side === 'billing' ? '組合請求額' : '業者の金額'}なし）`
  return tag(x.work, '作業') + tag(x.vendor ? true : null, x.vendor === 'td' ? '当社からの請求' : '業者') + tag(x.amount === 'exact' ? true : x.amount === 'near' ? null : (x.expected && app.invoice_amount ? false : null), amt) + tag(x.month, '実施月 ' + esc(x.c.months || '－'))
}

// つなぎを置き換える
async function replaceLinks(db: D1Database, appId: number, uid: number, rows: { contract_id: number | null; status: string; work_month: string | null; amount: number | null; score: number | null; note: string | null }[]) {
  await db.prepare('DELETE FROM contract_links WHERE application_id = ?').bind(appId).run()
  for (const r of rows) {
    await db.prepare('INSERT INTO contract_links (application_id, contract_id, status, work_month, amount, score, note, linked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(appId, r.contract_id, r.status, r.work_month, r.amount, r.score, r.note, uid).run()
  }
}

// 強い候補：60点以上で、2番目より15点以上高い
function clearTop(cs: Cand[]): Cand | null {
  const t = cs[0]
  if (!t || t.score < 60) return null
  if (cs[1] && cs[1].score > t.score - 15) return null
  return t
}

// ============================================================
// 一覧
// ============================================================
links.get('/', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const [apps, contracts, ls] = await Promise.all([loadApps(db), loadContracts(db), loadLinks(db)])
  const byApp = new Map<number, LinkRow[]>()
  for (const l of ls) { const a = byApp.get(l.application_id) || []; a.push(l); byApp.set(l.application_id, a) }
  const cById = new Map(contracts.map((x) => [x.id, x]))
  const rows = apps.map((a) => {
    const cs = scoreCandidates(a, contracts)
    const mine = byApp.get(a.id) || []
    return { a, cs, top: cs[0], clear: clearTop(cs), links: mine, state: stateOf(mine, cs[0]) }
  })
  const tab = (c.req.query('tab') || 'todo') as string
  const q = (c.req.query('q') || '').trim()
  const count = (f: (r: typeof rows[0]) => boolean) => rows.filter(f).length
  const isTodo = (s: State) => s === 'strong' || s === 'weak' || s === 'none'
  const shown = rows.filter((r) => {
    if (tab === 'todo' && !isTodo(r.state)) return false
    if (tab === 'cand' && !(r.state === 'strong' || r.state === 'weak')) return false
    if (tab === 'linked' && r.state !== 'linked') return false
    if (tab === 'missing' && r.state !== 'missing') return false
    if (tab === 'out' && r.state !== 'out') return false
    if (q) {
      const hay = [r.a.application_number, r.a.mansion_name, r.a.vendor_name, r.a.account_item, String(r.a.mansion_number ?? '')].join(' ')
      if (!hay.includes(q)) return false
    }
    return true
  })
  const bulkN = rows.filter((r) => isTodo(r.state) && r.clear).length
  const tabBtn = (v: string, label: string, n: number) => `<a href="/proto/links?tab=${v}${q ? '&q=' + encodeURIComponent(q) : ''}" class="px-3 py-1.5 rounded-full text-xs border ${tab === v ? 'bg-[#396999] text-white border-[#396999]' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}">${label} <b>${n}</b></a>`
  const msg = c.req.query('bulk') != null ? `<div class="bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm rounded-lg px-4 py-2">✅ ${esc(c.req.query('bulk'))}件をつなぎました</div>`
    : c.req.query('saved') ? '<div class="bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm rounded-lg px-4 py-2">✅ 保存しました</div>' : ''

  const content = `
  <div class="max-w-screen-2xl mx-auto space-y-4">
    <div class="flex items-start justify-between gap-3 flex-wrap">
      <div>
        <h2 class="text-xl font-bold text-gray-800">🔗 回覧と台帳のつなぎ <span class="ml-2 align-middle text-[11px] font-semibold bg-purple-100 text-purple-700 border border-purple-200 px-2 py-0.5 rounded-full">試作・山崎さんだけに表示</span></h2>
        <p class="text-sm text-gray-500 mt-1">業者契約台帳にある物件の回覧を、台帳のどの行（作業×業者）の実績かにつなぎます。アプリが作業・業者・金額・実施月から候補を出すので、確かめて決めてください。つないだ結果が、年間推移表（予定→実績）の「実績」になります。</p>
      </div>
      ${bulkN ? `<form method="POST" action="/proto/links/bulk" onsubmit="return confirm('強い候補（60点以上で、ほかの候補と差があるもの）${bulkN}件を、まとめてつなぎます。よろしいですか？（あとから1件ずつ直せます）')"><button class="text-sm px-3 py-2 bg-emerald-600 text-white rounded-lg font-semibold hover:bg-emerald-700">✅ 強い候補 ${bulkN}件をまとめてつなぐ</button></form>` : ''}
    </div>
    ${msg}
    <div class="flex items-center gap-2 flex-wrap">
      ${tabBtn('todo', '未処理', count((r) => isTodo(r.state)))}
      ${tabBtn('cand', 'うち候補あり', count((r) => r.state === 'strong' || r.state === 'weak'))}
      ${tabBtn('linked', 'つないだ', count((r) => r.state === 'linked'))}
      ${tabBtn('missing', '台帳にない', count((r) => r.state === 'missing'))}
      ${tabBtn('out', '対象外', count((r) => r.state === 'out'))}
      ${tabBtn('all', 'すべて', rows.length)}
      <form method="GET" action="/proto/links" class="ml-auto flex items-center gap-2">
        <input type="hidden" name="tab" value="${esc(tab)}">
        <input type="text" name="q" value="${esc(q)}" placeholder="物件・業者・科目・申請番号" class="w-60 px-3 py-1.5 border border-gray-300 rounded-lg text-sm">
        <button class="px-3 py-1.5 bg-[#396999] text-white rounded-lg text-sm">検索</button>
      </form>
    </div>
    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-x-auto">
      <table class="w-full text-sm" data-colresize="proto-links">
        <thead class="bg-gray-50 text-xs text-gray-500">
          <tr>
            <th class="px-3 py-2 text-left">回覧</th>
            <th class="px-3 py-2 text-left">物件</th>
            <th class="px-3 py-2 text-left">科目・業者</th>
            <th class="px-3 py-2 text-right">請求金額</th>
            <th class="px-3 py-2 text-left">状態</th>
            <th class="px-3 py-2 text-left">台帳の行（いちばんの候補／つないだ行）</th>
            <th class="px-3 py-2"></th>
          </tr>
        </thead>
        <tbody class="divide-y divide-gray-100">
          ${shown.map((r) => {
            const st = STATE_LABEL[r.state]
            let right = ''
            if (r.state === 'linked') {
              right = r.links.filter((l) => l.status === 'linked').map((l) => { const ct = l.contract_id ? cById.get(l.contract_id) : null; return `<div>${ct ? contractLine(ct) : '（台帳の行が見つかりません）'} <span class="text-xs text-gray-500">${esc(l.work_month || '')}${l.amount != null ? '・' + yen(l.amount) + '円' : ''}</span></div>` }).join('')
            } else if (r.state === 'out' || r.state === 'missing') {
              const n = r.links.find((l) => l.note)?.note
              right = n ? `<span class="text-xs text-gray-500">📝 ${esc(n)}</span>` : ''
            } else if (r.top && r.top.score >= 30) {
              right = `<div>${contractLine(r.top.c)} <span class="text-xs font-bold ${r.top.score >= 60 ? 'text-emerald-700' : 'text-amber-700'}">${r.top.score}点</span></div><div class="mt-0.5">${reasons(r.top, r.a)}</div>`
            } else {
              const h = outOfScopeHint(r.a)
              right = `<span class="text-xs text-gray-400">${h ? `「${esc(h)}」は台帳の作業ではなさそうです（対象外の候補）` : '合う行が見つかりません'}</span>`
            }
            const quick = (r.state === 'strong' || r.state === 'weak') && r.top
              ? `<form method="POST" action="/proto/links/${r.a.id}/quick" class="inline"><input type="hidden" name="contract_id" value="${r.top.c.id}"><button class="text-xs px-2 py-1 ${r.state === 'strong' ? 'bg-emerald-600 text-white hover:bg-emerald-700' : 'bg-white border border-emerald-500 text-emerald-700 hover:bg-emerald-50'} rounded whitespace-nowrap">これでOK</button></form>`
              : (r.state === 'none' && outOfScopeHint(r.a))
                ? `<form method="POST" action="/proto/links/${r.a.id}/quick-out" class="inline"><button class="text-xs px-2 py-1 bg-white border border-gray-300 text-gray-600 hover:bg-gray-50 rounded whitespace-nowrap">対象外にする</button></form>` : ''
            return `
          <tr class="align-top">
            <td class="px-3 py-2 whitespace-nowrap"><a href="/applications/${r.a.id}" class="text-[#396999] hover:underline">${esc(r.a.application_number)}</a><div class="text-[11px] text-gray-400">${esc(jst(r.a.created_at, 10))}・${esc(STATUS_JA[r.a.status] || r.a.status)}</div></td>
            <td class="px-3 py-2"><span class="text-gray-400 text-xs mr-1">${no3(r.a.mansion_number)}</span>${esc(short(r.a.mansion_name))}</td>
            <td class="px-3 py-2 text-xs"><div class="text-gray-700">${esc(r.a.account_item || (r.a.td_type === 'motouke' ? '（元請）' : r.a.td_type === 'ittaku' ? '（委託内）' : '科目なし'))}</div><div class="text-gray-500 truncate max-w-[200px]" title="${esc(r.a.vendor_name)}">${esc(r.a.vendor_name || '')}</div></td>
            <td class="px-3 py-2 text-right whitespace-nowrap tabular-nums">${yen(r.a.invoice_amount)}</td>
            <td class="px-3 py-2"><span class="inline-block text-[11px] px-2 py-0.5 rounded-full whitespace-nowrap ${st.cls}">${st.label}</span></td>
            <td class="px-3 py-2 text-xs">${right}</td>
            <td class="px-3 py-2 text-right whitespace-nowrap space-x-1">${quick}<a href="/proto/links/${r.a.id}" class="text-xs px-2 py-1 bg-[#EEF4FA] text-[#396999] rounded hover:bg-[#D5E5F2]">開く</a></td>
          </tr>`
          }).join('') || '<tr><td colspan="7" class="px-3 py-8 text-center text-gray-400">該当する回覧はありません</td></tr>'}
        </tbody>
      </table>
    </section>
    <p class="text-xs text-gray-400">※ 点数＝作業が合う40・業者が合う30（当社からの請求は10）・金額が合う30（1割以内は10）・実施月10。修繕・保険など台帳の作業ではなさそうな科目は候補にしません。「これでOK」は実施月を回覧の月（台帳の実施月に近い月）にしてつなぎます。台帳がある物件の回覧だけが対象です。</p>
  </div>`
  return c.html(layout('回覧と台帳のつなぎ（試作）', content, user))
})

// まとめてつなぐ（強い候補だけ）
links.post('/bulk', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const [apps, contracts, ls] = await Promise.all([loadApps(db), loadContracts(db), loadLinks(db)])
  const done = new Set(ls.map((l) => l.application_id))
  let n = 0
  for (const a of apps) {
    if (done.has(a.id)) continue
    const t = clearTop(scoreCandidates(a, contracts))
    if (!t) continue
    await replaceLinks(db, a.id, user.real_uid || user.uid, [{ contract_id: t.c.id, status: 'linked', work_month: t.defMonth, amount: null, score: t.score, note: null }])
    n++
  }
  return c.redirect(`/proto/links?bulk=${n}`)
})

// 一覧の「これでOK」
links.post('/:id/quick', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const id = parseInt(c.req.param('id')) || 0
  const app = (await loadApps(db, id))[0]
  if (!app) return c.notFound()
  const body = await c.req.parseBody() as any
  const cid = parseInt(String(body.contract_id || '')) || 0
  const cand = scoreCandidates(app, await loadContracts(db, app.mansion_id)).find((x) => x.c.id === cid)
  if (!cand) return c.redirect('/proto/links')
  await replaceLinks(db, id, user.real_uid || user.uid, [{ contract_id: cid, status: 'linked', work_month: cand.defMonth, amount: null, score: cand.score, note: null }])
  return c.redirect(c.req.header('Referer')?.includes('/proto/links') ? String(c.req.header('Referer')) : '/proto/links')
})

// 一覧の「対象外にする」
links.post('/:id/quick-out', async (c) => {
  const user = (c as any).get('user')
  const id = parseInt(c.req.param('id')) || 0
  const app = (await loadApps(c.env.DB, id))[0]
  if (!app) return c.notFound()
  await replaceLinks(c.env.DB, id, user.real_uid || user.uid, [{ contract_id: null, status: 'out', work_month: null, amount: null, score: null, note: null }])
  return c.redirect(c.req.header('Referer')?.includes('/proto/links') ? String(c.req.header('Referer')) : '/proto/links')
})

// ============================================================
// 1件
// ============================================================
links.get('/:id', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const id = parseInt(c.req.param('id')) || 0
  const app = (await loadApps(db, id))[0]
  if (!app) return c.notFound()
  const contracts = await loadContracts(db, app.mansion_id)
  const cs = scoreCandidates(app, contracts)
  const mine = await loadLinks(db, id)
  const linkedBy = new Map(mine.filter((l) => l.status === 'linked' && l.contract_id).map((l) => [l.contract_id as number, l]))
  const st = stateOf(mine, cs[0])
  const note = mine.find((l) => l.note)?.note || ''
  const hint = outOfScopeHint(app)

  const content = `
  <div class="max-w-5xl mx-auto space-y-4">
    <a href="/proto/links" class="text-sm text-gray-500 hover:underline">← 回覧と台帳のつなぎへ</a>
    <section class="bg-white rounded-xl border border-gray-100 shadow-sm p-5">
      <div class="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 class="text-lg font-bold text-gray-800">${esc(app.application_number)} <span class="ml-1 inline-block text-[11px] px-2 py-0.5 rounded-full align-middle ${STATE_LABEL[st].cls}">${STATE_LABEL[st].label}</span></h2>
          <p class="text-sm text-gray-600 mt-1"><span class="text-gray-400">${no3(app.mansion_number)}</span> ${esc(short(app.mansion_name))}　／　${esc(app.account_item || (app.td_type === 'motouke' ? '元請' : app.td_type === 'ittaku' ? '委託内' : '科目なし'))}　／　${esc(app.vendor_name || '業者不明')}　／　<b>${yen(app.invoice_amount)}円</b>（税込）</p>
          <p class="text-xs text-gray-400 mt-0.5">回覧 ${esc(jst(app.created_at, 10))}・${esc(STATUS_JA[app.status] || app.status)}・申請者 ${esc(app.applicant || '')}${app.remarks ? '・備考：' + esc(String(app.remarks).slice(0, 80)) : ''}</p>
        </div>
        <div class="flex gap-2">
          ${app.inv1 ? `<a href="/applications/files/${app.inv1}" target="_blank" class="text-xs px-3 py-1.5 bg-[#EEF4FA] text-[#396999] rounded-lg hover:bg-[#D5E5F2]">📄 請求書を開く</a>` : ''}
          <a href="/applications/${app.id}" class="text-xs px-3 py-1.5 border border-gray-300 rounded-lg text-gray-600 hover:bg-gray-50">申請の詳細</a>
        </div>
      </div>
    </section>

    <form method="POST" action="/proto/links/${app.id}" class="space-y-4">
      <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-x-auto">
        <div class="px-4 py-3 border-b border-gray-100">
          <h3 class="text-sm font-bold text-gray-700">この物件の台帳の行（${contracts.length}行）</h3>
          <p class="text-xs text-gray-500">この回覧が実績になる行に ☑ を付けてください。1枚の請求書に複数の作業が入っているときは、複数選べます（そのときは行ごとの金額を入れてください。空なら台帳の金額×1.1を使います）。</p>
        </div>
        <table class="w-full text-sm">
          <thead class="bg-gray-50 text-xs text-gray-500">
            <tr><th class="px-3 py-2 w-10"></th><th class="px-3 py-2 text-left">作業・業者・区分</th><th class="px-3 py-2 text-right">業者（税抜）</th><th class="px-3 py-2 text-right">組合請求（税抜）</th><th class="px-3 py-2 text-left">実施月</th><th class="px-3 py-2 text-left">合い方</th><th class="px-3 py-2 text-right">点数</th><th class="px-3 py-2 text-left">実績の月</th><th class="px-3 py-2 text-left">金額（税込）</th></tr>
          </thead>
          <tbody class="divide-y divide-gray-100">
            ${cs.map((x) => {
              const l = linkedBy.get(x.c.id)
              const checked = !!l || (st !== 'linked' && st !== 'out' && st !== 'missing' && x === clearTop(cs))
              return `
            <tr class="align-top ${l ? 'bg-[#EEF4FA]' : ''}">
              <td class="px-3 py-2"><input type="checkbox" name="cid" value="${x.c.id}" ${checked ? 'checked' : ''} class="w-4 h-4"></td>
              <td class="px-3 py-2">${contractLine(x.c)} <a href="/contracts/${x.c.id}" target="_blank" class="text-[11px] text-[#396999] hover:underline ml-1">台帳</a></td>
              <td class="px-3 py-2 text-right tabular-nums">${yen(x.c.cost_ex)}</td>
              <td class="px-3 py-2 text-right tabular-nums">${yen(x.c.billing_ex)}</td>
              <td class="px-3 py-2 text-xs whitespace-nowrap">${esc(x.c.months || '－')}${x.c.times_per_year ? `<span class="text-gray-400">（年${x.c.times_per_year}回）</span>` : ''}</td>
              <td class="px-3 py-2">${reasons(x, app)}</td>
              <td class="px-3 py-2 text-right font-bold ${x.score >= 60 ? 'text-emerald-700' : x.score >= 30 ? 'text-amber-700' : 'text-gray-300'}">${x.score}</td>
              <td class="px-3 py-2"><input type="month" name="month_${x.c.id}" value="${esc(l?.work_month || x.defMonth)}" class="px-2 py-1 border border-gray-300 rounded text-xs"></td>
              <td class="px-3 py-2"><input type="text" inputmode="numeric" name="amount_${x.c.id}" value="${l?.amount != null ? Number(l.amount) : ''}" placeholder="${x.expected ? yen(x.expected) : '回覧の金額'}" class="w-24 px-2 py-1 border border-gray-300 rounded text-xs text-right"></td>
            </tr>`
            }).join('')}
          </tbody>
        </table>
      </section>
      <section class="bg-white rounded-xl border border-gray-100 shadow-sm p-4 space-y-3">
        <div>
          <label class="text-sm font-semibold text-gray-700">メモ（任意）</label>
          <input type="text" name="note" maxlength="200" value="${esc(note)}" class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm" placeholder="例）11月分と12月分をまとめた請求、台帳の業者が古い など">
        </div>
        ${hint && st !== 'linked' ? `<p class="text-xs text-amber-700">科目「${esc(app.account_item)}」は台帳の作業ではなさそうです（${esc(hint)}）。そのときは「対象外」にしてください。</p>` : ''}
        <div class="flex gap-2 flex-wrap">
          <button name="action" value="link" class="flex-[2] min-w-[200px] px-4 py-2 bg-[#396999] hover:bg-[#2E5580] text-white rounded-lg text-sm font-semibold">🔗 ☑ の行につなぐ</button>
          <button name="action" value="missing" class="flex-1 min-w-[150px] px-4 py-2 bg-white border border-red-300 text-red-700 hover:bg-red-50 rounded-lg text-sm" title="定期の作業なのに台帳に行がない（台帳に追加が必要）">⚠ 台帳にない作業</button>
          <button name="action" value="out" class="flex-1 min-w-[150px] px-4 py-2 bg-white border border-gray-300 text-gray-600 hover:bg-gray-50 rounded-lg text-sm" title="修繕・保険など、台帳で管理しない支払い">対象外（台帳の作業ではない）</button>
          ${mine.length ? `<button name="action" value="clear" class="px-4 py-2 text-xs text-gray-500 hover:text-red-600" onclick="return confirm('この回覧のつなぎを消して、未処理に戻しますか？')">未処理に戻す</button>` : ''}
        </div>
      </section>
    </form>
  </div>`
  return c.html(layout('回覧と台帳のつなぎ（試作）', content, user))
})

links.post('/:id', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const id = parseInt(c.req.param('id')) || 0
  const app = (await loadApps(db, id))[0]
  if (!app) return c.notFound()
  const body = await c.req.parseBody({ all: true }) as any
  const one = (v: any) => Array.isArray(v) ? v[0] : v
  const action = String(one(body.action) || 'link')
  const note = String(one(body.note) || '').trim().slice(0, 200) || null
  const uid = user.real_uid || user.uid
  if (action === 'clear') {
    await db.prepare('DELETE FROM contract_links WHERE application_id = ?').bind(id).run()
    return c.redirect(`/proto/links/${id}`)
  }
  if (action === 'out' || action === 'missing') {
    await replaceLinks(db, id, uid, [{ contract_id: null, status: action, work_month: null, amount: null, score: null, note }])
    return c.redirect('/proto/links?saved=1')
  }
  const cids = ([] as any[]).concat(body.cid ?? []).map((v) => parseInt(String(v))).filter((v) => v > 0)
  if (!cids.length) return c.redirect(`/proto/links/${id}`)
  const cs = scoreCandidates(app, await loadContracts(db, app.mansion_id))
  const num = (v: any) => {
    const s = String(one(v) ?? '')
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
  const okMonth = (v: any) => {
    const s = String(one(v) || '')
    return s.length === 7 && s.charAt(4) === '-' && !isNaN(Number(s.slice(0, 4))) && !isNaN(Number(s.slice(5))) ? s : null
  }
  const rows = cids.map((cid) => {
    const x = cs.find((y) => y.c.id === cid)
    let amount = num(body['amount_' + cid])
    // 複数の行につなぐとき、金額が空なら台帳の金額×1.1
    if (amount == null && cids.length > 1 && x?.expected) amount = x.expected
    return { contract_id: cid, status: 'linked', work_month: okMonth(body['month_' + cid]) || (x ? x.defMonth : defaultMonth(app, null)), amount, score: x?.score ?? null, note }
  }).filter((r) => cs.some((y) => y.c.id === r.contract_id))
  if (!rows.length) return c.redirect(`/proto/links/${id}`)
  await replaceLinks(db, id, uid, rows)
  return c.redirect('/proto/links?saved=1')
})

export default links
