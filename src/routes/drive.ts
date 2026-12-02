/**
 * Google Drive 自動保存 — 管理画面 & API
 * 管理者専用。admin.tsからマウントされる想定 (/admin/drive/*)
 */

import { Hono } from 'hono'
import { layout } from './layout'
import { DriveClient } from '../lib/drive-client'
import { syncApplicationToDrive, retryDriveUpload, type SyncEnv } from '../lib/drive-sync'
import { parseDriveFolderId, personalDriveClient, backfillPersonal, driveConfigured, personalDedupePrefix } from '../lib/personal-drive'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const drive = new Hono<{ Bindings: Bindings }>()

// ============================================================
// 一覧画面
// ============================================================
drive.get('/', async (c) => {
  const user = c.get('user' as any) as any
  const db = c.env.DB

  // フィルタ
  const filter = c.req.query('filter') || 'all'  // all / success / failed / pending
  let where = ''
  const params: any[] = []
  if (filter === 'success' || filter === 'failed' || filter === 'pending') {
    where = 'WHERE du.status = ?'
    params.push(filter)
  }

  // 一覧取得 (最新100件)
  const rows = await db.prepare(`
    SELECT du.*, a.application_number, m.name as mansion_name
    FROM drive_uploads du
    LEFT JOIN applications a ON du.application_id = a.id
    LEFT JOIN mansions m ON a.mansion_id = m.id
    ${where}
    ORDER BY du.created_at DESC
    LIMIT 100
  `).bind(...params).all()
  const items = (rows.results || []) as any[]

  // 集計
  const stats = await db.prepare(`
    SELECT status, COUNT(*) as c FROM drive_uploads GROUP BY status
  `).all()
  const statCounts: Record<string, number> = { success: 0, failed: 0, pending: 0 }
  for (const s of (stats.results || []) as any[]) statCounts[s.status] = s.c

  // 個人用の自動保存
  const pRules = ((await db.prepare(`
    SELECT r.*, u.name AS user_name, u.employee_number,
      (SELECT COUNT(*) FROM drive_uploads d WHERE d.dedupe_key LIKE 'personal:r' || r.id || ':%' AND d.status = 'success') AS ok_n,
      (SELECT COUNT(*) FROM drive_uploads d WHERE d.dedupe_key LIKE 'personal:r' || r.id || ':%' AND d.status = 'failed') AS ng_n
    FROM personal_drive_rules r JOIN users u ON u.id = r.user_id ORDER BY r.id`).all()).results || []) as any[]
  const pUsers = ((await db.prepare(`SELECT id, name, employee_number FROM users WHERE is_active = 1 ORDER BY employee_number, name`).all()).results || []) as any[]
  const pMsg: Record<string, string> = {
    saved: '✅ 個人用の自動保存を登録しました。「接続テスト」で保存先に書き込めるか確かめてください。',
    updated: '✅ 保存先を変更しました。',
    toggled: '✅ 切り替えました。',
    deleted: '✅ 削除しました（これまでに保存したファイルはドライブに残っています）。',
    bad_url: '⚠ フォルダのURLを読み取れませんでした。Google ドライブでフォルダを開いたときの、上のURLを貼り付けてください。',
    bad_user: '⚠ 承認する人を選んでください。',
  }
  const pFlash = pMsg[c.req.query('p') || ''] || ''

  // Secret設定状況
  const hasSecrets = !!(c.env.GOOGLE_OAUTH_CLIENT_ID && c.env.GOOGLE_OAUTH_CLIENT_SECRET &&
                       c.env.GOOGLE_OAUTH_REFRESH_TOKEN && c.env.DRIVE_ROOT_FOLDER_ID)

  const content = `
    <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-5 mb-5">
      <div class="flex items-center justify-between flex-wrap gap-3 mb-3">
        <div>
          <h2 class="font-semibold text-gray-800 flex items-center gap-2">
            <span class="text-2xl">☁️</span>Google Drive 自動保存
          </h2>
          <p class="text-xs text-gray-500 mt-1">業務管理課(Step2)承認時に、申請の全添付ファイルを共有ドライブへ自動保存します。</p>
        </div>
        <div class="flex gap-2">
          <button type="button" onclick="testConnection()"
            class="bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-2 rounded-lg transition">
            🔌 接続テスト
          </button>
          <a href="/admin/drive" class="border border-gray-300 hover:bg-gray-50 text-gray-700 text-sm font-semibold px-4 py-2 rounded-lg transition">
            🔄 更新
          </a>
        </div>
      </div>

      <!-- 連携状態バー -->
      ${hasSecrets ? `
      <div class="bg-emerald-50 border border-emerald-200 rounded-lg p-3 flex items-center gap-2 text-sm">
        <span class="w-2 h-2 bg-emerald-500 rounded-full"></span>
        <span class="text-emerald-800 font-semibold">連携済み</span>
        <span class="text-emerald-700">— OAuthクライアントID・refresh_token・保存先フォルダID すべて設定済み</span>
      </div>
      ` : `
      <div class="bg-red-50 border border-red-200 rounded-lg p-3 flex items-center gap-2 text-sm">
        <span class="w-2 h-2 bg-red-500 rounded-full"></span>
        <span class="text-red-800 font-semibold">未連携</span>
        <span class="text-red-700">— Cloudflare Pages Secret が未設定です。管理者にお問い合わせください。</span>
      </div>
      `}

      <!-- 集計 -->
      <div class="grid grid-cols-3 gap-3 mt-4">
        <div class="bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-center">
          <p class="text-xs text-emerald-700">成功</p>
          <p class="text-2xl font-bold text-emerald-800">${statCounts.success || 0}</p>
        </div>
        <div class="bg-red-50 border border-red-200 rounded-lg p-3 text-center">
          <p class="text-xs text-red-700">失敗</p>
          <p class="text-2xl font-bold text-red-800">${statCounts.failed || 0}</p>
        </div>
        <div class="bg-yellow-50 border border-yellow-200 rounded-lg p-3 text-center">
          <p class="text-xs text-yellow-700">保留</p>
          <p class="text-2xl font-bold text-yellow-800">${statCounts.pending || 0}</p>
        </div>
      </div>
    </div>

    <!-- 個人用の自動保存 -->
    <section id="personal-drive" class="bg-white rounded-xl shadow-sm border border-gray-100 p-5 mb-5">
      <h3 class="font-semibold text-gray-800 flex items-center gap-2"><span class="text-xl">👤</span>個人用の自動保存</h3>
      <p class="text-xs text-gray-500 mt-1 mb-3">決めた人が<strong>承認したとき</strong>に、その申請の<strong>請求書のPDFだけ</strong>を、指定したフォルダの直下に保存します（上の自動保存とは別。テスト申請は保存しません）。<br>
        ファイル名：<span class="font-mono">物件№-マンション名-請求書①-承認日-申請番号.pdf</span>　／　保存先がマイドライブのフォルダの場合は、下の「接続テスト」に出るGoogleアカウントに「編集者」で共有してください。</p>
      ${pFlash ? `<div class="mb-3 text-sm px-3 py-2 rounded-lg ${pFlash.startsWith('⚠') ? 'bg-amber-50 border border-amber-200 text-amber-800' : 'bg-emerald-50 border border-emerald-200 text-emerald-800'}">${escHtml(pFlash)}</div>` : ''}
      ${pRules.length ? `
      <div class="overflow-x-auto mb-4">
        <table class="w-full text-sm">
          <thead class="bg-gray-50 text-xs text-gray-500"><tr>
            <th class="px-3 py-2 text-left">承認する人</th><th class="px-3 py-2 text-left">保存先フォルダ</th><th class="px-3 py-2 text-left">状態</th><th class="px-3 py-2 text-left">保存済み</th><th class="px-3 py-2"></th>
          </tr></thead>
          <tbody>
          ${pRules.map(r => `
            <tr class="border-t border-gray-100 align-top">
              <td class="px-3 py-2 whitespace-nowrap font-semibold text-gray-800">${escHtml(r.user_name)}<span class="ml-1 text-xs text-gray-400">${escHtml(r.employee_number || '')}</span></td>
              <td class="px-3 py-2 text-xs">
                <a href="https://drive.google.com/drive/folders/${escHtml(r.folder_id)}" target="_blank" class="text-[#396999] underline">フォルダを開く ↗</a>
                <div class="text-gray-400 font-mono truncate max-w-[260px]" title="${escHtml(r.folder_id)}">${escHtml(r.folder_id)}</div>
                <div id="pTest${r.id}" class="mt-1"></div>
                <form method="POST" action="/admin/drive/personal/${r.id}/folder" class="mt-1 flex gap-1">
                  <input name="folder_url" placeholder="新しいフォルダのURLに変える" class="flex-1 min-w-[200px] px-2 py-1 border border-gray-300 rounded text-xs">
                  <button class="text-xs px-2 py-1 border border-gray-300 rounded hover:bg-gray-50 whitespace-nowrap">変更</button>
                </form>
              </td>
              <td class="px-3 py-2 whitespace-nowrap">${r.enabled ? '<span class="text-xs font-semibold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">保存する</span>' : '<span class="text-xs font-semibold bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">止めている</span>'}</td>
              <td class="px-3 py-2 text-xs whitespace-nowrap">✅ ${Number(r.ok_n || 0)}件${Number(r.ng_n || 0) ? `<span class="ml-1 text-red-600">❌ ${Number(r.ng_n)}件</span>` : ''}</td>
              <td class="px-3 py-2 text-right">
                <div class="flex flex-wrap gap-1 justify-end">
                  <button type="button" onclick="pTest(${r.id})" class="text-xs bg-[#396999] hover:bg-[#2E5580] text-white px-2 py-1 rounded whitespace-nowrap">🔌 接続テスト</button>
                  <button type="button" onclick="pBackfill(${r.id}, this)" class="text-xs bg-orange-500 hover:bg-orange-600 text-white px-2 py-1 rounded whitespace-nowrap" title="この人がこれまでに承認した申請の請求書PDFを、まとめて保存します（保存済みのものは飛ばします）">📂 これまでの分を保存</button>
                  <form method="POST" action="/admin/drive/personal/${r.id}/toggle"><button class="text-xs border border-gray-300 hover:bg-gray-50 px-2 py-1 rounded whitespace-nowrap">${r.enabled ? '⏸ 止める' : '▶ 再開'}</button></form>
                  <form method="POST" action="/admin/drive/personal/${r.id}/delete" onsubmit="return confirm('この個人用の自動保存を削除しますか？\\n（これまでに保存したファイルはドライブに残ります）')"><button class="text-xs border border-red-300 text-red-600 hover:bg-red-50 px-2 py-1 rounded whitespace-nowrap">削除</button></form>
                </div>
                <div id="pBf${r.id}" class="text-xs text-gray-600 mt-1"></div>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>` : '<p class="text-sm text-gray-400 mb-3">まだ登録はありません。</p>'}
      <form method="POST" action="/admin/drive/personal" class="flex flex-wrap items-end gap-2 bg-gray-50 border border-gray-200 rounded-lg p-3">
        <div>
          <label class="block text-xs text-gray-500 mb-1">承認する人</label>
          <select name="user_id" required class="px-2 py-1.5 border border-gray-300 rounded text-sm bg-white">
            <option value="">選んでください</option>
            ${pUsers.map(u => `<option value="${u.id}">${escHtml(u.employee_number || '')} ${escHtml(u.name)}</option>`).join('')}
          </select>
        </div>
        <div class="flex-1 min-w-[260px]">
          <label class="block text-xs text-gray-500 mb-1">保存先フォルダのURL</label>
          <input name="folder_url" required placeholder="https://drive.google.com/drive/folders/..." class="w-full px-2 py-1.5 border border-gray-300 rounded text-sm">
        </div>
        <button class="bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-1.5 rounded-lg">＋ 登録</button>
      </form>
      <script>
        async function pTest(id) {
          var box = document.getElementById('pTest' + id)
          box.innerHTML = '<span class="text-gray-500">確かめています…</span>'
          try {
            var r = await fetch('/admin/drive/personal/' + id + '/test', { method: 'POST', headers: { Accept: 'application/json' } })
            var j = await r.json()
            var who = j.account ? '（書き込むアカウント：' + j.account + '）' : ''
            box.innerHTML = j.ok
              ? '<span class="text-emerald-700 font-semibold">✅ 保存できます：「' + (j.folderName || '') + '」</span><div class="text-gray-500">' + who + '</div>'
              : '<span class="text-red-600 font-semibold">❌ ' + (j.message || '保存できません') + '</span><div class="text-gray-500">' + who + (j.account ? ' このアカウントにフォルダを「編集者」で共有してください。' : '') + '</div>'
          } catch (e) { box.innerHTML = '<span class="text-red-600">❌ 確かめられませんでした</span>' }
        }
        async function pBackfill(id, btn) {
          if (!confirm('この人がこれまでに承認した申請の請求書PDFを、まとめて保存します。\\n（保存済みのものは飛ばします）よろしいですか？')) return
          var box = document.getElementById('pBf' + id)
          btn.disabled = true; btn.classList.add('opacity-60')
          var ok = 0, ng = 0
          try {
            for (var i = 0; i < 100; i++) {
              box.textContent = '保存しています…（成功 ' + ok + ' 件・失敗 ' + ng + ' 件）'
              var r = await fetch('/admin/drive/personal/' + id + '/backfill', { method: 'POST', headers: { Accept: 'application/json' } })
              var j = await r.json()
              if (!j.ok) { box.textContent = '❌ ' + (j.error || '保存できませんでした'); break }
              ok += j.success; ng += j.failed
              if (j.left <= 0 || j.done === 0) { box.textContent = '✅ 終わりました（成功 ' + ok + ' 件・失敗 ' + ng + ' 件）'; break }
            }
          } catch (e) { box.textContent = '❌ 途中で止まりました。もう一度押すと続きから保存します' }
          btn.disabled = false; btn.classList.remove('opacity-60')
        }
      </script>
    </section>

    <!-- 一覧 -->
    <div class="bg-white rounded-xl shadow-sm border border-gray-100">
      <div class="px-5 py-3 border-b border-gray-100 flex items-center justify-between flex-wrap gap-3">
        <h3 class="font-semibold text-gray-800 text-sm">保存履歴（最新100件）</h3>
        <div class="flex items-center gap-2 text-sm">
          <label class="text-gray-500">表示：</label>
          <select onchange="location.href='/admin/drive?filter='+this.value" class="px-2 py-1 border border-gray-300 rounded text-sm">
            <option value="all" ${filter === 'all' ? 'selected' : ''}>すべて</option>
            <option value="success" ${filter === 'success' ? 'selected' : ''}>成功のみ</option>
            <option value="failed" ${filter === 'failed' ? 'selected' : ''}>失敗のみ</option>
            <option value="pending" ${filter === 'pending' ? 'selected' : ''}>保留のみ</option>
          </select>
        </div>
      </div>
      ${items.length === 0 ? `
      <div class="p-10 text-center text-gray-400 text-sm">記録がありません</div>
      ` : `
      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-2 text-left text-xs font-semibold text-gray-500">申請番号</th>
              <th class="px-4 py-2 text-left text-xs font-semibold text-gray-500">ファイル名</th>
              <th class="px-4 py-2 text-left text-xs font-semibold text-gray-500">保存先フォルダ</th>
              <th class="px-4 py-2 text-left text-xs font-semibold text-gray-500">状態</th>
              <th class="px-4 py-2 text-left text-xs font-semibold text-gray-500">更新日時</th>
              <th class="px-4 py-2"></th>
            </tr>
          </thead>
          <tbody>
            ${items.map(it => {
              const badge = it.status === 'success'
                ? '<span class="inline-flex items-center gap-1 text-xs font-semibold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">✅ 成功</span>'
                : it.status === 'failed'
                ? '<span class="inline-flex items-center gap-1 text-xs font-semibold bg-red-100 text-red-800 px-2 py-0.5 rounded-full">❌ 失敗</span>'
                : '<span class="inline-flex items-center gap-1 text-xs font-semibold bg-yellow-100 text-yellow-800 px-2 py-0.5 rounded-full">⏳ 保留</span>'
              const errBlk = it.error_message ? `<div class="mt-1 text-xs text-red-600 truncate" title="${escHtml(it.error_message)}">${escHtml(String(it.error_message).slice(0, 100))}${(it.error_message).length > 100 ? '…' : ''}</div>` : ''
              const openBtn = it.drive_file_url ? `<a href="${escHtml(it.drive_file_url)}" target="_blank" class="text-xs text-[#396999] underline hover:text-[#2E5580]">Driveで開く</a>` : ''
              const retryBtn = it.status === 'failed'
                ? `<button type="button" onclick="retry(${it.id}, this)" class="text-xs bg-orange-500 hover:bg-orange-600 text-white px-2 py-1 rounded transition">🔁 再実行</button>`
                : ''
              return `
              <tr class="border-t border-gray-100 hover:bg-gray-50">
                <td class="px-4 py-2 text-xs">
                  <a href="/applications/${it.application_id}" class="text-[#396999] underline">${escHtml(it.application_number || `#${it.application_id}`)}</a>
                  <div class="text-gray-500 truncate max-w-[180px]" title="${escHtml(it.mansion_name || '')}">${escHtml(it.mansion_name || '')}</div>
                </td>
                <td class="px-4 py-2 text-xs">
                  <div class="font-mono truncate max-w-[280px]" title="${escHtml(it.file_name)}">${escHtml(it.file_name)}</div>
                  ${errBlk}
                </td>
                <td class="px-4 py-2 text-xs text-gray-600 truncate max-w-[200px]" title="${escHtml(it.folder_path)}">${escHtml(it.folder_path)}</td>
                <td class="px-4 py-2">${badge}<div class="text-xs text-gray-400 mt-0.5">試行 ${it.attempts}回</div></td>
                <td class="px-4 py-2 text-xs text-gray-500 whitespace-nowrap">${formatDate(it.updated_at)}</td>
                <td class="px-4 py-2 text-right whitespace-nowrap">${openBtn} ${retryBtn}</td>
              </tr>
              `
            }).join('')}
          </tbody>
        </table>
      </div>
      `}
    </div>

    <script>
      async function testConnection() {
        const btn = event.currentTarget
        const oldText = btn.textContent
        btn.disabled = true
        btn.textContent = '接続中…'
        try {
          const res = await fetch('/admin/drive/health', { method: 'POST' })
          const j = await res.json()
          if (j.ok) {
            alert('✅ 接続OK\\n\\n保存先フォルダ: ' + (j.folderName || '(名前取得不可)') + '\\n共有ドライブID: ' + (j.driveId || '(不明)'))
          } else {
            alert('❌ 接続失敗\\n\\nコード: ' + (j.code || '?') + '\\n' + (j.message || ''))
          }
        } catch (e) {
          alert('❌ 通信エラー: ' + e.message)
        } finally {
          btn.disabled = false
          btn.textContent = oldText
        }
      }
      async function retry(id, btn) {
        btn.disabled = true
        const old = btn.textContent
        btn.textContent = '実行中…'
        try {
          const res = await fetch('/admin/drive/retry/' + id, { method: 'POST' })
          const j = await res.json()
          if (j.ok) {
            alert('✅ 再実行成功。ページを更新します。')
            location.reload()
          } else {
            alert('❌ 再実行失敗: ' + (j.error || '不明なエラー'))
            btn.disabled = false
            btn.textContent = old
          }
        } catch (e) {
          alert('❌ 通信エラー: ' + e.message)
          btn.disabled = false
          btn.textContent = old
        }
      }
    </script>
  `
  return c.html(layout('Drive自動保存', content, user))
})

// ============================================================
// 接続テスト
// ============================================================
drive.post('/health', async (c) => {
  try {
    const client = new DriveClient(c.env as any)
    const result = await client.healthCheck()
    return c.json(result)
  } catch (e: any) {
    return c.json({ ok: false, code: 'init_error', message: String(e?.message || e) })
  }
})

// ============================================================
// 手動再試行
// ============================================================
drive.post('/retry/:id', async (c) => {
  const id = parseInt(c.req.param('id'))
  if (!id) return c.json({ ok: false, error: 'invalid id' }, 400)
  try {
    const result = await retryDriveUpload(c.env as SyncEnv, id)
    return c.json(result)
  } catch (e: any) {
    return c.json({ ok: false, error: String(e?.message || e) })
  }
})

// ============================================================
// 指定申請の手動再同期 (管理者向け・全添付を再アップロード)
// ============================================================
drive.post('/sync-app/:appId', async (c) => {
  const appId = parseInt(c.req.param('appId'))
  if (!appId) return c.json({ ok: false, error: 'invalid appId' }, 400)
  try {
    const result = await syncApplicationToDrive(c.env as SyncEnv, appId)
    return c.json({ ok: true, ...result })
  } catch (e: any) {
    return c.json({ ok: false, error: String(e?.message || e) })
  }
})

// ============================================================
// 個人用の自動保存
// ============================================================
drive.post('/personal', async (c) => {
  const body = await c.req.parseBody() as any
  const userId = parseInt(String(body.user_id || '')) || 0
  const folderId = parseDriveFolderId(body.folder_url)
  if (!userId) return c.redirect('/admin/drive?p=bad_user#personal-drive')
  if (!folderId) return c.redirect('/admin/drive?p=bad_url#personal-drive')
  await c.env.DB.prepare(`INSERT INTO personal_drive_rules (user_id, folder_id, folder_url) VALUES (?, ?, ?)`)
    .bind(userId, folderId, String(body.folder_url || '').trim().slice(0, 500)).run()
  return c.redirect('/admin/drive?p=saved#personal-drive')
})
drive.post('/personal/:id/folder', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  const body = await c.req.parseBody() as any
  const folderId = parseDriveFolderId(body.folder_url)
  if (!folderId) return c.redirect('/admin/drive?p=bad_url#personal-drive')
  await c.env.DB.prepare(`UPDATE personal_drive_rules SET folder_id = ?, folder_url = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(folderId, String(body.folder_url || '').trim().slice(0, 500), id).run()
  // まだ保存できていない記録は、新しい保存先へ入れ直せるようにする
  await c.env.DB.prepare(`UPDATE drive_uploads SET root_folder_id = ? WHERE dedupe_key LIKE ? AND status <> 'success'`)
    .bind(folderId, personalDedupePrefix(id) + '%').run()
  return c.redirect('/admin/drive?p=updated#personal-drive')
})
drive.post('/personal/:id/toggle', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  await c.env.DB.prepare(`UPDATE personal_drive_rules SET enabled = 1 - enabled, updated_at = datetime('now') WHERE id = ?`).bind(id).run()
  return c.redirect('/admin/drive?p=toggled#personal-drive')
})
drive.post('/personal/:id/delete', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  await c.env.DB.prepare(`DELETE FROM personal_drive_rules WHERE id = ?`).bind(id).run()
  return c.redirect('/admin/drive?p=deleted#personal-drive')
})
drive.post('/personal/:id/test', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  const rule = await c.env.DB.prepare(`SELECT * FROM personal_drive_rules WHERE id = ?`).bind(id).first() as any
  if (!rule) return c.json({ ok: false, message: '登録が見つかりません' })
  if (!driveConfigured(c.env)) return c.json({ ok: false, message: 'Google ドライブの連携が設定されていません' })
  try {
    return c.json(await personalDriveClient(c.env, rule.folder_id).checkFolderAccess(rule.folder_id))
  } catch (e: any) {
    return c.json({ ok: false, message: String(e?.message || e) })
  }
})
drive.post('/personal/:id/backfill', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  const rule = await c.env.DB.prepare(`SELECT r.*, u.name AS user_name FROM personal_drive_rules r JOIN users u ON u.id = r.user_id WHERE r.id = ?`).bind(id).first() as any
  if (!rule) return c.json({ ok: false, error: '登録が見つかりません' })
  if (!driveConfigured(c.env)) return c.json({ ok: false, error: 'Google ドライブの連携が設定されていません' })
  try {
    const r = await backfillPersonal(c.env as SyncEnv, rule, 3)
    return c.json({ ok: true, ...r })
  } catch (e: any) {
    return c.json({ ok: false, error: String(e?.message || e) })
  }
})

// ============================================================
// ユーティリティ
// ============================================================
function escHtml(s: any): string {
  return String(s ?? '').replace(/[<>&"']/g, (ch) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] as string)
  )
}
function formatDate(iso: string): string {
  if (!iso) return '-'
  // D1が返すのはUTC。JSTに変換して表示
  try {
    const d = new Date(iso.replace(' ', 'T') + (iso.includes('Z') ? '' : 'Z'))
    const jst = new Date(d.getTime() + 9 * 60 * 60 * 1000)
    const y = jst.getUTCFullYear()
    const m = String(jst.getUTCMonth() + 1).padStart(2, '0')
    const dd = String(jst.getUTCDate()).padStart(2, '0')
    const hh = String(jst.getUTCHours()).padStart(2, '0')
    const mm = String(jst.getUTCMinutes()).padStart(2, '0')
    return `${y}-${m}-${dd} ${hh}:${mm}`
  } catch {
    return iso
  }
}

export default drive
