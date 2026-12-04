import { Hono } from 'hono'
import { getSessionUser, getSessionIdFromCookie, hashPassword } from '../lib/auth'
import { layout } from './layout'
import {
  generateBackupSql,
  buildBackupFilename,
  saveBackup,
  listBackups,
  getBackup,
  deleteBackup,
  pruneOldBackups,
  restoreFromSql,
  formatBytes,
  formatJstDateTime,
} from '../lib/backup'
import driveRoutes from './drive'
import { sweepExpiredSessions } from '../lib/login-log'
import { NOTIFY_TYPE_LABEL, CHANNEL_LABEL, fmtJst } from '../lib/notify-log'
import { jstDate, noSendDays, nextAutoRunDate, fmtDateJa, noSendReason } from '../lib/business-day'
import { describeRun, adminSummaryRecipients } from '../lib/reminder-runner'
import { assigneeSyncEnabled, getSyncState, maybeSyncAssignees, runAssigneeSync } from '../lib/assignee-sync'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const admin = new Hono<{ Bindings: Bindings }>()

// 管理者チェックミドルウェア
admin.use('*', async (c, next) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  // AJAX呼び出し (fetch/xhr) の場合はJSONで401を返す（HTMLリダイレクトしない）
  const isAjax = c.req.header('X-Requested-With') === 'XMLHttpRequest'
    || (c.req.header('Content-Type') || '').includes('application/json')
    || (c.req.header('Accept') || '').includes('application/json')
  if (!user) {
    if (isAjax) return c.json({ ok: false, error: 'セッションが切れています。再ログインしてください。', needsLogin: true }, 401)
    return c.redirect('/login')
  }
  if (!user.is_admin) {
    if (isAjax) return c.json({ ok: false, error: '管理者権限が必要です' }, 403)
    return c.redirect('/')
  }
  c.set('user' as any, user)
  await next()
})

// /admin トップ → /admin/users へリダイレクト
admin.get('/', (c) => c.redirect('/admin/users'))

// Google Drive 自動保存 サブルート (/admin/drive/*)
admin.route('/drive', driveRoutes)

// ============================================================
// テストモード設定
// ============================================================
admin.get('/test-mode', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  // 最新のtest_mode取得
  const u = await db.prepare('SELECT test_mode FROM users WHERE id = ?').bind(user.uid).first() as any
  const isOn = u?.test_mode === 1
  const flash = c.req.query('flash')
  let flashHtml = ''
  if (flash === 'on') flashHtml = `<div class="bg-green-50 border border-green-200 text-green-700 text-sm px-4 py-3 rounded-lg">✅ テストモードを ON にしました</div>`
  if (flash === 'off') flashHtml = `<div class="bg-blue-50 border border-blue-200 text-blue-700 text-sm px-4 py-3 rounded-lg">ℹ️ テストモードを OFF にしました</div>`

  const content = `
    <div class="max-w-2xl space-y-5">
      ${flashHtml}
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div class="flex items-start gap-3 mb-4">
          <div class="w-10 h-10 bg-yellow-100 rounded-full flex items-center justify-center flex-shrink-0">
            <span class="text-xl">🧪</span>
          </div>
          <div class="flex-1">
            <h2 class="text-lg font-bold text-gray-800">テストモード設定</h2>
            <p class="text-xs text-gray-500 mt-1">
              管理者専用機能。<strong>あなたが作成する申請だけ</strong>がテストモードで動作します（他のユーザーには影響ありません）。
            </p>
          </div>
        </div>

        <div class="mb-5 p-4 rounded-lg ${isOn ? 'bg-yellow-50 border-2 border-yellow-300' : 'bg-gray-50 border border-gray-200'}">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm font-semibold ${isOn ? 'text-yellow-900' : 'text-gray-600'}">
                現在のステータス: ${isOn ? '🧪 テストモード稼働中' : '⚪ 通常運用中'}
              </p>
              <p class="text-xs mt-1 ${isOn ? 'text-yellow-700' : 'text-gray-500'}">
                ${isOn ? 'あなたの新規申請は「テスト申請」として作成されます' : '本番運用の設定です'}
              </p>
            </div>
            <form method="POST" action="/admin/test-mode/toggle">
              <button type="submit" class="${isOn ? 'bg-red-500 hover:bg-red-600' : 'bg-yellow-500 hover:bg-yellow-600'} text-white text-sm font-semibold px-4 py-2 rounded-lg transition">
                ${isOn ? 'テストモード OFF にする' : 'テストモード ON にする'}
              </button>
            </form>
          </div>
        </div>

        <div class="space-y-3 text-sm text-gray-700">
          <h3 class="font-semibold text-gray-800">🧪 テストモード ON にすると</h3>
          <ul class="list-disc list-inside space-y-1.5 text-xs text-gray-600 pl-2">
            <li>あなたの新規申請フォームで、回覧・承認先（上長・業務管理課・最終）のプルダウンに、通常の候補に加えて<strong>本橋 美由紀・山崎 修</strong>も表示されます</li>
            <li>作成された申請には <span class="inline-block bg-yellow-100 text-yellow-700 text-xs font-semibold px-2 py-0.5 rounded">🧪TEST</span> バッジが表示されます</li>
            <li>メール通知の件名に <code class="bg-gray-100 text-xs px-1.5 py-0.5 rounded">[TEST]</code> が付与されます</li>
            <li>LINE WORKS 通知にも 🧪TEST プレフィックスが付きます</li>
            <li>元請セット申請（申請A→B自動連携）などの動作確認も安全に行えます</li>
          </ul>

          <h3 class="font-semibold text-gray-800 pt-2">⚠️ 注意</h3>
          <ul class="list-disc list-inside space-y-1.5 text-xs text-gray-600 pl-2">
            <li>この設定は<strong>あなた自身の申請だけ</strong>に影響します。他ユーザーの申請は通常動作します</li>
            <li>テスト用でも回覧先ユーザーに<strong>実際に通知メール/LINE WORKSが届きます</strong>。テスト先に選ぶユーザーに事前確認してください</li>
            <li>テストが終わったら必ず OFF に戻してください</li>
          </ul>
        </div>
      </div>
    </div>
  `
  return c.html(layout('テストモード設定', content, user))
})

// テストモード切替
admin.post('/test-mode/toggle', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const u = await db.prepare('SELECT test_mode FROM users WHERE id = ?').bind(user.uid).first() as any
  const newVal = u?.test_mode === 1 ? 0 : 1
  await db.prepare('UPDATE users SET test_mode = ?, updated_at = datetime("now") WHERE id = ?').bind(newVal, user.uid).run()
  return c.redirect(`/admin/test-mode?flash=${newVal === 1 ? 'on' : 'off'}`)
})

// /admin/settings → /admin/smtp へリダイレクト（後方互換）
admin.get('/settings', (c) => c.redirect('/admin/smtp'))

// ユーザー一覧
admin.get('/users', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const users = await db.prepare(`
    SELECT u.*, s.name as supervisor_name,
      os.id as ops_staff_id, os.is_primary as ops_is_primary,
      hs.id as honsha_staff_id
    FROM users u
    LEFT JOIN users s ON u.supervisor_id = s.id
    LEFT JOIN operations_staff os ON os.user_id = u.id
    LEFT JOIN honsha_staff hs ON hs.user_id = u.id
    ORDER BY CAST(u.employee_number AS INTEGER)
  `).all()

  // rolesテーブルからラベル・色を取得
  const rolesData = await db.prepare("SELECT * FROM roles WHERE is_active = 1").all()
  const roleMap: Record<string, {label: string, color: string}> = {}
  ;(rolesData.results as any[]).forEach((r: any) => { roleMap[r.value] = {label: r.label, color: r.color} })
  // フォールバック
  const roleColorClass: Record<string, string> = {
    blue: 'bg-[#EEF4FA] text-[#2E5580]', indigo: 'bg-indigo-50 text-indigo-700',
    orange: 'bg-orange-50 text-orange-700', yellow: 'bg-yellow-50 text-yellow-700',
    green: 'bg-green-50 text-green-700', red: 'bg-red-50 text-red-700',
    purple: 'bg-purple-50 text-purple-700', gray: 'bg-gray-100 text-gray-600'
  }

  const content = `
    <div class="bg-white rounded-xl shadow-sm border border-gray-100">
      <div class="px-6 py-4 border-b border-gray-100 flex items-center justify-between">
        <h2 class="font-semibold text-gray-800 flex items-center gap-2">
          <svg class="w-5 h-5 text-[#396999]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"/></svg>
          閲覧ユーザー一覧（${users.results.length}件）
        </h2>
        <div class="flex gap-2">
          <a href="/admin/users/export" class="bg-green-600 hover:bg-green-700 text-white text-xs font-semibold px-3 py-2 rounded-lg transition flex items-center gap-1">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            CSV出力
          </a>
          <a href="/admin/users/new" class="bg-[#396999] hover:bg-[#2E5580] text-white text-xs font-semibold px-3 py-2 rounded-lg transition flex items-center gap-1">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
            追加
          </a>
        </div>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-3 py-3 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">社員番号 ▲</th>
              <th class="px-3 py-3 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">名前 ▲</th>
              <th class="px-3 py-3 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">役割 ▲</th>
              <th class="px-3 py-3 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">メール ▲</th>
              <th class="px-3 py-3 text-center text-xs font-semibold text-gray-500 whitespace-nowrap">
                <svg class="w-3.5 h-3.5 inline mr-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
                メール
              </th>
              <th class="px-3 py-3 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">
                <span style="color:#00B900;">●</span> LINE WORKS ID
              </th>
              <th class="px-3 py-3 text-center text-xs font-semibold text-gray-500 whitespace-nowrap">
                <span style="color:#00B900;">●</span> LW通知
              </th>
              <th class="px-3 py-3"></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100">
            ${(users.results as any[]).map(u => {
              const rm = roleMap[u.role]
              const baseLabel = rm ? rm.label : u.role
              const isSupLabel = (u.is_supervisor && u.role === 'front') ? baseLabel + '/上司'
                               : (u.is_admin && u.role !== 'admin') ? baseLabel + '/責任者'
                               : baseLabel
              const colorKey = rm ? rm.color : 'gray'
              const cls = roleColorClass[colorKey] || 'bg-gray-100 text-gray-600'
              const emailOn = u.notify_method === 'email' || u.notify_method === 'both' || !u.notify_method
              const lwOn    = u.notify_method === 'lineworks' || u.notify_method === 'both'
              const hasLw   = !!u.lineworks_user_id
              return `
              <tr class="hover:bg-gray-50 transition">
                <td class="px-3 py-3 font-mono text-xs text-gray-500">${u.employee_number}</td>
                <td class="px-3 py-3">
                  <div class="font-semibold text-gray-800 text-sm">${u.name}</div>
                  ${u.is_admin ? '<span class="text-xs bg-red-100 text-red-600 px-1.5 py-0.5 rounded">管理者</span>' : ''}
                  ${!u.is_active ? '<span class="text-xs bg-gray-100 text-gray-400 px-1.5 py-0.5 rounded">無効</span>' : ''}
                  ${u.notify_mode === 'digest' ? '<span class="text-xs bg-blue-50 text-blue-600 px-1.5 py-0.5 rounded" title="確認のお願いを11時・14時・17時にまとめて送ります">🕚 まとめて</span>' : u.notify_mode === 'off' ? '<span class="text-xs bg-gray-100 text-gray-500 px-1.5 py-0.5 rounded" title="確認のお願いを送りません">🔕 送らない</span>' : ''}
                </td>
                <td class="px-3 py-3">
                  <span class="${cls} text-xs px-2 py-0.5 rounded-full whitespace-nowrap">${isSupLabel}</span>
                </td>
                <td class="px-3 py-3 text-gray-500 text-xs max-w-[160px] truncate">${u.email || '-'}</td>

                <!-- メール通知トグル -->
                <td class="px-3 py-3 text-center">
                  <button
                    type="button"
                    onclick="toggleNotify(${u.id}, 'email', this)"
                    data-on="${emailOn ? '1' : '0'}"
                    title="${emailOn ? 'メール通知ON' : 'メール通知OFF'}"
                    class="relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ${emailOn ? 'bg-[#396999]' : 'bg-gray-200'}">
                    <span class="inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${emailOn ? 'translate-x-6' : 'translate-x-1'}"></span>
                  </button>
                </td>

                <!-- LINE WORKS ID -->
                <td class="px-3 py-3">
                  ${hasLw
                    ? `<span class="text-xs text-gray-600 flex items-center gap-1">
                        <span style="color:#00B900;font-size:10px;">●</span>
                        <span class="truncate max-w-[130px]">${u.lineworks_user_id}</span>
                       </span>`
                    : `<span class="text-xs text-gray-300">未設定</span>`
                  }
                </td>

                <!-- LW通知トグル -->
                <td class="px-3 py-3 text-center">
                  ${hasLw
                    ? `<button
                        type="button"
                        onclick="toggleNotify(${u.id}, 'lineworks', this)"
                        data-on="${lwOn ? '1' : '0'}"
                        title="${lwOn ? 'LW通知ON' : 'LW通知OFF'}"
                        class="relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ${lwOn ? 'bg-green-500' : 'bg-gray-200'}">
                        <span class="inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${lwOn ? 'translate-x-6' : 'translate-x-1'}"></span>
                       </button>`
                    : `<span class="text-xs text-gray-300">-</span>`
                  }
                </td>

                <td class="px-3 py-3">
                  <div class="flex flex-col gap-1 items-start">
                    <a href="/admin/users/${u.id}/edit" class="flex items-center gap-1 text-[#396999] hover:text-[#234166] text-xs font-medium px-2 py-1 bg-[#EEF4FA] hover:bg-[#D5E5F2] rounded transition whitespace-nowrap">
                      <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/></svg>
                      編集
                    </a>
                    ${hasLw ? `
                    <button type="button" onclick="lwTest(${u.id}, '${u.name.replace(/'/g, "\\'")}')"
                      class="flex items-center gap-1 text-green-600 hover:text-green-800 text-xs font-medium px-2 py-1 bg-green-50 hover:bg-green-100 rounded transition whitespace-nowrap">
                      <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"/></svg>
                      LWテスト
                    </button>
                    ` : ''}
                    ${u.employee_number !== 'admin' ? `
                    <button type="button" onclick="deleteUser(${u.id}, '${u.name.replace(/'/g, "\\'")}')"
                      class="flex items-center gap-1 text-red-500 hover:text-red-700 text-xs font-medium px-2 py-1 bg-red-50 hover:bg-red-100 rounded transition whitespace-nowrap">
                      <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                      削除
                    </button>
                    ` : '<span class="text-xs text-gray-300">-</span>'}
                  </div>
                </td>
              </tr>
              `
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `

  // 削除確認モーダル + 隠しフォーム
  const deleteModal = `
    <!-- 削除確認モーダル -->
    <div id="deleteModal" class="hidden fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50">
      <div class="bg-white rounded-xl shadow-xl p-6 w-full max-w-sm mx-4">
        <div class="flex items-center gap-3 mb-4">
          <div class="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center text-red-600 text-xl">⚠️</div>
          <h3 class="font-bold text-gray-800 text-lg">ユーザー削除の確認</h3>
        </div>
        <p class="text-gray-600 text-sm mb-2">以下のユーザーを削除します。</p>
        <p class="font-semibold text-gray-800 text-base mb-4" id="deleteTargetName"></p>
        <p class="text-xs text-red-500 bg-red-50 rounded p-2 mb-5">⚠ この操作は取り消せません。関連する担当者設定も解除されます。</p>
        <div class="flex gap-3">
          <button onclick="closeDeleteModal()" class="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50 transition">キャンセル</button>
          <button onclick="submitDelete()" class="flex-1 px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg text-sm font-semibold transition">削除する</button>
        </div>
      </div>
    </div>

    <!-- 削除用隠しフォーム -->
    <form id="deleteForm" method="POST" action="" class="hidden"></form>

    <!-- LINE WORKS テスト送信モーダル -->
    <div id="lwTestModal" class="hidden fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50">
      <div class="bg-white rounded-xl shadow-xl p-6 w-full max-w-sm mx-4">
        <div class="flex items-center gap-3 mb-4">
          <div class="w-10 h-10 rounded-full bg-green-100 flex items-center justify-center text-xl" style="color:#00B900;">●</div>
          <div>
            <h3 class="font-bold text-gray-800 text-base">LINE WORKS テスト送信</h3>
            <p class="text-xs text-gray-500" id="lwTestTargetName"></p>
          </div>
        </div>
        <!-- スピナー -->
        <div id="lwTestSpinner" class="flex flex-col items-center py-4 gap-2">
          <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-green-500"></div>
          <p class="text-sm text-gray-500">送信中...</p>
        </div>
        <!-- 結果 -->
        <p id="lwTestStatus" class="hidden"></p>
        <p id="lwTestMessage" class="text-sm text-gray-600 text-center mt-2 min-h-[1.5rem]"></p>
        <!-- 閉じるボタン -->
        <div id="lwTestCloseBtn" class="hidden mt-5">
          <button onclick="closeLwTestModal()" class="w-full px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-sm font-medium transition">閉じる</button>
        </div>
      </div>
    </div>

    <script>
      function deleteUser(userId, userName) {
        document.getElementById('deleteTargetName').textContent = '【' + userName + '】';
        document.getElementById('deleteForm').action = '/admin/users/' + userId + '/delete';
        document.getElementById('deleteModal').classList.remove('hidden');
      }
      function closeDeleteModal() {
        document.getElementById('deleteModal').classList.add('hidden');
      }
      function submitDelete() {
        document.getElementById('deleteForm').submit();
      }
      document.getElementById('deleteModal').addEventListener('click', function(e) {
        if (e.target === this) closeDeleteModal();
      });
      document.getElementById('lwTestModal').addEventListener('click', function(e) {
        if (e.target === this) closeLwTestModal();
      });

      // LINE WORKS テスト送信
      async function lwTest(userId, userName) {
        const modal = document.getElementById('lwTestModal');
        const nameEl = document.getElementById('lwTestTargetName');
        const statusEl = document.getElementById('lwTestStatus');
        const msgEl = document.getElementById('lwTestMessage');

        nameEl.textContent = userName + ' さん';
        statusEl.className = 'hidden';
        msgEl.textContent = '';
        document.getElementById('lwTestSpinner').classList.remove('hidden');
        document.getElementById('lwTestCloseBtn').classList.add('hidden');
        modal.classList.remove('hidden');

        try {
          const res = await fetch('/admin/users/' + userId + '/lw-test', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
              'X-Requested-With': 'XMLHttpRequest'
            }
          });
          // レスポンスが JSON でない可能性（セッション切れ等）に対応
          const contentType = res.headers.get('content-type') || '';
          let data;
          if (contentType.includes('application/json')) {
            data = await res.json();
          } else {
            // HTMLが返ってきたら「セッション切れ」の可能性が高い
            const text = await res.text();
            const looksLikeLogin = text.includes('<title>ログイン') || text.includes('/login');
            data = {
              ok: false,
              error: looksLikeLogin
                ? 'セッションが切れています。ページを再読込してログインし直してください。'
                : ('サーバーが予期しないレスポンスを返しました (HTTP ' + res.status + ')')
            };
          }
          document.getElementById('lwTestSpinner').classList.add('hidden');
          document.getElementById('lwTestCloseBtn').classList.remove('hidden');
          if (data.ok) {
            statusEl.textContent = '✅ 送信成功';
            statusEl.className = 'text-center text-green-600 font-semibold text-base';
            msgEl.textContent = data.message || '送信しました';
          } else {
            statusEl.textContent = '❌ 送信失敗';
            statusEl.className = 'text-center text-red-600 font-semibold text-base';
            msgEl.innerHTML = '';
            const errP = document.createElement('p');
            errP.className = 'text-xs text-red-600';
            errP.textContent = data.error || '不明なエラー';
            msgEl.appendChild(errP);
            if (data.hint) {
              const hintP = document.createElement('p');
              hintP.className = 'text-xs text-orange-700 bg-orange-50 border border-orange-200 rounded p-2 mt-2';
              hintP.textContent = '💡 ' + data.hint;
              msgEl.appendChild(hintP);
            }
            if (data.needsLogin) {
              const reloadBtn = document.createElement('button');
              reloadBtn.textContent = '再ログイン画面へ';
              reloadBtn.className = 'mt-3 w-full bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold py-2 rounded-lg';
              reloadBtn.onclick = () => { window.location.href = '/login'; };
              msgEl.appendChild(reloadBtn);
            }
            if (data.needsToken) {
              const cfgBtn = document.createElement('a');
              cfgBtn.textContent = 'LINE WORKS設定を開く';
              cfgBtn.href = '/admin/lineworks';
              cfgBtn.className = 'mt-3 block text-center bg-[#00B900] hover:bg-[#009e00] text-white text-sm font-semibold py-2 rounded-lg';
              msgEl.appendChild(cfgBtn);
            }
          }
        } catch(e) {
          document.getElementById('lwTestSpinner').classList.add('hidden');
          document.getElementById('lwTestCloseBtn').classList.remove('hidden');
          statusEl.textContent = '❌ 通信エラー';
          statusEl.className = 'text-center text-red-600 font-semibold text-base';
          msgEl.textContent = String(e && e.message ? e.message : e);
        }
      }
      function closeLwTestModal() {
        document.getElementById('lwTestModal').classList.add('hidden');
      }

      // 通知トグル: メール or LINE WORKS を即時保存
      async function toggleNotify(userId, type, btn) {
        const currentOn = btn.dataset.on === '1';
        const newOn = !currentOn;

        // UI即時更新
        btn.dataset.on = newOn ? '1' : '0';
        if (type === 'email') {
          btn.className = 'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ' + (newOn ? 'bg-[#396999]' : 'bg-gray-200');
        } else {
          btn.className = 'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ' + (newOn ? 'bg-green-500' : 'bg-gray-200');
        }
        btn.querySelector('span').className = 'inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ' + (newOn ? 'translate-x-6' : 'translate-x-1');
        btn.title = type === 'email'
          ? (newOn ? 'メール通知ON' : 'メール通知OFF')
          : (newOn ? 'LW通知ON' : 'LW通知OFF');

        // サーバーへ保存
        try {
          const res = await fetch('/admin/users/' + userId + '/notify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type, on: newOn })
          });
          if (!res.ok) throw new Error('save failed');
        } catch(e) {
          // 失敗時はロールバック
          btn.dataset.on = currentOn ? '1' : '0';
          if (type === 'email') {
            btn.className = 'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ' + (currentOn ? 'bg-[#396999]' : 'bg-gray-200');
          } else {
            btn.className = 'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ' + (currentOn ? 'bg-green-500' : 'bg-gray-200');
          }
          btn.querySelector('span').className = 'inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ' + (currentOn ? 'translate-x-6' : 'translate-x-1');
          alert('保存に失敗しました。再度お試しください。');
        }
      }
    </script>
  `

  // 削除完了・エラーメッセージ
  const params = new URL(c.req.url).searchParams
  const alertMsg = params.get('deleted') === '1'
    ? '<div class="mb-4 px-4 py-3 bg-green-50 border border-green-200 text-green-700 rounded-lg text-sm">✅ ユーザーを削除しました。</div>'
    : params.get('error') === 'self'
    ? '<div class="mb-4 px-4 py-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">❌ 自分自身は削除できません。</div>'
    : params.get('error') === 'admin'
    ? '<div class="mb-4 px-4 py-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">❌ システム管理者は削除できません。</div>'
    : ''

  return c.html(layout('ユーザー管理', alertMsg + content + deleteModal, user))
})

// ユーザー削除
admin.post('/users/:id/delete', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')

  // 自分自身は削除不可
  const me = (c as any).get('user')
  if (String(me.uid) === String(id)) {
    return c.redirect('/admin/users?error=self')
  }

  // adminユーザーは削除不可
  const target = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first() as any
  if (!target) return c.redirect('/admin/users')
  if (target.employee_number === 'admin') return c.redirect('/admin/users?error=admin')

  // 関連データを削除
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run()
  await db.prepare('DELETE FROM operations_staff WHERE user_id = ?').bind(id).run()
  await db.prepare('DELETE FROM honsha_staff WHERE user_id = ?').bind(id).run()
  // 上長として設定されている場合は解除
  await db.prepare('UPDATE users SET supervisor_id = NULL WHERE supervisor_id = ?').bind(id).run()
  // ユーザー削除
  await db.prepare('DELETE FROM users WHERE id = ?').bind(id).run()

  return c.redirect('/admin/users?deleted=1')
})

// 通知設定トグル AJAX API
admin.post('/users/:id/notify', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  const body = await c.req.json() as { type: 'email' | 'lineworks'; on: boolean }

  // 現在の notify_method を取得
  const u = await db.prepare('SELECT notify_method FROM users WHERE id = ?').bind(id).first() as any
  if (!u) return c.json({ ok: false, error: 'not found' }, 404)

  const current = u.notify_method || 'email'
  const emailOn = current === 'email' || current === 'both'
  const lwOn    = current === 'lineworks' || current === 'both'

  let newEmailOn = emailOn
  let newLwOn    = lwOn

  if (body.type === 'email')     newEmailOn = body.on
  if (body.type === 'lineworks') newLwOn    = body.on

  let newMethod: string
  if (newEmailOn && newLwOn)       newMethod = 'both'
  else if (newEmailOn)             newMethod = 'email'
  else if (newLwOn)                newMethod = 'lineworks'
  else                             newMethod = 'email'  // 両方OFFはメールに戻す

  await db.prepare('UPDATE users SET notify_method = ?, updated_at = datetime("now") WHERE id = ?')
    .bind(newMethod, id).run()

  return c.json({ ok: true, notify_method: newMethod })
})

// LINE WORKS テスト送信 AJAX API（ユーザー管理画面から）
admin.post('/users/:id/lw-test', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')

  // 対象ユーザーを取得
  const target = await db.prepare(
    'SELECT id, name, lineworks_user_id FROM users WHERE id = ?'
  ).bind(id).first() as any
  if (!target) return c.json({ ok: false, error: 'ユーザーが見つかりません' }, 404)
  if (!target.lineworks_user_id) return c.json({ ok: false, error: 'LINE WORKS IDが未設定です' })

  // LINE WORKS設定を取得
  const lwConfig = await db.prepare(
    'SELECT * FROM lineworks_config WHERE is_active = 1 LIMIT 1'
  ).first() as any
  if (!lwConfig) return c.json({ ok: false, error: 'LINE WORKS設定が未登録です' })

  try {
    const { sendLineWorksMessage, rowToConfig } = await import('../lib/lineworks')
    const config = rowToConfig(lwConfig)

    // アクセストークン未設定チェック
    const now = Math.floor(Date.now() / 1000)
    if (!config.accessToken && !config.refreshToken) {
      return c.json({
        ok: false,
        error: 'LINE WORKSアクセストークンが設定されていません。管理画面の「LINE WORKS設定」→「トークン設定」からアクセストークンを登録してください。',
        needsToken: true
      })
    }

    const msg = {
      type: 'text' as const,
      text: `【テスト通知】\n宛先: ${target.name} さん\nこのメッセージはユーザー管理画面から送信されたテストです。\nLINE WORKS通知は正常に動作しています。\n－－－\nhttps://webapp-production-exu.pages.dev/login`,
    }
    // トークン更新時のコールバックでDBを更新
    const result = await sendLineWorksMessage(
      config,
      target.lineworks_user_id,
      msg,
      async (tokenData) => {
        const expiresAt = Math.floor(Date.now() / 1000) + Number(tokenData.expires_in || 86400)
        await db.prepare(`
          UPDATE lineworks_config
          SET access_token=?, refresh_token=?, token_expires_at=?, updated_at=datetime("now")
          WHERE is_active=1
        `).bind(
          tokenData.access_token,
          tokenData.refresh_token || config.refreshToken || null,
          expiresAt
        ).run()
      }
    )
    if (result === true) {
      return c.json({ ok: true, message: `${target.name} さんへ送信しました` })
    } else {
      // Refresh Token エラーなど、トークン期限切れっぽい場合はガイドを付ける
      const isTokenError = typeof result === 'string' && (
        result.includes('Refresh token') ||
        result.includes('unauthorized_client') ||
        result.includes('invalid_token') ||
        result.includes('401')
      )
      return c.json({
        ok: false,
        error: result,
        needsToken: isTokenError,
        hint: isTokenError
          ? 'LINE WORKSのアクセストークンが期限切れの可能性があります。「LINE WORKS設定」画面でトークンを再取得してください。'
          : undefined
      })
    }
  } catch (e: any) {
    return c.json({ ok: false, error: e?.message || '不明なエラー' })
  }
})

// ユーザー一覧 CSV出力
admin.get('/users/export', async (c) => {
  const db = c.env.DB
  const users = await db.prepare(`
    SELECT employee_number, name, email, role, department,
      is_admin, is_supervisor, is_active, notify_method, lineworks_user_id
    FROM users ORDER BY CAST(employee_number AS INTEGER)
  `).all()

  const header = ['社員番号', '氏名', 'メール', '役割', '部署', '管理者', '上司', '有効', '通知方法', 'LINE WORKS ID']
  const rows = (users.results as any[]).map(u => [
    u.employee_number, u.name, u.email || '', u.role, u.department || '',
    u.is_admin ? '1' : '0', u.is_supervisor ? '1' : '0', u.is_active ? '1' : '0',
    u.notify_method || 'email', u.lineworks_user_id || ''
  ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))

  const csv = '\uFEFF' + [header.join(','), ...rows].join('\r\n')
  const now = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="users_${now}.csv"`,
    }
  })
})

// ユーザー追加フォーム
admin.get('/users/new', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const supervisors = await db.prepare("SELECT * FROM users WHERE is_active = 1 ORDER BY name").all()
  const roles = await db.prepare("SELECT * FROM roles WHERE is_active = 1 ORDER BY sort_order").all()
  return c.html(layout('ユーザー追加', userForm(null, supervisors.results as any[], undefined, undefined, roles.results as any[]), user))
})

// ユーザー追加処理
admin.post('/users', async (c) => {
  const db = c.env.DB
  const body = await c.req.parseBody() as any
  const hash = await hashPassword(body.employee_number) // 初期PW=社員番号
  await db.prepare(`
    INSERT INTO users (employee_number, name, email, department, role, is_supervisor, is_admin, supervisor_id, password_hash, must_change_password)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).bind(
    body.employee_number, body.name, body.email, body.department || null,
    body.role, body.is_supervisor ? 1 : 0, body.is_admin ? 1 : 0,
    body.supervisor_id ? parseInt(body.supervisor_id) : null, hash
  ).run()
  return c.redirect('/admin/users')
})

// ユーザー編集フォーム
admin.get('/users/:id/edit', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const target = await db.prepare('SELECT * FROM users WHERE id = ?').bind(c.req.param('id')).first() as any
  const supervisors = await db.prepare("SELECT * FROM users WHERE is_active = 1 ORDER BY name").all()
  const roles = await db.prepare("SELECT * FROM roles WHERE is_active = 1 ORDER BY sort_order").all()
  if (!target) return c.redirect('/admin/users')
  // 担当区分情報を取得
  const opsStaff = await db.prepare('SELECT * FROM operations_staff WHERE user_id = ?').bind(target.id).first() as any
  const honshaStaff = await db.prepare('SELECT * FROM honsha_staff WHERE user_id = ?').bind(target.id).first() as any
  return c.html(layout('ユーザー編集', userForm(target, supervisors.results as any[], opsStaff, honshaStaff, roles.results as any[]), user))
})

// ユーザー更新処理
admin.post('/users/:id', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  const body = await c.req.parseBody() as any
  await db.prepare(`
    UPDATE users SET name=?, email=?, department=?, role=?, is_supervisor=?, is_admin=?, supervisor_id=?, is_active=?,
      lineworks_user_id=?, notify_method=?, notify_mode=?, updated_at=datetime("now")
    WHERE id=?
  `).bind(
    body.name, body.email, body.department || null,
    body.role, body.is_supervisor ? 1 : 0, body.is_admin ? 1 : 0,
    body.supervisor_id ? parseInt(body.supervisor_id) : null,
    body.is_active ? 1 : 0,
    body.lineworks_user_id || null,
    body.notify_method || 'email',
    ['immediate', 'digest', 'off'].includes(body.notify_mode) ? body.notify_mode : 'immediate',
    id
  ).run()

  // パスワードリセット
  if (body.reset_password) {
    const hash = await hashPassword(body.employee_number)
    await db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?').bind(hash, id).run()
  }

  // ---- 担当区分の更新（operations_staff / honsha_staff）----
  // まず既存の担当設定をクリア
  await db.prepare('DELETE FROM operations_staff WHERE user_id = ?').bind(id).run()
  await db.prepare('DELETE FROM honsha_staff WHERE user_id = ?').bind(id).run()

  // 役割が operations の場合、担当/予備を登録
  if (body.role === 'operations' && body.ops_assignment) {
    const isPrimary = body.ops_assignment === 'primary' ? 1 : 0
    await db.prepare('INSERT OR IGNORE INTO operations_staff (user_id, is_primary) VALUES (?, ?)')
      .bind(id, isPrimary).run()
  }
  // 役割が honsha の場合、本社経理担当として登録
  if (body.role === 'honsha' && body.honsha_assignment === '1') {
    await db.prepare('INSERT OR IGNORE INTO honsha_staff (user_id) VALUES (?)').bind(id).run()
  }

  return c.redirect('/admin/users')
})

function userForm(user: any, supervisors: any[], opsStaff?: any, honshaStaff?: any, roles: any[] = []): string {
  // rolesが空の場合はデフォルト
  if (roles.length === 0) {
    roles = [
      { value: 'front', label: '担当者' },
      { value: 'operations', label: '業務管理課' },
      { value: 'accounting', label: '会計課' },
      { value: 'honsha', label: '本社経理' },
      { value: 'admin', label: '管理者' },
    ]
  }
  const isEdit = !!user

  return `
    <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6 max-w-2xl">
      <form method="POST" action="${isEdit ? `/admin/users/${user.id}` : '/admin/users'}">
        <div class="space-y-4">
          <div class="grid grid-cols-2 gap-4">
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">社員番号 <span class="text-red-500">*</span></label>
              <input type="text" name="employee_number" value="${user?.employee_number || ''}" ${isEdit ? 'readonly' : 'required'}
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none ${isEdit ? 'bg-gray-50' : ''}">
            </div>
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">氏名 <span class="text-red-500">*</span></label>
              <input type="text" name="name" value="${user?.name || ''}" required
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
          </div>
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">メールアドレス <span class="text-red-500">*</span></label>
            <input type="email" name="email" value="${user?.email || ''}" required
              class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
          </div>
          <div class="grid grid-cols-2 gap-4">
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">部署</label>
              <input type="text" name="department" value="${user?.department || ''}"
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">役割 <span class="text-red-500">*</span></label>
              <select name="role" required class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
                ${roles.map(r => `<option value="${r.value}" ${user?.role === r.value ? 'selected' : ''}>${r.label}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="flex gap-4 flex-wrap">
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" name="is_admin" value="1" ${user?.is_admin ? 'checked' : ''}
                class="w-4 h-4 text-[#396999] rounded">
              <span class="text-sm">管理者権限</span>
            </label>
            ${isEdit ? `
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" name="is_active" value="1" ${user?.is_active ? 'checked' : ''}
                class="w-4 h-4 text-[#396999] rounded">
              <span class="text-sm">アカウント有効</span>
            </label>
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" name="reset_password" value="1"
                class="w-4 h-4 text-orange-500 rounded">
              <span class="text-sm text-orange-600">パスワードリセット（社員番号に戻す）</span>
            </label>
            ` : ''}
          </div>

          <!-- LINE WORKS 通知設定 -->
          <div class="border-t border-gray-100 pt-4 mt-2">
            <h3 class="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
              <span style="color:#00B900;">●</span> LINE WORKS 通知設定
            </h3>
            <div class="grid grid-cols-1 gap-3">
              <div>
                <label class="block text-sm font-semibold text-gray-700 mb-1.5">LINE WORKS ユーザーID</label>
                <input type="text" name="lineworks_user_id" value="${user?.lineworks_user_id || ''}"
                  placeholder="例: yamada@tokyo-defense"
                  class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
                <p class="text-xs text-gray-400 mt-1">LINE WORKS のユーザーID（例: yamada@tokyo-defense）</p>
              </div>
              <div>
                <label class="block text-sm font-semibold text-gray-700 mb-1.5">通知方法</label>
                <select name="notify_method" class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
                  <option value="email" ${(!user?.notify_method || user?.notify_method === 'email') ? 'selected' : ''}>📧 メールのみ</option>
                  <option value="lineworks" ${user?.notify_method === 'lineworks' ? 'selected' : ''}>💬 LINE WORKSのみ</option>
                  <option value="both" ${user?.notify_method === 'both' ? 'selected' : ''}>📧💬 メール + LINE WORKS（両方）</option>
                </select>
              </div>
              <div>
                <label class="block text-sm font-semibold text-gray-700 mb-1.5">通知のタイミング（確認のお願い）</label>
                <select name="notify_mode" class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
                  <option value="immediate" ${(!user?.notify_mode || user?.notify_mode === 'immediate') ? 'selected' : ''}>⚡ すぐ届く（1件ごと）</option>
                  <option value="digest" ${user?.notify_mode === 'digest' ? 'selected' : ''}>🕚 まとめて届く（11時・14時・17時）</option>
                  <option value="off" ${user?.notify_mode === 'off' ? 'selected' : ''}>🔕 送らない</option>
                </select>
                <p class="text-xs text-gray-400 mt-1">承認のお願い・再申請・添付の差し替えのお知らせが対象です。差し戻しや完了など申請者へのお知らせは、いつもすぐ届きます。まとめて届く場合、確認待ちが0件の時刻と日曜・祝日・年末年始は送りません。</p>
              </div>
            </div>
          </div>

        </div>
        <div class="flex gap-3 mt-6">
          <a href="/admin/users" class="px-4 py-2.5 border border-gray-300 rounded-lg text-sm text-gray-600 hover:bg-gray-50 transition">キャンセル</a>
          <button type="submit" class="bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-6 py-2.5 rounded-lg transition text-sm">
            ${isEdit ? '更新する' : '追加する'}
          </button>
        </div>
      </form>
    </div>
    <script>
    </script>
  `
}

// マンション一覧
admin.get('/mansions', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  // 物件担当マスタ連携: 合言葉があれば、前回から30分以上経っていたら裏で同期
  const syncOn = assigneeSyncEnabled(c.env)
  if (syncOn) await maybeSyncAssignees(c)
  const syncState = syncOn ? await getSyncState(db) : null
  // 非表示(is_visible=0)は除外。復元は /admin/mansions/hidden から。
  const mansions = await db.prepare(`
    SELECT
      m.*,
      uf.name as front_name,
      us.name as supervisor_name,
      ua.name as accounting_name
    FROM mansions m
    LEFT JOIN users uf ON m.front_user_id = uf.id
    LEFT JOIN users us ON m.supervisor_user_id = us.id
    LEFT JOIN users ua ON m.accounting_user_id = ua.id
    WHERE m.is_visible = 1
    ORDER BY CAST(m.mansion_number AS INTEGER)
  `).all()

  // 非表示マンション件数（サマリー用）
  const hiddenCountRow = await db.prepare(
    'SELECT COUNT(*) as cnt FROM mansions WHERE is_visible = 0'
  ).first() as any
  const hiddenCount = hiddenCountRow?.cnt || 0

  // 選択肢用ユーザーマスタ
  //   フロント担当 = 担当者(front) or 担当者/上司(front_supervisor)
  //   上長         = 担当者/上司(front_supervisor)
  //   会計担当     = マンション会計課(accounting)
  //   ※ admin / operations / honsha / manager 等は業務上の役職と一致しないため除外
  const allUsers = await db.prepare("SELECT id, name, role FROM users WHERE is_active = 1 ORDER BY name").all()
  const users = allUsers.results as any[]
  const fronts = users.filter(u => ['front', 'front_supervisor'].includes(u.role))
  const supervisors = users.filter(u => u.role === 'front_supervisor')
  const accountings = users.filter(u => u.role === 'accounting')

  // 課の enum定数
  const SECTION_OPTIONS = ['1課', '2課', '3課']

  // 編集権限: admin または operations
  const canEdit = user.is_admin || user.role === 'operations' || user.role === 'admin'
  // 担当者3項目は物件担当マスタで一元管理（連携中はここでは変更不可）
  const canEditAssignee = canEdit && !syncOn

  // 未設定件数（サマリー用）
  const missingFront = (mansions.results as any[]).filter(m => !m.front_user_id).length
  const missingSupervisor = (mansions.results as any[]).filter(m => !m.supervisor_user_id).length
  const missingAccounting = (mansions.results as any[]).filter(m => !m.accounting_user_id).length
  const missingSection = (mansions.results as any[]).filter(m => !m.section).length

  const frontOptions = (selectedId: number | null) =>
    `<option value="">（未設定）</option>` +
    fronts.map(u => `<option value="${u.id}" ${selectedId === u.id ? 'selected' : ''}>${u.name}</option>`).join('')

  const supervisorOptions = (selectedId: number | null) =>
    `<option value="">（未設定）</option>` +
    supervisors.map(u => `<option value="${u.id}" ${selectedId === u.id ? 'selected' : ''}>${u.name}</option>`).join('')

  const accountingOptions = (selectedId: number | null) =>
    `<option value="">（未設定）</option>` +
    accountings.map(u => `<option value="${u.id}" ${selectedId === u.id ? 'selected' : ''}>${u.name}</option>`).join('')

  const sectionOptions = (selected: string | null) =>
    `<option value="">（未設定）</option>` +
    SECTION_OPTIONS.map(s => `<option value="${s}" ${selected === s ? 'selected' : ''}>${s}</option>`).join('')

  // 課ごとの色（バッジ用）
  const sectionColor = (s: string | null): string => {
    if (s === '1課') return 'bg-purple-100 text-purple-700 border-purple-300'
    if (s === '2課') return 'bg-blue-100 text-blue-700 border-blue-300'
    if (s === '3課') return 'bg-emerald-100 text-emerald-700 border-emerald-300'
    return 'bg-gray-100 text-gray-500 border-gray-300'
  }

  const hiddenFlashFlag = c.req.query('hidden') === '1'

  const fmtJst = (iso: string | null) => {
    if (!iso) return '-'
    const d = new Date(Date.parse(iso) + 9 * 3600 * 1000)
    const z = (n: number) => String(n).padStart(2, '0')
    return `${d.getUTCFullYear()}/${z(d.getUTCMonth() + 1)}/${z(d.getUTCDate())} ${z(d.getUTCHours())}:${z(d.getUTCMinutes())}`
  }
  const escH = (v: any) => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
  const syncFlash = escH(c.req.query('synced') || '')
  const syncFlashCount = parseInt(c.req.query('sc') || '0') || 0
  // 直近で担当者が実際に変わった反映（自動・手動どちらも）
  const lastChangeAt: string | null = syncState?.last_change_at || null
  const lastChangeCount: number = syncState?.last_change_count || 0
  const lastChangeTrigger = syncState?.last_change_trigger === 'manual' ? '今すぐ反映' : '画面表示時の自動反映'
  const lastChangeAgeMin = lastChangeAt ? (Date.now() - Date.parse(lastChangeAt)) / 60000 : Infinity
  const lastChangeRecent = lastChangeAgeMin < 24 * 60
  // 「今すぐ反映」で変更0件でも、直前（10分以内）の自動反映で変わっていればそれを添える
  const flashNote = syncFlash && syncFlashCount === 0 && lastChangeAgeMin < 10 && lastChangeCount > 0
    ? `（直前の${lastChangeTrigger}で ${lastChangeCount}件 反映済みです）` : ''
  let syncWarnings: string[] = []
  try { syncWarnings = JSON.parse(syncState?.last_warnings || '[]') } catch {}
  const recentLogs = syncOn
    ? ((await db.prepare("SELECT * FROM assignee_sync_log ORDER BY id DESC LIMIT 20").all().catch(() => ({ results: [] }))).results as any[])
    : []
  const fieldLabel: Record<string, string> = { front_user_id: 'フロント', supervisor_user_id: '上長', accounting_user_id: '会計' }
  const syncBanner = !syncOn ? '' : `
    <div class="mb-4 rounded-lg border ${syncState?.last_status === 'error' ? 'bg-red-50 border-red-200' : 'bg-sky-50 border-sky-200'} px-4 py-3 text-sm">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="${syncState?.last_status === 'error' ? 'text-red-700' : 'text-sky-800'}">
          🔗 担当者（フロント・上長・会計）は <b>物件担当マスタ（一元管理システム）</b> から自動反映されます（30分ごと）。
          <div class="text-xs mt-1">
            ${syncState?.last_status === 'error'
              ? `⚠️ ${escH(syncState.last_message || '物件担当マスタを読み込めませんでした')}（今の値のまま表示しています）`
              : `最終反映: ${fmtJst(syncState?.last_success_at)}　／　${escH(syncState?.last_message || '未実行')}`}
          </div>
        </div>
        ${canEdit ? `
        <form method="POST" action="/admin/mansions/sync-assignees">
          <button type="submit" class="bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold px-3 py-1.5 rounded transition whitespace-nowrap">🔄 今すぐ反映</button>
        </form>` : ''}
      </div>
      ${syncFlash ? `<div class="mt-2 text-xs text-emerald-700 font-semibold">✅ ${syncFlash}${flashNote}</div>` : ''}
      ${lastChangeAt && lastChangeCount > 0 ? `
        <div class="mt-2 text-xs ${lastChangeRecent ? 'inline-block bg-amber-50 border border-amber-300 text-amber-900 font-semibold rounded px-2 py-1' : 'text-gray-600'}">
          🆕 直近の担当者変更: ${fmtJst(lastChangeAt)} に <b>${lastChangeCount}件</b> 反映（${lastChangeTrigger}）
          <span class="font-normal">— 内容は下の「最近の反映履歴」で確認できます</span>
        </div>` : ''}
      ${syncWarnings.length ? `
        <details class="mt-2 text-xs text-amber-800">
          <summary class="cursor-pointer">⚠️ 反映できなかった担当者 ${syncWarnings.length}件</summary>
          <ul class="list-disc ml-5 mt-1">${syncWarnings.map(w => `<li>${escH(w)}</li>`).join('')}</ul>
        </details>` : ''}
      ${recentLogs.length ? `
        <details class="mt-2 text-xs text-gray-700">
          <summary class="cursor-pointer">📝 最近の反映履歴（最新20件）</summary>
          <table class="mt-1 text-xs"><tbody>
            ${recentLogs.map(l => `<tr><td class="pr-3 text-gray-500">${fmtJst(String(l.synced_at).replace(' ', 'T') + 'Z')}</td><td class="pr-3 font-mono">№${String(l.mansion_number).padStart(3, '0')}</td><td class="pr-3">${fieldLabel[l.field] || l.field}</td><td>${escH(l.old_name || '（未設定）')} → <b>${escH(l.new_name || '')}</b></td></tr>`).join('')}
          </tbody></table>
        </details>` : ''}
    </div>`

  const content = `
    ${syncBanner}
    ${hiddenFlashFlag ? `
      <div class="mb-4 bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm px-4 py-2.5 rounded-lg flex items-center justify-between">
        <span>✅ マンションを一覧から非表示にしました</span>
        <a href="/admin/mansions/hidden" class="text-xs underline hover:text-emerald-900">非表示一覧を確認 →</a>
      </div>
    ` : ''}
    <div class="bg-white rounded-xl shadow-sm border border-gray-100">
      <div class="px-6 py-4 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="font-semibold text-gray-800">マンション一覧 <span class="text-[#396999]">${mansions.results.length}件</span></h2>
          ${canEdit ? `
            <p class="text-xs text-gray-500 mt-1">💡 ${syncOn ? '課はプルダウンから変更するとその場で保存されます（担当者は物件担当マスタで変更してください）' : '担当フロント・会計担当はプルダウンから変更するとその場で保存されます'}</p>
          ` : ''}
        </div>
        <div class="flex items-center gap-2 flex-wrap">
          ${missingSection > 0 ? `
            <span class="text-xs bg-gray-50 border border-gray-300 text-gray-700 px-2.5 py-1 rounded-full">課 未設定: ${missingSection}件</span>
          ` : ''}
          ${missingFront > 0 ? `
            <span class="text-xs bg-blue-50 border border-blue-300 text-blue-800 px-2.5 py-1 rounded-full">ℹ️ フロント未設定: ${missingFront}件</span>
          ` : ''}
          ${missingSupervisor > 0 ? `
            <span class="text-xs bg-indigo-50 border border-indigo-300 text-indigo-800 px-2.5 py-1 rounded-full">ℹ️ 上長 未設定: ${missingSupervisor}件</span>
          ` : ''}
          ${missingAccounting > 0 ? `
            <span class="text-xs bg-amber-50 border border-amber-300 text-amber-800 px-2.5 py-1 rounded-full">⚠️ 会計担当未設定: ${missingAccounting}件</span>
          ` : ''}
          ${hiddenCount > 0 ? `
            <a href="/admin/mansions/hidden" class="text-xs bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-700 px-2.5 py-1 rounded-full transition">👁‍🗨 非表示: ${hiddenCount}件</a>
          ` : ''}
          <a href="/admin/mansions/new" class="bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-2 rounded-lg transition whitespace-nowrap">＋ マンション追加</a>
        </div>
      </div>

      <!-- 保存トースト -->
      <div id="saveToast" class="hidden fixed top-20 right-4 z-50 bg-emerald-600 text-white text-sm font-semibold px-4 py-2.5 rounded-lg shadow-lg flex items-center gap-2 transition-opacity">
        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>
        <span id="saveToastMessage">保存しました</span>
      </div>
      <div id="errorToast" class="hidden fixed top-20 right-4 z-50 bg-red-600 text-white text-sm font-semibold px-4 py-2.5 rounded-lg shadow-lg flex items-center gap-2 transition-opacity">
        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
        <span id="errorToastMessage">保存に失敗しました</span>
      </div>

      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-slate-800 text-white">
            <tr>
              <th class="px-3 py-3 text-left text-xs font-semibold w-20">物件№</th>
              <th class="px-4 py-3 text-left text-xs font-semibold">管理組合名</th>
              <th class="px-3 py-3 text-left text-xs font-semibold w-32">課</th>
              <th class="px-4 py-3 text-left text-xs font-semibold w-48">フロント担当</th>
              <th class="px-4 py-3 text-left text-xs font-semibold w-48">上長</th>
              <th class="px-4 py-3 text-left text-xs font-semibold w-48">会計担当</th>
              <th class="px-3 py-3 text-left text-xs font-semibold w-20">状態</th>
              <th class="px-3 py-3 w-12"></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100">
            ${(mansions.results as any[]).length === 0 ? '<tr><td colspan="8" class="px-4 py-8 text-center text-gray-400">マンションが登録されていません</td></tr>' :
              (mansions.results as any[]).map(m => {
                const numStr = m.mansion_number != null ? String(m.mansion_number).padStart(3, '0') : '-'
                return `
                <tr class="hover:bg-gray-50" data-mansion-id="${m.id}">
                  <td class="px-3 py-2 text-center font-mono text-xs text-gray-500 bg-gray-50 border-r border-gray-100">${numStr}</td>
                  <td class="px-4 py-2 font-medium text-gray-800">${m.name}</td>
                  <td class="px-3 py-2">
                    ${canEdit ? `
                      <select
                        onchange="saveMansionField(${m.id}, 'section', this.value, this)"
                        class="w-full px-2 py-1 border rounded text-xs font-semibold ${sectionColor(m.section)} focus:ring-2 focus:ring-[#396999] outline-none">
                        ${sectionOptions(m.section)}
                      </select>
                    ` : `
                      ${m.section
                        ? `<span class="inline-block text-xs font-semibold px-2 py-0.5 rounded-full border ${sectionColor(m.section)}">${m.section}</span>`
                        : `<span class="text-xs text-gray-400">（未設定）</span>`
                      }
                    `}
                  </td>
                  <td class="px-4 py-2">
                    ${canEditAssignee ? `
                      <select
                        onchange="saveMansionField(${m.id}, 'front_user_id', this.value, this)"
                        class="w-full px-2 py-1.5 border rounded text-xs focus:ring-2 focus:ring-[#396999] outline-none ${!m.front_user_id ? 'border-blue-300 bg-blue-50 text-blue-900' : 'border-gray-200'}">
                        ${frontOptions(m.front_user_id)}
                      </select>
                    ` : `
                      <span class="text-xs ${!m.front_name ? 'text-blue-600 font-semibold' : 'text-gray-700'}">${m.front_name || '（未設定）'}</span>
                    `}
                  </td>
                  <td class="px-4 py-2">
                    ${canEditAssignee ? `
                      <select
                        onchange="saveMansionField(${m.id}, 'supervisor_user_id', this.value, this)"
                        class="w-full px-2 py-1.5 border rounded text-xs focus:ring-2 focus:ring-[#396999] outline-none ${!m.supervisor_user_id ? 'border-indigo-300 bg-indigo-50 text-indigo-900' : 'border-gray-200'}">
                        ${supervisorOptions(m.supervisor_user_id)}
                      </select>
                    ` : `
                      <span class="text-xs ${!m.supervisor_name ? 'text-indigo-600 font-semibold' : 'text-gray-700'}">${m.supervisor_name || '（未設定）'}</span>
                    `}
                  </td>
                  <td class="px-4 py-2">
                    ${canEditAssignee ? `
                      <select
                        onchange="saveMansionField(${m.id}, 'accounting_user_id', this.value, this)"
                        class="w-full px-2 py-1.5 border rounded text-xs focus:ring-2 focus:ring-[#396999] outline-none ${!m.accounting_user_id ? 'border-amber-400 bg-amber-50 text-amber-900 font-semibold' : 'border-gray-200'}">
                        ${accountingOptions(m.accounting_user_id)}
                      </select>
                    ` : `
                      <span class="text-xs ${!m.accounting_name ? 'text-amber-700 font-semibold' : 'text-gray-700'}">${m.accounting_name || '⚠️ 未設定'}</span>
                    `}
                  </td>
                  <td class="px-3 py-2">
                    <form method="POST" action="/admin/mansions/${m.id}/toggle" class="flex items-center gap-1.5">
                      <button type="submit" class="relative inline-flex items-center w-9 h-5 rounded-full transition-colors focus:outline-none ${m.is_active ? 'bg-green-500' : 'bg-gray-300'}">
                        <span class="inline-block w-3.5 h-3.5 bg-white rounded-full shadow transition-transform ${m.is_active ? 'translate-x-5' : 'translate-x-0.5'}"></span>
                      </button>
                    </form>
                  </td>
                  <td class="px-3 py-2 text-center"><a href="/admin/mansions/${m.id}/edit" class="text-[#396999] hover:underline text-xs">詳細</a></td>
                </tr>
              `}).join('')
            }
          </tbody>
        </table>
      </div>
    </div>

    ${canEdit ? `
    <script>
      let toastTimer = null
      function showToast(kind, message) {
        const okEl = document.getElementById('saveToast')
        const ngEl = document.getElementById('errorToast')
        const target = kind === 'ok' ? okEl : ngEl
        const other = kind === 'ok' ? ngEl : okEl
        if (message) {
          (kind === 'ok' ? document.getElementById('saveToastMessage') : document.getElementById('errorToastMessage')).textContent = message
        }
        other.classList.add('hidden')
        target.classList.remove('hidden')
        target.style.opacity = '1'
        if (toastTimer) clearTimeout(toastTimer)
        toastTimer = setTimeout(() => {
          target.style.opacity = '0'
          setTimeout(() => target.classList.add('hidden'), 300)
        }, 2000)
      }

      async function saveMansionField(mansionId, field, value, selectEl) {
        // 変更前のスタイル退避
        const originalBorder = selectEl.style.border
        selectEl.disabled = true
        selectEl.style.opacity = '0.6'
        try {
          const res = await fetch(\`/admin/mansions/\${mansionId}/inline-update\`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'XMLHttpRequest'
            },
            credentials: 'same-origin',
            body: JSON.stringify({ field, value: value || null })
          })
          if (res.status === 401) {
            const data = await res.json().catch(() => ({}))
            showToast('ng', 'セッション切れです。再ログインしてください')
            if (data.needsLogin) {
              setTimeout(() => { location.href = '/login' }, 1500)
            }
            return
          }
          if (!res.ok) {
            const data = await res.json().catch(() => ({}))
            showToast('ng', data.error || \`保存失敗 (\${res.status})\`)
            return
          }
          const data = await res.json()
          showToast('ok', data.message || '保存しました')
          // 未設定→設定済み or 逆 の際にセルの見た目を更新
          if (field === 'front_user_id') {
            if (value) {
              selectEl.classList.remove('border-blue-300', 'bg-blue-50', 'text-blue-900')
              selectEl.classList.add('border-gray-200')
            } else {
              selectEl.classList.add('border-blue-300', 'bg-blue-50', 'text-blue-900')
              selectEl.classList.remove('border-gray-200')
            }
          } else if (field === 'supervisor_user_id') {
            if (value) {
              selectEl.classList.remove('border-indigo-300', 'bg-indigo-50', 'text-indigo-900')
              selectEl.classList.add('border-gray-200')
            } else {
              selectEl.classList.add('border-indigo-300', 'bg-indigo-50', 'text-indigo-900')
              selectEl.classList.remove('border-gray-200')
            }
          } else if (field === 'accounting_user_id') {
            if (value) {
              selectEl.classList.remove('border-amber-400', 'bg-amber-50', 'text-amber-900', 'font-semibold')
              selectEl.classList.add('border-gray-200')
            } else {
              selectEl.classList.add('border-amber-400', 'bg-amber-50', 'text-amber-900', 'font-semibold')
              selectEl.classList.remove('border-gray-200')
            }
          } else if (field === 'section') {
            // 課の色をリセット後、新しい値に応じて再適用
            const sectionColorMap = {
              '1課': ['bg-purple-100', 'text-purple-700', 'border-purple-300'],
              '2課': ['bg-blue-100', 'text-blue-700', 'border-blue-300'],
              '3課': ['bg-emerald-100', 'text-emerald-700', 'border-emerald-300'],
            }
            // 全部のカラークラスを外す
            const allColorClasses = [
              'bg-purple-100','text-purple-700','border-purple-300',
              'bg-blue-100','text-blue-700','border-blue-300',
              'bg-emerald-100','text-emerald-700','border-emerald-300',
              'bg-gray-100','text-gray-500','border-gray-300',
            ]
            allColorClasses.forEach(cls => selectEl.classList.remove(cls))
            const colors = sectionColorMap[value] || ['bg-gray-100', 'text-gray-500', 'border-gray-300']
            colors.forEach(cls => selectEl.classList.add(cls))
          }
        } catch (e) {
          showToast('ng', '通信エラー: ' + (e.message || e))
        } finally {
          selectEl.disabled = false
          selectEl.style.opacity = '1'
        }
      }
    </script>
    ` : ''}
  `
  return c.html(layout('マンション管理マスタ', content, user))
})

// マンション追加フォーム
admin.get('/mansions/new', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const users = await db.prepare("SELECT * FROM users WHERE is_active = 1 ORDER BY name").all()
  return c.html(layout('マンション追加', mansionForm(null, users.results as any[], assigneeSyncEnabled(c.env)), user))
})

// 非表示マンション一覧 (is_visible=0)
//   ⚠️ /mansions/:id/edit より前に定義しないと :id='hidden' として拾われる
admin.get('/mansions/hidden', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const rows = await db.prepare(`
    SELECT
      m.*,
      uf.name as front_name,
      us.name as supervisor_name,
      ua.name as accounting_name
    FROM mansions m
    LEFT JOIN users uf ON m.front_user_id = uf.id
    LEFT JOIN users us ON m.supervisor_user_id = us.id
    LEFT JOIN users ua ON m.accounting_user_id = ua.id
    WHERE m.is_visible = 0
    ORDER BY CAST(m.mansion_number AS INTEGER)
  `).all()

  const restoredFlag = c.req.query('restored') === '1'
  const sectionColor = (s: string | null): string => {
    if (s === '1課') return 'bg-purple-100 text-purple-700 border-purple-300'
    if (s === '2課') return 'bg-blue-100 text-blue-700 border-blue-300'
    if (s === '3課') return 'bg-emerald-100 text-emerald-700 border-emerald-300'
    return 'bg-gray-100 text-gray-500 border-gray-300'
  }

  const content = `
    <div class="bg-white rounded-xl shadow-sm border border-gray-100">
      <div class="px-6 py-4 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="font-semibold text-gray-800">👁‍🗨 非表示マンション一覧 <span class="text-slate-500">${rows.results.length}件</span></h2>
          <p class="text-xs text-gray-500 mt-1">「表示に戻す」を押すと、通常のマンション一覧に復帰します。</p>
        </div>
        <a href="/admin/mansions" class="text-sm text-[#396999] hover:underline">← マンション管理マスタに戻る</a>
      </div>

      ${restoredFlag ? `
      <div class="mx-6 mt-4 bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm px-4 py-2.5 rounded-lg">
        ✅ マンションを表示に戻しました
      </div>
      ` : ''}

      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-slate-800 text-white">
            <tr>
              <th class="px-3 py-3 text-left text-xs font-semibold w-20">物件№</th>
              <th class="px-4 py-3 text-left text-xs font-semibold">管理組合名</th>
              <th class="px-3 py-3 text-left text-xs font-semibold w-24">課</th>
              <th class="px-4 py-3 text-left text-xs font-semibold w-40">フロント担当</th>
              <th class="px-4 py-3 text-left text-xs font-semibold w-40">上長</th>
              <th class="px-4 py-3 text-left text-xs font-semibold w-40">会計担当</th>
              <th class="px-3 py-3 w-32"></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100">
            ${(rows.results as any[]).length === 0
              ? '<tr><td colspan="7" class="px-4 py-12 text-center text-gray-400">非表示のマンションはありません</td></tr>'
              : (rows.results as any[]).map((m: any) => {
                const numStr = m.mansion_number != null ? String(m.mansion_number).padStart(3, '0') : '-'
                return `
                <tr class="hover:bg-gray-50">
                  <td class="px-3 py-2 text-center font-mono text-xs text-gray-500 bg-gray-50 border-r border-gray-100">${numStr}</td>
                  <td class="px-4 py-2 font-medium text-gray-800">${m.name}</td>
                  <td class="px-3 py-2">
                    ${m.section
                      ? `<span class="inline-block text-xs font-semibold px-2 py-0.5 rounded-full border ${sectionColor(m.section)}">${m.section}</span>`
                      : `<span class="text-xs text-gray-400">-</span>`
                    }
                  </td>
                  <td class="px-4 py-2 text-xs text-gray-700">${m.front_name || '<span class="text-gray-400">-</span>'}</td>
                  <td class="px-4 py-2 text-xs text-gray-700">${m.supervisor_name || '<span class="text-gray-400">-</span>'}</td>
                  <td class="px-4 py-2 text-xs text-gray-700">${m.accounting_name || '<span class="text-gray-400">-</span>'}</td>
                  <td class="px-3 py-2 text-center">
                    <form method="POST" action="/admin/mansions/${m.id}/unhide"
                          onsubmit="return confirm('『${m.name}』を通常のマンション一覧に表示に戻しますか？')">
                      <button type="submit"
                        class="inline-flex items-center gap-1 bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-semibold px-3 py-1.5 rounded transition">
                        👁 表示に戻す
                      </button>
                    </form>
                  </td>
                </tr>
              `}).join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `
  return c.html(layout('非表示マンション一覧', content, user))
})

// 物件担当マスタから今すぐ反映
admin.post('/mansions/sync-assignees', async (c) => {
  const user = (c as any).get('user')
  if (!(user.is_admin || user.role === 'operations' || user.role === 'admin')) return c.redirect('/admin/mansions')
  const r = await runAssigneeSync(c.env, 'manual')
  return c.redirect('/admin/mansions' + (r.ok ? '?synced=' + encodeURIComponent(r.message) + '&sc=' + r.changed.length : ''))
})

// マンション追加
admin.post('/mansions', async (c) => {
  const db = c.env.DB
  const body = await c.req.parseBody() as any
  const mansionNumber = body.mansion_number ? parseInt(body.mansion_number) : null
  const SECTION_OPTIONS = ['1課', '2課', '3課']
  const section = body.section && SECTION_OPTIONS.includes(body.section) ? body.section : null
  await db.prepare(
    'INSERT INTO mansions (name, mansion_number, section, front_user_id, supervisor_user_id, accounting_user_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(
    body.name,
    mansionNumber,
    section,
    body.front_user_id || null,
    body.supervisor_user_id || null,
    body.accounting_user_id || null
  ).run()
  // 連携中は担当者をマスタの値で即反映
  if (assigneeSyncEnabled(c.env)) await runAssigneeSync(c.env).catch(() => {})
  return c.redirect('/admin/mansions')
})

// マンション編集フォーム
admin.get('/mansions/:id/edit', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const mansion = await db.prepare('SELECT * FROM mansions WHERE id = ?').bind(c.req.param('id')).first()
  const users = await db.prepare("SELECT * FROM users WHERE is_active = 1 ORDER BY name").all()
  if (!mansion) return c.redirect('/admin/mansions')
  return c.html(layout('マンション編集', mansionForm(mansion as any, users.results as any[], assigneeSyncEnabled(c.env)), user))
})

// 状態トグル
admin.post('/mansions/:id/toggle', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  await db.prepare(
    'UPDATE mansions SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END, updated_at = datetime("now") WHERE id = ?'
  ).bind(id).run()
  return c.redirect('/admin/mansions')
})

// 一覧から非表示にする (物理削除の代替: is_visible=0)
admin.post('/mansions/:id/hide', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  await db.prepare(
    'UPDATE mansions SET is_visible = 0, updated_at = datetime("now") WHERE id = ?'
  ).bind(id).run()
  return c.redirect('/admin/mansions?hidden=1')
})

// 一覧に表示に戻す (非表示解除)
admin.post('/mansions/:id/unhide', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  await db.prepare(
    'UPDATE mansions SET is_visible = 1, updated_at = datetime("now") WHERE id = ?'
  ).bind(id).run()
  return c.redirect('/admin/mansions/hidden?restored=1')
})

// マンション更新
admin.post('/mansions/:id', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  const body = await c.req.parseBody() as any
  const mansionNumber = body.mansion_number ? parseInt(body.mansion_number) : null
  const SECTION_OPTIONS = ['1課', '2課', '3課']
  const section = body.section && SECTION_OPTIONS.includes(body.section) ? body.section : null
  if (assigneeSyncEnabled(c.env)) {
    // 担当者は物件担当マスタで一元管理 → ここでは変更しない
    await db.prepare(
      'UPDATE mansions SET name=?, mansion_number=?, section=?, is_active=?, updated_at=datetime("now") WHERE id=?'
    ).bind(body.name, mansionNumber, section, body.is_active ? 1 : 0, id).run()
    return c.redirect('/admin/mansions')
  }
  await db.prepare(
    'UPDATE mansions SET name=?, mansion_number=?, section=?, front_user_id=?, supervisor_user_id=?, accounting_user_id=?, is_active=?, updated_at=datetime("now") WHERE id=?'
  ).bind(
    body.name,
    mansionNumber,
    section,
    body.front_user_id || null,
    body.supervisor_user_id || null,
    body.accounting_user_id || null,
    body.is_active ? 1 : 0,
    id
  ).run()
  return c.redirect('/admin/mansions')
})

// マンション一覧からのインライン更新（担当フロント／会計担当のみ、JSON API）
admin.post('/mansions/:id/inline-update', async (c) => {
  const user = (c as any).get('user')
  // 権限チェック（adminミドルウェアで認証済みだが、念のため）
  const isAllowed = user.is_admin || user.role === 'operations' || user.role === 'admin'
  if (!isAllowed) {
    return c.json({ success: false, error: '権限がありません' }, 403)
  }

  const db = c.env.DB
  const id = c.req.param('id')

  let payload: any
  try {
    payload = await c.req.json()
  } catch {
    return c.json({ success: false, error: 'リクエスト形式が不正です' }, 400)
  }
  const field = payload?.field
  const rawValue = payload?.value

  // 対象マンション存在チェック
  const mansion = await db.prepare('SELECT id, name FROM mansions WHERE id = ?').bind(id).first() as any
  if (!mansion) {
    return c.json({ success: false, error: 'マンションが見つかりません' }, 404)
  }

  // === section フィールド (文字列 enum) ===
  if (field === 'section') {
    const SECTION_OPTIONS = ['1課', '2課', '3課']
    const strValue = rawValue === '' || rawValue === undefined || rawValue === null
      ? null
      : String(rawValue).trim()
    if (strValue !== null && !SECTION_OPTIONS.includes(strValue)) {
      return c.json({ success: false, error: `課は「1課」「2課」「3課」のいずれかを指定してください` }, 400)
    }
    await db.prepare(`UPDATE mansions SET section = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(strValue, id).run()
    return c.json({
      success: true,
      message: `${mansion.name} の課を「${strValue || '（未設定）'}」に更新しました`,
      field,
      value: strValue,
    })
  }

  // === ユーザーID系フィールド ===
  const value = rawValue === '' || rawValue === undefined || rawValue === null ? null : parseInt(String(rawValue))

  // 更新可能フィールドをホワイトリストで制限
  //   ロール制限を業務用語と一致させる:
  //     フロント担当 = front / front_supervisor
  //     上長         = front_supervisor
  //     会計担当     = accounting
  const allowedFields: Record<string, { role: string[]; label: string }> = {
    front_user_id:      { role: ['front', 'front_supervisor'], label: 'フロント担当' },
    supervisor_user_id: { role: ['front_supervisor'],          label: '上長' },
    accounting_user_id: { role: ['accounting'],                label: '管理組合 会計担当者' },
  }
  const meta = allowedFields[field]
  if (meta && assigneeSyncEnabled(c.env)) {
    return c.json({ success: false, error: '担当者は物件担当マスタ（一元管理システム）で変更してください' }, 400)
  }
  if (!meta) {
    return c.json({ success: false, error: '更新できない項目です' }, 400)
  }

  // ユーザー存在＆ロール整合性チェック（未設定=nullは許可）
  let userName = '（未設定）'
  if (value !== null) {
    const target = await db.prepare('SELECT id, name, role, is_active FROM users WHERE id = ?').bind(value).first() as any
    if (!target) {
      return c.json({ success: false, error: '選択されたユーザーが見つかりません' }, 400)
    }
    if (!target.is_active) {
      return c.json({ success: false, error: '無効化されたユーザーは設定できません' }, 400)
    }
    if (!meta.role.includes(target.role)) {
      return c.json({ success: false, error: `このユーザーは${meta.label}として設定できません（ロール: ${target.role}）` }, 400)
    }
    userName = target.name
  }

  // 更新実行
  const sql = `UPDATE mansions SET ${field} = ?, updated_at = datetime('now') WHERE id = ?`
  await db.prepare(sql).bind(value, id).run()

  return c.json({
    success: true,
    message: `${mansion.name} の${meta.label}を「${userName}」に更新しました`,
    field,
    value,
    userName,
  })
})

function mansionForm(mansion: any, users: any[], lockAssignee = false): string {
  const isEdit = !!mansion
  const lockAttr = lockAssignee ? 'disabled' : ''
  // フロント担当 = 担当者(front) / 担当者/上司(front_supervisor)
  // 上長         = 担当者/上司(front_supervisor)
  // 会計担当     = マンション会計課(accounting)
  const fronts = users.filter(u => ['front', 'front_supervisor'].includes(u.role))
  const supervisors = users.filter(u => u.role === 'front_supervisor')
  const accountings = users.filter(u => u.role === 'accounting')
  const SECTION_OPTIONS = ['1課', '2課', '3課']

  return `
    <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6 max-w-xl">
      <form method="POST" action="${isEdit ? `/admin/mansions/${mansion.id}` : '/admin/mansions'}">
        <div class="space-y-4">
          <div class="grid grid-cols-3 gap-3">
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">物件№</label>
              <input type="number" name="mansion_number" value="${mansion?.mansion_number ?? ''}" placeholder="例: 1"
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
            <div class="col-span-2">
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">管理組合名 <span class="text-red-500">*</span></label>
              <input type="text" name="name" value="${mansion?.name || ''}" required
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
          </div>
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">課</label>
            <select name="section" class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              <option value="">選択してください</option>
              ${SECTION_OPTIONS.map(s => `<option value="${s}" ${mansion?.section === s ? 'selected' : ''}>${s}</option>`).join('')}
            </select>
          </div>
          ${lockAssignee ? `<p class="text-xs text-sky-700 bg-sky-50 border border-sky-200 rounded px-3 py-2">🔗 担当者（フロント・上長・会計）は物件担当マスタ（一元管理システム）から自動反映されます。変更は一元管理システムで行ってください。</p>` : ''}
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">フロント担当</label>
            <select name="front_user_id" ${lockAttr} class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              <option value="">選択してください</option>
              ${fronts.map(u => `<option value="${u.id}" ${mansion?.front_user_id === u.id ? 'selected' : ''}>${u.name}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">上長</label>
            <select name="supervisor_user_id" ${lockAttr} class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              <option value="">選択してください</option>
              ${supervisors.map(u => `<option value="${u.id}" ${mansion?.supervisor_user_id === u.id ? 'selected' : ''}>${u.name}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">管理組合 会計担当者</label>
            <select name="accounting_user_id" ${lockAttr} class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              <option value="">選択してください</option>
              ${accountings.map(u => `<option value="${u.id}" ${mansion?.accounting_user_id === u.id ? 'selected' : ''}>${u.name}</option>`).join('')}
            </select>
          </div>
          ${isEdit ? `
          <label class="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" name="is_active" value="1" ${mansion?.is_active ? 'checked' : ''} class="w-4 h-4 text-[#396999] rounded">
            <span class="text-sm">有効</span>
          </label>
          ` : ''}
        </div>
        <div class="flex gap-3 mt-6">
          <a href="/admin/mansions" class="px-4 py-2.5 border border-gray-300 rounded-lg text-sm text-gray-600 hover:bg-gray-50 transition">キャンセル</a>
          <button type="submit" class="bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-6 py-2.5 rounded-lg transition text-sm">${isEdit ? '更新する' : '追加する'}</button>
        </div>
      </form>

      ${isEdit ? `
      <!-- 一覧から非表示にする（論理削除の代替） -->
      <div class="mt-8 pt-6 border-t border-gray-200">
        <h3 class="text-sm font-semibold text-slate-700 mb-2">🗂 一覧表示の管理</h3>
        <p class="text-xs text-gray-500 mb-3">
          ⚠️ 使わなくなった物件は「一覧から非表示」にできます。<br>
          非表示にすると、通常のマンション一覧・新規申請フォームから表示されなくなります。<br>
          過去の申請データには影響しません。復元は 一覧上部の「👁‍🗨 非表示: N件」から可能です。
        </p>
        <form method="POST" action="/admin/mansions/${mansion.id}/hide"
              onsubmit="return confirm('『${mansion.name}』を一覧から非表示にしますか？\\n\\n・新規申請の候補から除外されます\\n・過去の申請データは影響なしで残ります\\n・復元は 一覧上部の「非表示」リンクから可能です')">
          <button type="submit"
            class="inline-flex items-center gap-2 bg-white hover:bg-slate-50 text-slate-700 text-sm font-semibold px-4 py-2 rounded-lg border border-slate-300 transition">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"/>
            </svg>
            このマンションを一覧から非表示にする
          </button>
        </form>
      </div>
      ` : ''}
    </div>
  `
}

// 担当者設定（業務管理課・本社経理）
admin.get('/staff', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const ops = await db.prepare(`
    SELECT os.*, u.name, u.employee_number FROM operations_staff os JOIN users u ON os.user_id = u.id
  `).all()
  const honsha = await db.prepare(`
    SELECT hs.*, u.name, u.employee_number FROM honsha_staff hs JOIN users u ON hs.user_id = u.id
  `).all()
  const allUsers = await db.prepare("SELECT * FROM users WHERE is_active = 1 ORDER BY name").all()

  const content = `
    <div class="space-y-6 max-w-2xl">
      <!-- 業務管理課 -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h2 class="font-semibold text-gray-800 mb-4">業務管理課担当者設定</h2>
        <div class="space-y-2 mb-4">
          ${(ops.results as any[]).map(o => `
            <div class="flex items-center justify-between bg-gray-50 rounded-lg px-4 py-3">
              <div>
                <span class="font-medium text-sm">${o.name}</span>
                <span class="text-xs text-gray-400 ml-2">${o.employee_number}</span>
                <span class="ml-2 text-xs ${o.is_primary ? 'bg-[#D5E5F2] text-[#396999]' : 'bg-gray-100 text-gray-500'} px-2 py-0.5 rounded-full">${o.is_primary ? '担当' : '予備'}</span>
              </div>
              <form method="POST" action="/admin/staff/ops/${o.id}/delete"><button type="submit" class="text-red-400 hover:text-red-600 text-xs" onclick="return confirm('削除しますか？')">削除</button></form>
            </div>
          `).join('')}
        </div>
        <form method="POST" action="/admin/staff/ops" class="flex gap-2">
          <select name="user_id" required class="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            <option value="">ユーザーを選択</option>
            ${(allUsers.results as any[]).map(u => `<option value="${u.id}">${u.name}</option>`).join('')}
          </select>
          <select name="is_primary" class="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            <option value="1">担当</option>
            <option value="0">予備</option>
          </select>
          <button type="submit" class="bg-[#396999] text-white text-sm px-4 py-2 rounded-lg hover:bg-[#2E5580] transition">追加</button>
        </form>
      </div>

      <!-- 本社経理 -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h2 class="font-semibold text-gray-800 mb-4">本社経理担当者設定</h2>
        <div class="space-y-2 mb-4">
          ${(honsha.results as any[]).map(h => `
            <div class="flex items-center justify-between bg-gray-50 rounded-lg px-4 py-3">
              <div>
                <span class="font-medium text-sm">${h.name}</span>
                <span class="text-xs text-gray-400 ml-2">${h.employee_number}</span>
              </div>
              <form method="POST" action="/admin/staff/honsha/${h.id}/delete"><button type="submit" class="text-red-400 hover:text-red-600 text-xs" onclick="return confirm('削除しますか？')">削除</button></form>
            </div>
          `).join('')}
        </div>
        <form method="POST" action="/admin/staff/honsha" class="flex gap-2">
          <select name="user_id" required class="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            <option value="">ユーザーを選択</option>
            ${(allUsers.results as any[]).map(u => `<option value="${u.id}">${u.name}</option>`).join('')}
          </select>
          <button type="submit" class="bg-[#396999] text-white text-sm px-4 py-2 rounded-lg hover:bg-[#2E5580] transition">追加</button>
        </form>
      </div>
    </div>
  `
  return c.html(layout('スタッフ担当者設定', content, user))
})

admin.post('/staff/ops', async (c) => {
  const body = await c.req.parseBody() as any
  await c.env.DB.prepare('INSERT OR IGNORE INTO operations_staff (user_id, is_primary) VALUES (?, ?)').bind(body.user_id, body.is_primary).run()
  return c.redirect('/admin/staff')
})
admin.post('/staff/ops/:id/delete', async (c) => {
  await c.env.DB.prepare('DELETE FROM operations_staff WHERE id = ?').bind(c.req.param('id')).run()
  return c.redirect('/admin/staff')
})
admin.post('/staff/honsha', async (c) => {
  const body = await c.req.parseBody() as any
  await c.env.DB.prepare('INSERT OR IGNORE INTO honsha_staff (user_id) VALUES (?)').bind(body.user_id).run()
  return c.redirect('/admin/staff')
})
admin.post('/staff/honsha/:id/delete', async (c) => {
  await c.env.DB.prepare('DELETE FROM honsha_staff WHERE id = ?').bind(c.req.param('id')).run()
  return c.redirect('/admin/staff')
})

// SMTP設定（Gmail専用）
admin.get('/smtp', async (c) => {
  const user = (c as any).get('user')
  const smtp = await c.env.DB.prepare('SELECT * FROM smtp_settings LIMIT 1').first() as any
  const saved = c.req.query('saved')

  const content = `
    <div class="space-y-5 max-w-xl">
      <!-- Gmail設定状態バナー -->
      <div class="bg-[#EEF4FA] border border-[#AECBE5] rounded-xl p-4 flex items-start gap-3">
        <svg class="w-5 h-5 text-[#396999] mt-0.5 shrink-0" viewBox="0 0 24 24" fill="currentColor">
          <path d="M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.910 1.528-1.145C21.69 2.28 24 3.434 24 5.457z"/>
        </svg>
        <div>
          <p class="text-sm font-semibold text-[#234166]">Gmail送信設定</p>
          <p class="text-xs text-[#396999] mt-0.5">送信元アカウント：<strong>tokyo.defense.mail@gmail.com</strong></p>
        </div>
      </div>

      ${saved ? `<div class="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-sm">✅ 設定を保存しました。</div>` : ''}
      ${c.req.query('test') === 'ok' ? `<div class="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-sm">✅ テストメールを送信しました（宛先: ${String(c.req.query('to') || '').replace(/[<>&"]/g, '')}）。受信箱（迷惑メールフォルダも）をご確認ください。</div>` : ''}
      ${c.req.query('test') === 'fail' ? `<div class="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm break-all">❌ メール送信に失敗しました<br><span class="text-xs">${String(c.req.query('detail') || '').replace(/[<>&"]/g, '')}</span></div>` : ''}

      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <form method="POST" action="/admin/smtp">
          <!-- 固定値（非表示） -->
          <input type="hidden" name="host" value="smtp.gmail.com">
          <input type="hidden" name="port" value="587">
          <input type="hidden" name="use_tls" value="1">

          <div class="space-y-4">
            <!-- Gmailアドレス -->
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">
                Gmailアドレス
                <span class="text-red-500">*</span>
              </label>
              <div class="relative">
                <span class="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">
                  <svg class="w-4 h-4" viewBox="0 0 24 24" fill="currentColor"><path d="M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.910 1.528-1.145C21.69 2.28 24 3.434 24 5.457z"/></svg>
                </span>
                <input type="email" name="username" name2="from_email"
                  value="${smtp?.username || 'tokyo.defense.mail@gmail.com'}"
                  required
                  class="w-full pl-9 pr-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none bg-gray-50"
                  readonly>
              </div>
              <input type="hidden" name="from_email" value="${smtp?.from_email || 'tokyo.defense.mail@gmail.com'}">
            </div>

            <!-- Gmailパスワード -->
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">
                Gmailパスワード（またはアプリパスワード）
                <span class="text-red-500">*</span>
              </label>
              <input type="password" name="password"
                placeholder="変更する場合のみ入力（空欄=現在の設定を維持）"
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              <p class="text-xs text-gray-400 mt-1">
                現在のパスワードは設定済みです。変更する場合のみ入力してください。
              </p>
            </div>

            <!-- 送信者名 -->
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">送信者名（メールの差出人表示）</label>
              <input type="text" name="from_name"
                value="${smtp?.from_name || '建物管理部 請求回覧（東京ディフェンス）'}"
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>

            <!-- 現在の設定確認（読み取り専用） -->
            <div class="bg-gray-50 rounded-lg p-4 text-xs text-gray-500 space-y-1">
              <p class="font-semibold text-gray-600 mb-2">📋 現在の設定</p>
              <p>SMTPサーバー：smtp.gmail.com:587（TLS有効・固定）</p>
              <p>送信元アドレス：${smtp?.from_email || 'tokyo.defense.mail@gmail.com'}</p>
              <p>送信者名：${smtp?.from_name || '建物管理部 請求回覧（東京ディフェンス）'}</p>
              <p>パスワード：${smtp?.password ? '設定済み ✅' : '未設定 ⚠️'}</p>
            </div>
          </div>

          <div class="flex gap-3 mt-6">
            <button type="submit"
              class="bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-6 py-2.5 rounded-lg transition text-sm">
              保存する
            </button>
          </div>
        </form>
      </div>

      <!-- メール送信テスト -->
      <form method="POST" action="/admin/smtp/test" class="bg-white rounded-xl shadow-sm border border-gray-100 p-4 flex items-center justify-between gap-3">
        <p class="text-sm text-gray-600">ログイン中のあなたのメールアドレス宛にテストメールを送信します</p>
        <button type="submit" class="px-4 py-2 border border-[#396999] text-[#396999] rounded-lg text-sm font-semibold hover:bg-[#EEF4FA] whitespace-nowrap">📧 テスト送信</button>
      </form>

      <!-- 注意事項 -->
      <div class="bg-yellow-50 border border-yellow-200 rounded-xl p-4 text-sm text-yellow-800">
        <p class="font-semibold mb-2">⚠️ Gmailご利用の注意事項</p>
        <ul class="list-disc list-inside space-y-1 text-xs">
          <li>Googleアカウントの「2段階認証」が必要です</li>
          <li>通常のパスワードではなく<strong>アプリパスワード</strong>（16桁）の使用を推奨します</li>
          <li>アプリパスワード：Googleアカウント → セキュリティ → アプリパスワード</li>
        </ul>
      </div>
    </div>
  `
  return c.html(layout('メール設定（Gmail）', content, user))
})

admin.post('/smtp', async (c) => {
  const db = c.env.DB
  const body = await c.req.parseBody() as any

  // Gmail固定値
  const host = 'smtp.gmail.com'
  const port = 587
  const use_tls = 1
  const username = body.username || 'tokyo.defense.mail@gmail.com'
  const from_email = body.from_email || username
  const from_name = body.from_name || '建物管理部 請求回覧（東京ディフェンス）'
  // アプリパスワードのスペースを自動除去（例: "abcd efgh ijkl mnop" → "abcdefghijklmnop"）
  const cleanPassword = body.password ? (body.password as string).replace(/\s/g, '') : null

  const existing = await db.prepare('SELECT id FROM smtp_settings LIMIT 1').first()

  if (existing) {
    let sql = 'UPDATE smtp_settings SET host=?, port=?, username=?, from_email=?, from_name=?, use_tls=?, updated_at=datetime("now")'
    const params: any[] = [host, port, username, from_email, from_name, use_tls]
    if (cleanPassword) { sql += ', password=?'; params.push(cleanPassword) }
    sql += ' WHERE id=?'; params.push((existing as any).id)
    await db.prepare(sql).bind(...params).run()
  } else {
    await db.prepare(
      'INSERT INTO smtp_settings (host, port, username, password, from_email, from_name, use_tls) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(host, port, username, cleanPassword, from_email, from_name, use_tls).run()
  }
  return c.redirect('/admin/smtp?saved=1')
})

// ============================================================
// メール送信テスト（ログイン中の管理者自身のアドレスへ送信し、失敗時はエラー内容を表示）
// ============================================================
admin.post('/smtp/test', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const smtp = await db.prepare('SELECT * FROM smtp_settings LIMIT 1').first() as any
  if (!smtp) return c.redirect('/admin/smtp?test=fail&detail=' + encodeURIComponent('メール設定が未登録です'))
  const me = await db.prepare('SELECT email FROM users WHERE id = ?').bind(user.uid).first() as any
  if (!me?.email) return c.redirect('/admin/smtp?test=fail&detail=' + encodeURIComponent('ログイン中ユーザーのメールアドレスが未設定です'))
  const { sendMailDetailed } = await import('../lib/mail')
  const r = await sendMailDetailed(smtp, {
    to: me.email,
    subject: '【テスト】建物管理部 請求回覧 メール送信テスト',
    html: `<p>メール送信テストです。</p><p>送信日時: ${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</p><p>このメールが届いていれば、メール設定は正常です。</p>`,
  })
  if (r.ok) return c.redirect('/admin/smtp?test=ok&to=' + encodeURIComponent(me.email))
  return c.redirect('/admin/smtp?test=fail&detail=' + encodeURIComponent(String(r.error || 'unknown').slice(0, 200)))
})

// ============================================================
// リマインダー設定
// ============================================================
admin.get('/reminder', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const params = new URL(c.req.url).searchParams
  const saved = params.get('saved') === '1'

  const settings = await db.prepare('SELECT * FROM reminder_settings WHERE id = 1').first() as any

  // 送らない日（日曜・祝日・年末年始）を1年分。画面のスケジュール例の計算に使う
  const todayJst = jstDate() as string
  const noSend = noSendDays(todayJst, 400)
  const nextRun = nextAutoRunDate()
  let lastRun: any = null
  try { lastRun = settings?.last_run_result ? JSON.parse(settings.last_run_result) : null } catch { lastRun = null }
  const upcomingHolidays = noSend.filter(d => d.reason !== '日曜日').slice(0, 6)
  // 管理者へのまとめ：送り先の候補（有効なユーザー全員）と、今の送り先
  const summaryOn = settings?.admin_summary_active !== 0
  const summaryTo = await adminSummaryRecipients(db, settings?.admin_summary_ids)
  const summaryToIds = new Set(summaryTo.map(u => u.id))
  const allUsers = (await db.prepare('SELECT id, name, is_admin, notify_method FROM users WHERE is_active = 1 ORDER BY is_admin DESC, CAST(employee_number AS INTEGER), name').all()).results as any[]
  const methodJa = (m: string) => m === 'lineworks' ? 'LINE WORKS' : m === 'both' ? 'メール＋LINE WORKS' : 'メール'

  const content = `
    <div class="max-w-xl space-y-4">
      <h2 class="text-xl font-bold text-gray-800">⏰ リマインダー設定</h2>

      <!-- 自動送信の状況 -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-5 text-sm space-y-2">
        <p class="font-bold text-gray-800">🕗 自動送信の状況</p>
        <p class="text-gray-700">毎朝 <strong>8:00（日本時間）</strong>に自動で確認し、送る日が来ているものだけ送信します。</p>
        <p class="text-gray-700">次の自動送信：<strong class="text-[#234166]">${fmtDateJa(nextRun)} 8:00</strong>
          ${noSendReason(todayJst) ? `<span class="ml-1 text-xs text-gray-500">（今日は${noSendReason(todayJst)}のため送りません）</span>` : ''}</p>
        <p class="text-gray-700">前回の実行：${settings?.last_run_at ? `<span class="text-gray-500">${fmtJst(settings.last_run_at, true)}</span> ` : ''}${describeRun(lastRun)}</p>
        <p class="text-xs text-gray-500">送らない日：日曜日・祝日・年末年始（12/29〜1/4）。土曜日は送ります。
          ${upcomingHolidays.length ? `<br>この先の祝日・休み：${upcomingHolidays.map(d => `${fmtDateJa(d.date)}${d.reason}`).join('、')}` : ''}</p>
      </div>

      ${saved ? '<div class="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-sm">✅ 設定を保存しました。</div>' : ''}

      <!-- ① 受付→申請リマインド -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h3 class="text-base font-bold text-gray-800 mb-1">📥 ① 受付後の申請リマインド</h3>
        <p class="text-sm text-gray-500 mb-5">
          フロント担当者が請求書受付後に回覧申請を行っていない場合、<br>
          指定した日数ごとに自動リマインドメールを送信します。
        </p>

        <form method="POST" action="/admin/reminder" class="space-y-5">

          <div class="flex items-center gap-3 p-4 bg-gray-50 rounded-lg">
            <label class="relative inline-flex items-center cursor-pointer">
              <input type="checkbox" name="is_active" value="1" ${settings?.is_active ? 'checked' : ''}
                class="sr-only peer" onchange="toggleForm(this, 'reminderForm')">
              <div class="w-11 h-6 bg-gray-300 peer-focus:ring-2 peer-focus:ring-[#396999] rounded-full peer
                          peer-checked:after:translate-x-full peer-checked:bg-[#396999]
                          after:content-[''] after:absolute after:top-0.5 after:left-[2px]
                          after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all"></div>
            </label>
            <span class="text-sm font-semibold text-gray-700">自動リマインドを有効にする</span>
          </div>

          <div id="reminderForm" class="${settings?.is_active ? '' : 'opacity-50 pointer-events-none'}">
            <div class="space-y-2">
              <label class="block text-sm font-semibold text-gray-700">リマインド間隔（日数）</label>
              <div class="flex items-center gap-3">
                <input type="number" name="remind_interval_days"
                  value="${settings?.remind_interval_days || 3}"
                  min="1" max="30" required
                  class="w-24 border border-gray-300 rounded-lg px-3 py-2 text-sm text-center focus:ring-2 focus:ring-[#396999] outline-none">
                <span class="text-sm text-gray-600">日ごとにリマインドメールを送信</span>
              </div>
              <p class="text-xs text-gray-400">担当者へ送った日（前回のリマインドを送った日）から数えて、その日数後の朝8時に送信</p>
            </div>
            <div class="space-y-2 mt-4">
              <label class="block text-sm font-semibold text-gray-700">最大リマインド回数</label>
              <div class="flex items-center gap-3">
                <input type="number" name="remind_max_count"
                  value="${settings?.remind_max_count || 3}"
                  min="1" max="10" required
                  class="w-24 border border-gray-300 rounded-lg px-3 py-2 text-sm text-center focus:ring-2 focus:ring-[#396999] outline-none">
                <span class="text-sm text-gray-600">回まで送信</span>
              </div>
            </div>
            <div class="mt-5 p-4 bg-[#EEF4FA] rounded-lg text-xs text-[#2E5580] space-y-1" id="preview"></div>
          </div>

          <div class="flex gap-3 pt-2">
            <button type="submit"
              class="bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-6 py-2.5 rounded-lg transition text-sm">
              保存する
            </button>
          </div>
        </form>
      </div>

      <!-- ② 承認者リマインド -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h3 class="text-base font-bold text-gray-800 mb-1">✅ ② 承認者へのリマインド</h3>
        <p class="text-sm text-gray-500 mb-5">
          回覧中の申請で承認者（上長・業務管理課・最終承認者）が<br>
          指定日数以上承認しない場合、リマインドメールを自動送信します。
        </p>

        <form method="POST" action="/admin/reminder-review" class="space-y-5">

          <div class="flex items-center gap-3 p-4 bg-gray-50 rounded-lg">
            <label class="relative inline-flex items-center cursor-pointer">
              <input type="checkbox" name="review_remind_is_active" value="1" ${settings?.review_remind_is_active ? 'checked' : ''}
                class="sr-only peer" onchange="toggleForm(this, 'reviewReminderForm')">
              <div class="w-11 h-6 bg-gray-300 peer-focus:ring-2 peer-focus:ring-[#396999] rounded-full peer
                          peer-checked:after:translate-x-full peer-checked:bg-[#396999]
                          after:content-[''] after:absolute after:top-0.5 after:left-[2px]
                          after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all"></div>
            </label>
            <span class="text-sm font-semibold text-gray-700">承認リマインドを有効にする</span>
          </div>

          <div id="reviewReminderForm" class="${settings?.review_remind_is_active ? '' : 'opacity-50 pointer-events-none'}">
            <div class="space-y-2">
              <label class="block text-sm font-semibold text-gray-700">リマインド間隔（日数）</label>
              <div class="flex items-center gap-3">
                <input type="number" name="review_remind_interval_days"
                  value="${settings?.review_remind_interval_days || 2}"
                  min="1" max="30" required
                  class="w-24 border border-gray-300 rounded-lg px-3 py-2 text-sm text-center focus:ring-2 focus:ring-[#396999] outline-none"
                  oninput="updateReviewPreview()">
                <span class="text-sm text-gray-600">日ごとにリマインドメールを送信</span>
              </div>
              <p class="text-xs text-gray-400">確認待ちになった日（前回のリマインドを送った日）から数えて、その日数後の朝8時に送信</p>
            </div>
            <div class="space-y-2 mt-4">
              <label class="block text-sm font-semibold text-gray-700">最大リマインド回数</label>
              <div class="flex items-center gap-3">
                <input type="number" name="review_remind_max_count"
                  value="${settings?.review_remind_max_count || 3}"
                  min="1" max="10" required
                  class="w-24 border border-gray-300 rounded-lg px-3 py-2 text-sm text-center focus:ring-2 focus:ring-[#396999] outline-none"
                  oninput="updateReviewPreview()">
                <span class="text-sm text-gray-600">回まで送信</span>
              </div>
            </div>
            <div class="mt-5 p-4 bg-orange-50 rounded-lg text-xs text-orange-700 space-y-1" id="reviewPreview"></div>
          </div>

          <!-- 手動実行ボタン -->
          <div class="flex items-center gap-3 pt-2">
            <button type="submit"
              class="bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-6 py-2.5 rounded-lg transition text-sm">
              保存する
            </button>
            <button type="button" onclick="triggerReviewReminder()"
              class="bg-orange-500 hover:bg-orange-600 text-white font-semibold px-6 py-2.5 rounded-lg transition text-sm">
              今すぐ実行
            </button>
          </div>
          <div id="triggerResult" class="hidden text-sm px-4 py-2 rounded-lg"></div>
        </form>
      </div>

      <!-- ③ 管理者へのまとめ -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h3 class="text-base font-bold text-gray-800 mb-1">📋 ③ 管理者へのまとめ</h3>
        <p class="text-sm text-gray-500 mb-4">
          リマインドを送った日は、その後に「誰に何を送ったか」のまとめを1通送ります。<br>
          送った件数が0件の日は送りません。届け方は、受け取る人の通知設定（メール／LINE WORKS）のとおりです。
        </p>
        <form method="POST" action="/admin/reminder-summary" class="space-y-4">
          <label class="flex items-center gap-3 p-3 bg-gray-50 rounded-lg cursor-pointer">
            <input type="checkbox" name="admin_summary_active" value="1" ${summaryOn ? 'checked' : ''} class="w-4 h-4">
            <span class="text-sm font-semibold text-gray-700">まとめを送る</span>
          </label>
          <div>
            <p class="text-sm font-semibold text-gray-700 mb-1">送り先 <span class="text-xs font-normal text-gray-400">（最初は管理者の権限がある人全員）</span></p>
            <div class="max-h-56 overflow-y-auto border border-gray-200 rounded-lg divide-y divide-gray-100">
              ${allUsers.map(u => `
              <label class="flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" name="admin_summary_ids" value="${u.id}" ${summaryToIds.has(u.id) ? 'checked' : ''} class="w-4 h-4">
                <span class="text-gray-800">${String(u.name).replace(/[<>&"]/g, '')}</span>
                ${u.is_admin ? '<span class="text-[10px] bg-[#EEF4FA] text-[#396999] px-1.5 rounded">管理者</span>' : ''}
                <span class="ml-auto text-[11px] text-gray-400">${methodJa(u.notify_method)}</span>
              </label>`).join('')}
            </div>
          </div>
          <button type="submit" class="bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-6 py-2.5 rounded-lg transition text-sm">保存する</button>
        </form>
      </div>

      <!-- 動作説明 -->
      <div class="bg-yellow-50 border border-yellow-200 rounded-xl p-4 text-sm text-yellow-800">
        <p class="font-semibold mb-2">📝 リマインダーの動作について</p>
        <ul class="list-disc list-inside space-y-1 text-xs">
          <li>毎朝 8:00（日本時間）に自動で確認・送信します</li>
          <li>① 担当者へ送った日から、設定した日数が経った未申請の受付に送信。<strong>2回目以降は、マンションの上長にも知らせます</strong>（上長が担当者本人のときは送りません）</li>
          <li>② 確認待ちになった日から、設定した日数が経った承認者に送信（その人の通知設定：メール／LINE WORKS のとおり）</li>
          <li>送った日は、③の送り先に「まとめ」を1通送ります</li>
          <li>2回目以降は、実際に前回送った日から数えます</li>
          <li>送る日が日曜日・祝日・年末年始（12/29〜1/4）のときは、次の送れる日の朝8時に送信（土曜日は送ります）</li>
          <li>最大回数まで送ったら、それ以上は送りません</li>
          <li>申請・承認・否決・差し戻しが行われると、その件のリマインドは止まります</li>
          <li>「今すぐ実行」は、送る日が来ているものをその場で送ります（①②の両方）</li>
        </ul>
      </div>
    </div>

    <script>
      function toggleForm(cb, formId) {
        const form = document.getElementById(formId);
        if (!form) return;
        form.classList.toggle('opacity-50', !cb.checked);
        form.classList.toggle('pointer-events-none', !cb.checked);
      }

      // 送らない日（日曜・祝日・年末年始）。サーバーで計算した1年分
      const NO_SEND = ${JSON.stringify(Object.fromEntries(noSend.map(d => [d.date, d.reason])))};
      const TODAY = '${todayJst}';
      const WEEK = ['日','月','火','水','木','金','土'];
      function addDays(ds, n) { const [y,m,d] = ds.split('-').map(Number); const t = new Date(Date.UTC(y, m-1, d+n)); return t.toISOString().slice(0,10); }
      function fmt(ds) { const [y,m,d] = ds.split('-').map(Number); return m + '/' + d + '（' + WEEK[new Date(Date.UTC(y,m-1,d)).getUTCDay()] + '）'; }
      function nextSend(ds) { let d = ds; for (let i = 0; i < 60 && NO_SEND[d]; i++) d = addDays(d, 1); return d; }
      function scheduleHtml(title, startLabel, interval, maxCount) {
        // 例：今日の15時に送った場合
        let html = '<p class="font-semibold mb-2">📅 ' + title + '（例：' + fmt(TODAY) + ' 15:00 に' + startLabel + '場合）</p>';
        let base = TODAY;
        for (let i = 1; i <= maxCount; i++) {
          const planned = addDays(base, Math.max(1, interval));
          const date = nextSend(planned);
          html += '<p>第' + i + '回 → <strong>' + fmt(date) + ' 8:00</strong>'
            + (date !== planned ? ' <span class="opacity-75">（' + fmt(planned) + 'は' + NO_SEND[planned] + 'のため）</span>' : '') + '</p>';
          base = date;
        }
        return html;
      }
      function updatePreview() {
        const interval = parseInt(document.querySelector('[name=remind_interval_days]')?.value || '3');
        const maxCount = Math.min(10, parseInt(document.querySelector('[name=remind_max_count]')?.value || '3'));
        const preview = document.getElementById('preview');
        if (!preview) return;
        preview.innerHTML = scheduleHtml('送信スケジュール', '担当者へ送った', interval, maxCount);
      }

      function updateReviewPreview() {
        const interval = parseInt(document.querySelector('[name=review_remind_interval_days]')?.value || '2');
        const maxCount = Math.min(10, parseInt(document.querySelector('[name=review_remind_max_count]')?.value || '3'));
        const preview = document.getElementById('reviewPreview');
        if (!preview) return;
        preview.innerHTML = scheduleHtml('承認リマインド スケジュール', '確認待ちになった', interval, maxCount);
      }

      async function triggerReviewReminder() {
        const btn = event.target;
        const resultEl = document.getElementById('triggerResult');
        btn.disabled = true;
        btn.textContent = '実行中...';
        try {
          const res = await fetch('/api/trigger-review-reminders');
          const data = await res.json();
          if (!res.ok) throw new Error(data.message || 'エラー');
          resultEl.className = 'text-sm px-4 py-2 rounded-lg bg-green-50 text-green-700 border border-green-200';
          resultEl.textContent = '✅ ' + data.message;
          resultEl.classList.remove('hidden');
        } catch(e) {
          resultEl.className = 'text-sm px-4 py-2 rounded-lg bg-red-50 text-red-700 border border-red-200';
          resultEl.textContent = '❌ ' + (e && e.message ? e.message : 'エラーが発生しました');
          resultEl.classList.remove('hidden');
        } finally {
          btn.disabled = false;
          btn.textContent = '今すぐ実行';
        }
      }

      document.querySelectorAll('[name=remind_interval_days],[name=remind_max_count]').forEach(el => {
        el.addEventListener('input', updatePreview);
      });
      updatePreview();
      updateReviewPreview();
    </script>
  `
  return c.html(layout('リマインダー設定', content, user))
})

admin.post('/reminder', async (c) => {
  const db = c.env.DB
  const me = (c as any).get('user')
  const body = await c.req.parseBody() as any

  const isActive = body.is_active ? 1 : 0
  const intervalDays = Math.max(1, Math.min(30, parseInt(body.remind_interval_days) || 3))
  const maxCount = Math.max(1, Math.min(10, parseInt(body.remind_max_count) || 3))
  const now = new Date().toISOString()

  const existing = await db.prepare('SELECT id FROM reminder_settings LIMIT 1').first()
  if (existing) {
    await db.prepare(`
      UPDATE reminder_settings
      SET remind_interval_days=?, remind_max_count=?, is_active=?, updated_by=?, updated_at=?
      WHERE id=1
    `).bind(intervalDays, maxCount, isActive, me.id, now).run()
  } else {
    await db.prepare(`
      INSERT INTO reminder_settings (remind_interval_days, remind_max_count, is_active, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(intervalDays, maxCount, isActive, me.id, now).run()
  }
  return c.redirect('/admin/reminder?saved=1')
})

// 管理者へのまとめ 設定保存
admin.post('/reminder-summary', async (c) => {
  const db = c.env.DB
  const body = await c.req.parseBody({ all: true }) as any
  const active = body.admin_summary_active ? 1 : 0
  const raw = body.admin_summary_ids
  const ids = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((v: any) => parseInt(String(v))).filter((n: number) => n > 0)
  await db.prepare('UPDATE reminder_settings SET admin_summary_active = ?, admin_summary_ids = ?, updated_at = ? WHERE id = 1')
    .bind(active, JSON.stringify(ids), new Date().toISOString()).run()
  return c.redirect('/admin/reminder?saved=1')
})

// 承認リマインド設定保存
admin.post('/reminder-review', async (c) => {
  const db = c.env.DB
  const me = (c as any).get('user')
  const body = await c.req.parseBody() as any

  const isActive = body.review_remind_is_active ? 1 : 0
  const intervalDays = Math.max(1, Math.min(30, parseInt(body.review_remind_interval_days) || 2))
  const maxCount = Math.max(1, Math.min(10, parseInt(body.review_remind_max_count) || 3))
  const now = new Date().toISOString()

  const existing = await db.prepare('SELECT id FROM reminder_settings LIMIT 1').first()
  if (existing) {
    await db.prepare(`
      UPDATE reminder_settings
      SET review_remind_interval_days=?, review_remind_max_count=?, review_remind_is_active=?, updated_by=?, updated_at=?
      WHERE id=1
    `).bind(intervalDays, maxCount, isActive, me.id, now).run()
  } else {
    await db.prepare(`
      INSERT INTO reminder_settings (review_remind_interval_days, review_remind_max_count, review_remind_is_active, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(intervalDays, maxCount, isActive, me.id, now).run()
  }
  return c.redirect('/admin/reminder?saved=1')
})

// ============================================================
// 役割マスタ管理
// ============================================================
admin.get('/roles', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const roles = await db.prepare('SELECT * FROM roles ORDER BY sort_order').all()
  const saved = c.req.query('saved')
  const deleted = c.req.query('deleted')

  const content = `
    <div class="space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-xl font-bold text-gray-800">🏷️ 役割マスタ管理</h2>
        <button onclick="document.getElementById('addModal').classList.remove('hidden')"
          class="bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-2 rounded-lg transition">
          ＋ 役割を追加
        </button>
      </div>

      ${saved ? '<div class="bg-green-50 border border-green-200 text-green-700 text-sm px-4 py-2 rounded-lg">✅ 保存しました</div>' : ''}
      ${deleted ? '<div class="bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-2 rounded-lg">🗑 削除しました</div>' : ''}

      <div class="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <table class="w-full text-sm">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">表示名</th>
              <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">内部値</th>
              <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">バッジ色</th>
              <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">順番</th>
              <th class="px-4 py-3 text-left text-xs font-semibold text-gray-500">状態</th>
              <th class="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-50">
            ${(roles.results as any[]).map(r => {
              const colorMap: Record<string,string> = {
                blue:'bg-[#EEF4FA] text-[#2E5580]', indigo:'bg-indigo-50 text-indigo-700',
                orange:'bg-orange-50 text-orange-700', yellow:'bg-yellow-50 text-yellow-700',
                green:'bg-green-50 text-green-700', red:'bg-red-50 text-red-700',
                purple:'bg-purple-50 text-purple-700', gray:'bg-gray-100 text-gray-600'
              }
              const cls = colorMap[r.color] || 'bg-gray-100 text-gray-600'
              return `
              <tr class="hover:bg-gray-50">
                <td class="px-4 py-3">
                  <span class="${cls} text-xs px-2 py-0.5 rounded-full font-medium">${r.label}</span>
                </td>
                <td class="px-4 py-3 font-mono text-xs text-gray-400">${r.value}</td>
                <td class="px-4 py-3">
                  <span class="text-xs ${cls} px-2 py-0.5 rounded">${r.color}</span>
                </td>
                <td class="px-4 py-3 text-gray-500 text-xs">${r.sort_order}</td>
                <td class="px-4 py-3">
                  ${r.is_active
                    ? '<span class="text-green-600 text-xs">● 有効</span>'
                    : '<span class="text-gray-400 text-xs">● 無効</span>'}
                </td>
                <td class="px-4 py-3">
                  <div class="flex gap-2">
                    <button onclick="openEditModal(${r.id},'${r.value}','${r.label}','${r.color}',${r.sort_order},${r.is_active})"
                      class="text-xs px-2 py-1 bg-[#EEF4FA] text-[#396999] hover:bg-[#D5E5F2] rounded transition">編集</button>
                    ${r.value !== 'admin' && r.value !== 'front' ? `
                    <form method="POST" action="/admin/roles/${r.id}/delete" onsubmit="return confirm('「${r.label}」を削除しますか？')">
                      <button type="submit" class="text-xs px-2 py-1 bg-red-50 text-red-500 hover:bg-red-100 rounded transition">削除</button>
                    </form>` : '<span class="text-xs text-gray-300 px-2">-</span>'}
                  </div>
                </td>
              </tr>`
            }).join('')}
          </tbody>
        </table>
      </div>

      <div class="bg-[#EEF4FA] border border-[#AECBE5] rounded-lg p-4 text-sm text-[#2E5580]">
        <p class="font-semibold mb-1">💡 役割について</p>
        <ul class="text-xs space-y-1 text-[#396999]">
          <li>• <strong>担当者（front）</strong>・<strong>管理者（admin）</strong>は削除できません</li>
          <li>• 追加した役割はユーザー編集画面のプルダウンにすぐ反映されます</li>
          <li>• 「担当者/上司」はユーザー編集の <strong>上司フラグ</strong> で設定してください</li>
        </ul>
      </div>
    </div>

    <!-- 追加モーダル -->
    <div id="addModal" class="hidden fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50">
      <div class="bg-white rounded-xl shadow-xl p-6 w-full max-w-md mx-4">
        <h3 class="font-bold text-gray-800 text-lg mb-4">＋ 役割を追加</h3>
        <form method="POST" action="/admin/roles" class="space-y-4">
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1">表示名 <span class="text-red-500">*</span></label>
            <input type="text" name="label" required placeholder="例：不動産部"
              class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
          </div>
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1">内部値（英数字）<span class="text-red-500">*</span></label>
            <input type="text" name="value" required placeholder="例：realestate" pattern="[a-z0-9_]+"
              class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            <p class="text-xs text-gray-400 mt-1">小文字英数字とアンダースコアのみ</p>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1">バッジ色</label>
              <select name="color" class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
                <option value="blue">青（blue）</option>
                <option value="indigo">藍（indigo）</option>
                <option value="orange">橙（orange）</option>
                <option value="yellow">黄（yellow）</option>
                <option value="green">緑（green）</option>
                <option value="red">赤（red）</option>
                <option value="purple">紫（purple）</option>
                <option value="gray">灰（gray）</option>
              </select>
            </div>
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1">表示順</label>
              <input type="number" name="sort_order" value="100" min="0"
                class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
          </div>
          <div class="flex gap-3 pt-2">
            <button type="button" onclick="document.getElementById('addModal').classList.add('hidden')"
              class="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm hover:bg-gray-50 transition">キャンセル</button>
            <button type="submit"
              class="flex-1 px-4 py-2 bg-[#396999] hover:bg-[#2E5580] text-white font-semibold rounded-lg text-sm transition">追加する</button>
          </div>
        </form>
      </div>
    </div>

    <!-- 編集モーダル -->
    <div id="editModal" class="hidden fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50">
      <div class="bg-white rounded-xl shadow-xl p-6 w-full max-w-md mx-4">
        <h3 class="font-bold text-gray-800 text-lg mb-4">✏️ 役割を編集</h3>
        <form id="editForm" method="POST" action="" class="space-y-4">
          <input type="hidden" name="_method" value="PUT">
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1">表示名 <span class="text-red-500">*</span></label>
            <input type="text" id="editLabel" name="label" required
              class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
          </div>
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1">内部値</label>
            <input type="text" id="editValue" name="value" readonly
              class="w-full px-3 py-2 border border-gray-200 bg-gray-50 rounded-lg text-sm text-gray-400">
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1">バッジ色</label>
              <select id="editColor" name="color" class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
                <option value="blue">青（blue）</option>
                <option value="indigo">藍（indigo）</option>
                <option value="orange">橙（orange）</option>
                <option value="yellow">黄（yellow）</option>
                <option value="green">緑（green）</option>
                <option value="red">赤（red）</option>
                <option value="purple">紫（purple）</option>
                <option value="gray">灰（gray）</option>
              </select>
            </div>
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1">表示順</label>
              <input type="number" id="editSortOrder" name="sort_order" min="0"
                class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
          </div>
          <div>
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" id="editIsActive" name="is_active" value="1"
                class="w-4 h-4 text-[#396999] rounded">
              <span class="text-sm">有効</span>
            </label>
          </div>
          <div class="flex gap-3 pt-2">
            <button type="button" onclick="document.getElementById('editModal').classList.add('hidden')"
              class="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm hover:bg-gray-50 transition">キャンセル</button>
            <button type="submit"
              class="flex-1 px-4 py-2 bg-[#396999] hover:bg-[#2E5580] text-white font-semibold rounded-lg text-sm transition">更新する</button>
          </div>
        </form>
      </div>
    </div>

    <script>
      function openEditModal(id, value, label, color, sortOrder, isActive) {
        document.getElementById('editForm').action = '/admin/roles/' + id;
        document.getElementById('editLabel').value = label;
        document.getElementById('editValue').value = value;
        document.getElementById('editColor').value = color;
        document.getElementById('editSortOrder').value = sortOrder;
        document.getElementById('editIsActive').checked = isActive == 1;
        document.getElementById('editModal').classList.remove('hidden');
      }
    </script>
  `
  return c.html(layout('役割マスタ管理', content, user))
})

// 役割追加
admin.post('/roles', async (c) => {
  const db = c.env.DB
  const body = await c.req.parseBody() as any
  await db.prepare(
    'INSERT OR IGNORE INTO roles (value, label, color, sort_order) VALUES (?, ?, ?, ?)'
  ).bind(body.value, body.label, body.color || 'blue', parseInt(body.sort_order) || 100).run()
  return c.redirect('/admin/roles?saved=1')
})

// 役割更新
admin.post('/roles/:id', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  const body = await c.req.parseBody() as any
  await db.prepare(
    'UPDATE roles SET label=?, color=?, sort_order=?, is_active=? WHERE id=?'
  ).bind(body.label, body.color || 'blue', parseInt(body.sort_order) || 0, body.is_active ? 1 : 0, id).run()
  return c.redirect('/admin/roles?saved=1')
})

// 役割削除
admin.post('/roles/:id/delete', async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  // front・adminは削除不可
  const role = await db.prepare('SELECT value FROM roles WHERE id = ?').bind(id).first() as any
  if (!role || role.value === 'front' || role.value === 'admin') return c.redirect('/admin/roles')
  await db.prepare('DELETE FROM roles WHERE id = ?').bind(id).run()
  return c.redirect('/admin/roles?deleted=1')
})

// ============================================================
// データバックアップ（R2 + SQL ベースの本番運用バックアップ）
// ============================================================
admin.get('/backup', async (c) => {
  const user = (c as any).get('user')
  const params = new URL(c.req.url).searchParams
  const flash = params.get('flash') || ''
  const detail = params.get('detail') || ''

  // R2からバックアップ一覧を取得
  let backups: any[] = []
  let listError = ''
  try {
    backups = await listBackups(c.env.R2)
  } catch (e: any) {
    listError = e?.message || String(e)
  }

  // フラッシュメッセージ
  let alertHtml = ''
  if (flash === 'backup_ok') {
    alertHtml = `<div class="px-4 py-3 bg-green-50 border border-green-200 text-green-700 rounded-lg text-sm flex items-center gap-2">
      <span>✅</span><span>バックアップを作成しました${detail ? `（${detail}）` : ''}</span>
    </div>`
  } else if (flash === 'backup_fail') {
    alertHtml = `<div class="px-4 py-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">
      ❌ バックアップに失敗しました${detail ? `: ${detail}` : ''}
    </div>`
  } else if (flash === 'restore_ok') {
    alertHtml = `<div class="px-4 py-3 bg-green-50 border border-green-200 text-green-700 rounded-lg text-sm">
      ✅ データを復元しました${detail ? `（${detail}）` : ''}。ページを再読込してください。
    </div>`
  } else if (flash === 'restore_fail') {
    alertHtml = `<div class="px-4 py-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">
      ❌ 復元に失敗しました${detail ? `: ${detail}` : ''}
    </div>`
  } else if (flash === 'delete_ok') {
    alertHtml = `<div class="px-4 py-3 bg-green-50 border border-green-200 text-green-700 rounded-lg text-sm">
      ✅ バックアップを削除しました
    </div>`
  } else if (flash === 'delete_fail') {
    alertHtml = `<div class="px-4 py-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">
      ❌ 削除に失敗しました${detail ? `: ${detail}` : ''}
    </div>`
  }

  const sourceBadge = (s: string) => {
    if (s === 'auto') return '<span class="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-[#D5E5F2] text-[#396999]">自動</span>'
    if (s === 'pre_restore') return '<span class="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-orange-100 text-orange-700">復元前</span>'
    return '<span class="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-green-100 text-green-700">手動</span>'
  }

  const rows = backups.map((b: any) => `
    <tr class="border-b border-gray-100 hover:bg-gray-50">
      <td class="px-4 py-3 text-xs text-gray-700 font-mono">${b.filename}</td>
      <td class="px-4 py-3 text-xs text-gray-600 whitespace-nowrap text-right">${formatBytes(b.size)}</td>
      <td class="px-4 py-3 text-xs text-gray-600 whitespace-nowrap text-right">${b.rowCount != null ? b.rowCount.toLocaleString() : '-'}</td>
      <td class="px-4 py-3 text-xs text-gray-600 whitespace-nowrap">${formatJstDateTime(b.uploaded)}</td>
      <td class="px-4 py-3 whitespace-nowrap">${sourceBadge(b.source)}</td>
      <td class="px-4 py-3 whitespace-nowrap">
        <div class="flex items-center gap-1.5">
          <a href="/admin/backup/download/${encodeURIComponent(b.key)}"
            class="inline-flex items-center gap-1 bg-blue-500 hover:bg-blue-600 text-white text-xs font-semibold px-2.5 py-1.5 rounded transition">
            <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            DL
          </a>
          <button type="button"
            onclick="confirmRestore('${b.key}', '${b.filename}')"
            class="inline-flex items-center gap-1 bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold px-2.5 py-1.5 rounded transition">
            <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
            復元
          </button>
          <button type="button"
            onclick="confirmDelete('${b.key}', '${b.filename}')"
            class="inline-flex items-center gap-1 bg-red-500 hover:bg-red-600 text-white text-xs font-semibold px-2.5 py-1.5 rounded transition">
            <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6M1 7h22M9 7V4a1 1 0 011-1h4a1 1 0 011 1v3"/></svg>
          </button>
        </div>
      </td>
    </tr>
  `).join('')

  const content = `
    <div class="space-y-4">
      ${alertHtml}

      <div class="flex items-center justify-between flex-wrap gap-3">
        <h2 class="text-base font-bold text-gray-800 flex items-center gap-2">
          <svg class="w-5 h-5 text-[#396999]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4"/></svg>
          データベースバックアップ
        </h2>
        <div class="flex items-center gap-2">
          <a href="/admin/backup/csv"
            class="inline-flex items-center gap-1.5 bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 text-xs font-semibold px-3 py-2 rounded-lg transition">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
            CSV/JSONエクスポート
          </a>
          <form method="POST" action="/admin/backup/now" id="nowForm">
            <button type="submit"
              class="inline-flex items-center gap-1.5 bg-[#396999] hover:bg-[#2E5580] text-white text-xs font-semibold px-3 py-2 rounded-lg transition">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
              今すぐバックアップ
            </button>
          </form>
        </div>
      </div>

      <div class="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-sm text-blue-800 flex items-center gap-2">
        <svg class="w-4 h-4 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clip-rule="evenodd"/></svg>
        <span><strong>自動バックアップ：</strong>毎日 AM 2:00 (JST) に自動実行されます。最新 30 件を保存し、古いものは自動削除されます。</span>
      </div>

      <div class="bg-yellow-50 border border-yellow-200 rounded-lg px-4 py-3 text-sm text-yellow-800 flex items-center gap-2">
        <svg class="w-4 h-4 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clip-rule="evenodd"/></svg>
        <span><strong>復元について：</strong>復元を実行すると現在のデータがすべて上書きされます。復元前に自動で現在データのバックアップが作成されます。</span>
      </div>

      ${listError ? `<div class="px-4 py-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">R2バケット読み出しエラー: ${listError}</div>` : ''}

      <div class="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="bg-gray-50 border-b border-gray-200">
              <tr>
                <th class="px-4 py-3 text-left text-xs font-semibold text-gray-600">ファイル名</th>
                <th class="px-4 py-3 text-right text-xs font-semibold text-gray-600">サイズ</th>
                <th class="px-4 py-3 text-right text-xs font-semibold text-gray-600">行数</th>
                <th class="px-4 py-3 text-left text-xs font-semibold text-gray-600">作成日時</th>
                <th class="px-4 py-3 text-left text-xs font-semibold text-gray-600">種別</th>
                <th class="px-4 py-3 text-left text-xs font-semibold text-gray-600">操作</th>
              </tr>
            </thead>
            <tbody>
              ${backups.length > 0 ? rows : `
                <tr><td colspan="6" class="px-4 py-12 text-center text-sm text-gray-400">
                  バックアップはまだありません。「今すぐバックアップ」をクリックして最初のバックアップを作成してください。
                </td></tr>
              `}
            </tbody>
          </table>
        </div>
      </div>

      <p class="text-xs text-gray-400">合計 ${backups.length} 件 (自動: ${backups.filter((b:any)=>b.source==='auto').length} / 手動: ${backups.filter((b:any)=>b.source==='manual').length} / 復元前: ${backups.filter((b:any)=>b.source==='pre_restore').length})</p>
    </div>

    <!-- 復元確認モーダル -->
    <div id="restoreModal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden items-center justify-center px-4">
      <div class="bg-white rounded-xl shadow-2xl max-w-md w-full p-6">
        <h3 class="text-lg font-bold text-gray-800 mb-2">⚠️ 復元の確認</h3>
        <p class="text-sm text-gray-600 mb-4">以下のバックアップで復元します。<strong class="text-red-600">現在のデータはすべて上書きされます。</strong></p>
        <p class="text-xs font-mono bg-gray-50 border border-gray-200 rounded p-2 mb-4" id="restoreFilename"></p>
        <p class="text-xs text-gray-500 mb-4">復元前に現在データの自動バックアップ（pre_restore）が作成されます。</p>
        <p class="text-sm text-gray-700 mb-2">確認のため、下に <strong class="text-red-600">RESTORE</strong> と入力してください：</p>
        <input type="text" id="restoreConfirm" class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-4" placeholder="RESTORE">
        <form method="POST" id="restoreForm">
          <input type="hidden" name="key" id="restoreKey">
          <input type="hidden" name="confirm" value="RESTORE">
          <div class="flex justify-end gap-2">
            <button type="button" onclick="closeRestoreModal()" class="px-4 py-2 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50">キャンセル</button>
            <button type="submit" id="restoreSubmit" disabled class="px-4 py-2 bg-orange-500 hover:bg-orange-600 disabled:bg-gray-300 disabled:cursor-not-allowed text-white text-sm font-semibold rounded-lg">復元を実行</button>
          </div>
        </form>
      </div>
    </div>

    <!-- 削除確認モーダル -->
    <div id="deleteModal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden items-center justify-center px-4">
      <div class="bg-white rounded-xl shadow-2xl max-w-md w-full p-6">
        <h3 class="text-lg font-bold text-gray-800 mb-2">🗑️ 削除の確認</h3>
        <p class="text-sm text-gray-600 mb-4">以下のバックアップを削除します。この操作は元に戻せません。</p>
        <p class="text-xs font-mono bg-gray-50 border border-gray-200 rounded p-2 mb-4" id="deleteFilename"></p>
        <form method="POST" id="deleteForm">
          <input type="hidden" name="key" id="deleteKey">
          <div class="flex justify-end gap-2">
            <button type="button" onclick="closeDeleteModal()" class="px-4 py-2 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50">キャンセル</button>
            <button type="submit" class="px-4 py-2 bg-red-500 hover:bg-red-600 text-white text-sm font-semibold rounded-lg">削除する</button>
          </div>
        </form>
      </div>
    </div>

    <script>
      function confirmRestore(key, filename) {
        document.getElementById('restoreFilename').textContent = filename;
        document.getElementById('restoreKey').value = key;
        document.getElementById('restoreForm').action = '/admin/backup/restore';
        document.getElementById('restoreConfirm').value = '';
        document.getElementById('restoreSubmit').disabled = true;
        document.getElementById('restoreModal').classList.remove('hidden');
        document.getElementById('restoreModal').classList.add('flex');
      }
      function closeRestoreModal() {
        document.getElementById('restoreModal').classList.add('hidden');
        document.getElementById('restoreModal').classList.remove('flex');
      }
      document.getElementById('restoreConfirm').addEventListener('input', function(e) {
        document.getElementById('restoreSubmit').disabled = (e.target.value !== 'RESTORE');
      });
      function confirmDelete(key, filename) {
        document.getElementById('deleteFilename').textContent = filename;
        document.getElementById('deleteKey').value = key;
        document.getElementById('deleteForm').action = '/admin/backup/delete';
        document.getElementById('deleteModal').classList.remove('hidden');
        document.getElementById('deleteModal').classList.add('flex');
      }
      function closeDeleteModal() {
        document.getElementById('deleteModal').classList.add('hidden');
        document.getElementById('deleteModal').classList.remove('flex');
      }
      // 「今すぐバックアップ」ボタンの押下中フィードバック
      document.getElementById('nowForm').addEventListener('submit', function(e) {
        const btn = e.target.querySelector('button[type=submit]');
        btn.disabled = true;
        btn.innerHTML = '<svg class="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" d="M4 12a8 8 0 018-8v4l3-3-3-3v4a8 8 0 100 16v-4l-3 3 3 3v-4a8 8 0 01-8-8z" class="opacity-75"></path></svg>処理中...';
      });
    </script>
  `
  return c.html(layout('データバックアップ', content, user))
})

// 今すぐバックアップ（手動）
admin.post('/backup/now', async (c) => {
  try {
    const { sql, rowCount } = await generateBackupSql(c.env.DB)
    const filename = buildBackupFilename('manual')
    await saveBackup(c.env.R2, filename, sql, 'manual', rowCount)
    return c.redirect(`/admin/backup?flash=backup_ok&detail=${encodeURIComponent(filename)}`)
  } catch (e: any) {
    return c.redirect(`/admin/backup?flash=backup_fail&detail=${encodeURIComponent(e?.message || 'unknown')}`)
  }
})

// バックアップダウンロード（R2から）
admin.get('/backup/download/:key{.+}', async (c) => {
  const key = decodeURIComponent(c.req.param('key'))
  const obj = await getBackup(c.env.R2, key)
  if (!obj) return c.notFound()
  const filename = key.split('/').pop() || 'backup.sql'
  return new Response(obj.body, {
    headers: {
      'Content-Type': 'application/sql; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    }
  })
})

// バックアップ削除
admin.post('/backup/delete', async (c) => {
  try {
    const form = await c.req.formData()
    const key = form.get('key') as string
    if (!key) return c.redirect('/admin/backup?flash=delete_fail&detail=no_key')
    await deleteBackup(c.env.R2, key)
    return c.redirect('/admin/backup?flash=delete_ok')
  } catch (e: any) {
    return c.redirect(`/admin/backup?flash=delete_fail&detail=${encodeURIComponent(e?.message || 'unknown')}`)
  }
})

// 復元
admin.post('/backup/restore', async (c) => {
  try {
    const form = await c.req.formData()
    const key = form.get('key') as string
    const confirm = form.get('confirm') as string
    if (!key) return c.redirect('/admin/backup?flash=restore_fail&detail=no_key')
    if (confirm !== 'RESTORE') return c.redirect('/admin/backup?flash=restore_fail&detail=not_confirmed')

    // 1) 復元前に現在データのバックアップを作成（pre_restore）
    try {
      const { sql: currentSql, rowCount: currentRows } = await generateBackupSql(c.env.DB)
      const preName = buildBackupFilename('pre_restore')
      await saveBackup(c.env.R2, preName, currentSql, 'pre_restore', currentRows)
    } catch (e: any) {
      // 復元前バックアップに失敗したら復元自体を中止
      return c.redirect(`/admin/backup?flash=restore_fail&detail=${encodeURIComponent('pre_backup_failed: ' + (e?.message || ''))}`)
    }

    // 2) 対象バックアップを読み出し
    const obj = await getBackup(c.env.R2, key)
    if (!obj) return c.redirect('/admin/backup?flash=restore_fail&detail=not_found')
    const sql = await obj.text()

    // 3) D1に復元実行
    const result = await restoreFromSql(c.env.DB, sql)

    if (result.errors.length > 0) {
      const errSummary = result.errors.slice(0, 2).join(' | ').slice(0, 200)
      return c.redirect(`/admin/backup?flash=restore_fail&detail=${encodeURIComponent(`${result.executed}件実行/${result.errors.length}件エラー: ${errSummary}`)}`)
    }

    return c.redirect(`/admin/backup?flash=restore_ok&detail=${encodeURIComponent(`${result.executed}件のSQLを実行`)}`)
  } catch (e: any) {
    return c.redirect(`/admin/backup?flash=restore_fail&detail=${encodeURIComponent(e?.message || 'unknown')}`)
  }
})

// ============================================================
// CSV / JSONエクスポート（旧バックアップ画面）
// ============================================================
admin.get('/backup/csv', async (c) => {
  const user = (c as any).get('user')
  const saved = c.req.query('done')

  const content = `
    <div class="space-y-6 max-w-2xl">

      <div class="flex items-center gap-3">
        <a href="/admin/backup" class="text-sm text-[#396999] hover:underline">← データバックアップに戻る</a>
      </div>

      ${saved ? '<div class="bg-green-50 border border-green-200 text-green-700 text-sm px-4 py-3 rounded-lg">✅ ダウンロードを開始しました</div>' : ''}

      <!-- JSON バックアップ -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h3 class="text-base font-bold text-gray-800 mb-1">📦 フルバックアップ（JSON）</h3>
        <p class="text-sm text-gray-500 mb-4">
          すべてのテーブルをJSON形式でダウンロードします。<br>
          <span class="text-xs text-gray-400">※ SQL形式の正式バックアップは「データバックアップ」画面をご利用ください</span>
        </p>
        <div class="flex flex-wrap gap-3">
          <a href="/admin/backup/download-legacy?format=json"
            class="inline-flex items-center gap-2 bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-5 py-2.5 rounded-lg transition text-sm">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            JSONでダウンロード
          </a>
        </div>
        <p class="text-xs text-gray-400 mt-3">※ パスワードハッシュ・セッション情報は除外されます</p>
      </div>

      <!-- CSV エクスポート -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h3 class="text-base font-bold text-gray-800 mb-1">📊 申請データ エクスポート（CSV）</h3>
        <p class="text-sm text-gray-500 mb-4">
          Excel等の表計算ソフトで開けるCSV形式でダウンロードします。
        </p>
        <div class="flex flex-wrap gap-3">
          <a href="/admin/backup/download-legacy?format=csv&table=applications"
            class="inline-flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold px-5 py-2.5 rounded-lg transition text-sm">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            申請一覧CSV
          </a>
          <a href="/admin/backup/download-legacy?format=csv&table=users"
            class="inline-flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold px-5 py-2.5 rounded-lg transition text-sm">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            ユーザー一覧CSV
          </a>
          <a href="/admin/backup/download-legacy?format=csv&table=mansions"
            class="inline-flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold px-5 py-2.5 rounded-lg transition text-sm">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            マンション一覧CSV
          </a>
        </div>
      </div>

      <div class="bg-yellow-50 border border-yellow-200 rounded-xl p-4 text-sm text-yellow-800">
        <p class="font-semibold mb-2">⚠️ バックアップの取り扱いについて</p>
        <ul class="list-disc list-inside space-y-1 text-xs">
          <li>バックアップファイルには個人情報が含まれます。厳重に管理してください</li>
          <li>ダウンロード後は安全な場所に保管し、不要になったら削除してください</li>
        </ul>
      </div>

    </div>
  `
  return c.html(layout('CSV/JSONエクスポート', content, user))
})

// CSV/JSONエクスポートダウンロード（旧形式・継続提供）
admin.get('/backup/download-legacy', async (c) => {
  const db = c.env.DB
  const format = c.req.query('format') || 'json'
  const table = c.req.query('table') || ''
  const now = new Date().toISOString().slice(0, 10).replace(/-/g, '')

  // ===== JSON フルバックアップ =====
  if (format === 'json') {
    const tables = [
      'applications', 'attachments', 'circulation_steps',
      'invoice_inbox', 'mansions', 'notification_logs',
      'operations_staff', 'honsha_staff', 'reminder_settings',
      'roles', 'smtp_settings'
    ]

    const backup: Record<string, any[]> = {
      _meta: [{
        exported_at: new Date().toISOString(),
        version: '1.0',
        system: '請求書回覧システム'
      }] as any
    }

    for (const t of tables) {
      try {
        // usersテーブルはパスワードハッシュを除外
        if (t === 'users') {
          const rows = await db.prepare(
            'SELECT id, employee_number, name, email, department, role, is_active, is_admin, created_at, updated_at FROM users'
          ).all()
          backup['users'] = rows.results as any[]
        } else {
          const rows = await db.prepare(`SELECT * FROM ${t}`).all()
          backup[t] = rows.results as any[]
        }
      } catch {
        backup[t] = []
      }
    }

    const json = JSON.stringify(backup, null, 2)
    return new Response(json, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="backup_${now}.json"`,
      }
    })
  }

  // ===== CSV エクスポート =====
  if (format === 'csv') {
    // 許可テーブルのみ
    const allowed: Record<string, { query: string; filename: string }> = {
      applications: {
        filename: `applications_${now}.csv`,
        query: `
          SELECT
            a.application_number AS 申請番号,
            a.title AS 件名,
            m.name AS マンション名,
            u.name AS 申請者,
            a.circulation_start_date AS 回覧開始日,
            CASE a.payment_target
              WHEN 'kumiai' THEN '管理組合'
              WHEN 'td' THEN '会社（TD）'
              ELSE a.payment_target
            END AS 支払先,
            a.budget_amount AS 金額（円）,
            a.commission_rate AS 手数料率（％）,
            CASE
              WHEN a.payment_target <> 'kumiai' THEN ''
              WHEN a.fee_type = 'regulation' THEN '規定の通り'
              WHEN a.commission_rate IS NOT NULL THEN '％'
              WHEN a.budget_amount > 0 THEN '円'
              ELSE 'なし'
            END AS 手数料の種別,
            CASE a.status
              WHEN 'circulating' THEN '回覧中'
              WHEN 'completed'   THEN '完了'
              WHEN 'rejected'    THEN '差し戻し'
              WHEN 'on_hold'     THEN '保留中'
              ELSE a.status
            END AS ステータス,
            a.current_step AS 現在ステップ,
            a.resubmit_count AS 再提出回数,
            datetime(a.created_at, '+9 hours') AS 作成日時,
            datetime(a.updated_at, '+9 hours') AS 更新日時
          FROM applications a
          LEFT JOIN mansions m ON a.mansion_id = m.id
          LEFT JOIN users u ON a.applicant_id = u.id
          ORDER BY a.created_at DESC
        `
      },
      users: {
        filename: `users_${now}.csv`,
        query: `
          SELECT
            employee_number AS 社員番号,
            name AS 氏名,
            email AS メールアドレス,
            department AS 部署,
            CASE role
              WHEN 'front'            THEN '担当者'
              WHEN 'front_supervisor' THEN '担当者/上司'
              WHEN 'operations'       THEN '業務管理課'
              WHEN 'accounting'       THEN '会計課'
              WHEN 'honsha'           THEN '本社経理'
              WHEN 'admin'            THEN '管理者'
              ELSE role
            END AS 役割,
            CASE is_active WHEN 1 THEN '有効' ELSE '無効' END AS アカウント状態,
            created_at AS 作成日時
          FROM users
          ORDER BY CAST(employee_number AS INTEGER)
        `
      },
      mansions: {
        filename: `mansions_${now}.csv`,
        query: `
          SELECT
            m.mansion_number AS 番号,
            m.name AS マンション名,
            uf.name AS フロント担当者,
            ua.name AS 会計担当者,
            CASE m.is_active WHEN 1 THEN '有効' ELSE '無効' END AS 状態
          FROM mansions m
          LEFT JOIN users uf ON m.front_user_id = uf.id
          LEFT JOIN users ua ON m.accounting_user_id = ua.id
          WHERE m.is_visible = 1
          ORDER BY CAST(m.mansion_number AS INTEGER)
        `
      }
    }

    const def = allowed[table]
    if (!def) return c.redirect('/admin/backup/csv')

    const rows = await db.prepare(def.query).all()
    const results = rows.results as any[]

    if (results.length === 0) {
      // ヘッダーだけのCSVを返す
      return new Response('\uFEFF', {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${def.filename}"`,
        }
      })
    }

    // BOM付きUTF-8でExcelで文字化けしない
    const headers = Object.keys(results[0])
    const csvRows = [
      headers.join(','),
      ...results.map(row =>
        headers.map(h => {
          const v = row[h] == null ? '' : String(row[h])
          // カンマ・改行・ダブルクォートを含む場合はクォートで囲む
          return v.includes(',') || v.includes('\n') || v.includes('"')
            ? '"' + v.replace(/"/g, '""') + '"'
            : v
        }).join(',')
      )
    ]
    const csv = '\uFEFF' + csvRows.join('\r\n')

    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${def.filename}"`,
      }
    })
  }

  return c.redirect('/admin/backup/csv')
})

// ============================================================
// LINE WORKS 設定
// ============================================================
admin.get('/lineworks', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const config = await db.prepare('SELECT * FROM lineworks_config WHERE is_active = 1 LIMIT 1').first() as any
  const params = new URL(c.req.url).searchParams
  const testResult = params.get('test')
  const testDetail = params.get('detail') || ''
  const errorParam = params.get('error')
  const savedParam = params.get('saved')

  // テスト結果・エラーメッセージ
  let alertHtml = ''
  if (testResult === 'ok') {
    alertHtml = `<div class="mb-4 px-4 py-3 bg-green-50 border border-green-200 text-green-700 rounded-lg text-sm flex items-center gap-2">
      <span class="text-lg">✅</span> <span>LINE WORKSへのテスト通知を送信しました！BotトークRoomを確認してください。</span>
    </div>`
  } else if (testResult === 'fail') {
    let hint = ''
    if (testDetail.includes('ACCESS_DENIED') || testDetail === 'send_failed') {
      hint = `<div class="mt-2 text-xs bg-orange-50 border border-orange-200 text-orange-700 rounded p-2">
        <strong>【対処方法】</strong> LINE WORKS Developer Console でBotの「ユーザーへのメッセージ送信」権限を確認してください。<br>
        Bot管理 → 対象Bot → 設定 → <strong>「ユーザーへのメッセージ送信」をON</strong> にする必要があります。<br>
        また、BotがメンバーとしてトークRoomに参加していることを確認してください。
      </div>`
    }
    alertHtml = `<div class="mb-4 px-4 py-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">
      <div class="flex items-center gap-2"><span class="text-lg">❌</span><span>テスト通知の送信に失敗しました。</span></div>
      ${testDetail ? `<div class="mt-1 text-xs font-mono text-red-500">${testDetail}</div>` : ''}
      ${hint}
    </div>`
  } else if (savedParam === '1') {
    alertHtml = `<div class="mb-4 px-4 py-3 bg-green-50 border border-green-200 text-green-700 rounded-lg text-sm flex items-center gap-2">
      ✅ 設定を保存しました。
    </div>`
  } else if (errorParam === 'no_lw_id') {
    alertHtml = `<div class="mb-4 px-4 py-3 bg-orange-50 border border-orange-200 text-orange-700 rounded-lg text-sm">
      ⚠️ あなたのアカウントにLINE WORKS IDが設定されていません。<a href="/admin/users/7/edit" class="underline">ユーザー編集</a>からIDを設定してください。
    </div>`
  }

  const content = `
    <div class="space-y-6">
      ${alertHtml}
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6 max-w-2xl">
        <h2 class="text-lg font-bold text-gray-800 mb-1 flex items-center gap-2">
          <span style="color:#00B900;font-size:20px;">●</span> LINE WORKS Bot 設定
        </h2>
        <p class="text-sm text-gray-500 mb-5">Bot ID・API認証情報を設定します。変更すると即時反映されます。</p>

        <form method="POST" action="/admin/lineworks">
          <div class="space-y-4">
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">Bot ID <span class="text-red-500">*</span></label>
              <input type="text" name="bot_id" value="${config?.bot_id || ''}" required placeholder="例: 11913647"
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
            <div class="grid grid-cols-2 gap-4">
              <div>
                <label class="block text-sm font-semibold text-gray-700 mb-1.5">Client ID <span class="text-red-500">*</span></label>
                <input type="text" name="client_id" value="${config?.client_id || ''}" required placeholder="Client ID"
                  class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              </div>
              <div>
                <label class="block text-sm font-semibold text-gray-700 mb-1.5">Client Secret <span class="text-red-500">*</span></label>
                <input type="text" name="client_secret" value="${config?.client_secret || ''}" required placeholder="Client Secret"
                  class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              </div>
            </div>
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">Service Account <span class="text-red-500">*</span></label>
              <input type="text" name="service_account" value="${config?.service_account || ''}" required placeholder="例: xxxx.serviceaccount@tokyo-defense"
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">Private Key (PEM) <span class="text-red-500">*</span></label>
              <textarea name="private_key" rows="8" required placeholder="-----BEGIN PRIVATE KEY-----&#10;...&#10;-----END PRIVATE KEY-----"
                class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none font-mono text-xs">${config?.private_key || ''}</textarea>
            </div>
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-1.5">ステータス</label>
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" name="is_active" value="1" ${(!config || config.is_active) ? 'checked' : ''}
                  class="w-4 h-4 text-[#396999] rounded">
                <span class="text-sm">LINE WORKS通知を有効にする</span>
              </label>
            </div>
          </div>
          <div class="flex gap-3 mt-6">
            <button type="submit" class="bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-6 py-2.5 rounded-lg transition text-sm">
              保存する
            </button>
            <a href="/admin/lineworks/test" class="px-4 py-2.5 border border-gray-300 rounded-lg text-sm text-gray-600 hover:bg-gray-50 transition">
              テスト送信
            </a>
          </div>
        </form>
      </div>

      <!-- 現在の設定状態 -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6 max-w-2xl">
        <h3 class="text-sm font-semibold text-gray-700 mb-3">現在の設定</h3>
        ${config ? `
          <div class="space-y-2 text-sm">
            <div class="flex gap-2"><span class="text-gray-500 w-28">Bot ID:</span><span class="font-mono">${config.bot_id}</span></div>
            <div class="flex gap-2"><span class="text-gray-500 w-28">Client ID:</span><span class="font-mono">${config.client_id}</span></div>
            <div class="flex gap-2"><span class="text-gray-500 w-28">Service Account:</span><span class="font-mono text-xs">${config.service_account}</span></div>
            <div class="flex gap-2"><span class="text-gray-500 w-28">ステータス:</span>
              ${config.is_active
                ? '<span class="bg-green-100 text-green-700 px-2 py-0.5 rounded text-xs font-semibold">有効</span>'
                : '<span class="bg-gray-100 text-gray-500 px-2 py-0.5 rounded text-xs">無効</span>'}
            </div>
          </div>
        ` : '<p class="text-sm text-gray-400">設定が登録されていません。上のフォームから登録してください。</p>'}
      </div>

      <!-- アクセストークン設定 -->
      ${config ? `
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6 max-w-2xl">
        <h3 class="text-base font-semibold text-gray-800 mb-1">アクセストークン設定</h3>
        <p class="text-xs text-gray-500 mb-4">
          LINE WORKS通知を送信するにはアクセストークンが必要です。<br>
          LINE WORKS Developer Consoleで取得したアクセストークン（または以下のcurlコマンドで取得）を登録してください。
        </p>

        <!-- トークン現在の状態 -->
        <div class="mb-4 p-3 rounded-lg text-sm ${
          config.access_token && config.token_expires_at && (config.token_expires_at > Math.floor(Date.now()/1000))
            ? 'bg-green-50 border border-green-200'
            : config.refresh_token
            ? 'bg-yellow-50 border border-yellow-200'
            : 'bg-red-50 border border-red-200'
        }">
          ${config.access_token && config.token_expires_at && (config.token_expires_at > Math.floor(Date.now()/1000))
            ? `<span class="text-green-700 font-semibold">✅ アクセストークン有効</span>
               <span class="text-green-600 ml-2 text-xs">（有効期限: ${new Date((config.token_expires_at || 0) * 1000).toLocaleString('ja-JP', {timeZone:'Asia/Tokyo'})}）</span>`
            : config.refresh_token
            ? `<span class="text-yellow-700 font-semibold">⚠️ アクセストークン期限切れ</span>
               <span class="text-yellow-600 ml-2 text-xs">（Refresh Tokenで更新可能）</span>`
            : '<span class="text-red-700 font-semibold">❌ アクセストークン未設定</span>'}
        </div>

        <!-- Refresh Token 更新ボタン -->
        ${config.refresh_token ? `
        <div class="mb-4">
          <button onclick="refreshToken()" class="bg-[#396999] hover:bg-[#2E5580] text-white font-semibold px-4 py-2 rounded-lg text-sm transition">
            🔄 Refresh Tokenでトークンを更新
          </button>
          <span id="refresh-status" class="ml-3 text-sm text-gray-500"></span>
        </div>
        ` : ''}

        <!-- アクセストークン手動設定フォーム -->
        <div class="border-t pt-4">
          <h4 class="text-sm font-semibold text-gray-700 mb-3">トークンを手動で登録</h4>
          <div class="bg-gray-50 rounded-lg p-3 mb-4">
            <p class="text-xs text-gray-600 mb-2 font-semibold">取得用curlコマンド（ターミナルで実行）：</p>
            <pre class="text-xs text-gray-700 overflow-x-auto whitespace-pre-wrap break-all">JWT="eyJ..." # JWTを事前に生成してセット
curl -X POST https://auth.worksmobile.com/oauth2/v2.0/token \\
  -d "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer" \\
  -d "assertion=$JWT" \\
  -d "client_id=${config.client_id}" \\
  -d "client_secret=${config.client_secret}" \\
  -d "scope=bot"</pre>
          </div>
          <div class="space-y-3">
            <div>
              <label class="block text-xs font-semibold text-gray-700 mb-1">Access Token <span class="text-red-500">*</span></label>
              <textarea id="manual-access-token" rows="3" placeholder="kr1AAABFNKyxc7xs..."
                class="w-full px-3 py-2 border border-gray-300 rounded-lg text-xs font-mono focus:ring-2 focus:ring-[#396999] outline-none"></textarea>
            </div>
            <div>
              <label class="block text-xs font-semibold text-gray-700 mb-1">Refresh Token（任意）</label>
              <input type="text" id="manual-refresh-token" placeholder="kr1AAAAVq8kTe..."
                class="w-full px-3 py-2 border border-gray-300 rounded-lg text-xs font-mono focus:ring-2 focus:ring-[#396999] outline-none">
            </div>
            <div>
              <label class="block text-xs font-semibold text-gray-700 mb-1">有効期間（秒）</label>
              <input type="number" id="manual-expires-in" value="86400" placeholder="86400"
                class="w-48 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              <span class="text-xs text-gray-500 ml-2">（86400 = 24時間、3600 = 1時間）</span>
            </div>
            <button onclick="saveToken()" class="bg-green-600 hover:bg-green-700 text-white font-semibold px-4 py-2 rounded-lg text-sm transition">
              トークンを保存
            </button>
            <span id="save-token-status" class="ml-3 text-sm"></span>
          </div>
        </div>
      </div>
      ` : ''}
    </div>

    <script>
    async function refreshToken() {
      const btn = event.target
      const status = document.getElementById('refresh-status')
      btn.disabled = true
      status.textContent = '更新中...'
      status.className = 'ml-3 text-sm text-gray-500'
      try {
        const res = await fetch('/admin/lineworks/refresh-token', { method: 'POST', headers: {'Content-Type':'application/json'} })
        const data = await res.json()
        if (data.ok) {
          status.textContent = '✅ 更新成功'
          status.className = 'ml-3 text-sm text-green-600'
          setTimeout(() => location.reload(), 1500)
        } else {
          status.textContent = '❌ ' + data.error
          status.className = 'ml-3 text-sm text-red-600'
          btn.disabled = false
        }
      } catch(e) {
        status.textContent = '❌ 通信エラー'
        status.className = 'ml-3 text-sm text-red-600'
        btn.disabled = false
      }
    }

    async function saveToken() {
      const accessToken = document.getElementById('manual-access-token').value.trim()
      const refreshToken = document.getElementById('manual-refresh-token').value.trim()
      const expiresIn = parseInt(document.getElementById('manual-expires-in').value) || 86400
      const status = document.getElementById('save-token-status')

      if (!accessToken) {
        status.textContent = '❌ Access Tokenを入力してください'
        status.className = 'ml-3 text-sm text-red-600'
        return
      }

      status.textContent = '保存中...'
      status.className = 'ml-3 text-sm text-gray-500'
      try {
        const res = await fetch('/admin/lineworks/set-token', {
          method: 'POST',
          headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ access_token: accessToken, refresh_token: refreshToken || undefined, expires_in: expiresIn })
        })
        const data = await res.json()
        if (data.ok) {
          status.textContent = '✅ 保存しました'
          status.className = 'ml-3 text-sm text-green-600'
          setTimeout(() => location.reload(), 1500)
        } else {
          status.textContent = '❌ ' + data.error
          status.className = 'ml-3 text-sm text-red-600'
        }
      } catch(e) {
        status.textContent = '❌ 通信エラー'
        status.className = 'ml-3 text-sm text-red-600'
      }
    }
    </script>
  `
  return c.html((await import('./layout')).layout('LINE WORKS設定', content, user))
})

admin.post('/lineworks', async (c) => {
  const db = c.env.DB
  const body = await c.req.parseBody() as any
  const existing = await db.prepare('SELECT id FROM lineworks_config LIMIT 1').first() as any

  if (existing) {
    await db.prepare(`
      UPDATE lineworks_config SET bot_id=?, client_id=?, client_secret=?, service_account=?, private_key=?, is_active=?, updated_at=datetime("now")
      WHERE id=?
    `).bind(body.bot_id, body.client_id, body.client_secret, body.service_account, body.private_key, body.is_active ? 1 : 0, existing.id).run()
  } else {
    await db.prepare(`
      INSERT INTO lineworks_config (bot_id, client_id, client_secret, service_account, private_key, is_active)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(body.bot_id, body.client_id, body.client_secret, body.service_account, body.private_key, body.is_active ? 1 : 0).run()
  }

  return c.redirect('/admin/lineworks?saved=1')
})

// LINE WORKS アクセストークン手動設定 API
// Cloudflare Workers では RSA 署名が制限されるため、
// 事前に取得したアクセストークンを直接登録する
admin.post('/lineworks/set-token', async (c) => {
  const db = c.env.DB
  const body = await c.req.json() as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
  }

  if (!body.access_token) {
    return c.json({ ok: false, error: 'access_token は必須です' }, 400)
  }

  const existing = await db.prepare('SELECT id FROM lineworks_config LIMIT 1').first() as any
  if (!existing) {
    return c.json({ ok: false, error: 'LINE WORKS設定が登録されていません' }, 404)
  }

  const expiresAt = body.expires_in
    ? Math.floor(Date.now() / 1000) + Number(body.expires_in)
    : Math.floor(Date.now() / 1000) + 86400 // デフォルト24時間

  await db.prepare(`
    UPDATE lineworks_config
    SET access_token=?, refresh_token=?, token_expires_at=?, updated_at=datetime("now")
    WHERE id=?
  `).bind(
    body.access_token,
    body.refresh_token || null,
    expiresAt,
    existing.id
  ).run()

  return c.json({ ok: true, message: 'アクセストークンを保存しました', expires_at: expiresAt })
})

// LINE WORKS Refresh Token でアクセストークン更新 API
admin.post('/lineworks/refresh-token', async (c) => {
  const db = c.env.DB
  const config = await db.prepare('SELECT * FROM lineworks_config WHERE is_active = 1 LIMIT 1').first() as any

  if (!config) {
    return c.json({ ok: false, error: 'LINE WORKS設定が未登録です' }, 404)
  }

  if (!config.refresh_token) {
    return c.json({ ok: false, error: 'Refresh Tokenが設定されていません。先にアクセストークンを手動設定してください。', needsToken: true })
  }

  try {
    const { refreshAccessToken } = await import('../lib/lineworks')
    const tokenData = await refreshAccessToken(config.client_id, config.client_secret, config.refresh_token)

    const expiresAt = Math.floor(Date.now() / 1000) + Number(tokenData.expires_in || 86400)

    await db.prepare(`
      UPDATE lineworks_config
      SET access_token=?, refresh_token=?, token_expires_at=?, updated_at=datetime("now")
      WHERE id=?
    `).bind(
      tokenData.access_token,
      tokenData.refresh_token || config.refresh_token, // 新しいrefresh_tokenがあれば更新
      expiresAt,
      config.id
    ).run()

    return c.json({ ok: true, message: 'アクセストークンを更新しました', expires_at: expiresAt })
  } catch (e: any) {
    return c.json({ ok: false, error: e?.message || '更新に失敗しました' })
  }
})

// LINE WORKS テスト送信
admin.get('/lineworks/test', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const config = await db.prepare('SELECT * FROM lineworks_config WHERE is_active = 1 LIMIT 1').first() as any

  if (!config) {
    return c.redirect('/admin/lineworks?error=no_config')
  }

  // 管理者自身のLINE WORKS IDに送信
  const adminUser = await db.prepare('SELECT lineworks_user_id FROM users WHERE id = ?').bind(user.uid).first() as any

  if (!adminUser?.lineworks_user_id) {
    return c.redirect('/admin/lineworks?error=no_lw_id')
  }

  try {
    const { sendLineWorksMessage, rowToConfig } = await import('../lib/lineworks')
    const lwConfig = rowToConfig(config)

    // まずシンプルなテキストメッセージで送信テスト
    const msg = {
      type: 'text' as const,
      text: `【テスト通知】\n建物管理部 請求回覧からのテストメッセージです。\n送信日時: ${new Date().toLocaleString('ja-JP', {timeZone: 'Asia/Tokyo'})}\n送信者: ${user.name}`,
    }
    const result = await sendLineWorksMessage(lwConfig, adminUser.lineworks_user_id, msg)
    const ok = result === true
    const errParam = ok ? '' : `&detail=${encodeURIComponent(String(result).slice(0, 100))}`
    return c.redirect(`/admin/lineworks?test=${ok ? 'ok' : 'fail'}${errParam}`)
  } catch (e: any) {
    console.error('[LW Test]', e?.message || e)
    const msg = encodeURIComponent(String(e?.message || 'unknown').slice(0, 100))
    return c.redirect(`/admin/lineworks?test=fail&detail=${msg}`)
  }
})

// ============================================================
// ログイン履歴
// ============================================================
const LOGIN_EVENT_LABEL: Record<string, { label: string; cls: string }> = {
  login:   { label: 'ログイン',     cls: 'bg-green-50 text-green-700 border-green-200' },
  logout:  { label: 'ログアウト',   cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  failed:  { label: 'ログイン失敗', cls: 'bg-red-50 text-red-700 border-red-200' },
  expired: { label: '時間切れ',     cls: 'bg-yellow-50 text-yellow-700 border-yellow-200' },
  preview_start: { label: '👤 プレビュー開始', cls: 'bg-purple-50 text-purple-700 border-purple-200' },
  preview_end:   { label: '👤 プレビュー終了', cls: 'bg-purple-50 text-purple-600 border-purple-200' },
}

function loginLogEsc(v: any): string {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
}

function jstDateStr(offsetDays = 0): string {
  const d = new Date(Date.now() + 9 * 3600 * 1000 + offsetDays * 86400 * 1000)
  return d.toISOString().slice(0, 10)
}

function buildLoginLogFilter(q: (k: string) => string | undefined) {
  const isDate = (v?: string) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v)
  const from = isDate(q('from')) ? q('from')! : jstDateStr(-29)
  const to = isDate(q('to')) ? q('to')! : jstDateStr(0)
  const type = ['login', 'logout', 'failed', 'expired', 'preview_start', 'preview_end'].includes(q('type') || '') ? q('type')! : ''
  const keyword = (q('q') || '').trim()

  // created_at は UTC。JST の日付範囲を UTC に変換して比較
  const where: string[] = [
    `created_at >= datetime(?, '-9 hours')`,
    `created_at < datetime(?, '+1 day', '-9 hours')`,
  ]
  const binds: any[] = [from, to]
  if (keyword) {
    where.push(`(employee_number LIKE ? OR user_name LIKE ?)`)
    binds.push(`%${keyword}%`, `%${keyword}%`)
  }
  return { from, to, type, keyword, where, binds }
}

// ============================================================
// 通知履歴（メール / LINE WORKS の送信結果）
// ============================================================
admin.get('/notify-logs', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const q = (k: string) => (c.req.query(k) || '').trim()
  const fType = q('type'), fStatus = q('status'), fChannel = q('channel'), fFrom = q('from'), fTo = q('to'), fKw = q('q')
  const where: string[] = ['1=1']
  const binds: any[] = []
  if (fType) { where.push('l.notification_type = ?'); binds.push(fType) }
  if (fStatus === 'ng') where.push("l.status IN ('failed','skipped')")
  else if (fStatus) { where.push('l.status = ?'); binds.push(fStatus) }
  if (fChannel) { where.push('l.channel = ?'); binds.push(fChannel) }
  // 日付は日本時間で指定 → UTCに直して比較
  if (/^\d{4}-\d{2}-\d{2}$/.test(fFrom)) { where.push("l.created_at >= datetime(?, '-9 hours')"); binds.push(fFrom + ' 00:00:00') }
  if (/^\d{4}-\d{2}-\d{2}$/.test(fTo)) { where.push("l.created_at < datetime(?, '-9 hours', '+1 day')"); binds.push(fTo + ' 00:00:00') }
  if (fKw) { where.push('(l.recipient_name LIKE ? OR l.to_address LIKE ? OR l.subject LIKE ?)'); binds.push(`%${fKw}%`, `%${fKw}%`, `%${fKw}%`) }

  const PAGE_SIZE = 100
  const page = Math.max(1, parseInt(c.req.query('page') || '1', 10) || 1)
  const cnt = await db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped
    FROM notify_logs l WHERE ${where.join(' AND ')}`).bind(...binds).first().catch(() => null) as any
  const total = Number(cnt?.total || 0)
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const curPage = Math.min(page, totalPages)
  const rows = await db.prepare(`
    SELECT l.*, a.application_number, m.name AS mansion_name, mi.name AS inbox_mansion_name
    FROM notify_logs l
    LEFT JOIN applications a ON a.id = l.application_id
    LEFT JOIN mansions m ON m.id = a.mansion_id
    LEFT JOIN invoice_inbox ii ON ii.id = l.inbox_id
    LEFT JOIN mansions mi ON mi.id = ii.mansion_id
    WHERE ${where.join(' AND ')}
    ORDER BY l.id DESC LIMIT ? OFFSET ?`).bind(...binds, PAGE_SIZE, (curPage - 1) * PAGE_SIZE).all().catch(() => ({ results: [] as any[] }))

  const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
  const qs = (extra: Record<string, string | number>) => {
    const p = new URLSearchParams({ type: fType, status: fStatus, channel: fChannel, from: fFrom, to: fTo, q: fKw })
    for (const [k, v] of Object.entries(extra)) p.set(k, String(v))
    return p.toString()
  }
  const stBadge = (st: string) => st === 'sent'
    ? '<span class="inline-block text-xs px-2 py-0.5 rounded border bg-green-50 text-green-700 border-green-200 whitespace-nowrap">✅ 送信済</span>'
    : st === 'failed'
      ? '<span class="inline-block text-xs px-2 py-0.5 rounded border bg-red-50 text-red-700 border-red-300 font-bold whitespace-nowrap">⚠️ 送信失敗</span>'
      : '<span class="inline-block text-xs px-2 py-0.5 rounded border bg-red-50 text-red-600 border-red-200 whitespace-nowrap">⚠️ 未送信</span>'
  const target = (r: any) => {
    if (r.application_id) {
      const label = r.application_number ? `${esc(r.application_number)}${r.mansion_name ? '<br><span class="text-gray-400">' + esc(r.mansion_name) + '</span>' : ''}` : `申請#${r.application_id}（削除済）`
      return r.application_number ? `<a href="/applications/${r.application_id}" class="text-[#396999] hover:underline">${label}</a>` : `<span class="text-gray-400">${label}</span>`
    }
    if (r.inbox_id) return `<a href="/inbox" class="text-[#396999] hover:underline">受付#${r.inbox_id}</a>${r.inbox_mansion_name ? '<br><span class="text-gray-400">' + esc(r.inbox_mansion_name) + '</span>' : ''}`
    return '-'
  }
  const tableRows = (rows.results as any[]).map((r) => `
    <tr class="border-b border-gray-100 hover:bg-gray-50 ${r.status !== 'sent' ? 'bg-red-50/40' : ''}">
      <td class="px-3 py-2 whitespace-nowrap text-gray-700">${fmtJst(r.created_at, true)}</td>
      <td class="px-3 py-2 whitespace-nowrap">${esc(NOTIFY_TYPE_LABEL[r.notification_type] || r.notification_type)}</td>
      <td class="px-3 py-2 whitespace-nowrap">${esc(CHANNEL_LABEL[r.channel] || r.channel)}</td>
      <td class="px-3 py-2">${stBadge(r.status)}${r.status !== 'sent' && r.error ? `<div class="text-xs text-red-600 mt-1 break-all max-w-[280px]">${esc(r.error)}</div>` : ''}</td>
      <td class="px-3 py-2"><div class="whitespace-nowrap">${esc(r.recipient_name || '-')}</div><div class="text-xs text-gray-400 break-all">${esc(r.to_address || '')}</div></td>
      <td class="px-3 py-2 text-xs">${target(r)}</td>
      <td class="px-3 py-2 text-xs text-gray-600 break-all max-w-[320px]">${esc(r.subject || '')}</td>
    </tr>`).join('')
  const opt = (cur: string, v: string, label: string) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${label}</option>`
  const pager = totalPages > 1 ? `
    <div class="flex items-center justify-between px-4 py-3 border-t border-gray-100 text-sm">
      <span class="text-gray-500">${total}件中 ${(curPage - 1) * PAGE_SIZE + 1}〜${Math.min(curPage * PAGE_SIZE, total)}件</span>
      <div class="flex gap-2">
        ${curPage > 1 ? `<a href="/admin/notify-logs?${qs({ page: curPage - 1 })}" class="px-3 py-1 border rounded hover:bg-gray-50">← 前へ</a>` : ''}
        ${curPage < totalPages ? `<a href="/admin/notify-logs?${qs({ page: curPage + 1 })}" class="px-3 py-1 border rounded hover:bg-gray-50">次へ →</a>` : ''}
      </div>
    </div>` : ''

  const content = `
    <div class="space-y-4">
      <div>
        <h2 class="text-xl font-bold text-gray-800">🔔 通知履歴</h2>
        <p class="text-sm text-gray-500 mt-1">メール・LINE WORKS で送ったお知らせの記録です（請求書受付・再通知・承認依頼・完了・差し戻し・リマインドなど）。この機能を入れる前のお知らせは記録されていません。</p>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div class="bg-white rounded-xl border border-gray-100 p-3"><div class="text-xs text-gray-500">件数</div><div class="text-xl font-bold">${total}</div></div>
        <div class="bg-white rounded-xl border border-gray-100 p-3"><div class="text-xs text-gray-500">送信済</div><div class="text-xl font-bold text-green-700">${Number(cnt?.sent || 0)}</div></div>
        <a href="/admin/notify-logs?${qs({ status: 'failed', page: 1 })}" class="bg-white rounded-xl border ${Number(cnt?.failed || 0) ? 'border-red-300' : 'border-gray-100'} p-3 hover:bg-red-50"><div class="text-xs text-gray-500">送信失敗</div><div class="text-xl font-bold text-red-600">${Number(cnt?.failed || 0)}</div></a>
        <a href="/admin/notify-logs?${qs({ status: 'skipped', page: 1 })}" class="bg-white rounded-xl border border-gray-100 p-3 hover:bg-red-50"><div class="text-xs text-gray-500">未送信（設定不足）</div><div class="text-xl font-bold text-red-500">${Number(cnt?.skipped || 0)}</div></a>
      </div>
      <form method="GET" action="/admin/notify-logs" class="bg-white rounded-xl border border-gray-100 p-4 flex flex-wrap items-end gap-3 text-sm">
        <label class="flex flex-col gap-1"><span class="text-xs text-gray-500">種類</span>
          <select name="type" class="border rounded px-2 py-1.5">${opt(fType, '', 'すべて')}${Object.entries(NOTIFY_TYPE_LABEL).map(([k, v]) => opt(fType, k, v)).join('')}</select></label>
        <label class="flex flex-col gap-1"><span class="text-xs text-gray-500">結果</span>
          <select name="status" class="border rounded px-2 py-1.5">${opt(fStatus, '', 'すべて')}${opt(fStatus, 'sent', '送信済')}${opt(fStatus, 'ng', '失敗・未送信')}${opt(fStatus, 'failed', '送信失敗')}${opt(fStatus, 'skipped', '未送信（設定不足）')}</select></label>
        <label class="flex flex-col gap-1"><span class="text-xs text-gray-500">方法</span>
          <select name="channel" class="border rounded px-2 py-1.5">${opt(fChannel, '', 'すべて')}${opt(fChannel, 'email', 'メール')}${opt(fChannel, 'lineworks', 'LINE WORKS')}</select></label>
        <label class="flex flex-col gap-1"><span class="text-xs text-gray-500">期間</span>
          <span class="flex items-center gap-1"><input type="date" name="from" value="${esc(fFrom)}" class="border rounded px-2 py-1"> 〜 <input type="date" name="to" value="${esc(fTo)}" class="border rounded px-2 py-1"></span></label>
        <label class="flex flex-col gap-1"><span class="text-xs text-gray-500">宛先・件名</span>
          <input type="text" name="q" value="${esc(fKw)}" placeholder="名前・アドレス・件名" class="border rounded px-2 py-1.5 w-48"></label>
        <button type="submit" class="bg-[#396999] hover:bg-[#2E5580] text-white px-4 py-1.5 rounded">絞り込む</button>
        <a href="/admin/notify-logs" class="text-gray-500 hover:underline py-1.5">クリア</a>
      </form>
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        ${(rows.results as any[]).length === 0 ? `<div class="text-center py-12 text-gray-400"><div class="text-4xl mb-2">📭</div><p>記録がありません</p></div>` : `
        <div class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="bg-gray-50 text-xs text-gray-500">
              <tr>
                <th class="px-3 py-2 text-left">日時</th><th class="px-3 py-2 text-left">種類</th><th class="px-3 py-2 text-left">方法</th>
                <th class="px-3 py-2 text-left">結果</th><th class="px-3 py-2 text-left">宛先</th><th class="px-3 py-2 text-left">対象</th><th class="px-3 py-2 text-left">件名</th>
              </tr>
            </thead>
            <tbody>${tableRows}</tbody>
          </table>
        </div>`}
        ${pager}
      </div>
    </div>`
  return c.html(layout('通知履歴', content, user))
})

admin.get('/login-logs', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  await sweepExpiredSessions(db)

  const f = buildLoginLogFilter((k) => c.req.query(k))
  const PAGE_SIZE = 100
  const page = Math.max(1, parseInt(c.req.query('page') || '1', 10) || 1)

  // 種別ごとの件数（種別フィルタ前）
  const countRows = await db.prepare(
    `SELECT event_type, COUNT(*) AS cnt FROM login_logs WHERE ${f.where.join(' AND ')} GROUP BY event_type`
  ).bind(...f.binds).all()
  const counts: Record<string, number> = { login: 0, logout: 0, failed: 0, expired: 0, preview_start: 0, preview_end: 0 }
  for (const r of countRows.results as any[]) counts[r.event_type] = r.cnt
  const totalAll = Object.values(counts).reduce((a, b) => a + b, 0)

  const where = [...f.where]
  const binds = [...f.binds]
  if (f.type) { where.push('event_type = ?'); binds.push(f.type) }
  const total = f.type ? (counts[f.type] || 0) : totalAll
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const curPage = Math.min(page, totalPages)

  const rows = await db.prepare(
    `SELECT *, datetime(created_at, '+9 hours') AS jst FROM login_logs
     WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
  ).bind(...binds, PAGE_SIZE, (curPage - 1) * PAGE_SIZE).all()

  const online = await db.prepare(
    `SELECT COUNT(DISTINCT user_id) AS c FROM sessions WHERE expires_at > datetime('now')`
  ).first() as any

  const qs = (extra: Record<string, string | number>) => {
    const p = new URLSearchParams({ from: f.from, to: f.to, type: f.type, q: f.keyword })
    for (const [k, v] of Object.entries(extra)) p.set(k, String(v))
    return p.toString()
  }

  const badge = (t: string) => {
    const b = LOGIN_EVENT_LABEL[t] || { label: t, cls: 'bg-gray-50 text-gray-600 border-gray-200' }
    return `<span class="inline-block text-xs px-2 py-0.5 rounded border ${b.cls} whitespace-nowrap">${b.label}</span>`
  }

  const tableRows = (rows.results as any[]).map((r) => `
    <tr class="border-b border-gray-100 hover:bg-gray-50">
      <td class="px-3 py-2 whitespace-nowrap text-gray-700">${loginLogEsc(r.jst)}</td>
      <td class="px-3 py-2">${badge(r.event_type)}</td>
      <td class="px-3 py-2 whitespace-nowrap">${loginLogEsc(r.employee_number) || '-'}</td>
      <td class="px-3 py-2 whitespace-nowrap">${loginLogEsc(r.user_name) || '-'}</td>
      <td class="px-3 py-2 whitespace-nowrap ${String(r.event_type).startsWith('preview') ? 'text-purple-700' : 'text-red-600'}">${loginLogEsc(r.failure_reason)}</td>
      <td class="px-3 py-2 font-mono text-xs text-gray-600 break-all">${loginLogEsc(r.ip_address) || '-'}</td>
      <td class="px-3 py-2 whitespace-nowrap text-gray-600">${loginLogEsc(r.device) || '-'}</td>
    </tr>`).join('')

  const typeOpt = (v: string, label: string) => `<option value="${v}" ${f.type === v ? 'selected' : ''}>${label}</option>`

  const pager = totalPages > 1 ? `
    <div class="flex items-center justify-between px-4 py-3 border-t border-gray-100 text-sm">
      <span class="text-gray-500">${total}件中 ${(curPage - 1) * PAGE_SIZE + 1}〜${Math.min(curPage * PAGE_SIZE, total)}件</span>
      <div class="flex gap-2">
        ${curPage > 1 ? `<a href="/admin/login-logs?${qs({ page: curPage - 1 })}" class="px-3 py-1.5 border border-gray-300 rounded-lg hover:bg-gray-50">← 前へ</a>` : ''}
        <span class="px-3 py-1.5 text-gray-500">${curPage} / ${totalPages}</span>
        ${curPage < totalPages ? `<a href="/admin/login-logs?${qs({ page: curPage + 1 })}" class="px-3 py-1.5 border border-gray-300 rounded-lg hover:bg-gray-50">次へ →</a>` : ''}
      </div>
    </div>` : ''

  const content = `
    <div class="space-y-4">
      <div class="flex items-center justify-end text-sm text-gray-600">
        現在ログイン中：<span class="font-bold text-gray-800 ml-1">${online?.c || 0}</span>名
      </div>

      <div class="bg-blue-50 border border-blue-200 text-blue-800 text-xs px-4 py-3 rounded-lg">
        ℹ️ ログイン／ログアウト／ログイン失敗／時間切れ を記録しています。「時間切れ」はログアウトボタンを押さずにログインから24時間が経過したもので、日時は期限が切れた時刻です。
      </div>

      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-4">
        <form method="GET" action="/admin/login-logs" class="flex flex-wrap items-end gap-3">
          <div>
            <label class="block text-xs text-gray-500 mb-1">開始日</label>
            <input type="date" name="from" value="${f.from}" class="border border-gray-300 rounded-lg px-3 py-2 text-sm">
          </div>
          <div>
            <label class="block text-xs text-gray-500 mb-1">終了日</label>
            <input type="date" name="to" value="${f.to}" class="border border-gray-300 rounded-lg px-3 py-2 text-sm">
          </div>
          <div>
            <label class="block text-xs text-gray-500 mb-1">種別</label>
            <select name="type" class="border border-gray-300 rounded-lg px-3 py-2 text-sm">
              ${typeOpt('', 'すべて')}${typeOpt('login', 'ログイン')}${typeOpt('logout', 'ログアウト')}${typeOpt('failed', 'ログイン失敗')}${typeOpt('expired', '時間切れ')}${typeOpt('preview_start', '👤 プレビュー開始')}${typeOpt('preview_end', '👤 プレビュー終了')}
            </select>
          </div>
          <div>
            <label class="block text-xs text-gray-500 mb-1">社員番号・氏名</label>
            <input type="text" name="q" value="${loginLogEsc(f.keyword)}" placeholder="部分一致" class="border border-gray-300 rounded-lg px-3 py-2 text-sm w-44">
          </div>
          <button type="submit" class="bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-2 rounded-lg">🔍 検索</button>
          <a href="/admin/login-logs" class="bg-gray-100 hover:bg-gray-200 text-gray-700 text-sm px-4 py-2 rounded-lg">クリア</a>
          <a href="/admin/login-logs/export?${qs({})}" class="ml-auto bg-green-600 hover:bg-green-700 text-white text-sm font-semibold px-4 py-2 rounded-lg">⬇ CSVダウンロード</a>
        </form>

        <div class="flex flex-wrap gap-2 mt-4 text-xs">
          <span class="px-2 py-1 rounded bg-gray-100 text-gray-700">合計 ${totalAll}件</span>
          <span class="px-2 py-1 rounded border ${LOGIN_EVENT_LABEL.login.cls}">ログイン ${counts.login}件</span>
          <span class="px-2 py-1 rounded border ${LOGIN_EVENT_LABEL.logout.cls}">ログアウト ${counts.logout}件</span>
          <span class="px-2 py-1 rounded border ${LOGIN_EVENT_LABEL.failed.cls}">ログイン失敗 ${counts.failed}件</span>
          <span class="px-2 py-1 rounded border ${LOGIN_EVENT_LABEL.expired.cls}">時間切れ ${counts.expired}件</span>
          ${(counts.preview_start || counts.preview_end) ? `<span class="px-2 py-1 rounded border ${LOGIN_EVENT_LABEL.preview_start.cls}">👤 プレビュー ${counts.preview_start}件</span>` : ''}
        </div>
      </div>

      <div class="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="bg-gray-50 text-gray-600 text-xs">
              <tr>
                <th class="px-3 py-2 text-left font-semibold">日時（JST）</th>
                <th class="px-3 py-2 text-left font-semibold">種別</th>
                <th class="px-3 py-2 text-left font-semibold">社員番号</th>
                <th class="px-3 py-2 text-left font-semibold">氏名</th>
                <th class="px-3 py-2 text-left font-semibold">失敗理由</th>
                <th class="px-3 py-2 text-left font-semibold">IPアドレス</th>
                <th class="px-3 py-2 text-left font-semibold">端末</th>
              </tr>
            </thead>
            <tbody>
              ${tableRows || `<tr><td colspan="7" class="px-3 py-10 text-center text-gray-400">該当する履歴はありません</td></tr>`}
            </tbody>
          </table>
        </div>
        ${pager}
      </div>
    </div>`

  return c.html(layout('ログイン履歴', content, user))
})

admin.get('/login-logs/export', async (c) => {
  const db = c.env.DB
  const f = buildLoginLogFilter((k) => c.req.query(k))
  const where = [...f.where]
  const binds = [...f.binds]
  if (f.type) { where.push('event_type = ?'); binds.push(f.type) }
  const rows = await db.prepare(
    `SELECT *, datetime(created_at, '+9 hours') AS jst FROM login_logs
     WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC`
  ).bind(...binds).all()

  const header = ['日時(JST)', '種別', '社員番号', '氏名', '失敗理由', 'IPアドレス', '端末', 'User-Agent']
  const lines = (rows.results as any[]).map((r) => [
    r.jst, LOGIN_EVENT_LABEL[r.event_type]?.label || r.event_type, r.employee_number || '', r.user_name || '',
    r.failure_reason || '', r.ip_address || '', r.device || '', r.user_agent || '',
  ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))
  const csv = '\uFEFF' + [header.join(','), ...lines].join('\r\n')
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="login_logs_${f.from.replace(/-/g, '')}_${f.to.replace(/-/g, '')}.csv"`,
    },
  })
})

export default admin
