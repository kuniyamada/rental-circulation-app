import { writeLoginLog, getClientIp } from './lib/login-log'
import { logNotify } from './lib/notify-log'
import { jst } from './lib/notify-log'
import { Hono } from 'hono'
import { serveStatic } from 'hono/cloudflare-workers'
import { getSessionUser, getSessionIdFromCookie, PREVIEW_ROLES } from './lib/auth'
import auth from './routes/auth'
import applications from './routes/applications'
import admin from './routes/admin'
import inbox from './routes/inbox'
import contracts from './routes/contracts'
import proto from './routes/proto'
import { previewRoleBanner, previewRoleHeader, sidebarNav, SIDEBAR_CSS, sidebarCollapseBtn, reviewReturnScript, COLRESIZE_SCRIPT } from './routes/layout'
import { findBudget, openBudgetFile, BudgetError } from './lib/budget'
import { yenCell, vendorCell, catchUpInBackground } from './lib/invoice-amount'

type Bindings = {
  DB: D1Database
  R2: R2Bucket
  // 予算書表示（Drive自動保存と同じ Google 接続で「物件決算書類関係」を読む）
  BUDGET_ROOT_FOLDER_ID?: string
  GOOGLE_OAUTH_CLIENT_ID?: string
  GOOGLE_OAUTH_CLIENT_SECRET?: string
  GOOGLE_OAUTH_REFRESH_TOKEN?: string
  DRIVE_ROOT_FOLDER_ID?: string
}

const app = new Hono<{ Bindings: Bindings }>()

// 静的ファイル
app.use('/static/*', serveStatic({ root: './' }))

// ファビコン（/favicon.ico への自動リクエスト対応：SVGへリダイレクト）
app.get('/favicon.ico', (c) => c.redirect('/static/favicon.svg', 301))

// ===== 役割プレビュー（管理者専用・見るだけ） =====
// 切替: POST /preview-role  (role= 空 で解除)
app.post('/preview-role', async (c) => {
  const sessionId = getSessionIdFromCookie(c.req.header('Cookie') || null)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')
  if (!user.real_is_admin) return c.redirect('/')
  const body = await c.req.parseBody() as any
  const role = String(body.role || '')
  const value = role && PREVIEW_ROLES[role] ? role : null
  await c.env.DB.prepare('UPDATE sessions SET preview_role = ? WHERE id = ?').bind(value, sessionId).run()
  // 切替後はダッシュボードへ（権限で見られない画面に留まらないように）
  return c.redirect('/')
})

// ===== 個人名プレビュー（管理者専用・見るだけ） =====
// 切替: POST /preview-user  (user_id= 空 で解除)。だれがだれとして見たかをログイン履歴に残す
app.post('/preview-user', async (c) => {
  const sessionId = getSessionIdFromCookie(c.req.header('Cookie') || null)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')
  if (!user.real_is_admin) return c.redirect('/')
  const db = c.env.DB
  const body = await c.req.parseBody() as any
  const targetId = parseInt(String(body.user_id || '')) || 0
  const target = targetId && targetId !== user.real_uid
    ? await db.prepare('SELECT id, name, employee_number FROM users WHERE id = ? AND is_active = 1').bind(targetId).first() as any
    : null
  await db.prepare('UPDATE sessions SET preview_user_id = ?, preview_role = NULL WHERE id = ?').bind(target ? target.id : null, sessionId).run()
  const prev = user.preview_user
  if (target || prev) {
    await writeLoginLog(db, {
      event_type: (target ? 'preview_start' : 'preview_end') as any,
      user_id: user.real_uid,
      employee_number: user.real_employee_number || null,
      user_name: user.real_name,
      failure_reason: target ? `${target.name}（${target.employee_number}）として表示` : `${prev.name}（${prev.employee_number}）の表示を終了`,
      ip_address: getClientIp(c.req),
      user_agent: c.req.header('User-Agent') || '',
    })
  }
  return c.redirect('/')
})

// プレビュー中は閲覧のみ: 切替・ログアウト以外の書き込み操作(GET/HEAD以外)をブロック
app.use('*', async (c, next) => {
  const method = c.req.method
  if (method === 'GET' || method === 'HEAD') return next()
  const path = new URL(c.req.url).pathname
  if (path === '/preview-role' || path === '/preview-user' || path === '/logout' || path === '/login') return next()
  const sessionId = getSessionIdFromCookie(c.req.header('Cookie') || null)
  if (!sessionId) return next()
  const row = await c.env.DB.prepare(
    'SELECT s.preview_role, s.preview_user_id, u.is_admin FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.id = ?'
  ).bind(sessionId).first() as any
  if (row && row.is_admin && (row.preview_role || row.preview_user_id)) {
    return c.html(`<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script src="https://cdn.tailwindcss.com"></script></head>
<body class="bg-gray-50 min-h-screen flex items-center justify-center p-6">
  <div class="bg-white border-2 border-purple-300 rounded-xl shadow p-6 max-w-md text-center">
    <p class="text-3xl mb-2">👁</p>
    <p class="font-bold text-gray-800 mb-2">プレビュー中は操作できません</p>
    <p class="text-sm text-gray-600 mb-4">プレビューは「見るだけ」の機能です。申請・承認などの操作を行うには、プレビューを解除してください。</p>
    <div class="flex gap-2 justify-center">
      <button onclick="history.back()" class="px-4 py-2 border border-gray-300 rounded-lg text-sm">戻る</button>
      <form method="POST" action="${row.preview_user_id ? '/preview-user' : '/preview-role'}"><input type="hidden" name="${row.preview_user_id ? 'user_id' : 'role'}" value="">
        <button class="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm font-semibold">プレビューを解除</button></form>
    </div>
  </div>
</body></html>`, 403)
  }
  return next()
})

// 認証ルート（/login, /logout, /change-password）
app.route('/', auth)

// ===== ダッシュボードの欄（見出しを押すとたためる・1件1行の表） =====
function dashEsc(v: any): string {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
}
function no3(n: any): string { return n != null && n !== '' ? String(n).padStart(3, '0') : '—' }
const DASH_STEP: Record<number, string> = { 1: '上長', 2: '業務管理課', 3: '最終' }
const DASH_STEP_COLOR: Record<number, string> = {
  1: 'bg-[#EEF4FA] border-[#AECBE5] text-[#234166]',
  2: 'bg-emerald-50 border-emerald-300 text-emerald-800',
  3: 'bg-pink-50 border-pink-300 text-pink-800',
}
// 支払先の札（申請一覧と同じ色。元請は会社(TD)と分けて表示）
function dashPay(app: any): string {
  if (app.payment_target === 'kumiai') return '<span class="bg-green-100 text-green-700 text-xs px-2 py-0.5 rounded-full whitespace-nowrap">管理組合</span>'
  if (app.td_type === 'motouke') return '<span class="bg-amber-100 text-amber-800 text-xs px-2 py-0.5 rounded-full whitespace-nowrap">元請</span>'
  return '<span class="bg-[#D5E5F2] text-[#2E5580] text-xs px-2 py-0.5 rounded-full whitespace-nowrap">会社(TD)</span>'
}
function dashStep(n: any): string {
  const k = Number(n)
  return `<span class="inline-block text-xs font-bold px-1.5 py-0.5 rounded border ${DASH_STEP_COLOR[k] || DASH_STEP_COLOR[1]}">${DASH_STEP[k] || ('段階' + k)}</span>`
}
function dashSection(key: string, boxCls: string, headHtml: string, bodyHtml: string): string {
  return `
          <details class="dash-section ${boxCls} rounded-xl" data-dash-key="${key}" open>
            <summary class="dash-summary flex items-center gap-2 px-4 py-3 cursor-pointer select-none">
              <span class="dash-caret text-gray-500 text-xs">▼</span>
              ${headHtml}
              <span class="dash-hint ml-auto text-[11px] text-gray-400">押すとたたみます</span>
            </summary>
            <div class="px-4 pb-4">${bodyHtml}</div>
          </details>`
}
function dashTable(heads: string[], rowsHtml: string, key = ''): string {
  return `<div class="bg-white rounded-lg border border-gray-100 overflow-x-auto">
    <table class="w-full text-sm"${key ? ` data-colresize="${key}"` : ''}>
      <thead class="bg-gray-50 text-[11px] text-gray-500"><tr>${heads.map(h => `<th class="px-3 py-1.5 text-left font-semibold whitespace-nowrap">${h}</th>`).join('')}</tr></thead>
      <tbody class="divide-y divide-gray-100">${rowsHtml}</tbody>
    </table>
  </div>`
}
function dashRow(href: string, cells: string[]): string {
  return `<tr class="dash-row cursor-pointer" data-href="${href}" title="クリックで開く（Ctrlキーを押しながらで別のタブ）">${cells.join('')}</tr>`
}
const DASH_SCRIPT = `
  <style>
    .dash-section > summary { list-style: none; }
    .dash-section > summary::-webkit-details-marker { display: none; }
    .dash-section:not([open]) .dash-caret { transform: rotate(-90deg); }
    .dash-caret { display: inline-block; transition: transform .15s; }
    .dash-section:not([open]) .dash-hint::after { content: '（押すと開きます）'; }
    .dash-section:not([open]) .dash-hint { font-size: 0; }
    .dash-section:not([open]) .dash-hint::after { font-size: 11px; }
    tr.dash-row:hover > td { background-color: #DBEAFE; }
  </style>
  <script>
    (function() {
      // たたんだ欄をパソコンごとに覚える
      document.querySelectorAll('details.dash-section').forEach(function(d) {
        const key = 'dashClosed:' + d.dataset.dashKey
        try { if (localStorage.getItem(key) === '1') d.open = false } catch (e) {}
        d.addEventListener('toggle', function() {
          try { if (d.open) localStorage.removeItem(key); else localStorage.setItem(key, '1') } catch (e) {}
        })
      })
      // 見出しの中のリンク（管理画面へ など）を押したときは、たたまない
      document.querySelectorAll('.dash-summary a').forEach(function(a) {
        a.addEventListener('click', function(e) { e.stopPropagation() })
      })
      // 行のどこを押しても開く（行の中のボタン・リンク・フォームはそれぞれの働きを優先）
      document.addEventListener('click', function(e) {
        const row = e.target.closest && e.target.closest('tr.dash-row')
        if (!row) return
        if (e.target.closest('a, button, form, input, select, textarea, label')) return
        const sel = window.getSelection && window.getSelection()
        if (sel && String(sel).length > 0) return
        const href = row.getAttribute('data-href')
        if (!href) return
        if (e.ctrlKey || e.metaKey || e.shiftKey) window.open(href, '_blank')
        else location.href = href
      })
    })();
  </script>`

// ===== トップページ（ダッシュボード） =====
app.get('/', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')
  // パスワード変更は任意（強制リダイレクトなし）

  const pwChanged = c.req.query('pw_changed') === '1'
  const db = c.env.DB

  const myApps = await db.prepare(`
    SELECT
      a.*,
      m.name as mansion_name,
      -- 元請セット申請A の場合、管理組合宛請求書PDFの有無を判定
      (SELECT COUNT(*) FROM attachments WHERE application_id = a.id AND file_type = 'kumiai_invoice') as has_kumiai_pdf,
      -- 後続申請B（管理組合宛請求書の回覧）の情報
      (SELECT id FROM applications b WHERE b.original_application_id = a.id ORDER BY b.id DESC LIMIT 1) as successor_b_id,
      (SELECT status FROM applications b WHERE b.original_application_id = a.id ORDER BY b.id DESC LIMIT 1) as successor_b_status,
      (SELECT application_number FROM applications b WHERE b.original_application_id = a.id ORDER BY b.id DESC LIMIT 1) as successor_b_number
    FROM applications a LEFT JOIN mansions m ON a.mansion_id = m.id
    WHERE a.applicant_id = ? ORDER BY a.created_at DESC LIMIT 20
  `).bind(user.uid).all()

  const pendingReviews = await db.prepare(`
    SELECT a.*, m.name as mansion_name, m.mansion_number as mansion_number, ua.name as applicant_name, cs.step_number, cs.id as step_id
    FROM circulation_steps cs JOIN applications a ON cs.application_id = a.id
    LEFT JOIN mansions m ON a.mansion_id = m.id
    LEFT JOIN users ua ON ua.id = a.applicant_id
    WHERE cs.reviewer_id = ? AND cs.status = 'pending' AND a.status = 'circulating'
      AND a.current_step = cs.step_number
    ORDER BY a.created_at ASC
  `).bind(user.uid).all()

  const holdApps = await db.prepare(`
    SELECT a.*, m.name as mansion_name, m.mansion_number as mansion_number, cs.action_comment as question, cs.id as step_id
    FROM circulation_steps cs JOIN applications a ON cs.application_id = a.id
    LEFT JOIN mansions m ON a.mansion_id = m.id
    WHERE a.applicant_id = ? AND cs.status = 'on_hold'
    ORDER BY cs.created_at DESC
  `).bind(user.uid).all()

  // 差し戻し案件（自分が申請者で status = 'returned' かつ 後続の再申請がまだ作成されていないもの）
  // NOT EXISTS で「この申請を original_application_id として持つ後続申請」の有無を判定
  const returnedApps = await db.prepare(`
    SELECT a.*, m.name as mansion_name, m.mansion_number as mansion_number
    FROM applications a LEFT JOIN mansions m ON a.mansion_id = m.id
    WHERE a.applicant_id = ? AND a.status = 'returned'
      AND NOT EXISTS (
        SELECT 1 FROM applications a2 WHERE a2.original_application_id = a.id
      )
    ORDER BY a.updated_at DESC
  `).bind(user.uid).all()

  // 管理組合宛 回覧開始待ち案件
  //   元請セット申請A で、管理組合宛請求書PDFがアップロード済みだが
  //   申請者自身がまだ「承認・回覧開始」していないもの
  //   → 申請者が今すぐアクション可能な最重要TODO
  const motoukeBWaiting = await db.prepare(`
    SELECT a.*, m.name as mansion_name, m.mansion_number as mansion_number
    FROM applications a LEFT JOIN mansions m ON a.mansion_id = m.id
    WHERE a.applicant_id = ?
      AND a.payment_target = 'td'
      AND a.td_type = 'motouke'
      AND a.original_application_id IS NULL
      AND EXISTS (
        SELECT 1 FROM attachments att WHERE att.application_id = a.id AND att.file_type = 'kumiai_invoice'
      )
      AND NOT EXISTS (
        SELECT 1 FROM applications b WHERE b.original_application_id = a.id
      )
    ORDER BY a.updated_at DESC
  `).bind(user.uid).all()

  // 今動いている分の請求金額を、裏で少しずつ読み取る（設定が無ければ何もしない）
  catchUpInBackground(c)

  // 業務管理課・管理者向け：未申請の受付一覧
  const pendingInbox = (user.role === 'operations' || user.is_admin)
    ? await db.prepare(`
        SELECT ii.*, m.name as mansion_name, f.name as front_name
        FROM invoice_inbox ii
        LEFT JOIN mansions m ON ii.mansion_id = m.id
        LEFT JOIN users f ON ii.front_user_id = f.id
        WHERE ii.status = 'pending'
        ORDER BY ii.created_at ASC
      `).all()
    : { results: [] }

  // フロント向け：自分宛の未申請受付
  //   通常はフロントのみ担当になるが、テストモードでは本橋・山崎も担当フロントに選べるため
  //   役割を問わず「自分が担当フロントの受付」を表示する
  const myPendingInbox = true
    ? await db.prepare(`
        SELECT ii.*, m.name as mansion_name, r.name as registered_by_name
        FROM invoice_inbox ii
        LEFT JOIN mansions m ON ii.mansion_id = m.id
        LEFT JOIN users r ON ii.registered_by = r.id
        WHERE ii.front_user_id = ? AND ii.status = 'pending'
        ORDER BY ii.created_at ASC
      `).bind(user.uid).all()
    : { results: [] }

  const statusBadge = (status: string) => {
    const map: Record<string, { label: string; cls: string }> = {
      draft:       { label: '下書き',   cls: 'bg-gray-100 text-gray-600' },
      circulating: { label: '回覧中',   cls: 'bg-[#D5E5F2] text-[#396999]' },
      approved:    { label: '承認済',   cls: 'bg-green-100 text-green-700' },
      rejected:    { label: '否決',     cls: 'bg-red-100 text-red-600' },
      returned:    { label: '差し戻し', cls: 'bg-orange-100 text-orange-700' },
      on_hold:     { label: '保留中',   cls: 'bg-yellow-100 text-yellow-700' },
      completed:   { label: '完了',     cls: 'bg-purple-100 text-purple-700' },
    }
    const s = map[status] || { label: status, cls: 'bg-gray-100 text-gray-600' }
    return `<span class="text-xs font-semibold px-2 py-0.5 rounded-full ${s.cls}">${s.label}</span>`
  }

  // 元請セット申請A の状態バッジ（申請A本体の状態＋管理組合宛請求書回覧の状態を併記）
  const motoukeStatusBadge = (app: any): string => {
    const isMotoukeA = app.payment_target === 'td' && app.td_type === 'motouke' && !app.original_application_id
    // 元請セット申請A 以外は通常バッジのみ
    if (!isMotoukeA) return statusBadge(app.status)

    const baseBadge = statusBadge(app.status)

    // 後続申請B（管理組合宛請求書の回覧）の状態
    let subBadge = ''
    if (app.successor_b_status) {
      // 後続Bが既に作成されている
      const subMap: Record<string, { label: string; cls: string }> = {
        draft:       { label: '📬 管理組合宛：下書き',   cls: 'bg-gray-100 text-gray-700 border border-gray-300' },
        circulating: { label: '📬 管理組合宛：回覧中',   cls: 'bg-blue-50 text-blue-700 border border-blue-300' },
        approved:    { label: '📬 管理組合宛：承認済',   cls: 'bg-green-50 text-green-700 border border-green-300' },
        rejected:    { label: '📬 管理組合宛：否決',     cls: 'bg-red-50 text-red-700 border border-red-300' },
        returned:    { label: '📬 管理組合宛：差し戻し', cls: 'bg-orange-50 text-orange-700 border border-orange-300' },
        on_hold:     { label: '📬 管理組合宛：保留中',   cls: 'bg-yellow-50 text-yellow-700 border border-yellow-300' },
        completed:   { label: '📬 管理組合宛：完了',     cls: 'bg-purple-50 text-purple-700 border border-purple-300' },
      }
      const sub = subMap[app.successor_b_status] || { label: `📬 管理組合宛：${app.successor_b_status}`, cls: 'bg-gray-50 text-gray-600 border border-gray-300' }
      subBadge = `<span class="ml-1 text-xs font-semibold px-2 py-0.5 rounded-full ${sub.cls}">${sub.label}</span>`
    } else if (app.has_kumiai_pdf > 0) {
      // 管理組合宛請求書PDFはアップロード済みだが、まだ申請者が「承認・回覧開始」していない
      subBadge = `<span class="ml-1 text-xs font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-400 animate-pulse">📬 管理組合宛 回覧開始待ち</span>`
    } else if ((app.status === 'completed' || app.status === 'circulating') && (user.role === 'operations' || user.role === 'admin' || user.is_admin)) {
      // 申請A は進行中/完了だが、業務管理課がまだ管理組合宛請求書PDFをアップロードしていない
      // （この札は業務管理課・管理者にだけ表示する）
      subBadge = `<span class="ml-1 text-xs font-semibold px-2 py-0.5 rounded-full bg-gray-50 text-gray-600 border border-gray-300">📬 管理組合宛 作成待ち</span>`
    }
    return baseBadge + subBadge
  }

  const roleLabel: Record<string, string> = {
    front: '担当者', front_supervisor: '担当者/上司', manager: '業務管理課', operations: '業務管理課',
    accounting: '会計課', honsha: '本社経理', admin: '管理者',
  }

  const sidebar = `
    <aside id="sidebar" class="w-60 bg-white border-r border-gray-200 fixed left-0 top-14 bottom-0 overflow-y-auto z-40 transform -translate-x-full lg:translate-x-0 transition-transform duration-200">
      ${sidebarNav(user, 'ダッシュボード')}
    </aside>
  `

  const html = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ダッシュボード - 建物管理部 請求回覧</title>
  ${SIDEBAR_CSS}
  ${COLRESIZE_SCRIPT}
  <link rel="icon" type="image/svg+xml" href="/static/favicon.svg">
  <link rel="apple-touch-icon" href="/static/apple-touch-icon.svg">
  <meta name="theme-color" content="#396999">
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gray-50 min-h-screen">
  <header class="bg-white border-b border-gray-200 fixed top-0 left-0 right-0 z-50">
    <div class="flex items-center justify-between px-4 h-14">
      <div class="flex items-center gap-3">
        <button onclick="document.getElementById('sidebar').classList.toggle('-translate-x-full');document.getElementById('overlay').classList.toggle('hidden')" class="p-1.5 rounded-lg hover:bg-gray-100 lg:hidden">
          <svg class="w-5 h-5 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"/></svg>
        </button>
        <div class="flex items-center gap-2">
          <div class="w-8 h-8 bg-[#396999] rounded-lg flex items-center justify-center">
            <svg class="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
          </div>
          <span class="font-bold text-gray-800 text-sm">建物管理部 請求回覧</span>
        </div>
        ${sidebarCollapseBtn()}
      </div>
      <div class="flex items-center gap-3">
        ${(user.test_mode && ['030', '049'].includes(String(user.employee_number))) ? `
        <a href="/admin/test-mode" class="hidden sm:inline-flex items-center gap-1 bg-yellow-100 hover:bg-yellow-200 text-yellow-800 text-xs font-semibold px-2.5 py-1 rounded-full border border-yellow-300 transition" title="テストモード稼働中（クリックで設定）">
          🧪 テストモード ON
        </a>
        ` : ''}
        ${previewRoleHeader(user)}
        <div class="text-right hidden sm:block">
          <p class="text-sm font-semibold text-gray-800">${user.name}</p>
          <p class="text-xs text-gray-400">${roleLabel[user.role] || user.role} / ${user.employee_number}</p>
        </div>
        <form method="POST" action="/logout">
          <button type="submit" class="text-xs text-gray-500 hover:text-red-500 border border-gray-200 px-3 py-1.5 rounded-lg hover:border-red-200 transition">ログアウト</button>
        </form>
      </div>
    </div>
  </header>
  ${previewRoleBanner(user)}
  <div class="flex pt-14">
    ${sidebar}
    <div id="overlay" onclick="document.getElementById('sidebar').classList.add('-translate-x-full');this.classList.add('hidden')" class="fixed inset-0 bg-black bg-opacity-30 z-30 hidden lg:hidden"></div>
    <main class="main-area flex-1 min-w-0 lg:ml-60 p-6 transition-[margin] duration-200">
      <div class="max-w-[1920px] mx-auto">
        <h1 class="text-xl font-bold text-gray-800 mb-6">ダッシュボード</h1>
        ${pwChanged ? `<div class="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-sm mb-6">✅ パスワードを変更しました。</div>` : ''}
        <div class="space-y-8">
          <!-- 自分の承認待ち（いちばん上） -->
          ${pendingReviews.results.length > 0 ? dashSection('reviews', 'bg-white border border-gray-100 shadow-sm',
            `<span class="w-3 h-3 bg-orange-400 rounded-full animate-pulse"></span>
             <h2 class="text-lg font-semibold text-gray-800">承認待ち案件</h2>
             <span class="bg-orange-100 text-orange-600 text-xs font-semibold px-2 py-1 rounded-full">${pendingReviews.results.length}件</span>`,
            dashTable(['物件番号', 'マンション名', '申請者', '支払先', '<span class="block text-right">請求金額</span>', '請求業者', '段階', '申請日', ''],
              (pendingReviews.results as any[]).map((app: any) => dashRow(`/applications/${app.id}/review/${app.step_id}`, [
                `<td class="px-3 py-1.5 font-semibold text-gray-700 whitespace-nowrap" title="申請番号：${dashEsc(app.application_number)}">${no3(app.mansion_number)}</td>`,
                `<td class="px-3 py-1.5 font-medium text-gray-800 whitespace-nowrap">${dashEsc(app.mansion_name || app.title)}${app.resubmit_count > 0 ? `<span class="ml-1 bg-purple-100 text-purple-600 text-xs px-1.5 rounded">再提出${app.resubmit_count}回</span>` : ''}</td>`,
                `<td class="px-3 py-1.5 text-gray-600 whitespace-nowrap">${dashEsc(app.applicant_name || '-')}</td>`,
                `<td class="px-3 py-1.5 whitespace-nowrap">${dashPay(app)}</td>`,
                `<td class="px-3 py-1.5 whitespace-nowrap text-right text-gray-800">${yenCell(app.invoice_amount, app.amount_status)}</td>`,
                `<td class="px-3 py-1.5 whitespace-nowrap text-xs text-gray-700">${vendorCell(app.vendor_name, app.vendor_status, 'max-w-[160px]')}</td>`,
                `<td class="px-3 py-1.5 whitespace-nowrap">${dashStep(app.step_number)}</td>`,
                `<td class="px-3 py-1.5 text-gray-400 text-xs whitespace-nowrap">${jst(app.created_at, 10)}</td>`,
                `<td class="px-3 py-1 text-right"><a href="/applications/${app.id}/review/${app.step_id}" class="inline-block bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold px-3 py-1 rounded-lg transition whitespace-nowrap">確認する</a></td>`,
              ])).join(''), 'dash-pending')) : ''}

          <!-- フロント向け：対応待ち請求書 -->
          ${(myPendingInbox.results as any[]).length > 0 ? `
          <details class="dash-section bg-orange-50 border border-orange-200 rounded-xl" data-dash-key="frontInbox" open>
            <summary class="dash-summary flex items-center gap-2 px-4 py-3 cursor-pointer select-none">
              <span class="dash-caret text-orange-700 text-xs">▼</span>
              <span class="w-3 h-3 bg-orange-500 rounded-full animate-pulse"></span>
              <h2 class="font-bold text-orange-800">📥 対応が必要な請求書があります</h2>
              <span class="bg-orange-500 text-white text-xs font-bold px-2 py-1 rounded-full">${(myPendingInbox.results as any[]).length}件</span>
              <span class="dash-hint ml-auto text-[11px] text-gray-400">押すとたたみます</span>
            </summary>
            <div class="space-y-2 px-4 pb-4">
              ${(myPendingInbox.results as any[]).map((item: any) => `
                <div class="bg-white rounded-lg px-4 py-3 flex items-center justify-between shadow-sm">
                  <div>
                    <p class="font-semibold text-gray-800 text-sm">${item.mansion_name || '-'}</p>
                    <p class="text-xs text-gray-500 mt-0.5">登録：${item.registered_by_name} / ${jst(item.created_at, 10)}</p>
                    ${item.note ? `<p class="text-xs text-gray-400 mt-0.5">備考: ${item.note}</p>` : ''}
                  </div>
                  <div class="flex gap-2 items-center">
                    ${[[item.attachment_key, item.attachment_name, 1, '📎請求書'], [item.attachment2_key, item.attachment2_name, 2, '📎資料①'], [item.attachment3_key, item.attachment3_name, 3, '📎資料②']].filter((x: any) => x[0]).map((x: any) => `<button type="button" data-url="/inbox/${item.id}/download?n=${x[2]}" data-name="${String(x[1] || 'document.pdf').replace(/[&<>"']/g, (ch: string) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])}" onclick="openSavedFilePreview(this.dataset.url, this.dataset.name)" class="text-xs text-[#396999] hover:underline whitespace-nowrap">${x[3]}</button>`).join('')}
                    <a href="/applications/new?inbox_id=${item.id}" class="bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold px-3 py-1.5 rounded-lg transition">回覧申請する</a>
                  </div>
                </div>
              `).join('')}
            </div>
          </details>
          ` : ''}

          <!-- 業務管理課向け：未申請受付一覧 -->
          ${(pendingInbox.results as any[]).length > 0 ? `
          <details class="dash-section bg-yellow-50 border border-yellow-200 rounded-xl" data-dash-key="opsInbox" open>
            <summary class="dash-summary flex items-center gap-2 px-4 py-3 cursor-pointer select-none">
              <span class="dash-caret text-yellow-700 text-xs">▼</span>
              <span class="w-3 h-3 bg-yellow-500 rounded-full animate-pulse"></span>
              <h2 class="font-bold text-yellow-800">⚠️ 未申請の受付案件</h2>
              <span class="bg-yellow-500 text-white text-xs font-bold px-2 py-0.5 rounded-full">${(pendingInbox.results as any[]).length}件</span>
              <span class="dash-hint text-[11px] text-gray-400">押すとたたみます</span>
              <a href="/inbox?status=pending" class="ml-auto text-xs px-3 py-1 bg-white text-gray-600 hover:bg-gray-50 border border-gray-200 rounded-lg transition">管理画面へ →</a>
            </summary>
            <!-- 1件1行（件数が多くても一覧で見渡せるように） -->
            <div class="bg-white rounded-lg shadow-sm overflow-x-auto mx-4 mb-4">
              <table class="w-full text-sm" data-colresize="dash-inbox">
                <thead class="bg-yellow-100/60 text-[11px] text-yellow-900">
                  <tr>
                    <th class="px-3 py-1.5 text-left font-semibold">マンション</th>
                    <th class="px-3 py-1.5 text-left font-semibold whitespace-nowrap">担当</th>
                    <th class="px-3 py-1.5 text-right font-semibold whitespace-nowrap">請求金額</th>
                    <th class="px-3 py-1.5 text-left font-semibold whitespace-nowrap">請求業者</th>
                    <th class="px-3 py-1.5 text-left font-semibold whitespace-nowrap">登録日</th>
                    <th class="px-3 py-1.5 text-left font-semibold whitespace-nowrap">再通知</th>
                    <th class="px-3 py-1.5"></th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100">
                  ${(pendingInbox.results as any[]).map((item: any) => `
                  <tr class="hover:bg-yellow-50/60">
                    <td class="px-3 py-1.5 font-semibold text-gray-800">${item.mansion_name || '-'}</td>
                    <td class="px-3 py-1.5 text-gray-600 whitespace-nowrap">${item.front_name || '-'}</td>
                    <td class="px-3 py-1.5 text-right text-gray-800 whitespace-nowrap">${yenCell(item.invoice_amount, item.amount_status)}</td>
                    <td class="px-3 py-1.5 text-xs text-gray-700 whitespace-nowrap">${vendorCell(item.vendor_name, item.vendor_status, 'max-w-[160px]')}</td>
                    <td class="px-3 py-1.5 text-gray-500 text-xs whitespace-nowrap">${jst(item.created_at, 10) || '-'}</td>
                    <td class="px-3 py-1.5 text-xs whitespace-nowrap">${item.remind_count > 0 ? `<span class="text-orange-600">${item.remind_count}回送信済</span>` : '<span class="text-gray-400">未送信</span>'}</td>
                    <td class="px-3 py-1 text-right">
                      <form method="POST" action="/inbox/${item.id}/remind" class="inline" onsubmit="return confirm('${item.front_name}さんに再通知を送信しますか？')">
                        <button type="submit" class="text-xs px-2.5 py-0.5 bg-orange-50 text-orange-600 hover:bg-orange-100 border border-orange-200 rounded transition whitespace-nowrap">再通知</button>
                      </form>
                    </td>
                  </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </details>
          ` : ''}

          ${holdApps.results.length > 0 ? dashSection('hold', 'bg-white border border-gray-100 shadow-sm',
            `<span class="w-3 h-3 bg-yellow-400 rounded-full"></span>
             <h2 class="text-lg font-semibold text-gray-800">保留中（回答が必要）</h2>
             <span class="bg-yellow-100 text-yellow-700 text-xs font-semibold px-2 py-1 rounded-full">${holdApps.results.length}件</span>`,
            dashTable(['物件番号', 'マンション名', '質問', ''],
              (holdApps.results as any[]).map((app: any) => dashRow(`/applications/${app.id}`, [
                `<td class="px-3 py-1.5 font-semibold text-gray-700 whitespace-nowrap" title="申請番号：${dashEsc(app.application_number)}">${no3(app.mansion_number)}</td>`,
                `<td class="px-3 py-1.5 font-medium text-gray-800 whitespace-nowrap">${dashEsc(app.mansion_name || app.title)}</td>`,
                `<td class="px-3 py-1.5 text-yellow-700 text-xs max-w-[28rem] truncate" title="${dashEsc(app.question || '')}">❓ ${dashEsc(app.question || '-')}</td>`,
                `<td class="px-3 py-1 text-right"><a href="/applications/${app.id}" class="inline-block bg-yellow-500 hover:bg-yellow-600 text-white text-xs font-semibold px-3 py-1 rounded-lg transition whitespace-nowrap">回答する</a></td>`,
              ])).join(''), 'dash-hold')) : ''}

          <!-- 差し戻し案件（再申請が必要） -->
          ${(returnedApps.results as any[]).length > 0 ? dashSection('returned', 'bg-orange-50 border border-orange-300',
            `<span class="w-3 h-3 bg-orange-500 rounded-full animate-pulse"></span>
             <h2 class="text-lg font-semibold text-orange-800">↩ 差し戻し – 再申請が必要です</h2>
             <span class="bg-orange-500 text-white text-xs font-semibold px-2 py-1 rounded-full">${(returnedApps.results as any[]).length}件</span>`,
            dashTable(['物件番号', 'マンション名', '差し戻し理由', '日時', ''],
              (returnedApps.results as any[]).map((app: any) => dashRow(`/applications/${app.id}`, [
                `<td class="px-3 py-1.5 font-semibold text-gray-700 whitespace-nowrap" title="申請番号：${dashEsc(app.application_number)}">${no3(app.mansion_number)}</td>`,
                `<td class="px-3 py-1.5 font-medium text-gray-800 whitespace-nowrap">${dashEsc(app.mansion_name || app.title)}</td>`,
                `<td class="px-3 py-1.5 text-orange-700 text-xs max-w-[28rem] truncate" title="${dashEsc(app.returned_reason || '')}">↩ ${dashEsc(app.returned_reason || '-')}</td>`,
                `<td class="px-3 py-1.5 text-gray-400 text-xs whitespace-nowrap">${jst(app.updated_at)}</td>`,
                `<td class="px-3 py-1 text-right"><a href="/applications/${app.id}" class="inline-block bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold px-3 py-1 rounded-lg transition whitespace-nowrap">再申請する</a></td>`,
              ])).join(''), 'dash-returned')) : ''}

          <!-- 管理組合宛 回覧開始待ち（元請セット申請A 完了 → 管理組合宛請求書PDFあり → 申請B未作成） -->
          ${(motoukeBWaiting.results as any[]).length > 0 ? dashSection('motoukeB', 'bg-amber-50 border border-amber-300',
            `<span class="w-3 h-3 bg-amber-500 rounded-full animate-pulse"></span>
             <h2 class="text-lg font-semibold text-amber-900">📬 管理組合宛の請求書 – 承認・回覧開始のお願い</h2>
             <span class="bg-amber-500 text-white text-xs font-semibold px-2 py-1 rounded-full">${(motoukeBWaiting.results as any[]).length}件</span>`,
            `<div class="px-4 py-2 mb-2 bg-amber-100/50 rounded text-xs text-amber-900">業務管理課が<strong>管理組合宛の請求書</strong>を作成・添付しました。内容をご確認いただき、<strong>承認・回覧開始</strong>を実施してください。</div>` +
            dashTable(['物件番号', 'マンション名', '組合請求金額', '日時', ''],
              (motoukeBWaiting.results as any[]).map((app: any) => dashRow(`/applications/${app.id}/motouke-b/confirm`, [
                `<td class="px-3 py-1.5 font-semibold text-gray-700 whitespace-nowrap" title="申請番号：${dashEsc(app.application_number)}">${no3(app.mansion_number)}</td>`,
                `<td class="px-3 py-1.5 font-medium text-gray-800 whitespace-nowrap">${dashEsc(app.mansion_name || app.title)}</td>`,
                `<td class="px-3 py-1.5 text-amber-800 text-xs whitespace-nowrap">${Number(app.kumiai_amount || 0).toLocaleString()}円</td>`,
                `<td class="px-3 py-1.5 text-gray-400 text-xs whitespace-nowrap">${jst(app.updated_at)}</td>`,
                `<td class="px-3 py-1 text-right"><a href="/applications/${app.id}/motouke-b/confirm" class="inline-block bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold px-3 py-1 rounded-lg transition whitespace-nowrap">内容確認 →</a></td>`,
              ])).join(''), 'dash-motouke-b')) : ''}

          <!-- 統計カード -->
          <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
            <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-5">
              <div class="flex items-center justify-between">
                <div><p class="text-xs text-gray-500">承認待ち</p><p class="text-3xl font-bold text-orange-500 mt-1">${pendingReviews.results.length}</p></div>
                <div class="w-10 h-10 bg-orange-100 rounded-full flex items-center justify-center">
                  <svg class="w-5 h-5 text-orange-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
                </div>
              </div>
            </div>
            <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-5">
              <div class="flex items-center justify-between">
                <div><p class="text-xs text-gray-500">回答待ち（保留）</p><p class="text-3xl font-bold text-yellow-500 mt-1">${holdApps.results.length}</p></div>
                <div class="w-10 h-10 bg-yellow-100 rounded-full flex items-center justify-center">
                  <svg class="w-5 h-5 text-yellow-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
                </div>
              </div>
            </div>
            <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-5">
              <div class="flex items-center justify-between">
                <div><p class="text-xs text-gray-500">差し戻し</p><p class="text-3xl font-bold text-orange-600 mt-1">${returnedApps.results.length}</p></div>
                <div class="w-10 h-10 bg-orange-100 rounded-full flex items-center justify-center">
                  <svg class="w-5 h-5 text-orange-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"/></svg>
                </div>
              </div>
            </div>
            <div class="rounded-xl shadow-sm border p-5 ${(motoukeBWaiting.results as any[]).length > 0 ? 'border-amber-300 bg-amber-50' : 'border-gray-100 bg-white'}">
              <div class="flex items-center justify-between">
                <div>
                  <p class="text-xs ${(motoukeBWaiting.results as any[]).length > 0 ? 'text-amber-800 font-semibold' : 'text-gray-500'}">📬 管理組合宛 回覧開始待ち</p>
                  <p class="text-3xl font-bold ${(motoukeBWaiting.results as any[]).length > 0 ? 'text-amber-600' : 'text-gray-300'} mt-1">${(motoukeBWaiting.results as any[]).length}</p>
                </div>
                <div class="w-10 h-10 ${(motoukeBWaiting.results as any[]).length > 0 ? 'bg-amber-100' : 'bg-gray-100'} rounded-full flex items-center justify-center">
                  <svg class="w-5 h-5 ${(motoukeBWaiting.results as any[]).length > 0 ? 'text-amber-600' : 'text-gray-300'}" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
                </div>
              </div>
            </div>
            <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-5">
              <div class="flex items-center justify-between">
                <div><p class="text-xs text-gray-500">自分の申請件数</p><p class="text-3xl font-bold text-[#396999] mt-1">${myApps.results.length}</p></div>
                <div class="w-10 h-10 bg-[#D5E5F2] rounded-full flex items-center justify-center">
                  <svg class="w-5 h-5 text-[#396999]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
                </div>
              </div>
            </div>
          </div>

          <!-- 自分の申請一覧 -->
          <div class="bg-white rounded-xl shadow-sm border border-gray-100">
            <div class="px-6 py-4 border-b border-gray-100 flex items-center justify-between">
              <h2 class="text-lg font-semibold text-gray-800">自分の申請一覧</h2>
              ${(user.is_admin || ['admin','front','front_supervisor'].includes(user.role)) ? `
              <a href="/applications/new" class="bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-2 rounded-lg transition flex items-center gap-1">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
                新規申請
              </a>
              ` : ''}
            </div>
            ${myApps.results.length === 0 ? `
              <div class="px-6 py-12 text-center text-gray-400">
                <svg class="w-12 h-12 mx-auto mb-3 text-gray-200" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
                <p>申請はまだありません</p>
              </div>
            ` : `
              <div class="overflow-x-auto">
                <table class="w-full text-sm" data-colresize="dash-myapps">
                  <thead class="bg-gray-50">
                    <tr>
                      <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">申請番号</th>
                      <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">マンション名</th>
                      <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">支払先</th>
                      <th class="px-4 py-3 text-right text-xs font-semibold text-gray-500 whitespace-nowrap">請求金額</th>
                      <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">請求業者</th>
                      <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">状態</th>
                      <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">申請日</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-gray-50">
                    ${(myApps.results as any[]).map(app => `
                      <tr class="dash-row cursor-pointer" data-href="/applications/${app.id}" title="クリックで詳細を開く（Ctrlキーを押しながらで別のタブ）">
                        <td class="px-4 py-3 text-gray-500 text-xs">${app.application_number}${app.resubmit_count > 0 && app.returned_reason ? `<span class="ml-1 bg-orange-100 text-orange-700 text-xs px-1.5 rounded">差し戻し再申請</span>` : app.resubmit_count > 0 ? `<span class="ml-1 bg-purple-100 text-purple-600 text-xs px-1.5 rounded">再提出</span>` : ''}</td>
                        <td class="px-4 py-3 font-medium text-gray-800">${app.mansion_name || app.title}</td>
                        <td class="px-4 py-3">${app.payment_target === 'kumiai' ? '<span class="bg-green-100 text-green-700 text-xs px-2 py-0.5 rounded-full">管理組合</span>' : app.td_type === 'motouke' ? '<span class="bg-[#D5E5F2] text-[#2E5580] text-xs px-2 py-0.5 rounded-full">会社(TD/元請)</span>' : '<span class="bg-[#D5E5F2] text-[#2E5580] text-xs px-2 py-0.5 rounded-full">会社(TD)</span>'}</td>
                        <td class="px-4 py-3 text-right text-gray-800 whitespace-nowrap">${yenCell(app.invoice_amount, app.amount_status)}</td>
                        <td class="px-4 py-3 text-xs text-gray-700 whitespace-nowrap">${vendorCell(app.vendor_name, app.vendor_status, 'max-w-[160px]')}</td>
                        <td class="px-4 py-3">${motoukeStatusBadge(app)}</td>
                        <td class="px-4 py-3 text-gray-400 text-xs">${jst(app.created_at, 10)}</td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            `}
          </div>
        </div>
      </div>
    </main>
  </div>

  <!-- PDFプレビューモーダル（送信後・サーバーファイル用） -->
  <div id="savedFilePreviewModal" class="fixed inset-0 z-50 hidden items-center justify-center bg-black/60">
    <div class="relative bg-white rounded-xl shadow-2xl w-full max-w-3xl mx-4" style="height:85vh;">
      <div class="flex items-center justify-between px-4 py-3 border-b border-gray-200">
        <span id="savedFilePreviewTitle" class="text-sm font-semibold text-gray-700 truncate pr-4">ファイルプレビュー</span>
        <div class="flex items-center gap-2 shrink-0">
          <a id="savedFilePreviewNewTab" href="#" target="_blank" class="inline-flex items-center gap-1 text-xs px-3 py-1.5 bg-white border border-gray-300 rounded hover:bg-gray-50">🗗 別タブで開く</a>
          <button onclick="closeSavedFilePreviewModal()" class="text-gray-400 hover:text-gray-600 text-2xl leading-none">&times;</button>
        </div>
      </div>
      <div class="w-full" style="height:calc(100% - 52px);">
        <iframe id="savedFilePreviewFrame" src="" class="w-full h-full rounded-b-xl border-0"></iframe>
      </div>
    </div>
  </div>
  <script>
    function openSavedFilePreview(url, name) {
      document.getElementById('savedFilePreviewTitle').textContent = name || 'ファイルプレビュー'
      document.getElementById('savedFilePreviewFrame').src = url
      document.getElementById('savedFilePreviewNewTab').href = url
      const modal = document.getElementById('savedFilePreviewModal')
      modal.classList.remove('hidden')
      modal.classList.add('flex')
    }
    function closeSavedFilePreviewModal() {
      const modal = document.getElementById('savedFilePreviewModal')
      modal.classList.add('hidden')
      modal.classList.remove('flex')
      document.getElementById('savedFilePreviewFrame').src = ''
    }
    document.getElementById('savedFilePreviewModal').addEventListener('click', function(e) {
      if (e.target === this) closeSavedFilePreviewModal()
    })
  </script>
${DASH_SCRIPT}
${reviewReturnScript()}
</body>
</html>`

  return c.html(html)
})

// ===== 申請関連 =====
app.route('/applications', applications)

// ===== ファイルダウンロード =====
app.get('/files/:attachId', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const att = await c.env.DB.prepare('SELECT * FROM attachments WHERE id = ?').bind(c.req.param('attachId')).first() as any
  if (!att) return c.notFound()
  const obj = await c.env.R2.get(att.file_key)
  if (!obj) return c.notFound()

  // ?dl=1 の場合は attachment（ダウンロード）、それ以外は inline（プレビュー）
  const isDownload = c.req.query('dl') === '1'
  const disposition = isDownload ? 'attachment' : 'inline'

  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'Content-Disposition': `${disposition}; filename="${encodeURIComponent(att.file_name)}"`,
    }
  })
})

// ===== 予算書表示（請求回覧が自分で Googleドライブ「物件決算書類関係」を読む。予算書ビューアには問い合わせない） =====
// 請求回覧にログインしている人だけ利用可
function budgetErrorResponse(c: any, e: any) {
  if (e instanceof BudgetError) {
    return c.json({ error: e.message, code: e.code }, e.status as any)
  }
  console.error('[budget] unexpected error', e)
  return c.json({ error: '予算書を取得できませんでした。時間をおいて再度お試しください', code: 'BUDGET_FAILED' }, 502)
}

app.get('/api/budget', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie') || null))
  if (!user) return c.json({ error: 'ログインが必要です', code: 'LOGIN_REQUIRED' }, 401)
  try {
    const result = await findBudget(c.env, c.req.query('no') || '', c.req.query('refresh') === '1')
    return c.json(result, 200, { 'Cache-Control': 'no-store' })
  } catch (e) {
    return budgetErrorResponse(c, e)
  }
})

app.get('/api/budget-file/:id', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie') || null))
  if (!user) return c.redirect('/login')
  try {
    const { file, res } = await openBudgetFile(c.env, c.req.param('id'))
    return new Response(res.body, {
      headers: {
        'Content-Type': file.mimeType || 'application/pdf',
        'Content-Disposition': `inline; filename="budget.pdf"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (e) {
    return budgetErrorResponse(c, e)
  }
})

// ===== 管理画面 =====
app.route('/admin', admin)

// ===== 請求書受付管理 =====
app.route('/inbox', inbox)

// ===== 業者契約台帳 =====
app.route('/contracts', contracts)
app.route('/proto', proto)

// ===== 自動リマインド（① 受付後の申請リマインド ＋ ② 承認者リマインド）=====
// 毎朝 8:00（日本時間）に webapp-backup-worker の予定実行から呼ばれる（合言葉 REMINDER_TOKEN 必須）
// 日曜・祝日・年末年始（12/29〜1/4）は送らない。間隔は「実際に送った日から N日後」
// 請求金額の読み取りだけを動かす（お知らせは送らない）。合言葉は自動リマインドと同じ REMINDER_TOKEN
//   ?n=件数（1〜10、既定5）。まだ読んでいない「今動いている分」を新しい順に読む
app.get('/api/cron/amounts', async (c) => {
  const okTokens = [(c.env as any).REMINDER_TOKEN, (c.env as any).AMOUNT_TOKEN].filter(Boolean) as string[]
  const given = c.req.header('X-Reminder-Token') || c.req.query('token') || ''
  if (!given || !okTokens.includes(given)) return c.json({ error: 'unauthorized' }, 401)
  const { ocrConfigured, catchUpAmounts, copyAmountsFromSuccessors, countUnreadApps, countUnreadVendors } = await import('./lib/invoice-amount')
  if (!ocrConfigured(c.env)) return c.json({ ok: false, error: '読み取りの設定（OCR_API_URL / OCR_TOKEN）がありません' })
  // scope=all: 完了・取り下げなども含める（テスト申請は除く）
  const all = c.req.query('scope') === 'all'
  const n = Math.min(10, Math.max(1, parseInt(c.req.query('n') || '5') || 5))
  const copiedBefore = await copyAmountsFromSuccessors(c.env.DB)
  const done = await catchUpAmounts(c.env, n, { all })
  const copied = copiedBefore + await copyAmountsFromSuccessors(c.env.DB)
  const inboxLeft = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM invoice_inbox WHERE status = 'pending' AND attachment_key IS NOT NULL AND amount_status IS NULL`).first() as any
  const left = Number(inboxLeft?.n || 0) + await countUnreadApps(c.env.DB, all) + await countUnreadVendors(c.env.DB, all)
  return c.json({ ok: true, read: done, copied, left })
})

app.get('/api/cron/reminders', async (c) => {
  const expected = (c.env as any).REMINDER_TOKEN as string | undefined
  const given = c.req.header('X-Reminder-Token') || c.req.query('token') || ''
  if (!expected || given !== expected) return c.json({ error: 'unauthorized' }, 401)
  const { runReminders, describeRun } = await import('./lib/reminder-runner')
  const dryRun = c.req.query('dry') === '1'   // dry=1: 送らずに「送る予定の相手」だけ返す（確認用）
  const r = await runReminders(c.env.DB, new URL(c.req.url).origin, 'auto', { dryRun })
  return c.json({ ok: true, message: (dryRun ? '【確認のみ・送信なし】' : '') + describeRun(r), result: r })
})

// まとめて通知（11:00・14:00・17:00 JST に backup-worker から呼ばれる）。dry=1 は送らずに確認だけ
app.get('/api/cron/digest', async (c) => {
  const expected = (c.env as any).REMINDER_TOKEN as string | undefined
  const given = c.req.header('X-Reminder-Token') || c.req.query('token') || ''
  if (!expected || given !== expected) return c.json({ error: 'unauthorized' }, 401)
  const { runDigest, describeDigest } = await import('./lib/notify-digest')
  const dryRun = c.req.query('dry') === '1'
  const force = c.req.query('force') === '1'
  const r = await runDigest(c.env.DB, new URL(c.req.url).origin, { dryRun, force })
  return c.json({ ok: true, message: (dryRun ? '【確認のみ・送信なし】' : '') + describeDigest(r), result: r })
})

// 管理画面の「今すぐ実行」（業務管理課・管理者のみ。送らない日でも実行できる）
app.get('/api/trigger-review-reminders', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie') || null))
  if (!user || (user.role !== 'operations' && user.role !== 'admin' && !user.is_admin)) {
    return c.json({ error: 'unauthorized', message: '権限がありません' }, 403)
  }
  if ((user as any).preview_role || (user as any).preview_user) {
    return c.json({ error: 'preview', message: 'プレビュー中は実行できません' }, 403)
  }
  const { runReminders, describeRun } = await import('./lib/reminder-runner')
  const r = await runReminders(c.env.DB, new URL(c.req.url).origin, 'manual')
  return c.json({ ok: true, message: describeRun(r), result: r, sent: r.inbox.sent + r.review.sent })
})

// 手動リマインド（管理画面から特定ステップへ）
app.post('/api/review-remind/:stepId', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user || (user.role !== 'operations' && user.role !== 'admin' && !user.is_admin)) {
    return c.json({ error: 'unauthorized' }, 403)
  }

  const db = c.env.DB
  const stepId = c.req.param('stepId')

  const step = await db.prepare(`
    SELECT cs.*, u.name as reviewer_name, u.email as reviewer_email,
           a.application_number, a.title, a.id as app_id,
           m.name as mansion_name, ap.name as applicant_name
    FROM circulation_steps cs
    JOIN applications a ON cs.application_id = a.id
    JOIN users u ON cs.reviewer_id = u.id
    LEFT JOIN mansions m ON a.mansion_id = m.id
    LEFT JOIN users ap ON a.applicant_id = ap.id
    WHERE cs.id = ? AND cs.status = 'pending' AND a.status = 'circulating'
      AND a.current_step = cs.step_number
  `).bind(stepId).first() as any

  if (!step) return c.json({ error: 'ステップが見つかりません' }, 404)

  const smtp = await db.prepare('SELECT * FROM smtp_settings LIMIT 1').first() as any
  if (!smtp) {
    await logNotify(db, { type: 'review_reminder', channel: 'email', recipientId: step.reviewer_id, recipientName: step.reviewer_name, to: step.reviewer_email, status: 'skipped', error: 'メール送信設定（SMTP）がありません', applicationId: step.app_id })
    return c.json({ error: 'SMTP設定がありません' }, 500)
  }

  const newCount = (step.remind_count || 0) + 1
  const stepLabel: Record<number, string> = { 1: '上長', 2: '業務管理課', 3: '最終承認者' }
  const appUrl = `${new URL(c.req.url).origin}/applications/${step.app_id}`
  const subject = `【承認リマインド第${newCount}回】${step.application_number} - ${step.mansion_name || step.title} の確認をお願いします`
  const html = `
<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;background:#f5f5f5;">
  <div style="max-width:560px;margin:32px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
    <div style="background:#d97706;padding:20px 24px;">
      <h2 style="color:#fff;margin:0;font-size:18px;">⚠️ 承認リマインド（第${newCount}回）</h2>
      <p style="color:#fde68a;margin:4px 0 0;font-size:13px;">東京ディフェンス株式会社 建物管理部 請求回覧</p>
    </div>
    <div style="padding:24px;">
      <p>${step.reviewer_name} さん、${step.mansion_name || step.title} の${stepLabel[step.step_number] || '承認'}がまだ完了していません。ご確認をお願いします。</p>
      <a href="${appUrl}" style="display:inline-block;padding:12px 28px;background:#396999;color:#fff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">確認・承認する →</a>
    </div>
  </div>
</body></html>`

  const now = new Date().toISOString()
  const { sendMailDetailed } = await import('./lib/mail')
  const r = await sendMailDetailed(smtp, { to: step.reviewer_email, subject, html })
  const ok = r.ok
  await logNotify(db, { type: 'review_reminder', channel: 'email', recipientId: step.reviewer_id, recipientName: step.reviewer_name, to: step.reviewer_email, subject, status: ok ? 'sent' : 'failed', error: ok ? null : (r.error || '送信に失敗しました'), applicationId: step.app_id })
  if (ok) {
    await db.prepare('UPDATE circulation_steps SET remind_count = ?, last_reminded_at = ? WHERE id = ?')
      .bind(newCount, now, stepId).run()
    await db.prepare('INSERT INTO notification_logs (application_id, recipient_id, notification_type, email_to, subject, status) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(step.app_id, step.reviewer_id, 'review_reminder', step.reviewer_email, subject, 'sent').run()
  }

  return c.json({ ok, sent: ok, reviewer: step.reviewer_name, count: newCount })
})

// ============================================================
// 手動テスト用: 自動バックアップと同じ処理をPages側からも実行可能に
// （管理者専用 / 本体は別Workerのcronが自動実行）
// ============================================================
import {
  generateBackupSql as _genBackup,
  buildBackupFilename as _buildName,
  saveBackup as _saveBackup,
  pruneOldBackups as _prune,
} from './lib/backup'

app.get('/api/cron/backup-now', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user || !user.is_admin) return c.json({ error: 'unauthorized' }, 401)
  try {
    const { sql, rowCount } = await _genBackup(c.env.DB)
    const filename = _buildName('auto')
    await _saveBackup(c.env.R2, filename, sql, 'auto', rowCount)
    const pruneResult = await _prune(c.env.R2, 30)
    return c.json({ ok: true, filename, rowCount, pruned: pruneResult.deletedKeys.length })
  } catch (e: any) {
    return c.json({ ok: false, error: e?.message || String(e) }, 500)
  }
})

export default app
