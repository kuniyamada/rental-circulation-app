import { Hono } from 'hono'
import { getSessionUser, getSessionIdFromCookie, generateApplicationNumber } from '../lib/auth'
import { layout, statusBadge, paymentLabel, pdfZoomBar, pdfFoldBtn } from './layout'
import { buildMailSubject, buildMailBody, sendMail, sendMailDetailed } from '../lib/mail'
import { logNotify } from '../lib/notify-log'
import { jst, jstToday } from '../lib/notify-log'
import { sendLineWorksMessage, buildLineWorksMessage, rowToConfig, type LineWorksConfigRow } from '../lib/lineworks'
import { syncApplicationToDrive, type SyncEnv } from '../lib/drive-sync'
import { runPersonalOnApprove } from '../lib/personal-drive'
import { budgetConfigured } from '../lib/budget'
import { maybeSyncAssignees } from '../lib/assignee-sync'
import { registerEstimate } from '../lib/estimate-ledger'
import { deleteTestApplication } from '../lib/app-delete'
import { ocrConfigured, ocrAmount, readAppAmount, readAppVendor, catchUpInBackground, yenCell, vendorCell, cleanVendor } from '../lib/invoice-amount'
import { inboxFiles } from '../lib/inbox-files'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const applications = new Hono<{ Bindings: Bindings }>()

// 保存済みファイルをポップアップでプレビューするボタン（新しいタブ・ダウンロードはポップアップ内から）
function escAttr(v: any): string {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
}
function previewBtn(url: string, name: string, label = '👁 確認', cls = 'inline-flex items-center gap-1 px-2.5 py-1 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580] whitespace-nowrap'): string {
  return `<button type="button" data-url="${escAttr(url)}" data-name="${escAttr(name)}" onclick="openSavedFilePreview(this.dataset.url, this.dataset.name)" class="${cls}">${label}</button>`
}


// 添付ファイルを画面の中にそのまま表示する（PDF・画像）。複数あればタブで切り替え
// ============================================================
// 添付の差し替え
//   - 完了前（回覧中・保留中・差し戻し・否決）で、続きの申請（再申請・元請B）が無いときだけ
//   - 申請者：すべての添付（管理組合宛請求書だけは業務管理課）
//   - 業務管理課・管理者：すべての添付
//   - すでに承認した人がいる回覧中の申請は、回覧を最初からやり直す
//   - 元のファイルは消さずに attachment_replacements に残す
// ============================================================
const REPLACE_OPEN_STATUSES = ['circulating', 'on_hold', 'returned', 'rejected']
function replaceBlockReason(user: any, app: any, att: any, hasSuccessor: boolean, ignorePreview = false): string {
  if (!ignorePreview && (user.preview_role || user.preview_user)) return 'プレビュー中は差し替えできません'
  if (!REPLACE_OPEN_STATUSES.includes(app.status)) return '完了・取り下げた申請は差し替えできません'
  if (hasSuccessor) return '続きの申請（再申請・管理組合宛）があるため、そちらで差し替えてください'
  const isOps = user.is_admin || user.role === 'operations'
  if (isOps) return ''
  if (app.applicant_id !== user.uid) return '申請者・業務管理課だけが差し替えできます'
  if (att.file_type === 'kumiai_invoice') return '管理組合宛の請求書は業務管理課が差し替えます'
  return ''
}
function replaceHistoryHtml(rows: any[], forReview = false): string {
  return `
      <section id="replace-history" class="${forReview ? 'bg-yellow-50 border-yellow-300' : 'bg-white border-gray-100'} border rounded-xl shadow-sm p-4">
        <h3 class="text-sm font-semibold ${forReview ? 'text-yellow-800' : 'text-gray-700'} mb-2">📎 添付の差し替えの履歴${forReview ? '（この申請は添付が差し替えられています）' : ''}</h3>
        <ul class="space-y-2 text-xs">
          ${rows.map((r: any) => `
          <li class="border-l-2 ${r.restarted ? 'border-orange-400' : 'border-gray-300'} pl-3">
            <div><span class="text-gray-400">${jst(r.created_at)}</span>　<b>${escAttr(r.replaced_by_name || '')}</b>　${escAttr(ATT_LABELS[r.file_type] || r.file_type)}</div>
            <div class="mt-0.5 flex flex-wrap items-center gap-1">
              <span class="text-gray-500 line-through">${escAttr(r.old_file_name || '')}</span>
              ${previewBtn(`/applications/replaced/${r.id}/old`, r.old_file_name || 'old', '👁 元', 'inline-flex items-center px-1.5 py-0.5 bg-white border border-gray-300 text-gray-600 text-[11px] rounded hover:bg-gray-50')}
              <span class="text-gray-400">→</span>
              <span class="text-gray-800">${escAttr(r.new_file_name || '')}</span>
            </div>
            ${r.reason ? `<div class="text-gray-600 mt-0.5">ひとこと：${escAttr(r.reason)}</div>` : ''}
            ${r.restarted ? `<div class="text-orange-700 mt-0.5">回覧を最初からやり直しました（取り消した承認：${escAttr(r.cleared_approvals || '')}）</div>` : ''}
          </li>`).join('')}
        </ul>
      </section>`
}
function replaceExtOk(fileType: string, name: string): boolean {
  const n = String(name || '').toLowerCase()
  const ext = n.slice(n.lastIndexOf('.') + 1)
  if (fileType === 'estimate') return ext === 'pdf'
  return ext === 'pdf' || ext === 'jpg' || ext === 'jpeg' || ext === 'png'
}

const ATT_LABELS: Record<string, string> = { invoice1: '請求書①', invoice2: '請求書②', invoice3: '請求書③', invoice4: '請求書④', invoice5: '請求書⑤', invoice6: '請求書⑥', other1: '添付資料①', other2: '添付資料②', kumiai_invoice: '管理組合宛請求書', estimate: '見積書' }
function inlineAttachmentViewer(atts: any[], vid: string): string {
  const order = (t: string) => t.startsWith('invoice') ? 0 : t === 'kumiai_invoice' ? 1 : t === 'estimate' ? 2 : 3
  const list = atts
    .filter((a: any) => /\.(pdf|jpe?g|png|gif|webp)$/i.test(String(a.file_name || '')))
    .sort((a: any, b: any) => order(String(a.file_type)) - order(String(b.file_type)) || String(a.file_type).localeCompare(String(b.file_type)))
  if (list.length === 0) return ''
  const items = list.map((a: any) => ({
    url: `/files/${a.id}`,
    label: ATT_LABELS[a.file_type] || a.file_type,
    name: String(a.file_name || ''),
    img: !/\.pdf$/i.test(String(a.file_name || '')),
  }))
  const first = items[0]
  return `
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-4" id="${vid}" data-pdfwide>
        <div class="flex flex-wrap items-center gap-2 mb-3">
          <h3 class="font-semibold text-gray-800 mr-1">📄 添付の中身</h3>
          ${pdfFoldBtn()}
          ${items.length > 1 ? items.map((it, i) => `<button type="button" class="att-view-tab text-xs px-3 py-1.5 rounded-md border ${i === 0 ? 'bg-[#396999] text-white border-[#396999]' : 'bg-white text-[#396999] border-[#AECBE5] hover:bg-[#EEF4FA]'}" data-url="${escAttr(it.url)}" data-img="${it.img ? '1' : ''}" data-name="${escAttr(it.name)}" title="${escAttr(it.name)}">${escAttr(it.label)}</button>`).join('') : `<span class="text-xs text-gray-500 truncate">${escAttr(first.label)}：${escAttr(first.name)}</span>`}
          <span class="pdf-fold-hide ml-auto flex items-center gap-3">${pdfZoomBar()}
          <a href="${escAttr(first.url)}" target="_blank" class="att-view-open text-xs text-[#396999] hover:underline whitespace-nowrap">別のタブで開く ↗</a></span>
        </div>
        <div class="att-view-box pdf-fold-body border border-gray-200 rounded-lg overflow-hidden bg-gray-50" style="height: 85vh; min-height: 480px;">
          <iframe class="att-view-frame w-full h-full ${first.img ? 'hidden' : ''}" ${first.img ? '' : `data-base="${escAttr(first.url)}"`} title="添付の中身"></iframe>
          <div class="att-view-imgwrap w-full h-full overflow-auto ${first.img ? '' : 'hidden'}"><img class="att-view-img max-w-full mx-auto" data-zoomimg src="${first.img ? escAttr(first.url) : ''}" alt="添付画像"></div>
        </div>
        ${items.length > 1 ? `
        <script>
          (function () {
            var root = document.getElementById('${vid}')
            if (!root) return
            var frame = root.querySelector('.att-view-frame'), wrap = root.querySelector('.att-view-imgwrap'), img = root.querySelector('.att-view-img'), open = root.querySelector('.att-view-open')
            root.querySelectorAll('.att-view-tab').forEach(function (b) {
              b.addEventListener('click', function () {
                root.querySelectorAll('.att-view-tab').forEach(function (x) { x.className = x.className.replace('bg-[#396999] text-white border-[#396999]', 'bg-white text-[#396999] border-[#AECBE5] hover:bg-[#EEF4FA]') })
                b.className = b.className.replace('bg-white text-[#396999] border-[#AECBE5] hover:bg-[#EEF4FA]', 'bg-[#396999] text-white border-[#396999]')
                var u = b.getAttribute('data-url')
                if (b.getAttribute('data-img')) { frame.classList.add('hidden'); frame.src = 'about:blank'; wrap.classList.remove('hidden'); img.src = u }
                else { wrap.classList.add('hidden'); img.src = ''; frame.classList.remove('hidden'); PdfView.load(frame, u) }
                open.href = u
              })
            })
          })()
        </script>` : ''}
      </div>`
}


// 新規申請・再申請の画面：添付の中身をその場で表示（受付・元申請から引き継いだファイル＋自分で選んだファイル）
type PreFile = { slot: string; label: string; url: string; name: string }
function newAppFileViewer(pre: PreFile[]): string {
  const list = pre.filter(p => /\.(pdf|jpe?g|png|gif|webp)$/i.test(String(p.name || '')))
  return `
          <div id="newAppFileViewer" class="${list.length ? '' : 'hidden'} border border-gray-200 rounded-lg p-3 bg-white" data-pdfwide>
            <div class="flex flex-wrap items-center gap-2 mb-2">
              <span class="text-sm font-semibold text-gray-700">📄 添付の中身</span>
              ${pdfFoldBtn()}
              <span id="nafvTabs" class="flex flex-wrap gap-1.5"></span>
              <span class="pdf-fold-hide ml-auto flex items-center gap-3">${pdfZoomBar()}
              <a id="nafvOpen" href="#" target="_blank" class="text-xs text-[#396999] hover:underline whitespace-nowrap">別のタブで開く ↗</a></span>
            </div>
            <div class="pdf-fold-body border border-gray-200 rounded-lg overflow-hidden bg-gray-50" style="height: 80vh; min-height: 420px;">
              <iframe id="nafvFrame" class="w-full h-full" title="添付の中身"></iframe>
              <div id="nafvImgWrap" class="hidden w-full h-full overflow-auto"><img id="nafvImg" class="max-w-full mx-auto" data-zoomimg alt="添付画像"></div>
            </div>
          </div>
          <script>
            (function () {
              var PRE = ${JSON.stringify(list).replace(/</g, '\\u003c')}
              var LABEL = { invoice1: '請求書①', invoice2: '請求書②', invoice3: '請求書③', invoice4: '請求書④', invoice5: '請求書⑤', invoice6: '請求書⑥', other1: '添付資料①', other2: '添付資料②', estimate: '見積書' }
              var ORDER = ['invoice1', 'invoice2', 'invoice3', 'invoice4', 'invoice5', 'invoice6', 'estimate', 'other1', 'other2']
              var local = {}
              var cur = null
              var box = document.getElementById('newAppFileViewer'), tabs = document.getElementById('nafvTabs')
              var frame = document.getElementById('nafvFrame'), wrap = document.getElementById('nafvImgWrap'), img = document.getElementById('nafvImg'), open = document.getElementById('nafvOpen')
              var ON = 'bg-[#396999] text-white border-[#396999]', OFF = 'bg-white text-[#396999] border-[#AECBE5] hover:bg-[#EEF4FA]'
              function isImg(n) { n = String(n || '').toLowerCase(); return n.endsWith('.jpg') || n.endsWith('.jpeg') || n.endsWith('.png') || n.endsWith('.gif') || n.endsWith('.webp') }
              function readable(n) { return isImg(n) || String(n || '').toLowerCase().endsWith('.pdf') }
              function items() {
                Object.keys(local).forEach(function (s) {
                  var el = document.getElementById(s + 'Input')
                  if (!el || !el.files || !el.files[0]) { try { URL.revokeObjectURL(local[s].url) } catch (e) {} delete local[s] }
                })
                var out = [], seen = {}
                PRE.forEach(function (p) {
                  if (local[p.slot]) { out.push({ key: p.slot, label: (LABEL[p.slot] || p.label) + '（選んだファイル）', url: local[p.slot].url, name: local[p.slot].name }); seen[p.slot] = 1 }
                  else out.push({ key: p.slot, label: p.label, url: p.url, name: p.name })
                })
                Object.keys(local).forEach(function (s) { if (!seen[s]) out.push({ key: s, label: (LABEL[s] || s) + '（選んだファイル）', url: local[s].url, name: local[s].name }) })
                out.sort(function (a, b) { var x = ORDER.indexOf(a.key), y = ORDER.indexOf(b.key); return (x < 0 ? 99 : x) - (y < 0 ? 99 : y) })
                return out
              }
              function show(it) {
                if (isImg(it.name)) { frame.classList.add('hidden'); wrap.classList.remove('hidden'); if (img.getAttribute('src') !== it.url) img.src = it.url }
                else { wrap.classList.add('hidden'); frame.classList.remove('hidden'); if (frame.getAttribute('data-base') !== it.url || !frame.getAttribute('src')) PdfView.load(frame, it.url) }
                open.href = it.url
              }
              function render() {
                var list = items()
                if (!list.length) { box.classList.add('hidden'); return }
                var wasHidden = box.classList.contains('hidden')
                box.classList.remove('hidden')
                if (wasHidden) PdfView.widen()
                var sel = list.filter(function (x) { return x.key === cur })[0] || list[0]
                cur = sel.key
                tabs.innerHTML = ''
                list.forEach(function (it) {
                  var b = document.createElement('button')
                  b.type = 'button'
                  b.className = 'text-xs px-3 py-1.5 rounded-md border ' + (it.key === cur ? ON : OFF)
                  b.textContent = it.label
                  b.title = it.name
                  b.addEventListener('click', function () { cur = it.key; render() })
                  tabs.appendChild(b)
                })
                show(sel)
              }
              // 自分でファイルを選んだら、その中身を表示する
              document.addEventListener('change', function (e) {
                var t = e.target
                if (!t || t.type !== 'file' || !t.id || t.id.slice(-5) !== 'Input' || !t.closest || !t.closest('#appForm')) return
                var slot = t.id.slice(0, -5)
                if (local[slot]) { try { URL.revokeObjectURL(local[slot].url) } catch (err) {} delete local[slot] }
                if (t.files && t.files[0] && readable(t.files[0].name)) { local[slot] = { url: URL.createObjectURL(t.files[0]), name: t.files[0].name }; cur = slot }
                render()
              })
              // 請求書の欄を削除したら表示も消す
              document.addEventListener('click', function (e) {
                var b = e.target && e.target.closest && e.target.closest('button')
                if (b && String(b.getAttribute('onclick') || '').indexOf('removeInvoiceSlot') >= 0) setTimeout(render, 0)
              })
              render()
            })()
          </script>`
}


// ============================================================
// 申請一覧の「進捗」表示
//   ✓確認済（うすい色の札） → ⏳今の確認待ち（枠付き・太字） → ○まだ先
//   差し戻し・否決・保留は、どの段階のだれで止まったかを表示
// ============================================================
const STEP_SHORT: Record<number, string> = { 1: '上長', 2: '業務管理課', 3: '最終' }
// 見ている人（:uid）の確認が済み、次の人の番になっている回覧中の申請なら 1
//   自分が承認した段階があり、今その人の確認待ちになっていない（同じ人が後の段階にもいる場合を除く）
// 見ている人（:uid）の番になっている回覧中の申請なら 1（今の段階の確認者が自分で、まだ確認していない）
const MY_TURN_SQL = `(CASE WHEN a.status = 'circulating'
    AND EXISTS (SELECT 1 FROM circulation_steps mt WHERE mt.application_id = a.id AND mt.reviewer_id = :uid AND mt.status = 'pending' AND mt.step_number = a.current_step)
  THEN 1 ELSE 0 END)`
const MY_DONE_SQL = `(CASE WHEN a.status IN ('circulating', 'on_hold')
    AND EXISTS (SELECT 1 FROM circulation_steps md WHERE md.application_id = a.id AND md.reviewer_id = :uid AND md.status = 'approved')
    AND NOT EXISTS (SELECT 1 FROM circulation_steps mp WHERE mp.application_id = a.id AND mp.reviewer_id = :uid AND mp.status IN ('pending', 'on_hold') AND mp.step_number = a.current_step)
  THEN 1 ELSE 0 END)`
// 今だれの番か・済んだ段階の色分け（本橋さん要望）：フロント=オレンジ／上長=青／業務管理課=緑／会計（最終）=ピンク
const WAIT_COLOR: Record<number, string> = {
  1: 'bg-[#EEF4FA] border-[#AECBE5] text-[#234166]',
  2: 'bg-emerald-50 border-emerald-300 text-emerald-800',
  3: 'bg-pink-50 border-pink-300 text-pink-800',
}
const WAIT_FRONT = 'bg-orange-100 border-orange-300 text-orange-800'
// 確認が済んだ段階の札（うすい色の背景・枠なし・✓）。今の番は枠付き・⏳で見分ける
const DONE_CHIP: Record<number, string> = {
  1: 'bg-blue-100 text-blue-800',
  2: 'bg-emerald-100 text-emerald-800',
  3: 'bg-pink-100 text-pink-800',
}
function progressCell(app: any, steps: any[], hasSuccessor: boolean): string {
  const firstName = (n: any) => String(n || '').split(/[\s\u3000]/)[0] || String(n || '')
  const arrow = '<span class="text-gray-300 mx-0.5">→</span>'
  const sorted = [...steps].sort((a, b) => a.step_number - b.step_number)
  if (app.status === 'draft') return '<span class="text-xs text-gray-500">📝 下書き</span>'
  if (app.status === 'withdrawn') return '<span class="text-xs font-semibold px-2 py-0.5 rounded-full bg-gray-100 text-gray-500">🚫 申請者が取り下げ</span>'
  if (!sorted.length) return statusBadge(app.status)

  const parts: string[] = []
  let tail = ''
  for (const st of sorted) {
    const label = STEP_SHORT[st.step_number] || `段階${st.step_number}`
    const who = escAttr(st.reviewer_name || '')
    if (st.status === 'approved') {
      const memoMark = st.approval_memo ? `<span class="ml-0.5 cursor-help px-1 rounded bg-amber-100 text-amber-800" title="承認メモ：${escAttr(st.approval_memo)}">📝</span>` : ''
      parts.push(`<span class="inline-flex items-center whitespace-nowrap px-1.5 py-0.5 rounded font-semibold ${DONE_CHIP[st.step_number] || DONE_CHIP[1]}" title="${who} ${escAttr(jst(st.acted_at))} 確認済">✓${label}</span>${memoMark}`)
    } else if (st.status === 'pending' && app.status === 'circulating' && st.step_number === app.current_step) {
      parts.push(`<span class="inline-flex items-center whitespace-nowrap px-1.5 py-0.5 rounded border font-bold ${WAIT_COLOR[st.step_number] || WAIT_COLOR[1]}">⏳${label}（${escAttr(firstName(st.reviewer_name))}）</span>`)
    } else if (st.status === 'returned') {
      parts.push(`<span class="whitespace-nowrap px-1.5 py-0.5 rounded bg-orange-50 border border-orange-200 text-orange-700 font-bold">🔙${label}（${escAttr(firstName(st.reviewer_name))}）差し戻し</span>`)
      tail = hasSuccessor
        ? `<span class="ml-1 text-[11px] text-gray-500 whitespace-nowrap">→ 再申請済</span>`
        : `<span class="ml-1 inline-flex items-center text-[11px] px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${WAIT_FRONT}">⏳フロント 再申請待ち</span>`
      break
    } else if (st.status === 'recalled') {
      parts.push(`<span class="whitespace-nowrap px-1.5 py-0.5 rounded bg-gray-100 border border-gray-300 text-gray-700 font-bold" title="${escAttr(st.action_comment || '')}">↩申請者が取消（${label}確認中）</span>`)
      tail = hasSuccessor
        ? `<span class="ml-1 text-[11px] text-gray-500 whitespace-nowrap">→ 再申請済</span>`
        : `<span class="ml-1 inline-flex items-center text-[11px] px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${WAIT_FRONT}">⏳フロント 再申請待ち</span>`
      break
    } else if (st.status === 'rejected') {
      parts.push(`<span class="whitespace-nowrap px-1.5 py-0.5 rounded bg-red-50 border border-red-200 text-red-700 font-bold">✖${label}（${escAttr(firstName(st.reviewer_name))}）否決</span>`)
      if (hasSuccessor) tail = `<span class="ml-1 text-[11px] text-gray-500 whitespace-nowrap">→ 再提出済</span>`
      break
    } else if (st.status === 'on_hold') {
      parts.push(`<span class="whitespace-nowrap px-1.5 py-0.5 rounded bg-yellow-50 border border-yellow-300 text-yellow-800 font-bold">❓${label}（${escAttr(firstName(st.reviewer_name))}）保留中</span>`)
      tail = `<span class="ml-1 inline-flex items-center text-[11px] px-1.5 py-0.5 rounded border font-bold whitespace-nowrap ${WAIT_FRONT}">⏳フロント 回答待ち</span>`
      break
    } else {
      parts.push(`<span class="text-gray-400 whitespace-nowrap">○${label}</span>`)
    }
  }
  const head = app.status === 'completed'
    ? '<span class="inline-block mr-1.5 text-[11px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-purple-700 whitespace-nowrap">🎉 完了</span>'
    : ''
  return `<div class="text-xs leading-6">${head}${parts.join(arrow)}${tail}</div>`
}


// 承認メモのクイックボタン（日本時間で 今月・来月の計上、来月・再来月の払）
function memoQuickChips(): string[] {
  const j = new Date(Date.now() + 9 * 3600 * 1000)
  const m = (k: number) => ((j.getUTCMonth() + k) % 12) + 1
  return [`${m(0)}月計上`, `${m(1)}月計上`, `${m(1)}月払`, `${m(2)}月払`, '提出期限切れ']
}

// まとめて通知の対象（確認者への「確認のお願い」）
const DIGEST_TYPES = ['review_request', 'reapplied', 'att_replaced']

// ============================================================
// 統合通知ヘルパー: メール + LINE WORKS を通知設定に応じて送信
// ============================================================
async function sendNotification(
  db: D1Database,
  type: string,
  recipientId: number,
  data: {
    appNumber: string
    title: string
    applicantName: string
    comment?: string
    returnedReason?: string
    reapplyReason?: string
    returnedByName?: string
    returnedFromStep?: number
    appUrl: string
    isTest?: boolean
  },
  opts: { toApplicant?: boolean } = {}
): Promise<void> {
  // 受信者の通知設定とLINE WORKS IDを取得
  const recipient = await db.prepare(
    'SELECT name, email, notify_method, notify_mode, lineworks_user_id FROM users WHERE id = ?'
  ).bind(recipientId).first() as { name: string; email: string; notify_method: string; notify_mode: string | null; lineworks_user_id: string | null } | null

  // 通知履歴用：appUrl（/applications/{id}）から申請IDを取り出す
  const m = /\/applications\/(\d+)/.exec(data.appUrl || '')
  const applicationId = m ? Number(m[1]) : null
  const base = { type, recipientId, recipientName: recipient?.name ?? null, applicationId }

  if (!recipient) {
    await logNotify(db, { ...base, channel: 'email', status: 'skipped', error: '送信先のユーザーが見つかりません' })
    return
  }

  // 「確認のお願い」は、その人の通知のタイミング設定に合わせる（まとめて / 送らない）
  if (DIGEST_TYPES.includes(type) && !opts.toApplicant) {
    const mode = recipient.notify_mode || 'immediate'
    if (mode === 'digest' || mode === 'off') {
      const subject = buildMailSubject(type, data.appNumber)
      if (mode === 'digest') {
        await db.prepare('INSERT INTO notify_digest_queue (user_id, application_id, type, app_number, title, applicant_name, comment) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(recipientId, applicationId, type, (data.isTest ? '[TEST] ' : '') + data.appNumber, data.title || '', data.applicantName || '', data.comment || data.reapplyReason || null).run()
      }
      await logNotify(db, { ...base, channel: recipient.notify_method === 'lineworks' ? 'lineworks' : 'email', subject, status: 'skipped',
        error: mode === 'digest' ? 'まとめて通知（11・14・17時）で送ります' : '通知のタイミングが「送らない」のため送っていません' })
      return
    }
  }

  const method = recipient.notify_method || 'email'

  // テスト申請の場合は件名にプレフィックス
  const mailPrefix = data.isTest ? '[TEST] ' : ''
  const lwPrefix = data.isTest ? '🧪TEST ' : ''

  // メール送信
  if (method === 'email' || method === 'both') {
    const smtp = await db.prepare('SELECT * FROM smtp_settings LIMIT 1').first() as any
    const subject = mailPrefix + buildMailSubject(type, data.appNumber)
    if (!smtp) {
      await logNotify(db, { ...base, channel: 'email', to: recipient.email, subject, status: 'skipped', error: 'メール送信設定（SMTP）がありません' })
    } else if (!recipient.email) {
      await logNotify(db, { ...base, channel: 'email', subject, status: 'skipped', error: 'メールアドレスが登録されていません' })
    } else {
      const r = await sendMailDetailed(smtp, {
        to: recipient.email,
        subject,
        html: (data.isTest ? '<div style="background:#fef3c7;border:2px solid #f59e0b;padding:10px 16px;margin:0 0 12px;border-radius:6px;color:#92400e;font-weight:bold;">🧪 テスト申請 - 本番運用ではありません</div>' : '') + buildMailBody(type, data),
      })
      await logNotify(db, { ...base, channel: 'email', to: recipient.email, subject, status: r.ok ? 'sent' : 'failed', error: r.ok ? null : (r.error || '送信に失敗しました') })
    }
  }

  // LINE WORKS送信
  if (method === 'lineworks' || method === 'both') {
    const lwConfig = await db.prepare('SELECT * FROM lineworks_config WHERE is_active = 1 LIMIT 1').first() as LineWorksConfigRow | null
    const lwSubject = buildMailSubject(type, data.appNumber)
    if (!lwConfig) {
      await logNotify(db, { ...base, channel: 'lineworks', to: recipient.lineworks_user_id, subject: lwSubject, status: 'skipped', error: 'LINE WORKS の設定が有効になっていません' })
    } else if (!recipient.lineworks_user_id) {
      await logNotify(db, { ...base, channel: 'lineworks', subject: lwSubject, status: 'skipped', error: 'LINE WORKS のIDが登録されていません' })
    } else {
      const config = rowToConfig(lwConfig)
      // テスト時は件名にプレフィックス付与するため、appNumberに🧪TESTを先頭付加
      const dataForLW = data.isTest
        ? { ...data, appNumber: lwPrefix + data.appNumber }
        : data
      const message = buildLineWorksMessage(type, dataForLW)
      let lwResult: true | string
      try {
        lwResult = await sendLineWorksMessage(config, recipient.lineworks_user_id, message,
          // Refresh Token でトークンが更新された場合に DB を更新するコールバック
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
            console.log('[LW] DBのアクセストークンを更新しました')
          }
        )
      } catch (e: any) {
        lwResult = String(e?.message || e)
      }
      if (lwResult !== true) {
        console.error(`[LW] 通知失敗 type=${type} userId=${recipient.lineworks_user_id}: ${lwResult}`)
      }
      await logNotify(db, { ...base, channel: 'lineworks', to: recipient.lineworks_user_id, subject: (data.isTest ? lwPrefix : '') + lwSubject, status: lwResult === true ? 'sent' : 'failed', error: lwResult === true ? null : String(lwResult) })
    }
  }
}

// ============================================================
// バックグラウンド実行ヘルパー
// Cloudflare Workers の waitUntil() を使い、レスポンス返却後も処理を継続実行させる。
// これにより SMTP / LINE WORKS API 待ちで画面遷移が遅くなるのを防ぐ。
// executionCtx 未対応環境（ローカル wrangler dev の一部モード等）ではフォールバックで
// 単純に Promise を投げて画面遷移を優先する（未await でも処理は継続する）。
// ============================================================
function runInBackground(c: any, task: () => Promise<void>): void {
  const p = (async () => {
    try {
      await task()
    } catch (e) {
      console.error('[BG] バックグラウンドタスクエラー:', e)
    }
  })()
  try {
    c.executionCtx.waitUntil(p)
  } catch {
    // ローカル環境等で executionCtx が使えない場合は投げっぱなし（未 await）
  }
}

// 申請一覧・検索
applications.get('/', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  catchUpInBackground(c)
  const q = c.req.query('q') || ''
  let status = c.req.query('status') || ''
  // 会計担当（＝その申請の最後に確認した人）で絞り込み。
  // 会計課の人は、指定がなければ「自分の分」を初期表示。「すべて」を選ぶと全員分（acct=all）。
  const acctRaw = c.req.query('acct')
  const acctDefaultSelf = acctRaw === undefined && user.role === 'accounting'
  const acct = acctDefaultSelf ? user.uid : (acctRaw && acctRaw !== 'all' ? (parseInt(acctRaw) || 0) : 0)
  if (acct && !status) status = 'completed'   // 会計担当を選んだら、状態は「完了」に自動で切り替え
  const from = c.req.query('from') || ''
  const to = c.req.query('to') || ''
  const waiting = parseInt(c.req.query('waiting') || '') || 0   // 確認待ちの人（その人の確認で止まっている申請）
  const createdAppNumber = c.req.query('created') || ''  // 新規申請直後のトースト表示用
  const deletedMsg = (c.req.query('deleted') || '').replace(/[<>&"']/g, (ch) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] as string))

  let sql = `SELECT a.*, m.name as mansion_name, m.mansion_number as mansion_number, u.name as applicant_name,
      (SELECT COUNT(*) FROM applications a2 WHERE a2.original_application_id = a.id) as successor_count,
      ${MY_DONE_SQL.replace(/:uid/g, String(Number(user.uid) || 0))} as my_done,
      ${MY_TURN_SQL.replace(/:uid/g, String(Number(user.uid) || 0))} as my_turn
    FROM applications a
    LEFT JOIN mansions m ON a.mansion_id = m.id
    LEFT JOIN users u ON a.applicant_id = u.id
    WHERE 1=1`
  const params: any[] = []

  if (q) {
    // 物件番号（数字だけを入れたとき）でも探せる。申請番号・マンション名でもこれまでどおり探せる
    const qNo = /^[0-9０-９]+$/.test(q.trim()) ? String(parseInt(q.trim().replace(/[０-９]/g, (ch: string) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)))) : ''
    sql += ` AND (m.name LIKE ? OR a.title LIKE ? OR a.application_number LIKE ?${qNo ? ' OR CAST(m.mansion_number AS TEXT) = ?' : ''})`
    params.push(`%${q}%`, `%${q}%`, `%${q}%`)
    if (qNo) params.push(qNo)
  }
  if (status === 'needs_fix') {
    // 差し戻し・取消（否決含む）で、まだ出し直していない申請だけ
    sql += ` AND a.status IN ('returned', 'rejected') AND NOT EXISTS (SELECT 1 FROM applications a4 WHERE a4.original_application_id = a.id)`
  }
  else if (status) { sql += ` AND a.status = ?`; params.push(status) }
  else { sql += ` AND a.status != 'withdrawn'` }   // 取り下げた申請は初期表示では出さない
  if (from) { sql += ` AND a.created_at >= datetime(?, '-9 hours')`; params.push(from + ' 00:00:00') }
  if (to) { sql += ` AND a.created_at < datetime(?, '-9 hours', '+1 day')`; params.push(to + ' 00:00:00') }
  if (waiting) {
    sql += ` AND a.status = 'circulating' AND EXISTS (SELECT 1 FROM circulation_steps cw WHERE cw.application_id = a.id AND cw.step_number = a.current_step AND cw.status = 'pending' AND cw.reviewer_id = ?)`
    params.push(waiting)
  }
  if (acct) {
    sql += ` AND EXISTS (SELECT 1 FROM circulation_steps ca WHERE ca.application_id = a.id AND ca.reviewer_id = ?
      AND ca.step_number = (SELECT MAX(cm.step_number) FROM circulation_steps cm WHERE cm.application_id = a.id))`
    params.push(acct)
  }
  // 並び順：まだ終わっていない申請（回覧中・保留・差し戻し等）を上、完了・取り下げ・再申請済（差し戻し/否決/取消のあと出し直し済み）は下。それぞれ新しい順
  //   さらに、見ている人の確認が済んで次の人の番になった申請（まだ回覧中）は、その間のグループに置く
  sql += ` ORDER BY CASE WHEN a.status IN ('completed', 'withdrawn')
      OR (a.status IN ('returned', 'rejected') AND EXISTS (SELECT 1 FROM applications a3 WHERE a3.original_application_id = a.id))
    THEN 3 WHEN ${MY_DONE_SQL.replace(/:uid/g, String(Number(user.uid) || 0))} = 1 THEN 2
    WHEN ${MY_TURN_SQL.replace(/:uid/g, String(Number(user.uid) || 0))} = 1 THEN 0 ELSE 1 END, a.created_at DESC LIMIT 100`

  const apps = await db.prepare(sql).bind(...params).all()

  // 進捗表示用: 表示する申請の回覧ステップをまとめて取得
  const appIds = (apps.results as any[]).map(a => a.id)
  const stepsByApp: Record<string, any[]> = {}
  if (appIds.length) {
    const stepRows = await db.prepare(`
      SELECT cs.id, cs.application_id, cs.step_number, cs.status, cs.acted_at, cs.created_at, cs.approval_memo, cs.action_comment, u.name AS reviewer_name
      FROM circulation_steps cs LEFT JOIN users u ON u.id = cs.reviewer_id
      WHERE cs.application_id IN (SELECT value FROM json_each(?))
      ORDER BY cs.application_id, cs.step_number, cs.id
    `).bind(JSON.stringify(appIds)).all()
    for (const r of stepRows.results as any[]) {
      const list = (stepsByApp[r.application_id] ||= [])
      // 同じ段階が複数あるときは新しいほうを使う
      const i = list.findIndex((x: any) => x.step_number === r.step_number)
      if (i >= 0) list[i] = r; else list.push(r)
    }
  }

  // 絞り込み用: 今、確認待ちになっている人と件数
  const waitingPeople = (await db.prepare(`
    SELECT u.id, u.name, COUNT(*) AS cnt
    FROM circulation_steps cs
    JOIN applications a ON a.id = cs.application_id
    JOIN users u ON u.id = cs.reviewer_id
    WHERE a.status = 'circulating' AND cs.step_number = a.current_step AND cs.status = 'pending'
    GROUP BY u.id ORDER BY u.name
  `).all()).results as any[]

  // 絞り込み用: 会計担当（完了した申請の最後に確認した人）と完了件数
  const acctPeople = (await db.prepare(`
    SELECT u.id, u.name, COUNT(DISTINCT a.id) AS cnt
    FROM applications a
    JOIN circulation_steps cs ON cs.application_id = a.id
      AND cs.step_number = (SELECT MAX(cm.step_number) FROM circulation_steps cm WHERE cm.application_id = a.id)
    JOIN users u ON u.id = cs.reviewer_id
    WHERE a.status = 'completed'
    GROUP BY u.id ORDER BY u.name
  `).all()).results as any[]
  if (acct && !acctPeople.some(p => p.id === acct)) {
    const me = await db.prepare('SELECT id, name FROM users WHERE id = ?').bind(acct).first() as any
    if (me) acctPeople.unshift({ id: me.id, name: me.name, cnt: 0 })
  }

  // 保留中案件が存在するかを確認（存在する場合のみ、絞り込みプルダウンに「保留中」を表示）
  const holdCountRow = await db.prepare("SELECT COUNT(*) as c FROM applications WHERE status = 'on_hold'").first() as any
  const hasHoldApps = (holdCountRow?.c || 0) > 0

  // 申請直後のトースト表示（HTMLエスケープ）
  const safeCreatedNum = createdAppNumber.replace(/[<>&"']/g, (ch) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] as string)
  )

  const content = `
    ${deletedMsg ? `<div class="mb-4 bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm px-4 py-2.5 rounded-lg">🗑 ${deletedMsg}</div>` : ''}
    ${createdAppNumber ? `
    <!-- 申請完了トースト（数秒後に自動で消える） -->
    <div id="createdToast"
      class="fixed top-20 left-1/2 -translate-x-1/2 z-[70] bg-white border-2 border-emerald-400 shadow-xl rounded-xl px-5 py-3 flex items-center gap-3 max-w-md w-[92%] sm:w-auto transition-opacity duration-500">
      <div class="w-9 h-9 bg-emerald-500 rounded-full flex items-center justify-center flex-shrink-0">
        <svg class="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7"/>
        </svg>
      </div>
      <div class="flex-1 min-w-0">
        <p class="text-sm font-bold text-gray-800">申請を送信しました</p>
        <p class="text-xs text-gray-500 truncate">申請番号：${safeCreatedNum}（承認者への通知は数秒以内に送信されます）</p>
      </div>
      <button type="button" onclick="document.getElementById('createdToast')?.remove()"
        class="text-gray-400 hover:text-gray-600 text-xl leading-none px-1">×</button>
    </div>
    <script>
      // 5秒後にフェードアウト、5.5秒後にDOM削除 + URLからパラメータ除去
      (function(){
        setTimeout(function(){
          const t = document.getElementById('createdToast')
          if (t) t.style.opacity = '0'
        }, 5000)
        setTimeout(function(){
          const t = document.getElementById('createdToast')
          if (t) t.remove()
          // クエリからcreatedを除去して履歴を綺麗に（リロードしても再度表示されない）
          try {
            const url = new URL(window.location.href)
            url.searchParams.delete('created')
            window.history.replaceState({}, '', url.toString())
          } catch(e){}
        }, 5500)
      })()
    </script>
    ` : ''}

    <!-- 検索フォーム -->
    <form method="GET" action="/applications" class="bg-white rounded-xl shadow-sm border border-gray-100 p-5 mb-6">
      <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
        <input type="text" name="q" value="${q}" placeholder="物件番号・マンション名・申請番号で検索"
          class="col-span-2 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
        <select name="status" class="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
          <option value="">すべての状態</option>
          <option value="circulating" ${status==='circulating'?'selected':''}>回覧中</option>
          <option value="completed" ${status==='completed'?'selected':''}>完了</option>
          <option value="needs_fix" ${status==='needs_fix'?'selected':''}>差し戻し・取消（対応待ち）</option>
          <option value="returned" ${status==='returned'?'selected':''}>差し戻し</option>
          <option value="rejected" ${status==='rejected'?'selected':''}>否決</option>
          ${(hasHoldApps || status === 'on_hold') ? `<option value="on_hold" ${status==='on_hold'?'selected':''}>保留中</option>` : ''}
          <option value="draft" ${status==='draft'?'selected':''}>下書き</option>
          <option value="withdrawn" ${status==='withdrawn'?'selected':''}>取り下げ</option>
        </select>
        <button type="submit" class="bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-2 rounded-lg transition">検索</button>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.35fr)] gap-3 mt-3">
        <div class="flex items-center gap-2">
          <label class="text-sm text-gray-500 whitespace-nowrap">期間（開始）</label>
          <input type="date" name="from" value="${from}" class="flex-1 min-w-0 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
        </div>
        <div class="flex items-center gap-2">
          <label class="text-sm text-gray-500 whitespace-nowrap">期間（終了）</label>
          <input type="date" name="to" value="${to}" class="flex-1 min-w-0 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
        </div>
        <div class="flex items-center gap-2">
          <label class="text-sm text-gray-500 whitespace-nowrap">確認待ちの人</label>
          <select name="waiting" onchange="this.form.submit()" class="flex-1 min-w-0 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            <option value="">すべて</option>
            ${waitingPeople.map(w => `<option value="${w.id}" ${waiting === w.id ? 'selected' : ''}>${escAttr(w.name)}（${w.cnt}件）</option>`).join('')}
          </select>
        </div>
        <div class="flex items-center gap-2">
          <label class="text-sm text-gray-500 whitespace-nowrap" title="完了した申請を、最後に確認（会計処理）した人で絞り込みます">会計担当</label>
          <select name="acct" onchange="this.form.submit()" class="flex-1 min-w-0 px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none ${acct ? 'border-[#396999] bg-[#EEF4FA] font-semibold text-[#234166]' : 'border-gray-300'}">
            <option value="all">すべて（全員分）</option>
            ${acctPeople.map(p => `<option value="${p.id}" ${acct === p.id ? 'selected' : ''}>${escAttr(p.name)}${p.id === user.uid ? '（自分）' : ''} ${p.cnt}件</option>`).join('')}
          </select>
        </div>
      </div>
    </form>

    <!-- 結果一覧 -->
    <div class="bg-white rounded-xl shadow-sm border border-gray-100">
      <div class="px-6 py-4 border-b border-gray-100 flex items-center justify-between">
        <div class="flex items-center gap-3 flex-wrap">
          <h2 class="font-semibold text-gray-800">検索結果 <span class="text-[#396999]">${apps.results.length}件</span></h2>
          <div id="wait-color-legend" class="flex items-center gap-1.5 flex-wrap text-[11px] font-bold">
            <span class="text-gray-400 font-normal">今の番：</span>
            <span class="px-1.5 py-0.5 rounded border ${WAIT_FRONT}">フロント</span>
            <span class="px-1.5 py-0.5 rounded border ${WAIT_COLOR[1]}">上長</span>
            <span class="px-1.5 py-0.5 rounded border ${WAIT_COLOR[2]}">業務管理課</span>
            <span class="px-1.5 py-0.5 rounded border ${WAIT_COLOR[3]}">会計（最終）</span>
          </div>
        </div>
        <div class="flex gap-2">
        ${(user.role === 'operations' || user.is_admin) ? `<a href="/inbox/new" class="bg-orange-500 hover:bg-orange-600 text-white text-sm font-semibold px-4 py-2 rounded-lg transition">📤 1件ずつ登録・送信</a>` : ''}
        ${(['admin','front','front_supervisor'].includes(user.role)) ? `<a href="/applications/new" class="bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-2 rounded-lg transition">＋ 新規申請</a>` : ''}
        </div>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm" data-colresize="app-list">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-3 py-2 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">物件番号</th>
              <th class="px-3 py-2 text-left text-xs font-semibold text-gray-500">マンション名</th>
              <th class="px-3 py-2 text-left text-xs font-semibold text-gray-500">申請者</th>
              <th class="px-3 py-2 text-left text-xs font-semibold text-gray-500">支払先</th>
              <th class="px-3 py-2 text-right text-xs font-semibold text-gray-500 whitespace-nowrap">請求金額</th>
              <th class="px-3 py-2 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">請求業者</th>
              <th class="px-3 py-2 text-left text-xs font-semibold text-gray-500">進捗 <span class="font-normal text-gray-400">（✓確認済 → ⏳確認待ち（枠付き） → ○まだ先）</span></th>
              <th class="px-3 py-2 text-left text-xs font-semibold text-gray-500">申請日</th>
              <th class="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-50">
            ${apps.results.length === 0 ? `<tr><td colspan="9" class="px-4 py-8 text-center text-gray-400">該当する申請はありません</td></tr>` :
              (apps.results as any[]).map((app, idx, arr) => {
                const isDone = (x: any) => x.status === 'completed' || x.status === 'withdrawn'
                  || ((x.status === 'returned' || x.status === 'rejected') && (x.successor_count || 0) > 0)
                // 0=自分の確認待ち / 1=ほかの人の確認待ち・フロント対応待ち / 2=自分の確認は済んだ申請（まだ回覧中） / 3=完了・取り下げ・再申請済
                const group = (x: any) => isDone(x) ? 3 : (Number(x.my_done) === 1 ? 2 : (Number(x.my_turn) === 1 ? 0 : 1))
                const g = group(app)
                const changed = idx === 0 || group(arr[idx - 1]) !== g
                const divider = !changed ? ''
                  : g === 0 ? `<tr class="bg-emerald-50"><td colspan="9" class="px-3 py-1 text-xs font-semibold text-emerald-800">▼ 自分の確認待ちの申請</td></tr>`
                  : idx === 0 ? ''
                  : g === 1 ? `<tr class="bg-gray-50"><td colspan="9" class="px-3 py-1 text-xs font-semibold text-gray-600">▼ ここから下はほかの人の確認待ち・フロント対応待ちの申請</td></tr>`
                  : g === 2 ? `<tr class="bg-blue-50"><td colspan="9" class="px-3 py-1 text-xs font-semibold text-[#2E5580]">▼ ここから下は自分の確認は済んだ申請（まだ回覧中）</td></tr>`
                  : `<tr class="bg-gray-100"><td colspan="9" class="px-3 py-1 text-xs font-semibold text-gray-500">▼ ここから下は完了・取り下げ・再申請済の申請</td></tr>`
                const motoukeAbadge = (app.payment_target === 'td' && app.td_type === 'motouke') ? '<span class="ml-1 bg-amber-100 text-amber-700 text-xs px-1.5 rounded" title="元請セット申請A">🔗A</span>' : ''
                const motoukeBbadge = app.original_application_id ? '<span class="ml-1 bg-emerald-100 text-emerald-700 text-xs px-1.5 rounded" title="元請セット申請B（後続）">🔗B</span>' : ''
                const resubmitBadge = app.resubmit_count > 0 ? `<span class="ml-1 bg-purple-100 text-purple-600 text-xs px-1.5 rounded">再提出</span>` : ''
                const testBadge = app.is_test ? '<span class="ml-1 bg-yellow-100 text-yellow-700 text-xs px-1.5 rounded font-semibold" title="テスト申請">🧪TEST</span>' : ''
                // ★案D: 申請者本人＆差し戻し/否決＆後続未作成の場合、「編集して再申請」への直リンクを表示
                // 後続が既に作成されている場合はボタン非表示（背景も通常色に）
                const hasSuccessor = (app.successor_count || 0) > 0
                const isMyReturned = app.status === 'returned' && app.applicant_id === user.uid && !hasSuccessor
                const isMyRejected = app.status === 'rejected' && app.applicant_id === user.uid && !hasSuccessor
                const rowClass = app.is_test ? 'hover:bg-yellow-50 bg-yellow-50/40'
                  : isMyReturned ? 'hover:bg-orange-100 bg-orange-50/60'
                  : isMyRejected ? 'hover:bg-red-100 bg-red-50/60'
                  : 'hover:bg-gray-50'
                const withdrawLink = (isMyReturned || isMyRejected)
                  ? `<a href="/applications/${app.id}#withdraw" class="inline-flex items-center gap-1 bg-gray-100 hover:bg-gray-200 text-gray-600 text-xs font-semibold px-2 py-1 rounded transition whitespace-nowrap" title="この申請を取り下げる">🚫 取り下げ</a>`
                  : ''
                const resubmitLink = isMyReturned
                  ? `<a href="/applications/new?resubmit_id=${app.id}" class="inline-flex items-center gap-1 bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold px-2 py-1 rounded transition whitespace-nowrap" title="編集して再申請">✏ 再申請</a>`
                  : isMyRejected
                  ? `<a href="/applications/new?resubmit_id=${app.id}" class="inline-flex items-center gap-1 bg-red-500 hover:bg-red-600 text-white text-xs font-semibold px-2 py-1 rounded transition whitespace-nowrap" title="編集して再提出">✏ 再提出</a>`
                  : hasSuccessor && app.applicant_id === user.uid && (app.status === 'returned' || app.status === 'rejected')
                  ? `<span class="inline-flex items-center gap-1 bg-gray-100 text-gray-500 text-xs font-semibold px-2 py-1 rounded whitespace-nowrap" title="この申請は既に再申請済です">✅ 再申請済</span>`
                  : ''
                return `${divider}
                <tr class="${rowClass} app-row cursor-pointer" data-href="/applications/${app.id}" tabindex="0" title="クリックで詳細を開く（Ctrlキーを押しながらで別のタブ）">
                  <td class="px-3 py-1.5 text-gray-700 font-semibold whitespace-nowrap cursor-default" title="申請番号：${escAttr(app.application_number)}">${app.mansion_number != null ? String(app.mansion_number).padStart(3, '0') : '—'}</td>
                  <td class="px-3 py-1.5 font-medium text-gray-800 whitespace-nowrap">${app.mansion_name || app.title}</td>
                  <td class="px-3 py-1.5 text-gray-600 whitespace-nowrap">${app.applicant_name}</td>
                  <td class="px-3 py-1.5 whitespace-nowrap">${app.payment_target === 'kumiai' ? '<span class="bg-green-100 text-green-700 text-xs px-2 py-0.5 rounded-full">管理組合</span>' : app.td_type === 'motouke' ? '<span class="bg-amber-100 text-amber-800 text-xs px-2 py-0.5 rounded-full">元請</span>' : '<span class="bg-[#D5E5F2] text-[#2E5580] text-xs px-2 py-0.5 rounded-full">会社(TD)</span>'}</td>
                  <td class="px-3 py-1.5 text-right whitespace-nowrap text-gray-800">${yenCell(app.invoice_amount, app.amount_status)}</td>
                  <td class="px-3 py-1.5 whitespace-nowrap text-gray-700 text-xs">${vendorCell(app.vendor_name, app.vendor_status, 'max-w-[150px]')}</td>
                  <td class="px-3 py-1.5">${progressCell(app, stepsByApp[app.id] || [], hasSuccessor)}</td>
                  <td class="px-3 py-1.5 text-gray-400 text-xs whitespace-nowrap">${jst(app.created_at, 10)}</td>
                  <td class="px-3 py-1.5">
                    <div class="flex items-center gap-2 justify-end">
                      ${(testBadge || resubmitBadge || motoukeAbadge || motoukeBbadge) ? `<span class="inline-flex items-center whitespace-nowrap">${testBadge}${resubmitBadge}${motoukeAbadge}${motoukeBbadge}</span>` : ''}
                      ${resubmitLink}
                      ${withdrawLink}
                    </div>
                  </td>
                </tr>
                `
              }).join('')
            }
          </tbody>
        </table>
      </div>
      <style>
        /* 申請一覧：カーソルを乗せた行をはっきり目立たせる（うすい青＋左端に青い線） */
        tr.app-row > td { transition: background-color .08s; }
        tr.app-row:hover > td, tr.app-row:focus > td { background-color: #DBEAFE !important; }
        tr.app-row:hover > td:first-child, tr.app-row:focus > td:first-child { box-shadow: inset 4px 0 0 #2563EB; }
        tr.app-row:focus { outline: none; }
      </style>
      <script>
        // 申請一覧：行のどこを押しても詳細を開く（行の中のボタン・リンクはそれぞれの働きを優先）
        (function() {
          const tbody = document.querySelector('tr.app-row') && document.querySelector('tr.app-row').parentElement;
          if (!tbody) return;
          function skip(e) {
            if (e.target.closest('a, button, form, input, select, textarea, label, details, summary')) return true;
            const sel = window.getSelection && window.getSelection();
            if (sel && String(sel).length > 0) return true;  // 文字を選んでいるときは開かない
            return false;
          }
          tbody.addEventListener('click', function(e) {
            const row = e.target.closest('tr.app-row');
            if (!row || skip(e)) return;
            const href = row.getAttribute('data-href');
            if (!href) return;
            if (e.ctrlKey || e.metaKey || e.shiftKey) window.open(href, '_blank');
            else location.href = href;
          });
          tbody.addEventListener('auxclick', function(e) {   // マウスの真ん中のボタン → 別のタブ
            if (e.button !== 1) return;
            const row = e.target.closest('tr.app-row');
            if (!row || skip(e)) return;
            e.preventDefault();
            window.open(row.getAttribute('data-href'), '_blank');
          });
          tbody.addEventListener('keydown', function(e) {      // キーボード：Enterで開く
            if (e.key !== 'Enter') return;
            const row = e.target.closest('tr.app-row');
            if (!row || e.target !== row) return;
            location.href = row.getAttribute('data-href');
          });
        })();
      </script>
    </div>
  `
  return c.html(layout('申請一覧', content, user))
})

// 承認者プレビューAPI
applications.get('/preview-reviewers', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.json({ error: 'unauthorized' }, 401)

  const db = c.env.DB
  const mansionId = c.req.query('mansion_id') ? parseInt(c.req.query('mansion_id')!) : null
  const paymentTarget = c.req.query('payment_target') || ''

  const reviewers: { step: number; label: string; name: string; role: string }[] = []

  // Step1: 申請者の直属上長
  const supervisor = await db.prepare(
    'SELECT u2.id, u2.name, u2.role FROM users u1 JOIN users u2 ON u1.supervisor_id = u2.id WHERE u1.id = ?'
  ).bind(user.uid).first() as any
  if (supervisor) {
    reviewers.push({ step: 1, label: '上長', name: supervisor.name, role: supervisor.role })
  } else {
    reviewers.push({ step: 1, label: '上長', name: '未設定', role: '' })
  }

  // Step2: 業務管理課（担当1名）
  const opStaff = await db.prepare(
    'SELECT u.id, u.name, u.role FROM operations_staff os JOIN users u ON os.user_id = u.id WHERE os.is_primary = 1 LIMIT 1'
  ).first() as any
  if (opStaff) {
    reviewers.push({ step: 2, label: '業務管理課', name: opStaff.name, role: opStaff.role })
  } else {
    reviewers.push({ step: 2, label: '業務管理課', name: '未設定', role: '' })
  }

  // Step3: 支払先による分岐
  if (paymentTarget === 'kumiai' && mansionId) {
    const mansion = await db.prepare(
      'SELECT u.id, u.name, u.role FROM mansions m JOIN users u ON m.accounting_user_id = u.id WHERE m.id = ?'
    ).bind(mansionId).first() as any
    if (mansion) {
      reviewers.push({ step: 3, label: '会計担当（マンション）', name: mansion.name, role: mansion.role })
    } else {
      reviewers.push({ step: 3, label: '会計担当（マンション）', name: '未設定', role: '' })
    }
  } else if (paymentTarget === 'td') {
    const honsha = await db.prepare(
      'SELECT u.id, u.name, u.role FROM honsha_staff hs JOIN users u ON hs.user_id = u.id LIMIT 1'
    ).first() as any
    if (honsha) {
      reviewers.push({ step: 3, label: '本社経理', name: honsha.name, role: honsha.role })
    } else {
      reviewers.push({ step: 3, label: '本社経理', name: '未設定', role: '' })
    }
  }

  return c.json({ reviewers })
})

// 新規申請を許可するロール（管理者・担当者・担当者/上司）
// 申請詳細・承認画面の「📒 予算書を見る」ボタン（押したときだけ Googleドライブから探す。見るだけ）
//   予算書の探し方・表示は新規申請画面と同じ（/api/budget, /api/budget-file）。予算書ビューアには問い合わせない
function detailBudgetBlock(mansionNumber: any, enabled: boolean): string {
  if (!enabled || !mansionNumber) return ''
  const no = String(mansionNumber).replace(/[^0-9]/g, '')
  if (!no) return ''
  return `
    <div id="detail-budget" class="mt-2">
      <button type="button" id="detailBudgetBtn" onclick="toggleDetailBudget()"
        class="inline-flex items-center gap-1 text-xs px-3 py-1.5 border border-[#AECBE5] text-[#2E5580] bg-[#EEF4FA] rounded-lg hover:bg-[#D5E5F2] font-semibold">
        📒 予算書を見る
      </button>
      <div id="detailBudgetBox" class="hidden mt-2 max-w-xl border border-gray-200 rounded-lg bg-gray-50 px-3 py-2.5 text-sm"></div>
    </div>
    <script>
      (function() {
        const NO = ${JSON.stringify(no)};
        let loaded = false;
        let seq = 0;
        function esc(v) {
          return String(v == null ? '' : v).replace(/[&<>"']/g, function(ch) {
            return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
          });
        }
        window.openDetailBudgetFile = function(id) {
          window.open('/api/budget-file/' + encodeURIComponent(id), '_blank', 'noopener');
        };
        window.toggleDetailBudget = function() {
          const box = document.getElementById('detailBudgetBox');
          const btn = document.getElementById('detailBudgetBtn');
          if (!box || !btn) return;
          if (!box.classList.contains('hidden')) {
            box.classList.add('hidden');
            btn.innerHTML = '📒 予算書を見る';
            return;
          }
          box.classList.remove('hidden');
          btn.innerHTML = '📒 予算書を閉じる';
          if (!loaded) window.loadDetailBudget(false);
        };
        window.loadDetailBudget = async function(refresh) {
          const box = document.getElementById('detailBudgetBox');
          if (!box) return;
          const my = ++seq;
          box.innerHTML = '<p class="text-gray-500 text-xs">予算書を確認しています…</p>';
          let d = null;
          try {
            const res = await fetch('/api/budget?no=' + encodeURIComponent(NO) + (refresh ? '&refresh=1' : ''), { headers: { Accept: 'application/json' } });
            const type = res.headers.get('Content-Type') || '';
            d = type.indexOf('application/json') > -1 ? await res.json() : { error: '予算書を取得できませんでした' };
          } catch (e) {
            d = { error: '予算書を取得できませんでした。時間をおいて再度お試しください' };
          }
          if (my !== seq) return;
          loaded = true;
          const refreshLink = '<button type="button" onclick="loadDetailBudget(true)" class="text-xs text-[#396999] hover:underline whitespace-nowrap">最新の状態を確認</button>';
          if (!d || d.error || d.status !== 'ok') {
            const msg = (d && (d.error || d.message)) || '予算書を取得できませんでした';
            box.innerHTML = '<div class="flex items-start justify-between gap-2"><p class="text-xs text-gray-500">📒 ' + esc(msg) + '</p>' + refreshLink + '</div>';
            return;
          }
          const row = function(f) {
            return '<div class="flex items-center gap-2 py-1">' +
              '<span class="flex-1 min-w-0 truncate text-gray-800" title="' + esc(f.name) + '">' + esc(f.name) + '</span>' +
              '<span class="text-xs text-gray-400 whitespace-nowrap">' + esc(f.modified_time ? String(f.modified_time).slice(0, 10) : '') + '</span>' +
              '<button type="button" data-id="' + esc(f.id) + '" onclick="openDetailBudgetFile(this.dataset.id)" class="px-2.5 py-1 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580] whitespace-nowrap">開く</button>' +
              '</div>';
          };
          const folder = d.ki_folder_name ? '（' + esc(d.ki_folder_name) + 'フォルダ）' : '';
          let html = '<div class="flex items-center justify-between gap-2 mb-1"><p class="text-xs font-semibold text-gray-600">📒 予算書' + folder + '</p>' + refreshLink + '</div>';
          if (d.from_older_ki) {
            html += '<p class="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1 mb-1">⚠ 最新の' + esc(d.latest_ki_folder_name) + 'フォルダに予算書が無いため、' + esc(d.ki_folder_name) + 'フォルダの予算書を表示しています</p>';
          }
          if (d.latest) html += row(d.latest);
          const older = Array.isArray(d.older) ? d.older : [];
          if (older.length > 0) {
            html += '<details class="mt-1"><summary class="text-xs text-gray-500 cursor-pointer select-none">以前の版を表示（' + older.length + '件）</summary>' +
              '<div class="pl-3 border-l border-gray-200 mt-1">' + older.map(row).join('') + '</div></details>';
          }
          box.innerHTML = html;
        };
      })();
    </script>`
}

const ALLOWED_NEW_APP_ROLES = ['admin', 'front', 'front_supervisor']

// 新規申請フォーム
applications.get('/new', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB

  // === 差し戻し再申請の引き継ぎ ===
  // resubmit_id が指定されている場合、元申請の申請者本人（または管理者）のみ許可
  // returned または rejected の状態のもののみ再申請可能
  const resubmitId = c.req.query('resubmit_id') ? parseInt(c.req.query('resubmit_id')!) : null
  let resubmitSource: any = null
  let resubmitAttachments: any[] = []
  if (resubmitId) {
    resubmitSource = await db.prepare(`
      SELECT a.*, m.name as mansion_name, m.mansion_number
      FROM applications a LEFT JOIN mansions m ON a.mansion_id = m.id
      WHERE a.id = ? AND (a.status = 'returned' OR a.status = 'rejected')
    `).bind(resubmitId).first() as any
    if (!resubmitSource) {
      return c.html(`<p style="padding:2rem;font-family:sans-serif;color:#dc2626">⛔ 指定された申請は再申請できません（差し戻し・否決状態の申請のみ対象です）。</p>`, 404)
    }
    if (resubmitSource.applicant_id !== user.uid && !user.is_admin) {
      return c.html(`<p style="padding:2rem;font-family:sans-serif;color:#dc2626">⛔ 再申請の権限がありません（申請者本人のみ再申請できます）。</p>`, 403)
    }
    // 元申請の添付ファイル一覧
    const attRes = await db.prepare(
      'SELECT * FROM attachments WHERE application_id = ? ORDER BY id'
    ).bind(resubmitId).all()
    resubmitAttachments = (attRes.results || []) as any[]
    // 元申請の回覧ステップ（Step1-3 のreviewer_id）
    const stepsRes = await db.prepare(
      'SELECT step_number, reviewer_id FROM circulation_steps WHERE application_id = ? ORDER BY step_number'
    ).bind(resubmitId).all()
    resubmitSource._steps = (stepsRes.results || []) as any[]
  }

  // 新規申請の権限チェックは、差し戻し再申請の場合はスキップ（申請者本人であればOK）
  if (!resubmitSource && !user.is_admin && !ALLOWED_NEW_APP_ROLES.includes(user.role)) {
    return c.html(`<p style="padding:2rem;font-family:sans-serif;color:#dc2626">⛔ この画面へのアクセス権限がありません。</p>`, 403)
  }

  await maybeSyncAssignees(c)
  const mansions = await db.prepare(
    'SELECT * FROM mansions WHERE is_active = 1 AND is_visible = 1 ORDER BY CAST(mansion_number AS INTEGER)'
  ).all()
  // 予算書表示（請求書登録画面と同じ）: Google 接続と「物件決算書類関係」フォルダIDがそろうまでは欄ごと出さない
  const budgetEnabled = budgetConfigured(c.env)

  // inboxからの引き継ぎデータ取得
  const inboxId = c.req.query('inbox_id') ? parseInt(c.req.query('inbox_id')!) : null
  let inboxData: any = null
  if (inboxId) {
    inboxData = await db.prepare(`
      SELECT ii.*, m.name as mansion_name, m.mansion_number, f.name as front_name
      FROM invoice_inbox ii
      LEFT JOIN mansions m ON ii.mansion_id = m.id
      LEFT JOIN users f ON ii.front_user_id = f.id
      WHERE ii.id = ? AND ii.status = 'pending'
    `).bind(inboxId).first()
  }

  // 自分宛ての未申請の受付（新規申請で物件番号を入れたときに「届いている請求書があります」と案内する）
  const myOpenInbox = ((await db.prepare(`
    SELECT ii.id, ii.mansion_id, ii.created_at, ii.attachment_name, ii.note, r.name AS registered_by_name
    FROM invoice_inbox ii LEFT JOIN users r ON r.id = ii.registered_by
    WHERE ii.status = 'pending' AND ii.front_user_id = ?
    ORDER BY ii.created_at ASC
  `).bind(user.uid).all()).results as any[]).map((r: any) => ({
    id: r.id, mansionId: r.mansion_id, date: jst(r.created_at, 10), file: r.attachment_name || '', note: r.note || '', by: r.registered_by_name || '業務管理課',
  }))

  // === 元請セット申請Bの引き継ぎ ===
  const fromMotoukeId = c.req.query('from_motouke') ? parseInt(c.req.query('from_motouke')!) : null
  let motoukeSource: any = null
  let motoukeKumiaiAtt: any = null
  if (fromMotoukeId) {
    motoukeSource = await db.prepare(`
      SELECT a.*, m.name as mansion_name, m.mansion_number
      FROM applications a
      LEFT JOIN mansions m ON a.mansion_id = m.id
      WHERE a.id = ? AND a.payment_target = 'td' AND a.td_type = 'motouke'
    `).bind(fromMotoukeId).first() as any
    if (motoukeSource) {
      // 申請作成者本人か管理者のみアクセス可
      if (motoukeSource.applicant_id !== user.uid && !user.is_admin) {
        return c.html(`<p style="padding:2rem;font-family:sans-serif;color:#dc2626">⛔ この元請セット申請の作成権限がありません（元申請の申請者本人のみ作成できます）。</p>`, 403)
      }
      // 既に申請Bが作成されていたらそちらへリダイレクト
      const existingB = await db.prepare(
        'SELECT id FROM applications WHERE original_application_id = ? LIMIT 1'
      ).bind(fromMotoukeId).first() as any
      if (existingB) {
        return c.redirect(`/applications/${existingB.id}?motouke_dup=1`)
      }
      // 管理組合宛請求書PDFを取得
      motoukeKumiaiAtt = await db.prepare(
        'SELECT * FROM attachments WHERE application_id = ? AND file_type = ? ORDER BY id DESC LIMIT 1'
      ).bind(fromMotoukeId, 'kumiai_invoice').first() as any
      if (!motoukeKumiaiAtt) {
        return c.html(`<p style="padding:2rem;font-family:sans-serif;color:#dc2626">⛔ 元申請にまだ管理組合宛請求書PDFがアップロードされていません。本橋さんのアップロード完了をお待ちください。</p>`, 400)
      }
    }
  }

  // === テストモード判定（管理者のみ・自分の申請にのみ適用） ===
  const isTestMode = user.is_admin && user.test_mode === 1

  // 回覧先候補取得
  // テストモード時は全アクティブユーザーを候補に、通常時は役割で絞る
  // テストモード時のみ、全ての回覧・承認先プルダウンに追加するテスト用ユーザー（本橋 030・山崎 049）
  const testExtraUsers = isTestMode
    ? ((await db.prepare("SELECT id, name, role FROM users WHERE employee_number IN ('030','049') AND is_active = 1 ORDER BY employee_number").all()).results as any[])
    : []
  // テストモード時に太字・★表示する本橋・山崎のID
  const testExtraIds = new Set<number>(testExtraUsers.map((u: any) => u.id))
  const testOptLabel = (u: any) => testExtraIds.has(u.id) ? `★ ${u.name}【テスト】` : u.name
  const testOptStyle = (u: any) => testExtraIds.has(u.id) ? ' style="font-weight:bold"' : ''
  const withTestExtras = (res: any) => {
    const list = [...((res.results || []) as any[])]
    for (const u of testExtraUsers) if (!list.some((x: any) => x.id === u.id)) list.push(u)
    return { results: list }
  }

  // 上長(Step1)は役割「担当者/上司」(front_supervisor) のみ（テストモード時は本橋・山崎を追加）
  const supervisorCandidates = withTestExtras(await db.prepare("SELECT id, name, role FROM users WHERE role = 'front_supervisor' AND is_active = 1 ORDER BY name").all())

  // 業務管理課(Step2)の候補: 本橋(030)・高橋(139)の2名のみ（テストモードでも同じ）。初期値は本橋
  const opStaffCandidates = withTestExtras(await db.prepare(
    "SELECT id, name, role FROM users WHERE employee_number IN ('030','139') AND is_active = 1 ORDER BY CASE employee_number WHEN '030' THEN 0 ELSE 1 END"
  ).all())

  // 業務管理課デフォルト：本橋 美由紀（employee_number=030）
  const defaultStep2User = await db.prepare(
    "SELECT id FROM users WHERE employee_number = '030' AND is_active = 1 LIMIT 1"
  ).first() as any

  // 会計課ユーザー
  // 最終(Step3)・管理組合時: テストモードに関係なく役割「会計」のみ
  const accountingUsers = withTestExtras(await db.prepare("SELECT id, name FROM users WHERE role = 'accounting' AND is_active = 1 ORDER BY name").all())

  // 本社経理ユーザー
  // 最終(Step3)・管理組合以外: テストモードに関係なく役割「本社経理」のみ（初期値 山崎 修）
  const honshaUsers = withTestExtras(await db.prepare("SELECT id, name FROM users WHERE role = 'honsha' AND is_active = 1 ORDER BY name").all())

  // 本社経理デフォルト：山崎 修（employee_number=049）
  const defaultHonshaUser = await db.prepare(
    "SELECT id FROM users WHERE employee_number = '049' AND is_active = 1 LIMIT 1"
  ).first() as any

  const today = jstToday()

  const newErrKey = c.req.query('error') || ''
  const NEW_ERRORS: Record<string, string> = {
    mansion_required: 'マンションを選んでください（必須です）',
    fee_type_required: '手数料の種別（円 / ％ / なし / 規定の通り）を選んでください',
    fee_amount_required: '手数料（円）を入力してください',
    fee_rate_required: '手数料（％）を入力してください',
    fee_required: '手数料を入力してください',
    account_item_required: '勘定科目を入力してください',
    account_item_too_long: '勘定科目は10文字以内で入力してください',
    estimate_required: '見積書を添付してください（元請の場合は必須です）',
    estimate_pdf_only: '見積書はPDFファイルのみ添付できます。PDFを選び直してください',
  }
  const newErrMsg = NEW_ERRORS[newErrKey] || ''
  const content = `
    ${newErrMsg ? `<div class="mb-4 max-w-3xl bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-2.5 rounded-lg">⚠️ ${newErrMsg}</div>` : ''}
    <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6 max-w-3xl">
      <form method="POST" action="${resubmitSource ? `/applications/${resubmitSource.id}/resubmit` : '/applications'}" enctype="multipart/form-data" id="appForm" onsubmit="return checkFeeRequired() && confirm('${resubmitSource ? '修正内容で再申請します。よろしいですか？' : '申請します。よろしいですか？\\n（押すと回覧が始まります）'}')">
        ${resubmitSource ? `
        <!-- 差し戻し再申請バナー -->
        <div class="mb-5 bg-orange-50 border-2 border-orange-300 rounded-lg p-4">
          <div class="flex items-start gap-3">
            <span class="text-2xl">↩</span>
            <div class="flex-1">
              <p class="text-sm font-bold text-orange-900">
                ${resubmitSource.status === 'returned' ? '差し戻し再申請' : '否決後の再申請'}
                <span class="ml-2 text-xs font-normal text-orange-700">元申請: <a href="/applications/${resubmitSource.id}" class="underline font-mono">${resubmitSource.application_number}</a></span>
              </p>
              ${resubmitSource.returned_reason ? `
              <div class="mt-2 bg-white border border-orange-200 rounded-lg p-3">
                <p class="text-xs font-semibold text-orange-600 mb-1">差し戻し理由</p>
                <p class="text-sm text-gray-800 whitespace-pre-wrap">${resubmitSource.returned_reason}</p>
              </div>
              ` : ''}
              <p class="text-xs text-orange-700 mt-2">
                ✓ 元申請の内容を引き継いでいます。必要な項目を修正してください。<br>
                ✓ 添付ファイルは元申請から自動引き継ぎされます（新しいファイルを選択した場合のみ上書きされます）。
              </p>
            </div>
          </div>
        </div>
        <input type="hidden" name="resubmit_id" value="${resubmitSource.id}">
        <!-- 再申請理由・修正内容 -->
        <div class="mb-5">
          <label class="block text-sm font-semibold text-orange-700 mb-1.5">再申請理由・修正内容 <span class="text-red-500">*</span></label>
          <textarea name="reapply_reason" required rows="3"
            class="w-full px-3 py-2.5 border border-orange-300 rounded-lg text-sm focus:ring-2 focus:ring-orange-400 outline-none resize-none"
            placeholder="差し戻し理由に対してどのように修正・対応したかを記入してください"></textarea>
        </div>
        ` : ''}
        ${isTestMode && !resubmitSource ? `
        <!-- テストモード稼働中バナー -->
        <div class="mb-5 bg-yellow-50 border-2 border-yellow-300 rounded-lg p-4">
          <div class="flex items-start gap-3">
            <span class="text-2xl">🧪</span>
            <div class="flex-1">
              <p class="text-sm font-bold text-yellow-900">テストモード稼働中</p>
              <ul class="text-xs text-yellow-800 mt-1.5 space-y-0.5 list-disc list-inside">
                <li>回覧・承認先のプルダウンに、通常の候補に加えて<strong>本橋 美由紀・山崎 修</strong>も表示されます</li>
                <li>この申請は <span class="inline-block bg-yellow-200 text-yellow-900 text-xs font-semibold px-1.5 py-0.5 rounded">🧪TEST</span> バッジ付きで作成されます</li>
                <li>通知メール件名に <code class="bg-yellow-100 px-1 rounded">[TEST]</code>、LINE WORKSに <code class="bg-yellow-100 px-1 rounded">🧪TEST</code> が付きます</li>
              </ul>
              <a href="/admin/test-mode" class="text-xs text-yellow-700 hover:underline mt-1 inline-block">→ テストモードを OFF にする</a>
            </div>
          </div>
        </div>
        <input type="hidden" name="_test_mode" value="1">
        ` : ''}
        ${inboxData ? `
        <!-- inboxからの引き継ぎバナー -->
        <div class="mb-5 bg-[#EEF4FA] border border-[#AECBE5] rounded-lg p-4 flex items-start gap-3">
          <span class="text-2xl">📥</span>
          <div class="flex-1">
            <p class="text-sm font-semibold text-[#234166]">業務管理課から請求書が転送されています</p>
            <p class="text-xs text-[#396999] mt-1">マンション・請求書を引き継ぎました。内容を確認のうえ申請してください。</p>
            <div class="flex flex-wrap gap-3 mt-2 text-xs text-[#2E5580]">
              <span>🏢 ${inboxData.mansion_name}</span>
              ${inboxData.attachment_name ? `<span>📎 請求書：${escAttr(inboxData.attachment_name)}</span>` : ''}
              ${inboxData.attachment2_name ? `<span>📎 その他資料①：${escAttr(inboxData.attachment2_name)}</span>` : ''}
              ${inboxData.attachment3_name ? `<span>📎 その他資料②：${escAttr(inboxData.attachment3_name)}</span>` : ''}
              ${inboxData.note ? `<span>💬 ${inboxData.note}</span>` : ''}
            </div>
          </div>
        </div>
        ` : ''}
        ${motoukeSource ? `
        <!-- 元請セット申請Bの引き継ぎバナー -->
        <div class="mb-5 bg-amber-50 border-2 border-amber-300 rounded-lg p-4 flex items-start gap-3">
          <span class="text-2xl">🔗</span>
          <div class="flex-1">
            <p class="text-sm font-bold text-amber-900">元請セット申請B（管理組合宛請求書の回覧）</p>
            <p class="text-xs text-amber-800 mt-1">
              元申請 <a href="/applications/${motoukeSource.id}" class="underline font-mono">${motoukeSource.application_number}</a>
              （業者請求書 / ${motoukeSource.mansion_name}）に紐づく後続申請です。
            </p>
            <div class="flex flex-wrap gap-3 mt-2 text-xs text-amber-900">
              <span>🏢 ${motoukeSource.mansion_name}</span>
              <span>💴 管理組合請求金額: ${motoukeSource.kumiai_amount ? Number(motoukeSource.kumiai_amount).toLocaleString() : '-'}円</span>
              <span>📎 ${motoukeKumiaiAtt.file_name}</span>
            </div>
            <p class="text-xs text-amber-700 mt-2">
              ✓ マンション・支払先（管理組合）・金額・PDFは元申請から自動引き継ぎ済です<br>
              ✓ 回覧経路は「上長 → 本橋（業務管理課） → マンション会計」の短縮フローになります
            </p>
          </div>
        </div>
        <input type="hidden" name="from_motouke" value="${motoukeSource.id}">
        <input type="hidden" name="motouke_kumiai_att_id" value="${motoukeKumiaiAtt.id}">
        ` : ''}
        <input type="hidden" name="inbox_id" value="${inboxId || ''}">
        <div class="space-y-5">
          <!-- 標題（マンション番号入力→名称表示） -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">標題（マンション） <span class="text-red-500">*</span></label>
            <div class="flex gap-2 items-start">
              <!-- 番号入力 -->
              <div class="w-28">
                <input type="number" id="mansionNumberInput" placeholder="番号" min="1"
                  class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none text-center"
                  oninput="searchMansion(this.value)">
                <p class="text-xs text-gray-400 mt-1 text-center">番号を入力</p>
              </div>
              <!-- 検索結果表示 -->
              <div class="flex-1">
                <div id="mansionResult" class="px-3 py-2.5 border border-dashed border-gray-300 rounded-lg text-sm text-gray-400 bg-gray-50 min-h-[42px] flex items-center">
                  番号を入力するとマンション名が表示されます
                </div>
                <div id="mansionNotFound" class="hidden px-3 py-2 text-sm text-red-500 mt-1">⚠ 該当するマンションが見つかりません</div>
              </div>
            </div>
            <!-- この物件に、自分宛ての未申請の受付があれば案内する（二重申請を防ぐ） -->
            <div id="openInboxNotice" class="hidden mt-3 border-2 border-orange-300 bg-orange-50 rounded-lg px-3 py-2.5 text-sm"></div>
            <!-- hidden inputs -->
            <input type="hidden" name="mansion_id" id="mansionIdInput" required>
            <input type="hidden" name="title" id="titleInput">
            ${budgetEnabled ? `
            <!-- 予算書（見るだけ。申請データには含めない） -->
            <div id="budgetBox" class="hidden mt-3 border border-gray-200 rounded-lg bg-gray-50 px-3 py-2.5 text-sm"></div>` : ''}
          </div>

          <!--
            【非表示】申請者・回覧開始日
              - 申請者: セッションから user.uid で取得するため、画面上の表示欄は不要
              - 回覧開始日: 常に本日を送るため hidden で固定
                (別日設定が必要になった場合は、この2欄をUI表示に戻せば対応可能)
          -->
          <input type="hidden" name="circulation_start_date" value="${today}">

          <!-- 添付ファイル（請求書）① ※必須（②以降は「＋請求書を追加」から動的に追加） -->
          <!-- 元請選択時はこのブロックを元請ブロック内（見積書の上）へ移動する。戻す位置の目印 -->
          <div id="invoiceSectionHome" class="hidden"></div>
          <div id="invoiceSection" class="border border-gray-200 bg-white rounded-lg p-4">
            <div class="flex items-center justify-between mb-3">
              <div class="flex items-center gap-2">
                <h3 class="text-sm font-semibold text-gray-700">添付ファイル（請求書）</h3>
                <span class="text-xs font-semibold text-red-500">必須</span>
              </div>
              <span id="invoiceExtraHint" class="hidden text-xs text-gray-400"></span>
            </div>
            <!-- ①（必須）＋ ②〜（追加分）を1つのコンテナ内に統一表示 -->
            <div id="invoiceExtraList" class="space-y-3">
              <!-- 請求書① 必須 -->
              <div data-invoice-slot="1">
                <label id="invoice1Label" class="block text-xs text-gray-500 mb-1">添付資料（請求書）① <span class="text-red-500">*</span></label>
                ${(() => {
                  const resubmitInv1 = resubmitAttachments.find(a => a.file_type === 'invoice1')
                  if (resubmitInv1 && String(resubmitInv1.file_key || '').startsWith('inbox/')) {
                    // 受付（業務管理課が登録）由来の請求書：①だけ選び直せる（②以降の追加は不可のまま）
                    return `
                <input type="hidden" id="invoiceLocked" value="1">
                <div class="mb-2 flex items-center gap-2 px-3 py-2 bg-[#EEF4FA] border border-[#AECBE5] rounded-lg">
                  <span class="text-[#396999] text-xs">📎 引き継ぎ：${resubmitInv1.file_name}</span>
                  ${previewBtn(`/applications/files/${resubmitInv1.id}`, resubmitInv1.file_name)}
                  <span class="text-xs text-gray-400 ml-auto">（差し替えるときは下で新しいファイルを選ぶ）</span>
                </div>
                <div class="flex items-center gap-2">
                  <input type="file" name="invoice1" accept=".pdf,.jpg,.jpeg,.png" id="invoice1Input"
                    onchange="handleFilePreview(this, 'invoice1Preview')"
                    class="flex-1 text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-sm file:bg-[#EEF4FA] file:text-[#396999] hover:file:bg-[#D5E5F2]">
                  <button type="button" id="invoice1Preview" onclick="openFilePreview('invoice1Input')"
                    class="hidden items-center gap-1 px-3 py-1.5 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580]">
                    👁 確認
                  </button>
                </div>
                    `
                  }
                  if (resubmitInv1) {
                    return `
                <div class="mb-2 flex items-center gap-2 px-3 py-2 bg-orange-50 border border-orange-200 rounded-lg">
                  <span class="text-orange-700 text-xs">📎 元申請から引き継ぎ：${resubmitInv1.file_name}</span>
                  ${previewBtn(`/applications/files/${resubmitInv1.id}`, resubmitInv1.file_name)}
                  <span class="text-xs text-gray-400 ml-auto">（別ファイルを選択すると上書きされます）</span>
                </div>
                <div class="flex items-center gap-2">
                  <input type="file" name="invoice1" accept=".pdf,.jpg,.jpeg,.png" id="invoice1Input"
                    onchange="handleFilePreview(this, 'invoice1Preview')"
                    class="flex-1 text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-sm file:bg-[#EEF4FA] file:text-[#396999] hover:file:bg-[#D5E5F2]">
                  <button type="button" id="invoice1Preview" onclick="openFilePreview('invoice1Input')"
                    class="hidden items-center gap-1 px-3 py-1.5 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580]">
                    👁 確認
                  </button>
                </div>
                    `
                  }
                  if (inboxData?.attachment_key) {
                    // 受付（業務管理課が登録）の請求書は差し替え不可・追加不可（閲覧のみ）
                    return `
                <input type="hidden" id="invoiceLocked" value="1">
                <div class="mb-2 flex items-center gap-2 px-3 py-2 bg-[#EEF4FA] border border-[#AECBE5] rounded-lg">
                  <span class="text-[#396999] text-xs">📎 引き継ぎ：${inboxData.attachment_name || 'invoice.pdf'}</span>
                  ${previewBtn(`/inbox/${inboxData.id}/download`, inboxData.attachment_name || 'invoice.pdf')}
                  <input type="hidden" name="inbox_attachment_key" value="${inboxData.attachment_key}">
                  <input type="hidden" name="inbox_attachment_name" value="${inboxData.attachment_name || ''}">
                </div>
                    `
                  }
                  return `
                <div class="flex items-center gap-2">
                  <input type="file" name="invoice1" required accept=".pdf,.jpg,.jpeg,.png" id="invoice1Input"
                    onchange="handleFilePreview(this, 'invoice1Preview')"
                    class="flex-1 text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-sm file:bg-[#EEF4FA] file:text-[#396999] hover:file:bg-[#D5E5F2]">
                  <button type="button" id="invoice1Preview" onclick="openFilePreview('invoice1Input')"
                    class="hidden items-center gap-1 px-3 py-1.5 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580]">
                    👁 確認
                  </button>
                </div>
                  `
                })()}
              </div>
              ${(() => {
                // 再申請の場合: 元申請の invoice2〜invoice6 を初期スロットとして展開（①と同じスタイル）
                const marks = ['②', '③', '④', '⑤', '⑥']
                const slots: string[] = []
                for (let i = 2; i <= 6; i++) {
                  const att = resubmitAttachments.find(a => a.file_type === `invoice${i}`)
                  const mark = marks[i - 2]
                  if (att) {
                    slots.push(`
              <div data-invoice-slot="${i}">
                <div class="flex items-center justify-between mb-1">
                  <label class="block text-xs text-gray-500">添付資料（請求書）${mark}</label>
                  <button type="button" onclick="removeInvoiceSlot(this)"
                    class="inline-flex items-center px-2 py-0.5 border border-red-300 text-red-500 text-xs rounded hover:bg-red-50" title="この欄を削除">× 削除</button>
                </div>
                <div class="mb-2 flex items-center gap-2 px-3 py-2 bg-orange-50 border border-orange-200 rounded-lg">
                  <span class="text-orange-700 text-xs">📎 元申請から引き継ぎ：${att.file_name}</span>
                  ${previewBtn(`/applications/files/${att.id}`, att.file_name)}
                  <span class="text-xs text-gray-400 ml-auto">（別ファイル選択で上書き）</span>
                </div>
                <div class="flex items-center gap-2">
                  <input type="file" name="invoice${i}" accept=".pdf,.jpg,.jpeg,.png" id="invoice${i}Input"
                    onchange="handleFilePreview(this, 'invoice${i}Preview')"
                    class="flex-1 text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-sm file:bg-[#EEF4FA] file:text-[#396999] hover:file:bg-[#D5E5F2]">
                  <button type="button" id="invoice${i}Preview" onclick="openFilePreview('invoice${i}Input')"
                    class="hidden items-center gap-1 px-3 py-1.5 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580]">
                    👁 確認
                  </button>
                </div>
              </div>
                    `)
                  }
                }
                return slots.join('')
              })()}
            </div>
            <!-- 追加ボタン（管理組合=最大4枚(①〜④) / 委託内=最大6枚(①〜⑥) / 元請=最大3枚(①〜③)） -->
            <button type="button" id="addInvoiceBtn" onclick="addInvoiceSlot()"
              class="hidden mt-3 inline-flex items-center gap-1 px-3 py-1.5 border border-dashed border-[#396999] text-[#396999] text-xs font-semibold rounded-md hover:bg-[#EEF4FA]">
              ＋ 請求書を追加
            </button>
          </div>

          ${(() => {
            // 添付の中身をその場で表示（受付から→受付のPDF、元請B→管理組合宛請求書、再申請→元申請の添付）
            const pre: PreFile[] = []
            if (inboxData) {
              for (const f of inboxFiles(inboxData)) pre.push({ slot: f.n === 1 ? 'invoice1' : f.n === 2 ? 'other1' : 'other2', label: f.n === 1 ? '請求書' : f.n === 2 ? 'その他資料①' : 'その他資料②', url: `/inbox/${inboxData.id}/download?n=${f.n}`, name: f.name })
            } else if (motoukeKumiaiAtt) {
              pre.push({ slot: 'invoice1', label: '請求書①（管理組合宛）', url: `/applications/files/${motoukeKumiaiAtt.id}`, name: motoukeKumiaiAtt.file_name })
            } else {
              for (const a of (resubmitAttachments as any[]).filter((a: any) => a.file_type !== 'kumiai_invoice')) pre.push({ slot: a.file_type, label: ATT_LABELS[a.file_type] || a.file_type, url: `/applications/files/${a.id}`, name: a.file_name })
            }
            return newAppFileViewer(pre)
          })()}

          ${(() => {
            // 請求金額（税込）：受付から→受付で読んだ金額、再申請→元申請の金額、それ以外は請求書①を選ぶとAIが読み取る
            const initAmt = inboxData ? inboxData.invoice_amount : resubmitSource ? resubmitSource.invoice_amount : null
            const initSt = inboxData ? inboxData.amount_status : resubmitSource ? resubmitSource.amount_status : null
            const initVen = inboxData ? inboxData.vendor_name : resubmitSource ? resubmitSource.vendor_name : null
            const initVst = inboxData ? inboxData.vendor_status : resubmitSource ? resubmitSource.vendor_status : null
            const fmt = (v: any) => v != null && v !== '' ? Number(v).toLocaleString() : ''
            const hint = initAmt != null
              ? (initSt === 'manual' ? '入力済みの金額です。違っていたら直してください。' : '請求書からAIが読み取った金額です。違っていたら直してください。')
              : (inboxData && inboxData.amount_status === 'reading') ? '請求書から読み取り中です。空のまま申請しても、あとで自動で入ります。'
              : ocrConfigured(c.env) ? '請求書①を選ぶと、AIが自動で読み取ります。空のまま申請しても、あとで自動で入ります。'
              : 'わかれば入力してください（空でも申請できます）。'
            return `
          <div id="invoiceAmountBox">
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">請求金額 <span class="text-xs font-bold text-gray-500 ml-1">（税込）</span></label>
            <div class="flex items-center gap-2">
              <div class="relative w-56">
                <input type="text" name="invoice_amount" id="invoiceAmountInput" inputmode="numeric" value="${fmt(initAmt)}"
                  class="w-full px-3 py-2.5 pr-8 text-right border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none" placeholder="例）33,000">
                <span class="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">円</span>
              </div>
              <span id="invoiceAmountStatus" class="text-xs text-gray-500"></span>
            </div>
            <input type="hidden" name="invoice_amount_ai" id="invoiceAmountAi" value="${initAmt != null && initSt !== 'manual' ? Number(initAmt) : ''}">
            <p id="invoiceAmountHint" class="text-xs text-gray-400 mt-1">${hint}</p>
          </div>
          <div id="vendorNameBox">
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">請求業者</label>
            <input type="text" name="vendor_name" id="vendorNameInput" maxlength="100" value="${escAttr(initVen || '')}"
              class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none" placeholder="例）〇〇設備株式会社">
            <input type="hidden" name="vendor_name_ai" id="vendorNameAi" value="${initVen && initVst !== 'manual' ? escAttr(initVen) : ''}">
            <p class="text-xs text-gray-400 mt-1">${initVen ? (initVst === 'manual' ? '入力済みの業者名です。' : '請求書からAIが読み取った業者名です。違っていたら直してください。') : '請求金額と一緒に、請求書からAIが自動で読み取ります（空でも申請できます）。'}</p>
          </div>
          <script>
            (function () {
              var input = document.getElementById('invoiceAmountInput')
              var ai = document.getElementById('invoiceAmountAi')
              var st = document.getElementById('invoiceAmountStatus')
              var OCR_ON = ${ocrConfigured(c.env) ? 'true' : 'false'}
              var touched = false
              var vInput = document.getElementById('vendorNameInput'), vAi = document.getElementById('vendorNameAi'), vTouched = false
              vInput.addEventListener('input', function () { vTouched = true; if (typeof applyOwnVendorFee === 'function') applyOwnVendorFee() })
              setTimeout(function () { if (typeof applyOwnVendorFee === 'function') applyOwnVendorFee() }, 450)
              function digits(v) { return String(v || '').replace(/[０-９]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0) }).replace(/[^0-9]/g, '') }
              function fmt(v) { var d = digits(v); return d ? Number(d).toLocaleString() : '' }
              input.addEventListener('input', function () { touched = true; var pos = input.value.length; input.value = fmt(input.value) })
              // 請求書①を選んだら読み取る（手で入れた金額は上書きしない）
              document.addEventListener('change', function (e) {
                var t = e.target
                if (!OCR_ON || !t || t.id !== 'invoice1Input' || !t.files || !t.files[0]) return
                if (touched && digits(input.value) && vTouched && vInput.value.trim()) return
                var f = t.files[0]
                if (!/\.(pdf|jpe?g|png|webp)$/i.test(f.name || '')) return
                st.textContent = '🤖 AIが読み取っています…'
                st.className = 'text-xs text-[#396999] font-semibold'
                var fd = new FormData(); fd.append('file', f)
                fetch('/applications/ocr-amount', { method: 'POST', body: fd, credentials: 'same-origin' })
                  .then(function (r) { return r.json().catch(function () { return { error: '読み取りAPIの返事を読めませんでした（' + r.status + '）' } }) })
                  .then(function (j) {
                    if (j && j.vendor && !(vTouched && vInput.value.trim())) { vInput.value = j.vendor; vAi.value = j.vendor; if (typeof applyOwnVendorFee === 'function') applyOwnVendorFee() }
                    if (touched && digits(input.value)) { st.textContent = ''; return }
                    if (j && j.amount > 0) {
                      input.value = Number(j.amount).toLocaleString(); ai.value = String(j.amount)
                      st.textContent = '✓ 請求書から読み取りました。違っていたら直してください'
                      st.className = 'text-xs text-emerald-700'
                    } else {
                      st.textContent = '⚠ ' + ((j && j.error) ? j.error : '金額を読み取れませんでした') + '。手で入力してください（空でも申請できます）'
                      st.className = 'text-xs text-amber-700'
                    }
                  })
                  .catch(function (err) { st.textContent = '⚠ 読み取りに失敗しました（' + (err && err.message ? err.message : '通信エラー') + '）。手で入力してください（空でも申請できます）'; st.className = 'text-xs text-amber-700' })
              })
            })()
          </script>`
          })()}

          <!-- 支払先（プルダウン 3択：管理組合 / 会社(TD)委託内 / 会社(TD)元請） -->
          <!--
            内部仕様:
              プルダウンの値は「payment_target|td_type」の合成値:
                'kumiai|'      → payment_target='kumiai', td_type=null
                'td|ittaku'    → payment_target='td',     td_type='ittaku'
                'td|motouke'   → payment_target='td',     td_type='motouke'
              サーバー送信時はhidden inputで元通り payment_target と td_type を分離送信。
              (DB互換性・既存クエリ互換のため保存構造は変えない)
          -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">支払先 <span class="text-red-500">*</span></label>
            <select id="paymentTargetSelect" required onchange="onPaymentSelectChange()"
              class="w-full px-3 py-2.5 border border-gray-300 bg-white rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
              <option value="">選択してください</option>
              <option value="kumiai|">管理組合</option>
              <option value="td|ittaku">会社（TD）委託内</option>
              <option value="td|motouke">会社（TD）元請</option>
            </select>
            <!-- サーバー送信用hidden: プルダウン値から自動セット -->
            <input type="hidden" name="payment_target" id="paymentTargetHidden">
            <input type="hidden" name="td_type" id="tdTypeHidden">
          </div>

          <!-- 管理組合の場合：勘定科目（手入力・10文字上限） -->
          <div id="kumiaiFields" class="hidden bg-green-50 border border-green-200 rounded-lg p-4">
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">勘定科目 <span class="text-red-500">*</span></label>
            <input type="text" name="account_item" maxlength="10"
              placeholder="例: 予備費、小修繕費、修繕費、保険修繕費 など"
              class="w-full px-3 py-2.5 border border-gray-300 bg-white rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none">
            <p class="text-xs text-gray-500 mt-1">10文字以内で入力してください</p>
          </div>

          <!-- TD（会社）の場合: 元請時のみ金額入力を表示 (区分ラジオは削除、プルダウンから決定) -->
          <div id="tdFields" class="hidden bg-[#EEF4FA] border border-[#AECBE5] rounded-lg p-4 space-y-4">
            <!-- 元請の場合：見積書添付 -->
            <div id="motoukeFields" class="hidden space-y-3">
              <!-- 元請専用ブロックの見出し -->
              <div class="flex items-center gap-2">
                <span class="inline-flex items-center justify-center w-6 h-6 bg-[#2E5580] text-white rounded-full text-xs font-bold">元</span>
                <p class="text-sm font-bold text-[#2E5580]">元請</p>
              </div>
              <!-- 元請時: 添付ファイル（請求書）をここへ移動して表示 -->
              <div id="motoukeInvoiceSlot"></div>
              <!-- 添付ファイル（見積書）※元請時のみ・必須 -->
              <div class="border border-gray-200 bg-white rounded-lg p-4">
                <div class="flex items-center gap-2 mb-2">
                  <svg class="w-4 h-4 text-[#396999]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"/>
                  </svg>
                  <h4 class="text-sm font-semibold text-gray-700">添付ファイル（見積書）</h4>
                  <span class="text-xs font-semibold text-red-500">必須</span>
                </div>
                ${(() => {
                  const estAtt = resubmitAttachments.find(a => a.file_type === 'estimate')
                  return estAtt ? `
                <div class="mb-2 flex items-center gap-2 px-3 py-2 bg-orange-50 border border-orange-200 rounded-lg">
                  <span class="text-orange-700 text-xs">📎 元申請から引き継ぎ：${estAtt.file_name}</span>
                  ${previewBtn(`/applications/files/${estAtt.id}`, estAtt.file_name)}
                  <span class="text-xs text-gray-400 ml-auto">（別ファイル選択で上書き）</span>
                </div>` : ''
                })()}
                <input type="hidden" id="estimateInherited" value="${resubmitAttachments.find(a => a.file_type === 'estimate') ? '1' : ''}">
                <p id="estimateValidationMsg" class="hidden text-xs font-semibold text-red-600 mb-2">⚠ 見積書を添付してください</p>
                <p class="text-xs text-gray-500 mb-2">PDFファイルのみ添付できます</p>
                <p id="estimatePdfOnlyMsg" class="hidden text-xs font-semibold text-red-600 mb-2">⚠ 見積書はPDFファイルのみ添付できます。PDFを選び直してください</p>
                <script>
                  // 見積書はPDFのみ（拡張子 .pdf / .PDF）。PDF以外を選んだら外して知らせる
                  function checkEstimatePdf(input) {
                    var msg = document.getElementById('estimatePdfOnlyMsg')
                    var f = input.files && input.files[0]
                    if (f && String(f.name || '').toLowerCase().slice(-4) !== '.pdf') {
                      input.value = ''
                      if (msg) msg.classList.remove('hidden')
                      var btn = document.getElementById('estimatePreview')
                      if (btn) { btn.classList.add('hidden'); btn.classList.remove('inline-flex') }
                      alert('見積書はPDFファイルのみ添付できます。PDFを選び直してください。')
                      input.dispatchEvent(new Event('change', { bubbles: true }))
                      return false
                    }
                    if (msg) msg.classList.add('hidden')
                    return true
                  }
                </script>
                <div class="flex items-center gap-2">
                  <input type="file" name="estimate" id="estimateInput"
                    accept=".pdf,application/pdf"
                    onchange="if (!checkEstimatePdf(this)) return; handleFilePreview(this, 'estimatePreview')"
                    class="flex-1 text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-sm file:bg-[#EEF4FA] file:text-[#396999] hover:file:bg-[#D5E5F2]">
                  <button type="button" id="estimatePreview" onclick="openFilePreview('estimateInput')"
                    class="hidden items-center gap-1 px-3 py-1.5 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580]">
                    👁 確認
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- 金額 -->
          <!-- 手数料欄: 支払先=管理組合 のときのみ表示（未選択・会社(TD)では非表示） -->
          <div id="amountFields" class="hidden">
            <p class="text-xs text-gray-500 mb-2">手数料の種別を選択してください <span class="text-red-500">*</span></p>

            <!-- 四択ラジオ（円 / ％ / なし / 規定の通り）-->
            <div class="flex flex-wrap gap-4 mb-3">
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="radio" name="fee_type" value="amount" onchange="updateFeeTypeUI()"
                  class="w-4 h-4 text-[#396999]">
                <span class="text-sm">手数料（円）</span>
              </label>
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="radio" name="fee_type" value="rate" onchange="updateFeeTypeUI()"
                  class="w-4 h-4 text-[#396999]">
                <span class="text-sm">手数料（％）</span>
              </label>
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="radio" name="fee_type" value="none" onchange="updateFeeTypeUI()"
                  class="w-4 h-4 text-[#396999]">
                <span class="text-sm">なし</span>
              </label>
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="radio" name="fee_type" value="regulation" onchange="updateFeeTypeUI()"
                  class="w-4 h-4 text-[#396999]">
                <span class="text-sm">規定の通り<span class="text-xs text-gray-500">（定期点検のみ使用すること）</span></span>
              </label>
            </div>

            <!-- 入力欄（選ばれた種別のみ有効化） -->
            <div class="grid grid-cols-2 gap-4">
              <div id="feeAmountBox" class="opacity-40">
                <label class="block text-sm font-semibold text-gray-700 mb-1.5">
                  手数料（円）
                  <span class="text-xs font-bold text-red-600 ml-1">※税抜</span>
                </label>
                <div class="relative">
                  <input type="text" id="budgetAmountInput" inputmode="numeric" disabled
                    class="w-full px-3 py-2.5 pr-8 text-right border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none bg-gray-50"
                    placeholder="税抜金額" oninput="formatComma(this, 'budget_amount'); validateFeeFields()">
                  <input type="hidden" name="budget_amount" id="budgetAmountHidden">
                  <span class="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">円</span>
                </div>
                <!-- 税抜入力の注意書き（管理組合・手数料（円）用） -->
                <p class="text-xs font-bold text-red-600 mt-1.5">⚠ 手数料は<span class="underline">税抜</span>で入力してください</p>
              </div>
              <div id="feeRateBox" class="opacity-40">
                <label class="block text-sm font-semibold text-gray-700 mb-1.5">手数料（％）</label>
                <div class="relative">
                  <input type="number" id="commissionRateInput" name="commission_rate" min="0" max="100" step="any" disabled
                    class="w-full px-3 py-2.5 pr-8 text-right [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none bg-gray-50"
                    placeholder="0" oninput="validateFeeFields()">
                  <span class="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">%</span>
                </div>
              </div>
            </div>
            <p id="feeValidationMsg" class="hidden text-xs text-red-500 mt-1.5">⚠ 手数料の種別を選択し、必要な金額/率を入力してください</p>
            <p id="feeNoneMsg" class="hidden text-xs text-gray-600 mt-1.5 bg-gray-50 border border-gray-200 rounded px-2 py-1.5">ℹ️ 手数料なし（0円）として申請されます</p>
            <p id="feeRegulationMsg" class="hidden text-xs text-gray-600 mt-1.5 bg-gray-50 border border-gray-200 rounded px-2 py-1.5">ℹ️ 手数料は「規定の通り」として申請されます（定期点検のみ使用してください）</p>
          </div>
          <p id="ownVendorFeeNote" class="hidden text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">ℹ️ 請求業者が当社（東京ディフェンス）のため、振込手数料の欄はありません（手数料「なし」で申請します）</p>

          <!-- 回覧・承認先 -->
          <div class="border border-purple-200 bg-purple-50 rounded-lg p-4 space-y-4">
            <div class="flex items-center gap-2 mb-1">
              <svg class="w-4 h-4 text-purple-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0"/>
              </svg>
              <span class="text-sm font-semibold text-purple-700">回覧・承認先</span>
            </div>

            <!-- Step1: 上長 -->
            ${(inboxData && user.role === 'front_supervisor') ? `
            <div>
              <label class="block text-sm font-medium text-gray-400 mb-1.5">
                <span class="inline-flex items-center justify-center w-5 h-5 bg-gray-100 text-gray-400 rounded-full text-xs font-bold mr-1">1</span>
                回覧・承認先（上長）
              </label>
              <div class="px-3 py-2.5 border border-dashed border-gray-300 bg-gray-50 rounded-lg text-sm text-gray-500">
                ⏭ 請求書受付からの申請（担当者/上司）のため、上長は飛ばして ② 業務管理課 から回覧します
              </div>
            </div>
            ` : `
            <div>
              <label class="block text-sm font-medium text-gray-700 mb-1.5">
                <span class="inline-flex items-center justify-center w-5 h-5 bg-[#D5E5F2] text-[#2E5580] rounded-full text-xs font-bold mr-1">1</span>
                回覧・承認先（上長）
                
              </label>
              <select name="reviewer_step1" required
                onchange="updateReviewerPreview()"
                class="w-full px-3 py-2.5 border ${isTestMode ? 'border-yellow-300 bg-yellow-50' : 'border-gray-300 bg-white'} rounded-lg text-sm focus:ring-2 focus:ring-purple-500 outline-none">
                <option value="">選択してください</option>
                ${(supervisorCandidates.results as any[]).map((u: any) => {
                  const roleTag = ''  // 役職の英語表記 [role] は非表示
                  return `<option value="${u.id}"${testOptStyle(u)}>${testOptLabel(u)}${roleTag}</option>`
                }).join('')}
              </select>
              <!-- マンション選択時、上長がマスタ未設定/候補外だと表示される警告 -->
              <p id="step1MansionWarn" class="hidden mt-1.5 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5"></p>
            </div>
            `}

            <!-- Step2: 業務管理課 -->
            <div>
              <label class="block text-sm font-medium text-gray-700 mb-1.5">
                <span class="inline-flex items-center justify-center w-5 h-5 bg-orange-100 text-orange-700 rounded-full text-xs font-bold mr-1">2</span>
                回覧・承認先（業務管理課）
                
              </label>
              <select name="reviewer_step2" required
                onchange="updateReviewerPreview()"
                class="w-full px-3 py-2.5 border ${isTestMode ? 'border-yellow-300 bg-yellow-50' : 'border-gray-300 bg-white'} rounded-lg text-sm focus:ring-2 focus:ring-purple-500 outline-none">
                <option value="">選択してください</option>
                ${(opStaffCandidates.results as any[]).map((u: any) => {
                  const roleTag = ''  // 役職の英語表記 [role] は非表示
                  return `<option value="${u.id}"${testOptStyle(u)}${defaultStep2User && u.id === defaultStep2User.id ? ' selected' : ''}>${testOptLabel(u)}${roleTag}</option>`
                }).join('')}
              </select>
            </div>

            <!-- Step3: 最終承認 -->
            <div class="space-y-3">
              <label class="block text-sm font-medium text-gray-700">
                <span class="inline-flex items-center justify-center w-5 h-5 bg-green-100 text-green-700 rounded-full text-xs font-bold mr-1">3</span>
                回覧・承認先（最終）
                
              </label>
              <!-- 役割選択（hidden化）
                   支払先プルダウンから支払先を選ぶと、syncStep3FromPaymentTarget() が
                   自動でこのラジオをチェックし、updateStep3Users() でプルダウン再構築する仕組み。
                   ユーザーがこのラジオを直接触ることは無いため hidden にしている。
                   （役割の内部状態管理と、updateStep3Users() の切り替えロジックはそのまま使うため
                    DOMは残す）-->
              <div class="hidden">
                <label>
                  <input type="radio" name="reviewer_step3_role" value="accounting" required
                    onchange="updateStep3Users(); applyMansionDefaultsFromInput(); updateReviewerPreview()">
                  マンション会計課
                </label>
                <label>
                  <input type="radio" name="reviewer_step3_role" value="honsha"
                    onchange="updateStep3Users(); applyMansionDefaultsFromInput(); updateReviewerPreview()">
                  本社経理
                </label>
              </div>
              <!-- 担当者プルダウン -->
              <select name="reviewer_step3" id="step3UserSelect" required
                onchange="updateReviewerPreview()"
                class="w-full px-3 py-2.5 border ${isTestMode ? 'border-yellow-300 bg-yellow-50' : 'border-gray-300 bg-white'} rounded-lg text-sm focus:ring-2 focus:ring-purple-500 outline-none">
                <option value="">先に支払先を選択してください</option>
              </select>
              <!-- マンション選択時、会計担当がマスタ未設定/候補外だと表示される警告（マンション会計課選択時のみ） -->
              <p id="step3MansionWarn" class="hidden mt-1.5 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5"></p>
            </div>
          </div>

          <!--
            【削除】送信先（承認順）プレビューブロック
              - 上部の Step1〜Step3 プルダウンで既に担当者名が見えているため冗長
              - 支払先→Step3自動連動で確認欲求も減った
              - 削除して縦スクロールを短縮
              - updateReviewerPreview() 関数は他所からの呼び出しが多いため
                中身を no-op 化した形で残置（下部 script 参照）
          -->

          <!-- 備考 -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1.5">備考</label>
            <textarea name="remarks" rows="3"
              class="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none resize-none"
              placeholder="備考があれば入力してください">${resubmitSource ? (resubmitSource.remarks || '') : ''}</textarea>
          </div>

          <!-- 添付資料（その他） -->
          <div class="border border-gray-200 rounded-lg p-4 space-y-3">
            <h3 class="text-sm font-semibold text-gray-700">添付資料</h3>
            ${(() => {
              const other1Att = resubmitAttachments.find(a => a.file_type === 'other1')
              const other2Att = resubmitAttachments.find(a => a.file_type === 'other2')
              const inboxOther = (n: number) => {
                const nm = n === 2 ? inboxData?.attachment2_name : inboxData?.attachment3_name
                const has = n === 2 ? inboxData?.attachment2_key : inboxData?.attachment3_key
                if (!has) return ''
                return `
              <div class="mb-2 flex items-center gap-2 px-3 py-2 bg-[#EEF4FA] border border-[#AECBE5] rounded-lg">
                <span class="text-[#396999] text-xs">📎 業務管理課から引き継ぎ：${escAttr(nm || 'document.pdf')}</span>
                ${previewBtn(`/inbox/${inboxData.id}/download?n=${n}`, nm || 'document.pdf')}
                <span class="text-xs text-gray-400 ml-auto">（別ファイル選択で上書き）</span>
              </div>`
              }
              return `
            <div>
              <label class="block text-xs text-gray-500 mb-1">添付資料①</label>
              ${inboxOther(2)}
              ${other1Att ? `
              <div class="mb-2 flex items-center gap-2 px-3 py-2 bg-orange-50 border border-orange-200 rounded-lg">
                <span class="text-orange-700 text-xs">📎 元申請から引き継ぎ：${other1Att.file_name}</span>
                ${previewBtn(`/applications/files/${other1Att.id}`, other1Att.file_name)}
                <span class="text-xs text-gray-400 ml-auto">（別ファイル選択で上書き）</span>
              </div>` : ''}
              <div class="flex items-center gap-2">
                <input type="file" name="other1" accept=".pdf,.jpg,.jpeg,.png" id="other1Input"
                  onchange="handleFilePreview(this, 'other1Preview')"
                  class="flex-1 text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-sm file:bg-[#EEF4FA] file:text-[#396999] hover:file:bg-[#D5E5F2]">
                <button type="button" id="other1Preview" onclick="openFilePreview('other1Input')"
                  class="hidden items-center gap-1 px-3 py-1.5 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580]">
                  👁 確認
                </button>
              </div>
            </div>
            <div>
              <label class="block text-xs text-gray-500 mb-1">添付資料②</label>
              ${inboxOther(3)}
              ${other2Att ? `
              <div class="mb-2 flex items-center gap-2 px-3 py-2 bg-orange-50 border border-orange-200 rounded-lg">
                <span class="text-orange-700 text-xs">📎 元申請から引き継ぎ：${other2Att.file_name}</span>
                ${previewBtn(`/applications/files/${other2Att.id}`, other2Att.file_name)}
                <span class="text-xs text-gray-400 ml-auto">（別ファイル選択で上書き）</span>
              </div>` : ''}
              <div class="flex items-center gap-2">
                <input type="file" name="other2" accept=".pdf,.jpg,.jpeg,.png" id="other2Input"
                  onchange="handleFilePreview(this, 'other2Preview')"
                  class="flex-1 text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-sm file:bg-[#EEF4FA] file:text-[#396999] hover:file:bg-[#D5E5F2]">
                <button type="button" id="other2Preview" onclick="openFilePreview('other2Input')"
                  class="hidden items-center gap-1 px-3 py-1.5 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580]">
                  👁 確認
                </button>
              </div>
            </div>
              `
            })()}
          </div>
        </div>

        <div class="flex gap-3 mt-8">
          <a href="${resubmitSource ? `/applications/${resubmitSource.id}` : '/'}" class="flex-1 text-center px-4 py-3 border border-gray-300 text-gray-600 rounded-lg hover:bg-gray-50 transition text-sm font-semibold">
            キャンセル
          </a>
          <button type="submit" class="flex-2 flex-grow-[2] ${resubmitSource ? 'bg-orange-500 hover:bg-orange-600' : 'bg-[#396999] hover:bg-[#2E5580]'} text-white font-semibold py-3 px-8 rounded-lg transition text-sm"
>
            ${resubmitSource ? '↩ 再申請する' : '申請する'}
          </button>
        </div>
      </form>
    </div>

    <!-- PDFプレビューモーダル（送信前） -->
    <div id="filePreviewModal" class="fixed inset-0 z-50 hidden items-center justify-center bg-black/60">
      <div class="relative bg-white rounded-xl shadow-2xl w-full max-w-3xl mx-4" style="height:85vh;">
        <div class="flex items-center justify-between px-4 py-3 border-b border-gray-200">
          <span id="filePreviewTitle" class="text-sm font-semibold text-gray-700">ファイルプレビュー</span>
          <button onclick="closeFilePreviewModal()" class="text-gray-400 hover:text-gray-600 text-2xl leading-none">&times;</button>
        </div>
        <div class="w-full" style="height:calc(100% - 52px);">
          <iframe id="filePreviewFrame" src="" class="w-full h-full rounded-b-xl border-0"></iframe>
        </div>
      </div>
    </div>

    <script>
      // ---- PDFプレビュー（送信前）----
      const _previewObjectUrls = {}

      function handleFilePreview(input, btnId) {
        const btn = document.getElementById(btnId)
        if (!btn) return
        if (input.files && input.files[0]) {
          // 既存のObjectURLを解放
          if (_previewObjectUrls[btnId]) {
            URL.revokeObjectURL(_previewObjectUrls[btnId])
          }
          _previewObjectUrls[btnId] = URL.createObjectURL(input.files[0])
          btn.classList.remove('hidden')
          btn.classList.add('inline-flex')
        } else {
          btn.classList.add('hidden')
          btn.classList.remove('inline-flex')
        }
      }

      function openFilePreview(inputId) {
        const input = document.getElementById(inputId)
        if (!input || !input.files || !input.files[0]) return
        const file = input.files[0]
        // ボタンIDを入力IDから逆引き
        const btnId = inputId.replace('Input', 'Preview')
        const url = _previewObjectUrls[btnId] || URL.createObjectURL(file)
        _previewObjectUrls[btnId] = url
        document.getElementById('filePreviewTitle').textContent = file.name
        document.getElementById('filePreviewFrame').src = url
        const modal = document.getElementById('filePreviewModal')
        modal.classList.remove('hidden')
        modal.classList.add('flex')
      }

      function closeFilePreviewModal() {
        const modal = document.getElementById('filePreviewModal')
        modal.classList.add('hidden')
        modal.classList.remove('flex')
        document.getElementById('filePreviewFrame').src = ''
      }

      // 背景クリックで閉じる
      document.getElementById('filePreviewModal').addEventListener('click', function(e) {
        if (e.target === this) closeFilePreviewModal()
      })

      // カンマ区切りフォーマット関数
      function formatComma(el, hiddenId) {
        // 全角数字は半角に直す。小数点以下は切り捨て（円は整数）
        const half = el.value.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/[．.].*$/, '')
        const raw = half.replace(/[^0-9]/g, '')
        el.value = raw === '' ? '' : Number(raw).toLocaleString()
        // 送信用の隠し欄に数字を入れる（以前は隠し欄のIDが合っておらず、円の手数料が送られていなかった）
        const camel = hiddenId.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase())
        const hidden = document.getElementById(camel + 'Hidden') || document.getElementById(hiddenId + 'Hidden')
        if (hidden) hidden.value = raw
      }

      // ページ読み込み時に手数料フィールドのrequiredを除去（ブラウザネイティブバリデーション無効化）
      document.addEventListener('DOMContentLoaded', function() {
        const budgetEl = document.getElementById('budgetAmountInput')
        const commissionEl = document.getElementById('commissionRateInput')
        if (budgetEl) budgetEl.required = false
        if (commissionEl) commissionEl.required = false
        // 送信先プレビューを初期表示
        updateReviewerPreview()
        // 請求書追加ボタン・ヒントの初期表示（支払先未選択なら追加ボタン非表示）
        if (typeof updateInvoiceExtraUI === 'function') updateInvoiceExtraUI()
      })

      // マンションデータをJSに埋め込み
      //   supervisor_user_id / accounting_user_id はマンション選択時に
      //   Step1(上長) / Step3(会計課) のプルダウンを自動セットするために使用
      const MANSIONS = ${JSON.stringify(
        (mansions.results as any[]).map((m: any) => ({
          id: m.id,
          number: m.mansion_number,
          name: m.name,
          supervisor_user_id: m.supervisor_user_id || null,
          accounting_user_id: m.accounting_user_id || null,
        }))
      )};

      // inboxからの自動セット
      ${inboxData ? `
      window.addEventListener('DOMContentLoaded', function() {
        // マンションを自動セット
        const numInput = document.getElementById('mansionNumberInput')
        if (numInput) {
          numInput.value = '${inboxData.mansion_number}'
          searchMansion('${inboxData.mansion_number}')
        }
        // 支払先の初期値 = 管理組合（変更可）
        setTimeout(function() {
          const paySel = document.getElementById('paymentTargetSelect')
          if (paySel && !paySel.value && typeof selectPaymentTarget === 'function') {
            selectPaymentTarget('kumiai', null)
          }
        }, 100)
      })
      ` : ''}

      // === 差し戻し再申請: 元申請の値でフォームをprefill ===
      ${resubmitSource ? `
      window.addEventListener('DOMContentLoaded', function() {
        // 1) マンション自動セット
        const numInput = document.getElementById('mansionNumberInput')
        if (numInput && ${resubmitSource.mansion_number != null ? resubmitSource.mansion_number : 'null'} !== null) {
          numInput.value = '${resubmitSource.mansion_number || ''}'
          searchMansion('${resubmitSource.mansion_number || ''}')
        }
        setTimeout(function() {
          // 2) 支払先 (プルダウン方式: 'kumiai|' / 'td|ittaku' / 'td|motouke')
          //    payment_target と td_type から合成値を作ってプルダウンをセット
          const payTarget = ${JSON.stringify(resubmitSource.payment_target || '')}
          const tdType    = ${JSON.stringify(resubmitSource.td_type || '')}
          if (payTarget) {
            if (typeof selectPaymentTarget === 'function') {
              selectPaymentTarget(payTarget, tdType)
            }
          }
          // 4) 勘定科目（管理組合の場合）
          const accountItem = ${JSON.stringify(resubmitSource.account_item || '')}
          if (accountItem) {
            setTimeout(function() {
              // 勘定科目は 手入力(input) に変更したのでvalueをそのままセット
              const acctInput = document.querySelector('input[name="account_item"]')
              if (acctInput) acctInput.value = accountItem
            }, 100)
          }
          // 5) 金額系: 元請の場合 kumiai_amount, gyosha_amount
          const kumiaiAmt = ${resubmitSource.kumiai_amount != null ? resubmitSource.kumiai_amount : 'null'}
          const gyoshaAmt = ${resubmitSource.gyosha_amount != null ? resubmitSource.gyosha_amount : 'null'}
          setTimeout(function() {
            if (kumiaiAmt != null) {
              const kD = document.getElementById('kumiaiAmountDisplay')
              const kH = document.getElementById('kumiaiAmountHidden')
              if (kD) kD.value = Number(kumiaiAmt).toLocaleString()
              if (kH) kH.value = String(kumiaiAmt)
            }
            if (gyoshaAmt != null) {
              const gD = document.getElementById('gyoshaAmountDisplay')
              const gH = document.getElementById('gyoshaAmountHidden')
              if (gD) gD.value = Number(gyoshaAmt).toLocaleString()
              if (gH) gH.value = String(gyoshaAmt)
            }
            if (typeof calcProfit === 'function') calcProfit()
          }, 150)
          // 6) 手数料（管理組合の場合の budget_amount / commission_rate）
          //    三択ラジオ (fee_type) を元申請の状態から復元:
          //      - commission_rate が入っていた → 'rate'
          //      - budget_amount が入っていた (>0) → 'amount'
          //      - 両方0/null → 'none'
          const budgetAmt = ${resubmitSource.budget_amount != null ? resubmitSource.budget_amount : 'null'}
          const commissionRate = ${resubmitSource.commission_rate != null ? resubmitSource.commission_rate : 'null'}
          const srcFeeType = ${JSON.stringify(resubmitSource.fee_type || null)}
          setTimeout(function() {
            if (payTarget === 'td') return  // 会社(TD)は手数料欄非表示のため何もしない

            // まず種別ラジオを復元
            let feeType = 'none'
            if (srcFeeType === 'regulation') feeType = 'regulation'
            else if (commissionRate != null) feeType = 'rate'
            else if (budgetAmt != null && Number(budgetAmt) > 0) feeType = 'amount'

            const radio = document.querySelector('input[name="fee_type"][value="' + feeType + '"]')
            if (radio) {
              radio.checked = true
              if (typeof updateFeeTypeUI === 'function') updateFeeTypeUI()
            }

            // 次に入力値を復元（updateFeeTypeUIで欄が有効化された後）
            setTimeout(function() {
              if (feeType === 'amount' && budgetAmt != null) {
                const bInput = document.getElementById('budgetAmountInput')
                const bHidden = document.getElementById('budgetAmountHidden')
                if (bInput) bInput.value = Number(budgetAmt).toLocaleString()
                if (bHidden) bHidden.value = String(budgetAmt)
              }
              if (feeType === 'rate' && commissionRate != null) {
                const cInput = document.getElementById('commissionRateInput')
                if (cInput) cInput.value = String(commissionRate)
              }
              if (typeof validateFeeFields === 'function') validateFeeFields()
            }, 30)
          }, 200)
          // 7) 回覧・承認先 Step1/Step2/Step3 (元申請から取得済のcirculation_stepsをJSに渡す)
          const rsSteps = ${JSON.stringify(resubmitSource._steps || [])}
          setTimeout(function() {
            const s1 = rsSteps.find(function(s){ return s.step_number === 1 })
            const s2 = rsSteps.find(function(s){ return s.step_number === 2 })
            const s3 = rsSteps.find(function(s){ return s.step_number === 3 })
            if (s1) {
              const sel1 = document.querySelector('select[name="reviewer_step1"]')
              if (sel1) sel1.value = String(s1.reviewer_id)
            }
            if (s2) {
              const sel2 = document.querySelector('select[name="reviewer_step2"]')
              if (sel2) sel2.value = String(s2.reviewer_id)
            }
            if (s3) {
              // Step3のロール判定: accountingユーザーに含まれるか
              const isAccounting = ACCOUNTING_USERS.some(function(u){ return u.id === s3.reviewer_id })
              const roleVal = isAccounting ? 'accounting' : 'honsha'
              const roleRadio = document.querySelector('input[name="reviewer_step3_role"][value="' + roleVal + '"]')
              if (roleRadio) {
                roleRadio.checked = true
                if (typeof updateStep3Users === 'function') updateStep3Users()
                setTimeout(function() {
                  const sel3 = document.getElementById('step3UserSelect')
                  if (sel3) sel3.value = String(s3.reviewer_id)
                  if (typeof updateReviewerPreview === 'function') updateReviewerPreview()
                }, 50)
              }
            } else {
              if (typeof updateReviewerPreview === 'function') updateReviewerPreview()
            }
          }, 250)
        }, 100)
      })
      ` : ''}

      // 元請セット申請B: 自動セット
      ${motoukeSource ? `
      window.addEventListener('DOMContentLoaded', function() {
        // 1) マンション自動セット
        const numInput = document.getElementById('mansionNumberInput')
        if (numInput) {
          numInput.value = '${motoukeSource.mansion_number}'
          searchMansion('${motoukeSource.mansion_number}')
        }
        // 2) 支払先 = 管理組合を選択・ロック
        setTimeout(function() {
          if (typeof selectPaymentTarget === 'function') {
            selectPaymentTarget('kumiai', null)
          }
          // 支払先プルダウンを無効化（変更不可）
          const paySel = document.getElementById('paymentTargetSelect')
          if (paySel) paySel.disabled = true

          // 3) 金額を管理組合請求金額で自動セット
          const budgetInput = document.getElementById('budgetAmountInput')
          const budgetHidden = document.getElementById('budgetAmountHidden')
          const amount = '${motoukeSource.kumiai_amount || 0}'
          if (budgetInput) {
            budgetInput.value = Number(amount).toLocaleString()
          }
          if (budgetHidden) budgetHidden.value = amount
        }, 200)
      })
      ` : ''}

      // 会計課・本社経理ユーザーをJSに埋め込み
      const ACCOUNTING_USERS = ${JSON.stringify(
        (accountingUsers.results as any[]).map((u: any) => ({ id: u.id, name: u.name, test: testExtraIds.has(u.id) }))
      )};
      const HONSHA_USERS = ${JSON.stringify(
        (honshaUsers.results as any[]).map((u: any) => ({ id: u.id, name: u.name, test: testExtraIds.has(u.id) }))
      )};
      const DEFAULT_HONSHA_USER_ID = ${defaultHonshaUser ? defaultHonshaUser.id : 'null'};

      function updateStep3Users() {
        const role = document.querySelector('input[name="reviewer_step3_role"]:checked')?.value
        const sel = document.getElementById('step3UserSelect')
        const users = role === 'accounting' ? ACCOUNTING_USERS : role === 'honsha' ? HONSHA_USERS : []
        sel.innerHTML = users.length === 0
          ? '<option value="">先に支払先を選択してください</option>'
          : '<option value="">担当者を選択してください</option>' +
            users.map(u => u.test
              ? '<option value="' + u.id + '" style="font-weight:bold">★ ' + u.name + '【テスト】</option>'
              : '<option value="' + u.id + '">' + u.name + '</option>').join('')
        // 本社経理を選択した場合、デフォルトで山崎 修を自動選択
        if (role === 'honsha' && users.length > 0) {
          if (DEFAULT_HONSHA_USER_ID && users.some(u => u.id === DEFAULT_HONSHA_USER_ID)) {
            sel.value = String(DEFAULT_HONSHA_USER_ID)
          } else {
            sel.value = String(users[0].id)
          }
        }
      }

      // 支払先プルダウン変更時のハンドラ
      //   プルダウン値は 'kumiai|' / 'td|ittaku' / 'td|motouke' / '' (未選択)
      //   → hidden の payment_target と td_type を更新
      //   → togglePaymentFields() で表示切替、Step3自動連動、手数料表示切替も全部走る
      function onPaymentSelectChange() {
        const sel = document.getElementById('paymentTargetSelect')
        const val = sel?.value || ''
        const [payTarget, tdType] = val.split('|')
        const payHidden = document.getElementById('paymentTargetHidden')
        const tdHidden = document.getElementById('tdTypeHidden')
        if (payHidden) payHidden.value = payTarget || ''
        if (tdHidden)  tdHidden.value  = tdType || ''
        // 表示切替＋各種連動処理
        togglePaymentFields()
        // 元請の場合は toggleMotouke() で金額入力エリアを表示
        toggleMotouke()
      }

      // 支払先プルダウンに値を設定するヘルパー
      //   (再申請 prefill や 元請セット申請B の自動セットで使用)
      function selectPaymentTarget(payTarget, tdType) {
        const compositeValue = payTarget === 'kumiai'
          ? 'kumiai|'
          : payTarget === 'td' ? ('td|' + (tdType || '')) : ''
        const sel = document.getElementById('paymentTargetSelect')
        if (sel) {
          sel.value = compositeValue
          onPaymentSelectChange()
        }
      }

      // 【現在は呼ばれていません】旧: 支払先ラジオ切替用の関数
      //   プルダウン化に伴い selectPaymentTarget() に置換
      //   将来同様の用途があれば selectPaymentTarget を使用
      function setPaymentTarget(val) {
        selectPaymentTarget(val, null)
      }

      // ===== 予算書表示（請求回覧のサーバーが Googleドライブから予算書を探す）=====
      const BUDGET_ENABLED = ${budgetEnabled ? 'true' : 'false'};
      let budgetTimer = null;
      let budgetSeq = 0;
      let budgetNo = '';
      function escHtml(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function(ch) {
          return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
        });
      }
      function budgetDate(t) { return t ? String(t).slice(0, 10) : ''; }
      function clearBudget() {
        if (!BUDGET_ENABLED) return;
        if (budgetTimer) { clearTimeout(budgetTimer); budgetTimer = null; }
        budgetSeq++; budgetNo = '';
        const box = document.getElementById('budgetBox');
        if (box) { box.innerHTML = ''; box.classList.add('hidden'); }
      }
      // 番号が確定してから問い合わせる（入力途中では呼ばない）
      function scheduleBudget(no) {
        if (!BUDGET_ENABLED) return;
        clearBudget();
        budgetTimer = setTimeout(function() { loadBudget(String(no), false); }, 500);
      }
      function openBudgetFile(id) {
        window.open('/api/budget-file/' + encodeURIComponent(id), '_blank', 'noopener');
      }
      async function loadBudget(no, refresh) {
        const box = document.getElementById('budgetBox');
        if (!box) return;
        const seq = ++budgetSeq;
        budgetNo = no;
        box.classList.remove('hidden');
        box.innerHTML = '<p class="text-gray-500 text-xs">予算書を確認しています…</p>';
        let data = null;
        try {
          const res = await fetch('/api/budget?no=' + encodeURIComponent(no) + (refresh ? '&refresh=1' : ''), { headers: { Accept: 'application/json' } });
          const type = res.headers.get('Content-Type') || '';
          data = type.indexOf('application/json') > -1 ? await res.json() : { error: '予算書を取得できませんでした' };
        } catch (e) {
          data = { error: '予算書を取得できませんでした。時間をおいて再度お試しください' };
        }
        if (seq !== budgetSeq) return; // 古いリクエストの結果は表示しない
        renderBudget(box, data);
      }
      function renderBudget(box, d) {
        const refreshLink = '<button type="button" onclick="loadBudget(budgetNo, true)" class="text-xs text-[#396999] hover:underline whitespace-nowrap">最新の状態を確認</button>';
        if (!d || d.error || d.status !== 'ok') {
          const msg = (d && (d.error || d.message)) || '予算書を取得できませんでした';
          box.innerHTML = '<div class="flex items-start justify-between gap-2"><p class="text-xs text-gray-500">📒 ' + escHtml(msg) + '</p>' + refreshLink + '</div>';
          return;
        }
        const row = function(f) {
          return '<div class="flex items-center gap-2 py-1">' +
            '<span class="flex-1 min-w-0 truncate text-gray-800" title="' + escHtml(f.name) + '">' + escHtml(f.name) + '</span>' +
            '<span class="text-xs text-gray-400 whitespace-nowrap">' + escHtml(budgetDate(f.modified_time)) + '</span>' +
            '<button type="button" data-id="' + escHtml(f.id) + '" onclick="openBudgetFile(this.dataset.id)" class="px-2.5 py-1 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580] whitespace-nowrap">開く</button>' +
            '</div>';
        };
        const folder = d.ki_folder_name ? '（' + escHtml(d.ki_folder_name) + 'フォルダ）' : '';
        let html = '<div class="flex items-center justify-between gap-2 mb-1"><p class="text-xs font-semibold text-gray-600">📒 予算書' + folder + '</p>' + refreshLink + '</div>';
        if (d.from_older_ki) {
          html += '<p class="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1 mb-1">⚠ 最新の' + escHtml(d.latest_ki_folder_name) + 'フォルダに予算書が無いため、' + escHtml(d.ki_folder_name) + 'フォルダの予算書を表示しています</p>';
        }
        if (d.latest) html += row(d.latest);
        const older = Array.isArray(d.older) ? d.older : [];
        if (older.length > 0) {
          html += '<details class="mt-1"><summary class="text-xs text-gray-500 cursor-pointer select-none">以前の版を表示（' + older.length + '件）</summary>' +
            '<div class="pl-3 border-l border-gray-200 mt-1">' + older.map(row).join('') + '</div></details>';
        }
        box.innerHTML = html;
      }

      // 自分宛ての未申請の受付（受付から申請すれば、受付は自動で「申請済」になりリマインドも止まる）
      const MY_OPEN_INBOX = ${(inboxId || resubmitSource || motoukeSource) ? '[]' : JSON.stringify(myOpenInbox).replace(/</g, '\\u003c')};
      function showOpenInbox(mansionId) {
        const box = document.getElementById('openInboxNotice');
        if (!box) return;
        const list = MY_OPEN_INBOX.filter(function(x) { return String(x.mansionId) === String(mansionId) });
        if (!list.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
        const esc = function(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function(ch) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] }) };
        box.innerHTML = '<p class="font-bold text-orange-800">📥 この物件には、業務管理課から届いている請求書があります（' + list.length + '件）</p>' +
          '<p class="text-xs text-orange-700 mt-0.5 mb-2">届いている請求書の申請なら、下の「この受付から申請する」から出してください。受付と申請がつながり、リマインドが止まります（二重申請の防止）。別の請求書なら、このまま続けてください。</p>' +
          list.map(function(x) {
            return '<div class="flex items-center gap-2 bg-white rounded px-2 py-1.5 mb-1 border border-orange-200">' +
              '<span class="text-xs text-gray-500 whitespace-nowrap">' + esc(x.date) + '</span>' +
              '<a href="/inbox/' + x.id + '/download" target="_blank" class="flex-1 min-w-0 truncate text-[#396999] hover:underline text-xs" title="' + esc(x.file) + '">📎 ' + esc(x.file || '請求書') + '</a>' +
              (x.note ? '<span class="text-[11px] text-gray-500 truncate max-w-[10rem]" title="' + esc(x.note) + '">💬 ' + esc(x.note) + '</span>' : '') +
              '<a href="/applications/new?inbox_id=' + x.id + '" class="whitespace-nowrap bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold px-2.5 py-1 rounded">この受付から申請する</a>' +
              '</div>';
          }).join('');
        box.classList.remove('hidden');
      }

      function searchMansion(val) {
        const num = parseInt(val);
        const resultEl = document.getElementById('mansionResult');
        const notFoundEl = document.getElementById('mansionNotFound');
        const idInput = document.getElementById('mansionIdInput');
        const titleInput = document.getElementById('titleInput');

        if (!val || isNaN(num)) {
          resultEl.textContent = '番号を入力するとマンション名が表示されます';
          resultEl.className = 'px-3 py-2.5 border border-dashed border-gray-300 rounded-lg text-sm text-gray-400 bg-gray-50 min-h-[42px] flex items-center';
          notFoundEl.classList.add('hidden');
          idInput.value = '';
          titleInput.value = '';
          // マンションクリア時は担当者の自動セットも解除
          applyMansionDefaults(null);
          clearBudget();
          showOpenInbox(null);
          return;
        }

        const found = MANSIONS.find(m => m.number === num);
        if (found) {
          resultEl.innerHTML = '<span class="text-[#2E5580] font-bold text-base mr-2">' + String(found.number).padStart(3, '0') + '</span><span class="font-semibold text-gray-800">' + found.name + '</span>';
          resultEl.className = 'px-3 py-2.5 border-2 border-[#5B8AB5] rounded-lg text-sm bg-[#EEF4FA] min-h-[42px] flex items-center gap-1';
          notFoundEl.classList.add('hidden');
          idInput.value = found.id;
          titleInput.value = found.name;
          // マンションマスタから 上長 / 会計担当 を自動セット
          applyMansionDefaults(found);
          updateReviewerPreview();
          scheduleBudget(found.number);
          showOpenInbox(found.id);
        } else {
          resultEl.textContent = '番号を入力するとマンション名が表示されます';
          resultEl.className = 'px-3 py-2.5 border border-dashed border-gray-300 rounded-lg text-sm text-gray-400 bg-gray-50 min-h-[42px] flex items-center';
          notFoundEl.classList.remove('hidden');
          idInput.value = '';
          titleInput.value = '';
          applyMansionDefaults(null);
          updateReviewerPreview();
          clearBudget();
        }
      }

      // マンション選択時に Step1(上長) と Step3(会計課選択時) を自動セットする
      //   - マンションマスタの supervisor_user_id / accounting_user_id を使用
      //   - 未設定時はプルダウンを空に戻し、警告メッセージを表示
      //   - Step3の役割が「本社経理」の場合は Step3 を触らない（山崎修が既定選択されている）
      //   - マンション変更は常に上書き（前のマンションの担当者は残さない）
      function applyMansionDefaults(mansion) {
        // ---- Step1: 上長 ----
        const step1Sel = document.querySelector('select[name="reviewer_step1"]');
        const step1Warn = document.getElementById('step1MansionWarn');
        if (step1Sel) {
          if (!mansion) {
            // マンションクリア時: プルダウンも初期化
            step1Sel.value = '';
            if (step1Warn) step1Warn.classList.add('hidden');
          } else if (mansion.supervisor_user_id) {
            // 上長を自動選択（候補に存在すれば）
            const optExists = Array.from(step1Sel.options).some(o => o.value === String(mansion.supervisor_user_id));
            if (optExists) {
              step1Sel.value = String(mansion.supervisor_user_id);
              if (step1Warn) step1Warn.classList.add('hidden');
            } else {
              // 候補外（テスト用の別ロール等）→ 空にしておく
              step1Sel.value = '';
              if (step1Warn) {
                step1Warn.textContent = 'ℹ️ このマンションの上長はプルダウン候補外のため、手動で選択してください';
                step1Warn.classList.remove('hidden');
              }
            }
          } else {
            // マンションに上長が未設定
            step1Sel.value = '';
            if (step1Warn) {
              step1Warn.innerHTML = '⚠️ このマンションには上長が未設定です。<a href="/admin/mansions" target="_blank" class="underline font-semibold">マンション管理マスタ</a>で設定してください';
              step1Warn.classList.remove('hidden');
            }
          }
        }

        // ---- Step3: 会計課選択時のみ ----
        const step3RoleRadio = document.querySelector('input[name="reviewer_step3_role"]:checked');
        const step3Sel = document.getElementById('step3UserSelect');
        const step3Warn = document.getElementById('step3MansionWarn');
        // 役割が「マンション会計課(accounting)」以外なら何もしない
        if (step3RoleRadio && step3RoleRadio.value === 'accounting' && step3Sel) {
          if (!mansion) {
            // マンションクリア時: プルダウンも初期化
            step3Sel.value = '';
            if (step3Warn) step3Warn.classList.add('hidden');
          } else if (mansion.accounting_user_id) {
            const optExists = Array.from(step3Sel.options).some(o => o.value === String(mansion.accounting_user_id));
            if (optExists) {
              step3Sel.value = String(mansion.accounting_user_id);
              if (step3Warn) step3Warn.classList.add('hidden');
            } else {
              step3Sel.value = '';
              if (step3Warn) {
                step3Warn.textContent = 'ℹ️ このマンションの会計担当はプルダウン候補外のため、手動で選択してください';
                step3Warn.classList.remove('hidden');
              }
            }
          } else {
            // マンションに会計担当が未設定
            step3Sel.value = '';
            if (step3Warn) {
              step3Warn.innerHTML = '⚠️ このマンションには会計担当が未設定です。<a href="/admin/mansions" target="_blank" class="underline font-semibold">マンション管理マスタ</a>で設定してください';
              step3Warn.classList.remove('hidden');
            }
          }
        } else if (step3Warn) {
          // 本社経理選択時は警告を隠す
          step3Warn.classList.add('hidden');
        }
      }

      // ラジオ変更時などから呼ぶ「現在選択中のマンションで再適用」ヘルパー
      function applyMansionDefaultsFromInput() {
        const idInput = document.getElementById('mansionIdInput');
        if (idInput && idInput.value) {
          const mansionId = parseInt(idInput.value);
          const mansion = MANSIONS.find(m => m.id === mansionId);
          if (mansion) applyMansionDefaults(mansion);
        } else {
          applyMansionDefaults(null);
        }
      }

      // 現在の支払先/区分に応じた請求書の追加上限（①を含めた総数）を返す
      // - 管理組合(kumiai) → 最大4枚 (①〜④)
      // - 会社(TD) 委託内(ittaku) → 最大6枚 (①〜⑥)
      // - 会社(TD) 元請(motouke) → 最大3枚 (①〜③)
      // - それ以外（未選択）→ 1枚のみ（①のみ、②以降の追加不可）
      function getMaxInvoiceSlots() {
        // 受付（業務管理課が登録）由来の請求書は①のみ（「＋請求書を追加」非表示）
        if (document.getElementById('invoiceLocked')) return 1
        const pay = document.getElementById('paymentTargetHidden')?.value
        const td  = document.getElementById('tdTypeHidden')?.value
        if (pay === 'kumiai') return 4
        if (pay === 'td' && td === 'ittaku') return 6
        if (pay === 'td' && td === 'motouke') return 1  // 元請: 請求書は①のみ（「＋請求書を追加」非表示）
        return 1
      }

      // 追加ボタン・ヒント表示の更新（拡張可否を反映）
      // 注意: ①スロットは常に存在し保護される。②以降のみ追加/削除の対象。
      function updateInvoiceExtraUI() {
        const max = getMaxInvoiceSlots()
        const addBtn = document.getElementById('addInvoiceBtn')
        const hint = document.getElementById('invoiceExtraHint')
        const list = document.getElementById('invoiceExtraList')
        if (!list) return
        // ①を含む全スロット数
        const existing = list.querySelectorAll('[data-invoice-slot]').length
        // 追加不可(max=1) or 上限達 → 追加ボタン非表示
        const canAdd = max > 1 && existing < max
        if (addBtn) addBtn.classList.toggle('hidden', !canAdd)
        if (hint) {
          if (max > 1) {
            hint.textContent = '最大' + max + '枚まで追加できます（現在 ' + existing + ' 枚）'
            hint.classList.remove('hidden')
          } else {
            hint.classList.add('hidden')
          }
        }
        // 現在の枠数が上限を超えている場合は超過分を削除（支払先切替時のクリーンアップ）
        // ①(slot=1)は絶対に消さない
        if (existing > max) {
          list.querySelectorAll('[data-invoice-slot]').forEach(function(el) {
            const slot = parseInt(el.getAttribute('data-invoice-slot'))
            if (slot > max) el.remove()
          })
        }
      }

      // 見積書入力欄をクリア (元請以外に切り替えたとき)
      function clearEstimateInput() {
        const est = document.getElementById('estimateInput')
        if (est) est.value = ''
        const btn = document.getElementById('estimatePreview')
        if (btn) {
          btn.classList.add('hidden')
          btn.classList.remove('flex')
        }
      }

      function togglePaymentFields() {
        // 新: プルダウン方式に伴い hidden input 経由で値を取得
        const val = document.getElementById('paymentTargetHidden')?.value || ''
        document.getElementById('kumiaiFields').classList.toggle('hidden', val !== 'kumiai')
        // 会社(TD)の枠は中身が元請ブロックのみのため、元請のときだけ表示（委託内では空枠になるので非表示）
        const tdTypeVal = document.getElementById('tdTypeHidden')?.value || ''
        document.getElementById('tdFields').classList.toggle('hidden', !(val === 'td' && tdTypeVal === 'motouke'))
        if (val !== 'td') {
          document.getElementById('motoukeFields').classList.add('hidden')
          moveInvoiceSection(false)
          clearEstimateInput()
        }
        // 会社（TD）選択時は手数料を非表示
        // 手数料欄は管理組合のときのみ表示（未選択・会社(TD)では非表示）
        document.getElementById('amountFields').classList.toggle('hidden', val !== 'kumiai')
        // TD選択時はrequiredを完全解除（手数料バリデーションはcheckFeeRequired()で行う）
        const budgetInput = document.querySelector('input[name="budget_amount"]')
        if (budgetInput) budgetInput.required = false
        // TD選択時: 手数料の種別ラジオと入力値をクリア（あとで管理組合に戻ったときに前の値が残らないよう）
        if (val === 'td') {
          document.querySelectorAll('input[name="fee_type"]').forEach(function(r) { r.checked = false })
          const bi = document.getElementById('budgetAmountInput')
          const bh = document.getElementById('budgetAmountHidden')
          const ci = document.getElementById('commissionRateInput')
          if (bi) bi.value = ''
          if (bh) bh.value = ''
          if (ci) ci.value = ''
          const nMsg = document.getElementById('feeNoneMsg')
          const vMsg = document.getElementById('feeValidationMsg')
          nMsg?.classList.add('hidden')
          document.getElementById('feeRegulationMsg')?.classList.add('hidden')
          vMsg?.classList.add('hidden')
        } else {
          // 管理組合に切り替わったら三択UIを初期状態に整える
          if (typeof updateFeeTypeUI === 'function') updateFeeTypeUI()
        }
        // 支払先 → Step3(最終承認先) の自動連動:
        //   - 管理組合 → 役割「マンション会計課」を自動選択
        //                担当者はマンション未選択なら空、選択済みなら会計担当を自動セット
        //   - 会社(TD) → 役割「本社経理」を自動選択
        //                担当者は山崎 修 (無効時は本社経理ロールの先頭) を自動セット
        //   ※ この連動によりユーザーの手動選択も上書きされる (推奨案どおり)
        if (typeof syncStep3FromPaymentTarget === 'function') {
          syncStep3FromPaymentTarget(val)
        }
        // 請求書追加UIの表示を更新
        updateInvoiceExtraUI()
        updateReviewerPreview()
        applyOwnVendorFee()
      }

      // 支払先 → Step3 (最終承認先) の自動連動
      //   management_organization → 'accounting' (マンション会計課)
      //   company (TD)           → 'honsha' (本社経理)
      function syncStep3FromPaymentTarget(paymentVal) {
        let targetRole = null
        if (paymentVal === 'kumiai') targetRole = 'accounting'
        else if (paymentVal === 'td') targetRole = 'honsha'
        else return  // 支払先未選択時は何もしない

        // 役割ラジオを自動選択
        const roleRadio = document.querySelector('input[name="reviewer_step3_role"][value="' + targetRole + '"]')
        if (!roleRadio) return
        if (!roleRadio.checked) {
          roleRadio.checked = true
        }
        // プルダウンを役割に応じて再構築 (updateStep3Users内で本社経理選択時は山崎修自動セット)
        if (typeof updateStep3Users === 'function') updateStep3Users()
        // マンション会計課の場合はマンション情報から担当者を自動セット
        if (targetRole === 'accounting') {
          if (typeof applyMansionDefaultsFromInput === 'function') applyMansionDefaultsFromInput()
        }
      }
      // 元請時は「添付ファイル（請求書）」を元請ブロック内（見積書の上）へ移動、それ以外は元の位置へ戻す
      function moveInvoiceSection(toMotouke) {
        const sec = document.getElementById('invoiceSection')
        const home = document.getElementById('invoiceSectionHome')
        const slot = document.getElementById('motoukeInvoiceSlot')
        if (!sec || !home || !slot) return
        // 元請時は「添付資料（請求書）① *」ラベルを非表示
        document.getElementById('invoice1Label')?.classList.toggle('hidden', !!toMotouke)
        if (toMotouke) {
          if (sec.parentNode !== slot) slot.appendChild(sec)
        } else if (sec.previousElementSibling !== home) {
          home.parentNode.insertBefore(sec, home.nextSibling)
        }
      }
      function toggleMotouke() {
        // 新: プルダウン方式に伴い hidden input 経由で値を取得
        const val = document.getElementById('tdTypeHidden')?.value || ''
        document.getElementById('motoukeFields').classList.toggle('hidden', val !== 'motouke')
        // 委託内では空の水色枠になるため、外枠(tdFields)も元請時のみ表示
        const isTd = document.getElementById('paymentTargetHidden')?.value === 'td'
        document.getElementById('tdFields').classList.toggle('hidden', !(isTd && val === 'motouke'))
        moveInvoiceSection(val === 'motouke')
        // 元請以外に切り替えたら見積書入力欄をクリア
        if (val !== 'motouke') clearEstimateInput()
        // 請求書追加UIの表示を更新（委託内=5枠、元請=追加不可）
        updateInvoiceExtraUI()
        calcProfit()
      }

      // 請求書スロットの動的追加（①と同じA案スタイルで②以降を追加）
      // 上限: 管理組合=4枚(①〜④) / 委託内=6枚(①〜⑥) / 元請=3枚(①〜③)
      function addInvoiceSlot() {
        const list = document.getElementById('invoiceExtraList')
        if (!list) return
        const max = getMaxInvoiceSlots()
        // 現在のスロット数（①を含む）
        const existing = list.querySelectorAll('[data-invoice-slot]').length
        if (existing >= max) return
        const newSlot = existing + 1  // 既存が1(=①のみ)なら次は2、既存が2なら3…
        const marks = ['①', '②', '③', '④', '⑤', '⑥']
        const mark = marks[newSlot - 1] || ('' + newSlot)
        const wrap = document.createElement('div')
        wrap.setAttribute('data-invoice-slot', String(newSlot))
        wrap.innerHTML =
          '<div class="flex items-center justify-between mb-1">' +
            '<label class="block text-xs text-gray-500">添付資料（請求書）' + mark + '</label>' +
            '<button type="button" onclick="removeInvoiceSlot(this)" ' +
              'class="inline-flex items-center px-2 py-0.5 border border-red-300 text-red-500 text-xs rounded hover:bg-red-50" title="この欄を削除">' +
              '× 削除</button>' +
          '</div>' +
          '<div class="flex items-center gap-2">' +
            '<input type="file" name="invoice' + newSlot + '" accept=".pdf,.jpg,.jpeg,.png" id="invoice' + newSlot + 'Input" ' +
              'onchange="handleFilePreview(this, \\'invoice' + newSlot + 'Preview\\')" ' +
              'class="flex-1 text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-sm file:bg-[#EEF4FA] file:text-[#396999] hover:file:bg-[#D5E5F2]">' +
            '<button type="button" id="invoice' + newSlot + 'Preview" onclick="openFilePreview(\\'invoice' + newSlot + 'Input\\')" ' +
              'class="hidden items-center gap-1 px-3 py-1.5 bg-[#396999] text-white text-xs rounded-md hover:bg-[#2E5580]">' +
              '👁 確認</button>' +
          '</div>'
        list.appendChild(wrap)
        updateInvoiceExtraUI()
      }

      // 動的追加された請求書スロットを削除して番号を再採番（①は削除不可）
      function removeInvoiceSlot(btn) {
        const row = btn.closest('[data-invoice-slot]')
        if (!row) return
        const slotNum = parseInt(row.getAttribute('data-invoice-slot'))
        if (slotNum === 1) return  // ①は保護
        row.remove()
        // 再採番: ①はそのまま、②以降を詰め直す
        const list = document.getElementById('invoiceExtraList')
        const rows = list.querySelectorAll('[data-invoice-slot]')
        const marks = ['①', '②', '③', '④', '⑤', '⑥']
        rows.forEach(function(r, idx) {
          const slot = idx + 1  // 1,2,3,4,5,6
          if (slot === 1) return  // ①は変更しない
          r.setAttribute('data-invoice-slot', String(slot))
          const mark = marks[slot - 1] || ('' + slot)
          const label = r.querySelector('label')
          if (label) label.textContent = '添付資料（請求書）' + mark
          const input = r.querySelector('input[type="file"]')
          if (input) {
            input.name = 'invoice' + slot
            input.id = 'invoice' + slot + 'Input'
            input.setAttribute('onchange', "handleFilePreview(this, 'invoice" + slot + "Preview')")
          }
          // 「👁 確認」ボタン（プレビュー）を探して更新
          const previewBtn = r.querySelector('button[id^="invoice"]')
          if (previewBtn) {
            previewBtn.id = 'invoice' + slot + 'Preview'
            previewBtn.setAttribute('onclick', "openFilePreview('invoice" + slot + "Input')")
          }
        })
        // 追加ボタンを再表示（上限未達ならON）
        updateInvoiceExtraUI()
      }

      function calcProfit() {
        const profitDisplay = document.getElementById('profitDisplay')
        if (!profitDisplay) return  // 金額入力欄は削除済み（B案）
        const profitAmountEl = document.getElementById('profitAmount')
        const profitRateEl = document.getElementById('profitRate')

        // display欄からカンマ除去して直接取得（hiddenフィールドのタイミング問題を回避）
        const kumiaiRaw = (document.getElementById('kumiaiAmountDisplay')?.value || '').replace(/[^0-9]/g, '')
        const gyoshaRaw = (document.getElementById('gyoshaAmountDisplay')?.value || '').replace(/[^0-9]/g, '')

        const kumiai = parseInt(kumiaiRaw || '0', 10)
        const gyosha = parseInt(gyoshaRaw || '0', 10)

        // どちらか一方でも入力があれば表示
        if (kumiai > 0 || gyosha > 0) {
          profitDisplay.classList.remove('hidden')
          profitDisplay.classList.add('grid')
          const profit = kumiai - gyosha
          const rate = kumiai > 0 ? (profit / kumiai * 100) : 0
          // 利益額（マイナスは赤表示）
          profitAmountEl.textContent = (profit >= 0 ? '' : '-') + Math.abs(profit).toLocaleString() + '円'
          profitAmountEl.className = 'text-sm font-semibold ' + (profit >= 0 ? 'text-gray-800' : 'text-red-600')
          // 利益率（小数点第1位）
          profitRateEl.textContent = rate.toFixed(1) + '％'
          profitRateEl.className = 'text-sm font-semibold ' + (rate >= 0 ? 'text-gray-800' : 'text-red-600')
        } else {
          profitDisplay.classList.add('hidden')
          profitDisplay.classList.remove('grid')
        }
      }

      // 請求業者が当社（東京ディフェンス／TD）なら振込手数料は無いので、手数料欄を隠して「なし」で申請する
      var ownFeeAuto = false
      function isOwnVendorName(v) {
        var n = String(v || '').toUpperCase()
        var drop = [' ', '　', '株式会社', '㈱', '(株)', '（株）', '・']
        for (var i = 0; i < drop.length; i++) n = n.split(drop[i]).join('')
        n = n.split('Ｔ').join('T').split('Ｄ').join('D')
        return n === 'TD' || n.indexOf('東京ディフェンス') >= 0
      }
      function applyOwnVendorFee() {
        var pay = document.getElementById('paymentTargetHidden')?.value || ''
        var box = document.getElementById('amountFields')
        var note = document.getElementById('ownVendorFeeNote')
        var vIn = document.getElementById('vendorNameInput')
        if (!box) return
        var own = pay === 'kumiai' && !!vIn && isOwnVendorName(vIn.value)
        if (own) {
          box.classList.add('hidden')
          note?.classList.remove('hidden')
          var none = document.querySelector('input[name="fee_type"][value="none"]')
          if (none && !none.checked) { none.checked = true; ownFeeAuto = true; updateFeeTypeUI() }
        } else {
          note?.classList.add('hidden')
          if (pay === 'kumiai') box.classList.remove('hidden')
          if (ownFeeAuto) {
            document.querySelectorAll('input[name="fee_type"]').forEach(function (r) { r.checked = false })
            ownFeeAuto = false
            updateFeeTypeUI()
          }
        }
      }

      // 手数料の種別ラジオ (amount / rate / none) に応じて入力欄の enable/disable を切り替え
      function updateFeeTypeUI() {
        const feeType = document.querySelector('input[name="fee_type"]:checked')?.value
        const amountBox = document.getElementById('feeAmountBox')
        const rateBox = document.getElementById('feeRateBox')
        const budgetEl = document.getElementById('budgetAmountInput')
        const budgetHidden = document.getElementById('budgetAmountHidden')
        const commissionEl = document.getElementById('commissionRateInput')
        const noneMsg = document.getElementById('feeNoneMsg')
        const validMsg = document.getElementById('feeValidationMsg')

        if (!amountBox || !rateBox) return
        const regMsg = document.getElementById('feeRegulationMsg')
        regMsg?.classList.add('hidden')

        const setEnabled = (box, input, enabled) => {
          if (enabled) {
            box.classList.remove('opacity-40')
            input.disabled = false
            input.classList.remove('bg-gray-50')
          } else {
            box.classList.add('opacity-40')
            input.disabled = true
            input.classList.add('bg-gray-50')
            input.value = ''
          }
        }

        if (feeType === 'amount') {
          setEnabled(amountBox, budgetEl, true)
          setEnabled(rateBox, commissionEl, false)
          if (budgetHidden) budgetHidden.value = ''
          noneMsg?.classList.add('hidden')
          budgetEl.focus()
        } else if (feeType === 'rate') {
          setEnabled(amountBox, budgetEl, false)
          setEnabled(rateBox, commissionEl, true)
          if (budgetHidden) budgetHidden.value = ''
          noneMsg?.classList.add('hidden')
          commissionEl.focus()
        } else if (feeType === 'none') {
          setEnabled(amountBox, budgetEl, false)
          setEnabled(rateBox, commissionEl, false)
          if (budgetHidden) budgetHidden.value = ''
          noneMsg?.classList.remove('hidden')
        } else if (feeType === 'regulation') {
          // 規定の通り：金額・率は入れない
          setEnabled(amountBox, budgetEl, false)
          setEnabled(rateBox, commissionEl, false)
          if (budgetHidden) budgetHidden.value = ''
          noneMsg?.classList.add('hidden')
          regMsg?.classList.remove('hidden')
        } else {
          // 未選択
          setEnabled(amountBox, budgetEl, false)
          setEnabled(rateBox, commissionEl, false)
          if (budgetHidden) budgetHidden.value = ''
          noneMsg?.classList.add('hidden')
        }
        // 選択が変わったらエラーメッセージも消す
        validMsg?.classList.add('hidden')
        budgetEl?.classList.remove('border-red-400')
        commissionEl?.classList.remove('border-red-400')
      }

      // 入力途中のバリデーション: 種別に応じて必要な入力があるかチェック
      function validateFeeFields() {
        const amountFields = document.getElementById('amountFields')
        if (amountFields.classList.contains('hidden')) return
        const feeType = document.querySelector('input[name="fee_type"]:checked')?.value
        const msg = document.getElementById('feeValidationMsg')
        const budgetEl = document.getElementById('budgetAmountInput')
        const commissionEl = document.getElementById('commissionRateInput')
        // ブラウザネイティブrequiredは常に無効化（独自バリデーションで統一）
        budgetEl.required = false
        commissionEl.required = false

        if (feeType === 'none' || feeType === 'regulation' || !feeType) {
          msg?.classList.add('hidden')
          budgetEl.classList.remove('border-red-400')
          commissionEl.classList.remove('border-red-400')
          return
        }

        const budget = document.getElementById('budgetAmountHidden')?.value ||
                       budgetEl?.value.replace(/,/g, '')
        const commission = commissionEl?.value

        let hasValue = false
        if (feeType === 'amount') {
          hasValue = budget !== '' && budget !== null && budget !== undefined
        } else if (feeType === 'rate') {
          hasValue = commission !== '' && commission !== null && commission !== undefined
        }

        if (!hasValue) {
          msg?.classList.remove('hidden')
          if (feeType === 'amount') budgetEl.classList.add('border-red-400')
          if (feeType === 'rate')   commissionEl.classList.add('border-red-400')
        } else {
          msg?.classList.add('hidden')
          budgetEl.classList.remove('border-red-400')
          commissionEl.classList.remove('border-red-400')
        }
      }

      // 送信時の最終バリデーション
      function checkFeeRequired() {
        // マンションは必須（hidden の required はブラウザが確認しないため、ここで確認する）
        const mIdEl = document.getElementById('mansionIdInput')
        if (mIdEl && !mIdEl.value) {
          alert('マンション番号を入力して、マンションを選んでください（必須です）')
          const numEl = document.getElementById('mansionNumberInput')
          if (numEl) { numEl.focus(); numEl.scrollIntoView({ behavior: 'smooth', block: 'center' }) }
          return false
        }
        // 元請: 見積書は必須（再申請で元申請から引き継いでいる場合はOK）
        const estMsg = document.getElementById('estimateValidationMsg')
        if (estMsg) estMsg.classList.add('hidden')
        const isMotouke = document.getElementById('paymentTargetHidden')?.value === 'td'
          && document.getElementById('tdTypeHidden')?.value === 'motouke'
        if (isMotouke) {
          const estInput = document.getElementById('estimateInput')
          const hasFile = estInput && estInput.files && estInput.files.length > 0
          const inherited = document.getElementById('estimateInherited')?.value === '1'
          if (!hasFile && !inherited) {
            if (estMsg) estMsg.classList.remove('hidden')
            estInput?.focus()
            estInput?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            alert('見積書を添付してください（元請の場合は必須です）')
            return false
          }
        }
        const amountFields = document.getElementById('amountFields')
        if (amountFields.classList.contains('hidden')) return true
        const feeType = document.querySelector('input[name="fee_type"]:checked')?.value
        const msg = document.getElementById('feeValidationMsg')

        // Q1: 種別自体が未選択 → NG
        if (!feeType) {
          if (msg) {
            msg.textContent = '⚠ 手数料の種別（円 / ％ / なし / 規定の通り）を選択してください'
            msg.classList.remove('hidden')
          }
          document.querySelector('input[name="fee_type"]')?.focus()
          return false
        }
        // Q2: なし → OK
        if (feeType === 'none' || feeType === 'regulation') return true

        // Q3: 円/％の場合、対応する入力欄に値があるか
        const budget = document.getElementById('budgetAmountHidden')?.value ||
                       document.getElementById('budgetAmountInput')?.value.replace(/,/g, '')
        const commission = document.getElementById('commissionRateInput')?.value
        let hasValue = false
        let focusEl = null
        if (feeType === 'amount') {
          hasValue = budget !== '' && budget !== null && budget !== undefined
          focusEl = document.getElementById('budgetAmountInput')
        } else if (feeType === 'rate') {
          hasValue = commission !== '' && commission !== null && commission !== undefined
          focusEl = document.getElementById('commissionRateInput')
        }

        if (!hasValue) {
          if (msg) {
            msg.textContent = feeType === 'amount'
              ? '⚠ 手数料（円）に金額を入力してください'
              : '⚠ 手数料（％）に率を入力してください'
            msg.classList.remove('hidden')
          }
          validateFeeFields()
          focusEl?.focus()
          return false
        }
        return true
      }

      // 【no-op化】送信先（承認順）プレビューブロック削除に伴い、
      //   updateReviewerPreview() は何もしない関数として残置
      //   （togglePaymentFields/updateStep3Users/onchange 等 多数の呼び出し元の
      //    互換維持のため関数定義自体は残す）
      //   将来プレビュー復活が必要になった場合はここに実装を戻す
      function updateReviewerPreview() {
        // no-op
      }
    </script>
  `
  return c.html(layout('新規申請', content, user))
})

// 申請保存（Step2→3はStep1送信後にconfirmページ表示）
// 請求書①を選んだときの金額読み取り（申請画面から呼ぶ。合言葉はサーバー側だけで使う）
applications.post('/ocr-amount', async (c) => {
  const cookie = c.req.header('Cookie')
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(cookie))
  if (!user) return c.json({ amount: null, error: 'ログインしてください' }, 401)
  if (!ocrConfigured(c.env)) return c.json({ amount: null, error: '読み取りの設定がありません' })
  const body = await c.req.parseBody() as any
  const f = body.file
  if (!f || typeof f !== 'object' || !f.size) return c.json({ amount: null, error: 'ファイルがありません' }, 400)
  if (f.size > 20 * 1024 * 1024) return c.json({ amount: null, error: '20MBまでです' }, 400)
  const r = await ocrAmount(c.env, await f.arrayBuffer(), f.name || 'invoice.pdf', f.type)
  return c.json({ amount: r.amount, vendor: r.vendor, error: r.error || null })
})

// 請求業者が当社（東京ディフェンス株式会社／東京ディフェンス㈱／TD）か
function isOwnCompanyVendor(v: any): boolean {
  const one = Array.isArray(v) ? v[0] : v
  const n = String(one || '').toUpperCase()
    .replace(/[\s\u3000・]/g, '')
    .replace(/株式会社|㈱|\(株\)|（株）/g, '')
    .replace(/Ｔ/g, 'T').replace(/Ｄ/g, 'D')
  return n === 'TD' || n.includes('東京ディフェンス')
}

// 画面から送られた請求金額を、保存する値と種類（ok=AIが読んだまま / manual=手で入力）にする
function amountFromBody(body: any): { amount: number | null; status: string | null } {
  const one = (v: any) => Array.isArray(v) ? v[0] : v
  const d = String(one(body.invoice_amount) ?? '').replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/[^0-9]/g, '')
  if (!d) return { amount: null, status: null }
  const n = parseInt(d)
  if (!(n > 0)) return { amount: null, status: null }
  const ai = String(one(body.invoice_amount_ai) ?? '').replace(/[^0-9]/g, '')
  return { amount: n, status: ai && parseInt(ai) === n ? 'ok' : 'manual' }
}

// 画面から送られた請求業者名を、保存する値と種類（ok=AIが読んだまま / manual=手で入力）にする
function vendorFromBody(body: any): { vendor: string | null; status: string | null } {
  const one = (v: any) => Array.isArray(v) ? v[0] : v
  const v = cleanVendor(one(body.vendor_name))
  if (!v) return { vendor: null, status: null }
  const ai = cleanVendor(one(body.vendor_name_ai))
  return { vendor: v, status: ai && ai === v ? 'ok' : 'manual' }
}

applications.post('/', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')
  if (!user.is_admin && !ALLOWED_NEW_APP_ROLES.includes(user.role)) {
    return c.html(`<p style="padding:2rem;font-family:sans-serif;color:#dc2626">⛔ この画面へのアクセス権限がありません。</p>`, 403)
  }

  const db = c.env.DB
  const body = await c.req.parseBody({ all: true }) as any

  const appNumber = generateApplicationNumber()
  const mansionId = body.mansion_id ? parseInt(body.mansion_id) : null

  // === 元請セット申請Bの場合の情報取得 ===
  const fromMotoukeId = body.from_motouke ? parseInt(body.from_motouke) : null
  let motoukeSource: any = null
  let motoukeKumiaiAtt: any = null
  if (fromMotoukeId) {
    motoukeSource = await db.prepare(
      'SELECT * FROM applications WHERE id = ? AND payment_target = ? AND td_type = ?'
    ).bind(fromMotoukeId, 'td', 'motouke').first() as any
    if (!motoukeSource || (motoukeSource.applicant_id !== user.uid && !user.is_admin)) {
      return c.html(`<p style="padding:2rem;color:#dc2626">⛔ 元請セット申請の作成権限がありません</p>`, 403)
    }
    // 二重作成防止
    const existingB = await db.prepare(
      'SELECT id FROM applications WHERE original_application_id = ? LIMIT 1'
    ).bind(fromMotoukeId).first() as any
    if (existingB) {
      return c.redirect(`/applications/${existingB.id}?motouke_dup=1`)
    }
    if (body.motouke_kumiai_att_id) {
      motoukeKumiaiAtt = await db.prepare(
        'SELECT * FROM attachments WHERE id = ? AND application_id = ? AND file_type = ?'
      ).bind(body.motouke_kumiai_att_id, fromMotoukeId, 'kumiai_invoice').first() as any
    }
  }

  // 請求業者が当社なら振込手数料は無い → 手数料「なし」で保存（画面でも欄を隠している）
  if (body.payment_target === 'kumiai' && !fromMotoukeId && isOwnCompanyVendor(body.vendor_name)) {
    body.fee_type = 'none'; body.budget_amount = ''; body.commission_rate = ''
  }
  // 手数料バリデーション（管理組合の場合、種別3択(amount/rate/none)の必須チェック）
  //   元請セット申請Bは金額自動設定のためスキップ
  if (body.payment_target !== 'td' && !fromMotoukeId) {
    const feeType = body.fee_type
    if (!feeType || !['amount', 'rate', 'none', 'regulation'].includes(String(feeType))) {
      return c.redirect('/applications/new?error=fee_type_required')
    }
    if (feeType === 'amount') {
      const hasBudget = body.budget_amount !== '' && body.budget_amount != null
      if (!hasBudget) return c.redirect('/applications/new?error=fee_amount_required')
    } else if (feeType === 'rate') {
      const hasCommission = body.commission_rate !== '' && body.commission_rate != null
      if (!hasCommission) return c.redirect('/applications/new?error=fee_rate_required')
    }
    // 'none' の場合はチェック不要（この後の INSERT で両方 NULL / 0 になる）
  }

  // 勘定科目バリデーション（管理組合の場合、手入力・10文字上限）
  //   元請セット申請Bは自動設定のためスキップ
  if (body.payment_target === 'kumiai' && !fromMotoukeId) {
    const accountItem = String(body.account_item || '').trim()
    if (!accountItem) {
      return c.redirect('/applications/new?error=account_item_required')
    }
    if (accountItem.length > 10) {
      return c.redirect('/applications/new?error=account_item_too_long')
    }
  }

  // マンションは必須（画面の確認をすり抜けた場合もここで止める）
  if (!mansionId && !(fromMotoukeId && motoukeSource?.mansion_id)) {
    return c.redirect('/applications/new?error=mansion_required')
  }

  // 見積書はPDFのみ（これからの分。拡張子 .pdf / .PDF）
  {
    const est = body.estimate as File | undefined
    if (est && typeof est === 'object' && est.size > 0 && !/\.pdf$/i.test(est.name || '')) {
      return c.redirect('/applications/new?error=estimate_pdf_only')
    }
  }

  // 元請: 見積書必須チェック
  if (!fromMotoukeId && body.payment_target === 'td' && body.td_type === 'motouke') {
    const est = body.estimate as File | undefined
    if (!(est && typeof est === 'object' && est.size > 0)) {
      return c.redirect('/applications/new?error=estimate_required')
    }
  }

  // ファイル保存（R2）
  const fileKeys: Record<string, string> = {}
  const fileNames: Record<string, string> = {}

  // inbox引き継ぎ: 受付ID から DB の添付を取得（画面から送られた値は信用しない）
  //   受付由来の請求書は差し替え不可・追加不可 → 請求書(invoice1〜6)のアップロードは無視する
  const inboxIdForFiles = body.inbox_id ? parseInt(body.inbox_id) : null
  const inboxRowForFiles = inboxIdForFiles
    ? await db.prepare('SELECT attachment_key, attachment_name, attachment2_key, attachment2_name, attachment3_key, attachment3_name FROM invoice_inbox WHERE id = ?').bind(inboxIdForFiles).first() as any
    : null
  const inboxAttachmentKey = inboxRowForFiles?.attachment_key || null
  const inboxAttachmentName = inboxRowForFiles?.attachment_name || null
  const invoiceLocked = !!inboxAttachmentKey

  // 委託内時に動的追加された invoice3〜invoice6 も保存対象に含める（最大5枠 invoice2〜invoice6）
  // estimate: 元請時のみ任意添付される見積書（1枚）
  for (const fileKey of ['invoice1', 'invoice2', 'invoice3', 'invoice4', 'invoice5', 'invoice6', 'other1', 'other2', 'estimate']) {
    const file = body[fileKey] as File | undefined
    const skipUpload = invoiceLocked && fileKey.startsWith('invoice')
    if (file && typeof file === 'object' && file.size > 0 && !skipUpload) {
      const ext = file.name.split('.').pop()
      const key = `attachments/${appNumber}/${fileKey}.${ext}`
      await c.env.R2.put(key, await file.arrayBuffer(), {
        httpMetadata: { contentType: file.type }
      })
      fileKeys[fileKey] = key
      fileNames[fileKey] = file.name
    } else if (fileKey === 'invoice1' && inboxAttachmentKey && !fileKeys['invoice1']) {
      // inbox引き継ぎファイルをinvoice1として使用
      fileKeys['invoice1'] = inboxAttachmentKey
      fileNames['invoice1'] = inboxAttachmentName || 'invoice.pdf'
    } else if (fileKey === 'other1' && inboxRowForFiles?.attachment2_key && !fileKeys['other1']) {
      // 受付の2つ目のPDF → その他資料①
      fileKeys['other1'] = inboxRowForFiles.attachment2_key
      fileNames['other1'] = inboxRowForFiles.attachment2_name || 'document2.pdf'
    } else if (fileKey === 'other2' && inboxRowForFiles?.attachment3_key && !fileKeys['other2']) {
      // 受付の3つ目のPDF → その他資料②
      fileKeys['other2'] = inboxRowForFiles.attachment3_key
      fileNames['other2'] = inboxRowForFiles.attachment3_name || 'document3.pdf'
    } else if (fileKey === 'invoice1' && motoukeKumiaiAtt && !fileKeys['invoice1']) {
      // 元請セット申請B: 管理組合宛請求書PDFをinvoice1として引き継ぐ
      fileKeys['invoice1'] = motoukeKumiaiAtt.file_key
      fileNames['invoice1'] = motoukeKumiaiAtt.file_name
    }
  }

  // 元請セット申請Bの場合: 支払先・金額を元申請の情報で上書き
  const effectivePaymentTarget = fromMotoukeId ? 'kumiai' : body.payment_target
  // 手数料の三択(amount/rate/none)に応じて budget_amount / commission_rate を決定
  //   - amount: budget_amount = 入力値, commission_rate = NULL
  //   - rate:   budget_amount = 0,      commission_rate = 入力値
  //   - none:   budget_amount = 0,      commission_rate = NULL
  //   - TD/元請B: 従来ロジックで自動計算 (fee_type 無関係)
  const feeType = body.fee_type
  const rawBudget = parseInt(String(body.budget_amount || '0').replace(/,/g, '')) || 0
  const rawCommission = body.commission_rate !== '' && body.commission_rate != null
    ? parseFloat(body.commission_rate) : null

  let effectiveBudgetAmount: number
  let effectiveCommissionRate: number | null
  if (fromMotoukeId) {
    // 元請セット申請B: 元申請の金額をそのまま使用
    effectiveBudgetAmount = motoukeSource?.kumiai_amount || 0
    effectiveCommissionRate = null
  } else if (body.payment_target === 'td') {
    // 会社(TD): 従来通り（画面上、手数料欄は非表示）
    effectiveBudgetAmount = rawBudget
    effectiveCommissionRate = rawCommission
  } else if (feeType === 'amount') {
    effectiveBudgetAmount = rawBudget
    effectiveCommissionRate = null
  } else if (feeType === 'rate') {
    effectiveBudgetAmount = 0
    effectiveCommissionRate = rawCommission
  } else {
    // 'none' またはフォールバック
    effectiveBudgetAmount = 0
    effectiveCommissionRate = null
  }
  const effectiveTdType = fromMotoukeId ? null : (body.td_type || null)
  // 手数料の種別を記録（「規定の通り」と「なし」はどちらも金額0のため、種別で見分ける）
  const storedFeeType = (fromMotoukeId || body.payment_target === 'td') ? null
    : (['amount', 'rate', 'none', 'regulation'].includes(String(feeType)) ? String(feeType) : null)

  // === テスト申請フラグ判定 ===
  // 元請セット申請Bの場合、元申請のis_testを引き継ぐ
  // それ以外は、申請者本人のtest_mode（管理者のみ）で判定
  let isTestFlag = 0
  if (fromMotoukeId && motoukeSource) {
    isTestFlag = motoukeSource.is_test ? 1 : 0
  } else if (user.is_admin && user.test_mode === 1) {
    isTestFlag = 1
  }

  // 申請を保存
  const result = await db.prepare(`
    INSERT INTO applications (
      application_number, title, mansion_id, applicant_id, circulation_start_date,
      payment_target, account_item, td_type, kumiai_amount, gyosha_amount, budget_amount,
      commission_rate, remarks, status, current_step, resubmit_count, original_application_id, is_test, fee_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'circulating', 1, 0, ?, ?, ?)
  `).bind(
    appNumber,
    body.title || '',
    mansionId,
    user.uid,
    body.circulation_start_date,
    effectivePaymentTarget,
    body.account_item || null,
    effectiveTdType,
    body.kumiai_amount ? parseInt(String(body.kumiai_amount).replace(/,/g, '')) : null,
    body.gyosha_amount ? parseInt(String(body.gyosha_amount).replace(/,/g, '')) : null,
    effectiveBudgetAmount,
    effectiveCommissionRate,
    body.remarks || null,
    fromMotoukeId,
    isTestFlag,
    storedFeeType
  ).run()

  const appId = result.meta.last_row_id

  // 添付ファイル保存
  for (const [fk, key] of Object.entries(fileKeys)) {
    await db.prepare(
      'INSERT INTO attachments (application_id, file_type, file_name, file_key) VALUES (?, ?, ?, ?)'
    ).bind(appId, fk, fileNames[fk], key).run()
  }

  // 請求業者：画面の値を保存。空なら受付の業者名を使う（読み取りは金額と一緒に行う）
  {
    const ven = vendorFromBody(body)
    if (ven.vendor) {
      await db.prepare('UPDATE applications SET vendor_name = ?, vendor_status = ? WHERE id = ?').bind(ven.vendor, ven.status, appId).run()
    } else if (inboxIdForFiles) {
      const iv = await db.prepare('SELECT vendor_name, vendor_status FROM invoice_inbox WHERE id = ?').bind(inboxIdForFiles).first() as any
      if (iv?.vendor_name) await db.prepare('UPDATE applications SET vendor_name = ?, vendor_status = ? WHERE id = ?').bind(iv.vendor_name, iv.vendor_status || 'ok', appId).run()
    }
  }
  // 請求金額（税込）：画面の値を保存。空なら、受付で読み取り中ならそれを待ち、そうでなければ請求書①を裏で読む
  {
    const amt = amountFromBody(body)
    if (amt.amount != null) {
      await db.prepare('UPDATE applications SET invoice_amount = ?, amount_status = ? WHERE id = ?').bind(amt.amount, amt.status, appId).run()
    } else if (fromMotoukeId && motoukeSource?.kumiai_amount) {
      await db.prepare(`UPDATE applications SET invoice_amount = ?, amount_status = 'manual' WHERE id = ?`).bind(motoukeSource.kumiai_amount, appId).run()
    } else {
      const inboxAmt = inboxIdForFiles ? await db.prepare('SELECT invoice_amount, amount_status FROM invoice_inbox WHERE id = ?').bind(inboxIdForFiles).first() as any : null
      if (inboxAmt?.invoice_amount != null) {
        await db.prepare('UPDATE applications SET invoice_amount = ?, amount_status = ? WHERE id = ?').bind(inboxAmt.invoice_amount, inboxAmt.amount_status || 'ok', appId).run()
      } else if (inboxAmt?.amount_status !== 'reading') {
        runInBackground(c, () => readAppAmount(c.env, Number(appId)))
      }
    }
    // 金額は入ったが業者名がまだ（受付で読み取り中でない）なら、業者名を裏で読む
    const cur = await db.prepare('SELECT invoice_amount, amount_status, vendor_status FROM applications WHERE id = ?').bind(appId).first() as any
    const inboxReading = inboxIdForFiles ? await db.prepare(`SELECT 1 FROM invoice_inbox WHERE id = ? AND (amount_status = 'reading' OR vendor_status = 'reading')`).bind(inboxIdForFiles).first() : null
    if (cur && cur.amount_status !== 'reading' && cur.amount_status != null && !cur.vendor_status && !inboxReading) {
      runInBackground(c, () => readAppVendor(c.env, Number(appId)))
    }
  }

  // 回覧ステップ作成（フォームの選択値を優先）
  // 元請セット申請Bの場合、支払先=kumiai + マンション会計の短縮フロー
  const reviewerStep1 = body.reviewer_step1 ? parseInt(body.reviewer_step1) : null
  const reviewerStep2 = body.reviewer_step2 ? parseInt(body.reviewer_step2) : null
  const reviewerStep3 = body.reviewer_step3 ? parseInt(body.reviewer_step3) : null
  // 請求書受付(本橋さん等の業務管理課から回ってきた案件)を「担当者/上司」が申請する場合は
  // ①上長(Step1)を飛ばして ②業務管理課 から回覧開始
  const inboxIdFromBody = body.inbox_id ? parseInt(body.inbox_id) : null
  let skipStep1 = false
  if (inboxIdFromBody && user.role === 'front_supervisor') {
    const inboxRow = await db.prepare('SELECT id FROM invoice_inbox WHERE id = ?').bind(inboxIdFromBody).first()
    skipStep1 = !!inboxRow
  }
  await createCirculationSteps(db, appId as number, user.uid, effectivePaymentTarget, mansionId, reviewerStep1, reviewerStep2, reviewerStep3, isTestFlag === 1, skipStep1)

  // 最初の承認者（最小のステップ番号）にメール通知 + current_step を合わせる
  const firstStep = await db.prepare(
    'SELECT cs.*, u.email, u.name FROM circulation_steps cs JOIN users u ON cs.reviewer_id = u.id WHERE cs.application_id = ? ORDER BY cs.step_number ASC LIMIT 1'
  ).bind(appId).first() as any
  if (firstStep && firstStep.step_number !== 1) {
    await db.prepare('UPDATE applications SET current_step = ? WHERE id = ?').bind(firstStep.step_number, appId).run()
  }

  // inbox引き継ぎの場合、invoice_inboxのstatusをappliedに更新（DB更新なのでawaitで確実に）
  if (inboxIdFromBody) {
    const now = new Date().toISOString()
    await db.prepare(
      'UPDATE invoice_inbox SET status = ?, application_id = ?, updated_at = ? WHERE id = ? AND status = ?'
    ).bind('applied', appId, now, inboxIdFromBody, 'pending').run()
  }

  // === 承認者への通知はバックグラウンドで送信（外部API待ちで画面遷移が遅くならないようにするため）===
  if (firstStep) {
    const appUrl = `${new URL(c.req.url).origin}/applications/${appId}`
    runInBackground(c, async () => {
      await sendNotification(db, 'review_request', firstStep.reviewer_id, {
        appNumber, title: body.title, applicantName: user.name, appUrl,
        isTest: isTestFlag === 1
      })
      await db.prepare(
        'INSERT INTO notification_logs (application_id, recipient_id, notification_type, email_to, subject, status) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(appId, firstStep.reviewer_id, 'review_request', firstStep.email,
        (isTestFlag === 1 ? '[TEST] ' : '') + buildMailSubject('review_request', appNumber), 'sent'
      ).run()
    })
  }

  // 一覧画面へリダイレクト + 成功トースト用パラメータ付与
  return c.redirect(`/applications?created=${encodeURIComponent(appNumber)}`)
})

// 回覧ステップ作成関数
async function createCirculationSteps(
  db: D1Database,
  appId: number,
  applicantId: number,
  paymentTarget: string,
  mansionId: number | null,
  step1UserId: number | null = null,
  step2UserId: number | null = null,
  step3UserId: number | null = null,
  isTestMode: boolean = false,
  skipStep1: boolean = false
) {
  // Step1: フォーム指定 → なければ直属上長（skipStep1 時は作成しない）
  let s1 = skipStep1 ? null : step1UserId
  if (!s1 && !skipStep1) {
    const supervisor = await db.prepare(
      'SELECT supervisor_id FROM users WHERE id = ?'
    ).bind(applicantId).first() as any
    s1 = supervisor?.supervisor_id || null
  }
  if (s1) {
    await db.prepare(
      'INSERT INTO circulation_steps (application_id, step_number, reviewer_id, status) VALUES (?, 1, ?, "pending")'
    ).bind(appId, s1).run()
  }

  // Step2: 本橋(030)・高橋(139)以外が指定された場合は無効とし、本橋を採用
  //        （テストモード時のみ 山崎(049) も許可）
  let s2 = step2UserId
  if (s2) {
    const allowedNums = isTestMode ? "('030','139','049')" : "('030','139')"
    const allowed = await db.prepare(
      `SELECT id FROM users WHERE id = ? AND employee_number IN ${allowedNums} AND is_active = 1`
    ).bind(s2).first()
    if (!allowed) s2 = null
  }
  if (!s2) {
    // 本橋（employee_number=030）を優先的に選択
    const motohashi = await db.prepare(
      "SELECT id FROM users WHERE employee_number = '030' AND is_active = 1 LIMIT 1"
    ).first() as any
    if (motohashi) {
      s2 = motohashi.id
    } else {
      const opStaff = await db.prepare(
        'SELECT user_id FROM operations_staff WHERE is_primary = 1 LIMIT 1'
      ).first() as any
      s2 = opStaff?.user_id || null
    }
  }
  if (s2) {
    await db.prepare(
      'INSERT INTO circulation_steps (application_id, step_number, reviewer_id, status) VALUES (?, 2, ?, "pending")'
    ).bind(appId, s2).run()
  }

  // Step3: フォーム指定 → なければ支払先で自動
  let s3 = step3UserId
  if (!s3) {
    if (paymentTarget === 'kumiai' && mansionId) {
      const mansion = await db.prepare(
        'SELECT accounting_user_id FROM mansions WHERE id = ?'
      ).bind(mansionId).first() as any
      s3 = mansion?.accounting_user_id || null
    } else {
      const honsha = await db.prepare(
        'SELECT user_id FROM honsha_staff LIMIT 1'
      ).first() as any
      s3 = honsha?.user_id || null
    }
  }
  if (s3) {
    await db.prepare(
      'INSERT INTO circulation_steps (application_id, step_number, reviewer_id, status) VALUES (?, 3, ?, "pending")'
    ).bind(appId, s3).run()
  }
}

// 申請詳細
applications.get('/:id', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const id = c.req.param('id')

  const app = await db.prepare(`
    SELECT a.*, m.name as mansion_name, m.mansion_number as mansion_number, u.name as applicant_name, u.email as applicant_email
    FROM applications a
    LEFT JOIN mansions m ON a.mansion_id = m.id
    LEFT JOIN users u ON a.applicant_id = u.id
    WHERE a.id = ?
  `).bind(id).first() as any

  if (!app) return c.notFound()

  const steps = await db.prepare(`
    SELECT cs.*, u.name as reviewer_name, u.role as reviewer_role
    FROM circulation_steps cs
    JOIN users u ON cs.reviewer_id = u.id
    WHERE cs.application_id = ?
    ORDER BY cs.step_number
  `).bind(id).all()

  const attachments = await db.prepare(
    'SELECT * FROM attachments WHERE application_id = ?'
  ).bind(id).all()

  // 自分がレビュアーの保留ステップを確認
  const myHoldStep = (steps.results as any[]).find(
    s => s.reviewer_id === user.uid && s.status === 'on_hold'
  )

  // 自分に承認依頼が来ている（現在の承認担当）ステップを確認
  const myPendingStep = (steps.results as any[]).find(
    s => s.reviewer_id === user.uid && s.status === 'pending' && s.step_number === app.current_step
  )

  const stepLabels: Record<number, string> = { 1: '上長', 2: '業務管理課', 3: '最終承認者' }

  // タイムライン用ヘルパー
  const timelineItemClass = (status: string, isCurrent: boolean) => {
    if (status === 'approved') return { dot: 'bg-green-500 border-green-500', card: 'bg-green-50 border-green-200', text: 'text-green-700' }
    if (status === 'rejected') return { dot: 'bg-red-500 border-red-500', card: 'bg-red-50 border-red-200', text: 'text-red-700' }
    if (status === 'returned') return { dot: 'bg-orange-500 border-orange-500', card: 'bg-orange-50 border-orange-200', text: 'text-orange-700' }
    if (status === 'recalled') return { dot: 'bg-gray-500 border-gray-500', card: 'bg-gray-50 border-gray-300', text: 'text-gray-700' }
    if (status === 'on_hold') return { dot: 'bg-yellow-400 border-yellow-400', card: 'bg-yellow-50 border-yellow-200', text: 'text-yellow-700' }
    if (isCurrent) return { dot: 'bg-[#396999] border-[#396999]', card: 'bg-[#EEF4FA] border-[#AECBE5]', text: 'text-[#2E5580]' }
    return { dot: 'bg-gray-300 border-gray-300', card: 'bg-gray-50 border-gray-200', text: 'text-gray-400' }
  }
  const statusLabel: Record<string, string> = {
    approved: '承認済', rejected: '否決', returned: '差し戻し', recalled: '申請者が取消', on_hold: '保留中', pending: '待機中'
  }

  const isApplicant = app.applicant_id === user.uid
  const isRejected = app.status === 'rejected'
  const isReturned = app.status === 'returned'

  // === 元請セット申請の相互リンク情報 ===
  // 申請A の場合: 後続申請Bの情報を取得
  let motoukeSuccessorB: any = null
  let motoukeKumiaiUploaded = false
  let motoukeKumiaiAtt: any = null  // バナー内でPDFプレビューを表示するために保持
  if (app.payment_target === 'td' && app.td_type === 'motouke') {
    motoukeSuccessorB = await db.prepare(`
      SELECT id, application_number, status FROM applications
      WHERE original_application_id = ? ORDER BY id DESC LIMIT 1
    `).bind(id).first() as any
    motoukeKumiaiAtt = await db.prepare(
      'SELECT id, file_name FROM attachments WHERE application_id = ? AND file_type = ? LIMIT 1'
    ).bind(id, 'kumiai_invoice').first() as any
    motoukeKumiaiUploaded = !!motoukeKumiaiAtt
  }
  // 申請B の場合: 元申請Aの情報を取得
  let motoukeSourceA: any = null
  if (app.original_application_id) {
    motoukeSourceA = await db.prepare(`
      SELECT id, application_number, status FROM applications WHERE id = ?
    `).bind(app.original_application_id).first() as any
  }

  // === 差し戻し・否決からの再申請の後続情報を取得 ===
  // この申請が差し戻し/否決状態で、既に後続の再申請が作成されているかを判定
  let resubmitSuccessor: any = null
  if (isReturned || isRejected) {
    resubmitSuccessor = await db.prepare(`
      SELECT id, application_number, status, created_at FROM applications
      WHERE original_application_id = ? ORDER BY id DESC LIMIT 1
    `).bind(id).first() as any
  }

  // 取消できるか：申請者本人・回覧中/保留中・後続の申請（元請B／再申請）が無い
  let canRecall = false
  let recallWaitingName = ''
  if (isApplicant && (app.status === 'circulating' || app.status === 'on_hold')) {
    const succ = await db.prepare('SELECT 1 FROM applications WHERE original_application_id = ? LIMIT 1').bind(id).first()
    canRecall = !succ
    const cur = (steps.results as any[]).find(s => s.step_number === app.current_step && (s.status === 'pending' || s.status === 'on_hold'))
    recallWaitingName = cur?.reviewer_name || ''
  }

  // 添付の差し替え：差し替えできる添付と、やり直しになるかどうか
  const replHasSuccessor = !!(await db.prepare('SELECT 1 FROM applications WHERE original_application_id = ? LIMIT 1').bind(id).first())
  // プレビュー中は「本人ならボタンが出るか」で判定し、ボタンは押せない状態で見せる
  const replPreview = !!(user.preview_role || user.preview_user)
  const replAtts = ((attachments.results || []) as any[]).map((a: any) => ({ ...a, block: replaceBlockReason(user, app, a, replHasSuccessor, true) }))
  const replCanAny = replAtts.some((a: any) => !a.block) && (isApplicant || user.is_admin || user.role === 'operations')
  const replOk: Record<string, boolean> = {}
  if (replCanAny) for (const a of replAtts) if (!a.block) replOk[String(a.id)] = true
  const replApproved = ((steps.results || []) as any[]).filter((s: any) => s.status === 'approved')
  const replWillRestart = (app.status === 'circulating' || app.status === 'on_hold') && replApproved.length > 0
  const replHistory = ((await db.prepare('SELECT * FROM attachment_replacements WHERE application_id = ? ORDER BY id DESC').bind(id).all()).results || []) as any[]

  // クエリパラメータからのフラッシュメッセージ
  const deleteError = (c.req.query('delete_error') || '').replace(/[<>&"']/g, (ch) =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] as string))
  const flashMotouke = c.req.query('motouke_remind') || c.req.query('motouke_dup')
  let motoukeFlash = ''
  if (c.req.query('motouke_remind') === 'ok') {
    motoukeFlash = `<div class="bg-green-50 border border-green-200 text-green-700 text-sm px-4 py-3 rounded-lg">✅ 申請者へ「承認・回覧開始」のお知らせを再送信しました</div>`
  } else if (c.req.query('motouke_remind') === 'already') {
    motoukeFlash = `<div class="bg-yellow-50 border border-yellow-200 text-yellow-700 text-sm px-4 py-3 rounded-lg">⚠️ 既に承認・回覧が開始されています</div>`
  } else if (c.req.query('motouke_remind') === 'no_pdf') {
    motoukeFlash = `<div class="bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3 rounded-lg">❌ 管理組合宛の請求書がまだ添付されていないため、お知らせを送信できません</div>`
  } else if (c.req.query('motouke_dup') === '1') {
    motoukeFlash = `<div class="bg-blue-50 border border-blue-200 text-blue-700 text-sm px-4 py-3 rounded-lg">ℹ️ この元請の管理組合宛請求書は既に回覧が開始されています。既存の申請ページを表示しています。</div>`
  } else if (c.req.query('motouke_b_created') === '1') {
    motoukeFlash = `<div class="bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm px-4 py-3 rounded-lg">✅ 管理組合宛の請求書の回覧を開始しました！上長へ通知を送信しました。</div>`
  }

  const content = `
    ${deleteError ? `<div class="mb-4 bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-2.5 rounded-lg">⚠️ ${deleteError}</div>` : ''}
    ${c.req.query('memo_saved') ? `<div class="mb-4 bg-green-50 border border-green-200 text-green-700 text-sm px-4 py-2.5 rounded-lg">✅ 承認メモを保存しました</div>` : ''}
    ${c.req.query('marked_test') ? `<div class="mb-4 bg-yellow-50 border border-yellow-200 text-yellow-800 text-sm px-4 py-2.5 rounded-lg">🧪 テスト申請扱いにしました。必要なら右上の「🗑 テスト申請を削除」で削除できます。</div>` : ''}
    ${c.req.query('recalled') ? `<div class="mb-4 bg-gray-50 border border-gray-300 text-gray-700 text-sm px-4 py-2.5 rounded-lg">↩ 申請を取り消しました。確認待ちだった人にお知らせしました。「編集して再申請する」で直して出し直せます。</div>` : ''}
    ${c.req.query('recall_blocked') ? `<div class="mb-4 bg-yellow-50 border border-yellow-200 text-yellow-800 text-sm px-4 py-2.5 rounded-lg">⚠️ この申請は申請者が取り消したため、確認の操作はできません。</div>` : ''}
    ${c.req.query('replaced') ? `<div id="replace-done" class="mb-4 bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm px-4 py-2.5 rounded-lg">📎 添付を差し替えました。${c.req.query('restarted') ? 'すでに承認した人がいたため、回覧を最初からやり直しました（最初の確認者にお知らせしました）。' : (app.status === 'circulating' || app.status === 'on_hold') ? '今の確認者にお知らせしました。' : (isApplicant ? '再申請するときは、差し替えたファイルが引き継がれます。' : '申請者にお知らせしました。再申請すると、差し替えたファイルが引き継がれます。')}</div>` : ''}
    ${c.req.query('replace_error') ? `<div class="mb-4 bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-2.5 rounded-lg">⚠️ ${escAttr(c.req.query('replace_error'))}</div>` : ''}
    ${c.req.query('withdrawn') ? `<div class="mb-4 bg-gray-50 border border-gray-200 text-gray-700 text-sm px-4 py-2.5 rounded-lg">🚫 この申請を取り下げました。申請一覧の初期表示には出なくなります。</div>` : ''}
    ${app.status === 'withdrawn' ? `<div class="mb-4 bg-gray-100 border border-gray-300 text-gray-700 text-sm px-4 py-3 rounded-lg">🚫 この申請は申請者が取り下げました${app.withdrawn_at ? `（${jst(app.withdrawn_at)}）` : ''}。</div>` : ''}
    <div class="space-y-6 max-w-3xl">
      ${motoukeFlash}

      <!-- ★案A: 差し戻し中 or 否決 の申請者向け目立つ通知バー（ページ最上部） -->
      <!-- 後続の再申請が既に作成されている場合は「再申請済」の案内に切り替え -->
      ${isApplicant && isReturned && !resubmitSuccessor ? `
      <div class="bg-gradient-to-r from-orange-100 to-orange-50 border-2 border-orange-400 rounded-xl p-5 shadow-md">
        <div class="flex items-center justify-between gap-4 flex-wrap">
          <div class="flex items-start gap-3 flex-1 min-w-0">
            <span class="text-3xl leading-none">↩</span>
            <div class="min-w-0">
              <p class="text-base font-bold text-orange-900">${app.recalled_at ? 'この申請を取り消しました' : 'この申請は差し戻されました'}</p>
              <p class="text-xs text-orange-700 mt-0.5">内容（金額・請求書・添付・備考など）を修正して再申請してください。${app.recalled_at ? '出し直さない場合は「取り下げる」で終わりにできます。' : ''}</p>
            </div>
          </div>
          <div class="flex items-center gap-2 flex-wrap">
          <a href="/applications/new?resubmit_id=${id}"
            class="inline-flex items-center gap-2 bg-orange-500 hover:bg-orange-600 text-white font-bold px-6 py-3 rounded-lg shadow transition text-sm whitespace-nowrap">
            ✏ 編集して再申請する →
          </a>
          <form id="withdraw" method="POST" action="/applications/${id}/withdraw"
                onsubmit="return confirm('この申請を取り下げますか？\\n\\n・試しに出した申請や、出し直さない申請に使います\\n・取り下げると、申請一覧の初期表示には出なくなります\\n・取り下げた申請は再申請できません')">
            <button type="submit" class="inline-flex items-center gap-1 bg-white border border-gray-300 text-gray-600 hover:bg-gray-50 font-semibold px-4 py-3 rounded-lg transition text-sm whitespace-nowrap">🚫 取り下げる</button>
          </form>
          </div>
        </div>
      </div>
      ` : ''}
      ${isApplicant && isRejected && !resubmitSuccessor ? `
      <div class="bg-gradient-to-r from-red-100 to-red-50 border-2 border-red-400 rounded-xl p-5 shadow-md">
        <div class="flex items-center justify-between gap-4 flex-wrap">
          <div class="flex items-start gap-3 flex-1 min-w-0">
            <span class="text-3xl leading-none">❌</span>
            <div class="min-w-0">
              <p class="text-base font-bold text-red-900">この申請は否決されました</p>
              <p class="text-xs text-red-700 mt-0.5">内容を確認・修正して再提出できます。</p>
            </div>
          </div>
          <div class="flex items-center gap-2 flex-wrap">
          <a href="/applications/new?resubmit_id=${id}"
            class="inline-flex items-center gap-2 bg-red-500 hover:bg-red-600 text-white font-bold px-6 py-3 rounded-lg shadow transition text-sm whitespace-nowrap">
            ✏ 編集して再提出する →
          </a>
          <form id="withdraw" method="POST" action="/applications/${id}/withdraw"
                onsubmit="return confirm('この申請を取り下げますか？\\n\\n・試しに出した申請や、出し直さない申請に使います\\n・取り下げると、申請一覧の初期表示には出なくなります\\n・取り下げた申請は再申請できません')">
            <button type="submit" class="inline-flex items-center gap-1 bg-white border border-gray-300 text-gray-600 hover:bg-gray-50 font-semibold px-4 py-3 rounded-lg transition text-sm whitespace-nowrap">🚫 取り下げる</button>
          </form>
          </div>
        </div>
      </div>
      ` : ''}
      <!-- 申請者による取消（回覧中・保留中の申請を、完了前に自分の手元へ戻す） -->
      ${canRecall ? `
      <details id="recall" class="bg-white border border-gray-300 rounded-xl shadow-sm" ${c.req.query('recall_error') ? 'open' : ''}>
        <summary class="px-5 py-3 cursor-pointer select-none flex items-center gap-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 rounded-xl">
          <span>↩ 取消</span>
        </summary>
        <form method="POST" action="/applications/${id}/recall" class="px-5 pb-5 pt-1 space-y-3"
              onsubmit="return confirmRecall(this)">
          <ul class="text-xs text-gray-600 list-disc list-inside space-y-0.5">
            <li>取り消すと回覧が止まり、申請があなたの手元に戻ります（差し戻されたときと同じ状態）</li>
            <li>「編集して再申請」で、添付などを直して出し直せます。出し直さない場合は「取り下げる」で終わりにできます</li>
            <li>今確認待ちの人${recallWaitingName ? `（<strong>${escAttr(recallWaitingName)}</strong>さん）` : ''}に、取り消したことをお知らせします</li>
          </ul>
          ${c.req.query('recall_error') ? `<p class="text-xs text-red-600 font-semibold">⚠️ ${escAttr(c.req.query('recall_error'))}</p>` : ''}
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-1">取消の理由 <span class="text-red-500">*</span></label>
            <textarea name="recall_reason" required maxlength="500" rows="2"
              class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none resize-none"
              placeholder="例：添付した見積の組合名が違っていたため"></textarea>
          </div>
          <button type="submit" class="inline-flex items-center gap-1 bg-gray-700 hover:bg-gray-800 text-white font-semibold px-5 py-2.5 rounded-lg transition text-sm">取消</button>
        </form>
        <script>
          function confirmRecall(f) {
            const r = (f.recall_reason.value || '').trim();
            if (!r) { alert('取消の理由を入力してください'); return false; }
            return confirm('この申請を取り消しますか？\\n\\n理由：' + r + '\\n\\n・回覧が止まり、申請があなたの手元に戻ります\\n・確認待ちの人にお知らせします');
          }
        </script>
      </details>
      ` : ''}

      <!-- 添付の差し替え：添付ファイル欄の「🔁 差し替え」から開くポップアップ -->
      ${replCanAny && !replPreview ? `
      <div id="replace-modal" class="hidden fixed inset-0 z-50 bg-black/40 items-center justify-center p-4">
        <form method="POST" action="/applications/${id}/replace-attachment" enctype="multipart/form-data" id="replace-form"
              class="bg-white rounded-xl shadow-xl w-full max-w-3xl max-h-[94vh] flex flex-col overflow-hidden">
          <div class="flex-1 min-h-0 overflow-auto p-5 space-y-3">
          <input type="hidden" name="attachment_id" id="replace-att-id">
          <div class="flex items-start justify-between gap-3">
            <h3 class="text-lg font-bold text-gray-800">🔁 <span id="replace-label"></span> を差し替える</h3>
            <button type="button" onclick="closeReplace()" class="text-gray-400 hover:text-gray-600 text-2xl leading-none">×</button>
          </div>
          <p class="text-sm text-gray-600">今のファイル：<span id="replace-old" class="font-semibold text-gray-800"></span></p>
          <label id="replace-drop" class="block border-2 border-dashed border-[#AECBE5] rounded-xl p-4 text-center cursor-pointer hover:bg-[#EEF4FA] transition">
            <input type="file" name="file" id="replace-file" accept=".pdf,.jpg,.jpeg,.png" class="hidden">
            <span id="replace-pick" class="text-[#396999] font-semibold">📂 新しいファイルを選ぶ</span>
            <span class="block text-xs text-gray-400 mt-1">PDF・JPG・PNG（10MBまで）</span>
          </label>
          <div id="replace-preview" class="hidden border border-gray-200 rounded-lg overflow-hidden bg-gray-50" style="height: max(200px, calc(94vh - 400px));">
            <iframe id="replace-frame" class="w-full h-full" title="新しいファイル"></iframe>
            <div id="replace-imgwrap" class="hidden w-full h-full overflow-auto"><img id="replace-img" class="max-w-full mx-auto" alt="新しいファイル"></div>
          </div>
          <label class="block">
            <span class="text-xs text-gray-500">ひとこと（任意）</span>
            <input name="reason" maxlength="300" placeholder="例：宛名を直してもらった請求書に差し替え" class="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm">
          </label>
          <p class="text-xs ${replWillRestart ? 'text-orange-700 bg-orange-50 border-orange-200' : 'text-gray-600 bg-gray-50 border-gray-200'} border rounded-lg px-3 py-2">
            ${replWillRestart
              ? `⚠ すでに承認した人（${replApproved.map((s: any) => escAttr(s.reviewer_name)).join('・')}さん）がいるため、差し替えると<b>回覧は最初からやり直し</b>になります。`
              : (app.status === 'circulating' || app.status === 'on_hold') ? '差し替えると、今の確認者にお知らせが届きます。'
              : '差し替えたあと「✏ 編集して再申請する」で出し直してください（差し替えたファイルが引き継がれます）。'}
            元のファイルは履歴に残ります。
          </p>
          </div>
          <div id="replace-footer" class="flex justify-end gap-2 px-5 py-3 border-t border-gray-100 bg-white">
            <button type="button" onclick="closeReplace()" class="px-4 py-2 rounded-lg border border-gray-300 text-sm text-gray-600 hover:bg-gray-50">やめる</button>
            <button type="submit" id="replace-submit" disabled class="px-5 py-2 rounded-lg bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed">🔁 差し替える</button>
          </div>
        </form>
      </div>
      <script>
        (function () {
          var modal = document.getElementById('replace-modal')
          var fileIn = document.getElementById('replace-file')
          var pick = document.getElementById('replace-pick')
          var prev = document.getElementById('replace-preview')
          var frame = document.getElementById('replace-frame')
          var imgWrap = document.getElementById('replace-imgwrap')
          var img = document.getElementById('replace-img')
          var submit = document.getElementById('replace-submit')
          var curType = '', blobUrl = ''
          function reset() {
            fileIn.value = ''; submit.disabled = true; prev.classList.add('hidden')
            frame.src = 'about:blank'; img.src = ''
            if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = '' }
            pick.textContent = '📂 新しいファイルを選ぶ'
          }
          window.openReplace = function (btn) {
            reset()
            curType = btn.getAttribute('data-type') || ''
            document.getElementById('replace-att-id').value = btn.getAttribute('data-id')
            document.getElementById('replace-label').textContent = btn.getAttribute('data-label')
            document.getElementById('replace-old').textContent = btn.getAttribute('data-name')
            fileIn.setAttribute('accept', curType === 'estimate' ? '.pdf' : '.pdf,.jpg,.jpeg,.png')
            modal.classList.remove('hidden'); modal.classList.add('flex')
          }
          window.closeReplace = function () { reset(); modal.classList.add('hidden'); modal.classList.remove('flex') }
          modal.addEventListener('click', function (e) { if (e.target === modal) window.closeReplace() })
          fileIn.addEventListener('change', function () {
            var f = fileIn.files && fileIn.files[0]
            if (!f) { reset(); return }
            var nm = String(f.name || '').toLowerCase()
            var isPdf = nm.slice(-4) === '.pdf'
            var isImg = nm.slice(-4) === '.jpg' || nm.slice(-5) === '.jpeg' || nm.slice(-4) === '.png'
            if (curType === 'estimate' && !isPdf) { alert('見積書はPDFだけ添付できます'); reset(); return }
            if (!isPdf && !isImg) { alert('PDF・JPG・PNGのファイルを選んでください'); reset(); return }
            if (f.size > 10 * 1024 * 1024) { alert('ファイルが大きすぎます（10MBまで）'); reset(); return }
            if (blobUrl) URL.revokeObjectURL(blobUrl)
            blobUrl = URL.createObjectURL(f)
            pick.textContent = '✓ ' + f.name + '（選び直す）'
            prev.classList.remove('hidden')
            if (isPdf) { imgWrap.classList.add('hidden'); frame.classList.remove('hidden'); frame.src = blobUrl }
            else { frame.classList.add('hidden'); frame.src = 'about:blank'; imgWrap.classList.remove('hidden'); img.src = blobUrl }
            submit.disabled = false
          })
          document.getElementById('replace-form').addEventListener('submit', function (e) {
            if (!fileIn.files || !fileIn.files.length) { e.preventDefault(); return }
            ${replWillRestart ? "if (!confirm('差し替えると回覧は最初からやり直しになります。よろしいですか？')) { e.preventDefault(); return }" : ''}
            submit.disabled = true; submit.textContent = '差し替えています…'
          })
        })()
      </script>
      ` : ''}

      <!-- 再申請済の案内（後続申請へのリンク） -->
      ${(isReturned || isRejected) && resubmitSuccessor ? `
      <div class="bg-gradient-to-r from-emerald-50 to-white border-2 border-emerald-300 rounded-xl p-5 shadow-sm">
        <div class="flex items-center justify-between gap-4 flex-wrap">
          <div class="flex items-start gap-3 flex-1 min-w-0">
            <span class="text-3xl leading-none">✅</span>
            <div class="min-w-0">
              <p class="text-base font-bold text-emerald-800">この申請は${isReturned ? '再申請済' : '再提出済'}です</p>
              <p class="text-xs text-emerald-700 mt-0.5">
                後続申請: <a href="/applications/${resubmitSuccessor.id}" class="font-mono underline hover:text-emerald-900">${resubmitSuccessor.application_number}</a>
                <span class="ml-2 text-emerald-600">(${resubmitSuccessor.status === 'circulating' ? '回覧中' : resubmitSuccessor.status === 'completed' ? '完了' : resubmitSuccessor.status === 'returned' ? '差し戻し' : resubmitSuccessor.status === 'rejected' ? '否決' : resubmitSuccessor.status})</span>
                <span class="ml-2 text-gray-400">${jst(resubmitSuccessor.created_at)}</span>
              </p>
            </div>
          </div>
          <a href="/applications/${resubmitSuccessor.id}"
            class="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-5 py-2.5 rounded-lg shadow-sm transition text-sm whitespace-nowrap">
            後続申請を開く →
          </a>
        </div>
      </div>
      ` : ''}

      <!-- ヘッダー -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div class="flex items-start justify-between mb-4">
          <div>
            <div class="flex items-center gap-2 mb-1 flex-wrap">
              <span class="text-xs text-gray-400">${app.application_number}</span>
              ${app.is_test ? '<span class="bg-yellow-100 text-yellow-800 text-xs font-bold px-2 py-0.5 rounded-full border border-yellow-300">🧪 テスト申請</span>' : ''}
              ${app.resubmit_count > 0 && app.returned_reason ? `<span class="bg-orange-100 text-orange-700 text-xs font-semibold px-2 py-0.5 rounded-full">↩ 差し戻し再申請 ${app.resubmit_count}回目</span>` : app.resubmit_count > 0 ? `<span class="bg-purple-100 text-purple-600 text-xs font-semibold px-2 py-0.5 rounded-full">再提出 ${app.resubmit_count}回目</span>` : ''}
              ${(app.payment_target === 'td' && app.td_type === 'motouke') ? '<span class="bg-amber-100 text-amber-700 text-xs font-semibold px-2 py-0.5 rounded-full">🔗 元請セット申請A</span>' : ''}
              ${app.original_application_id ? '<span class="bg-emerald-100 text-emerald-700 text-xs font-semibold px-2 py-0.5 rounded-full">🔗 元請セット申請B（後続）</span>' : ''}
            </div>
            <h2 class="text-xl font-bold text-gray-800">${app.mansion_name || app.title}</h2>
            ${detailBudgetBlock(app.mansion_number, budgetConfigured(c.env))}
          </div>
          <div class="flex flex-col items-end gap-2">
            ${statusBadge(app.status)}
            ${(!app.is_test && user.is_admin) ? `
            <form method="POST" action="/applications/${app.id}/mark-test"
                  onsubmit="return confirm('${app.application_number} を「🧪 テスト申請」扱いにしますか？\\n\\n・試しに出された申請を片付けるときに使います\\n・テスト扱いにすると「🗑 テスト申請を削除」ボタンが出ます')">
              <button type="submit" class="text-xs px-3 py-1.5 border border-yellow-300 text-yellow-700 bg-white rounded-lg hover:bg-yellow-50 font-semibold whitespace-nowrap">🧪 テスト扱いにする</button>
            </form>` : ''}
            ${(app.is_test && user.is_admin) ? `
            <form method="POST" action="/applications/${app.id}/delete-test"
                  onsubmit="return confirm('テスト申請 ${app.application_number} を削除しますか？\\n\\n・回覧の記録、添付ファイル、元の請求書受付も一緒に削除されます\\n・Googleドライブに保存したファイルはゴミ箱へ移動します\\n\\n元に戻せません。')">
              <button type="submit" class="text-xs px-3 py-1.5 border border-red-300 text-red-600 bg-white rounded-lg hover:bg-red-50 font-semibold whitespace-nowrap">🗑 テスト申請を削除</button>
            </form>` : ''}
          </div>
        </div>

        ${motoukeSuccessorB ? `
        <div class="mt-3 bg-emerald-50 border border-emerald-200 rounded-lg p-3 flex items-center justify-between gap-3 text-sm">
          <div>
            <span class="text-emerald-700 font-semibold">🔗 後続申請B:</span>
            <a href="/applications/${motoukeSuccessorB.id}" class="text-emerald-700 hover:underline font-mono ml-2">${motoukeSuccessorB.application_number}</a>
            <span class="text-emerald-600 text-xs ml-2">(${motoukeSuccessorB.status})</span>
          </div>
        </div>
        ` : ''}

        ${(app.payment_target === 'td' && app.td_type === 'motouke' && !motoukeSuccessorB && isApplicant) ? `
        <div class="mt-3 bg-amber-50 border-2 border-amber-300 rounded-lg p-4 text-sm">
          ${motoukeKumiaiUploaded ? `
            <div class="flex items-start gap-2 mb-3">
              <span class="text-xl">📬</span>
              <div class="flex-1">
                <p class="text-amber-900 font-bold text-base mb-1">管理組合宛の請求書ができました</p>
                <p class="text-amber-800 leading-relaxed">
                  業務管理課が作成した<strong>管理組合宛の請求書</strong>を添付済みです。<br>
                  <strong class="text-amber-900">下のPDFで内容をご確認</strong>いただき、問題なければ<strong>承認・回覧開始</strong>してください。
                </p>
              </div>
            </div>
            <!-- 管理組合宛請求書PDF: ボタン直前に大きく表示（案②） -->
            ${motoukeKumiaiAtt ? (() => {
              const ext = (motoukeKumiaiAtt.file_name.split('.').pop() || '').toLowerCase()
              const isPdf = ext === 'pdf'
              const isImg = ['jpg','jpeg','png','gif','webp'].includes(ext)
              const iconColor = isPdf ? 'text-red-500' : isImg ? 'text-blue-500' : 'text-gray-500'
              const icon = isPdf
                ? '<svg class="w-12 h-12 ' + iconColor + '" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4z" clip-rule="evenodd"/><text x="10" y="15" text-anchor="middle" fill="white" font-size="5" font-weight="bold">PDF</text></svg>'
                : isImg
                ? '<svg class="w-12 h-12 ' + iconColor + '" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>'
                : '<svg class="w-12 h-12 ' + iconColor + '" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>'
              const safeName = motoukeKumiaiAtt.file_name.replace(/'/g, "\\'")
              return `
              <div class="mb-3 bg-white border-2 border-amber-400 rounded-lg p-4 shadow-sm">
                <div class="flex items-center gap-1 mb-2">
                  <span class="text-xs font-bold text-orange-700 bg-orange-100 border border-orange-300 px-2 py-0.5 rounded-full">👉 承認前に必ずご確認ください</span>
                </div>
                <div class="flex items-center gap-3">
                  <div class="flex-shrink-0">${icon}</div>
                  <div class="flex-1 min-w-0">
                    <p class="text-xs font-semibold text-amber-800">管理組合宛請求書</p>
                    <p class="text-sm text-gray-800 font-medium truncate" title="${motoukeKumiaiAtt.file_name}">${motoukeKumiaiAtt.file_name}</p>
                  </div>
                  <div class="flex gap-1 flex-shrink-0">
                    <button type="button" onclick="openSavedFilePreview('/files/${motoukeKumiaiAtt.id}', '${safeName}')"
                      class="inline-flex items-center gap-1 bg-[#396999] hover:bg-[#2E5580] text-white text-sm font-semibold px-4 py-2.5 rounded transition shadow-sm">
                      <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/></svg>
                      内容を確認
                    </button>
                    <a href="/files/${motoukeKumiaiAtt.id}?dl=1" download="${motoukeKumiaiAtt.file_name}"
                      class="inline-flex items-center gap-1 bg-white hover:bg-gray-50 text-gray-700 text-sm font-semibold px-3 py-2.5 rounded border border-gray-300 transition">
                      <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
                      DL
                    </a>
                  </div>
                </div>
              </div>`
            })() : ''}
            <div class="mt-3">
              <a href="/applications/${id}/motouke-b/confirm"
                class="inline-flex items-center gap-2 bg-amber-600 hover:bg-amber-700 text-white text-sm font-bold px-5 py-2.5 rounded-lg transition shadow-sm">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
                </svg>
                内容を確認して、承認・回覧開始 →
              </a>
            </div>
          ` : `
            <div class="flex items-start gap-2">
              <span class="text-xl">⏳</span>
              <div class="flex-1">
                <p class="text-amber-900 font-bold mb-1">管理組合宛の請求書 作成待ち</p>
                <p class="text-amber-700 text-xs">
                  業務管理課が管理組合宛の請求書を作成・添付するまでお待ちください。<br>
                  添付が完了すると、こちらに<strong>承認・回覧開始</strong>ボタンが表示されます。
                </p>
              </div>
            </div>
          `}
        </div>
        ` : ''}

        <!--
          【非表示】業務管理課/管理者向け「お知らせを再送信」バナー（A案 UIのみ非表示）
          非表示理由:
            - 管理組合宛請求書アップロード時に、既に自動通知が申請者へ届いている
            - 業務管理課→申請者への催促は口頭/LINEで済むため、UIとしては冗長
            - 将来、別の要件（例: N日以上滞留申請の一括催促）で再検討予定
          復活方法:
            - 下の条件式 (false && ...) の "false && " を削除すれば元に戻る
          対応する POST エンドポイント (/applications/:id/motouke-remind) は
          将来の再利用のため残してあります。
        -->
        ${(false && app.payment_target === 'td' && app.td_type === 'motouke' && !motoukeSuccessorB && motoukeKumiaiUploaded && (user.is_admin || user.role === 'operations')) ? `
        <div class="mt-3 bg-blue-50 border border-blue-200 rounded-lg p-3 text-sm flex items-start justify-between gap-3 flex-wrap sm:flex-nowrap">
          <div class="flex-1 min-w-0">
            <p class="text-blue-800 font-semibold flex items-center gap-1">
              <span>📢</span> 申請者へ「承認・回覧開始」のお願いを再送信
            </p>
            <p class="text-blue-700 text-xs mt-1 leading-relaxed">
              管理組合宛の請求書は添付済みですが、申請者（${app.applicant_name}さん）が<strong>まだ承認・回覧を開始していません</strong>。<br>
              下のボタンを押すと、申請者へ再度お知らせを送信します（メール / LINE WORKS）。
            </p>
          </div>
          <form method="POST" action="/applications/${id}/motouke-remind" onsubmit="return confirm('${app.applicant_name}さんに、管理組合宛の請求書の「承認・回覧開始」お知らせを再送信しますか？')" class="flex-shrink-0">
            <button type="submit" class="bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold px-3 py-2 rounded-lg transition whitespace-nowrap">
              📨 お知らせを再送信
            </button>
          </form>
        </div>
        ` : ''}

        ${motoukeSourceA ? `
        <div class="mt-3 bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-sm">
          <span class="text-emerald-700 font-semibold">🔗 元申請A:</span>
          <a href="/applications/${motoukeSourceA.id}" class="text-emerald-700 hover:underline font-mono ml-2">${motoukeSourceA.application_number}</a>
          <span class="text-emerald-600 text-xs ml-2">(${motoukeSourceA.status})</span>
          <span class="text-emerald-600 text-xs ml-1">- 業者請求書の回覧</span>
        </div>
        ` : ''}
        <div class="grid grid-cols-2 md:grid-cols-3 gap-4 text-sm">
          <div><span class="text-gray-400">申請者</span><p class="font-medium mt-0.5">${app.applicant_name}</p></div>
          <div><span class="text-gray-400">回覧開始日</span><p class="font-medium mt-0.5">${app.circulation_start_date}</p></div>
          <div><span class="text-gray-400">支払先</span><p class="font-medium mt-0.5">${paymentLabel(app.payment_target, app.td_type)}</p></div>
          <div><span class="text-gray-400">請求金額（税込）</span><p class="font-medium mt-0.5">${yenCell(app.invoice_amount, app.amount_status)}${app.amount_status === 'ok' ? '<span class="ml-1 text-[11px] text-gray-400">請求書から読み取り</span>' : ''}</p></div>
          <div><span class="text-gray-400">請求業者</span><p class="font-medium mt-0.5">${vendorCell(app.vendor_name, app.vendor_status, 'max-w-full whitespace-normal')}</p></div>
          ${app.account_item ? `<div><span class="text-gray-400">勘定科目</span><p class="font-medium mt-0.5">${app.account_item}</p></div>` : ''}
          ${(() => {
            // 手数料の表示: 三択(円/％/なし)を判定して1つだけ表示
            //   commission_rate != null           → 手数料（％）
            //   budget_amount > 0 (rate は null)   → 手数料（円）
            //   両方0/null                        → 手数料: なし
            //   fee_type = 'regulation'            → 手数料: 規定の通り
            if (app.fee_type === 'regulation') {
              return `<div><span class="text-gray-400">手数料</span><p class="font-medium mt-0.5">規定の通り<span class="text-xs text-gray-500">（定期点検）</span></p></div>`
            }
            if (app.commission_rate != null) {
              return `<div><span class="text-gray-400">手数料（％）</span><p class="font-medium mt-0.5">${app.commission_rate}%</p></div>`
            }
            if (Number(app.budget_amount) > 0) {
              return `<div><span class="text-gray-400">手数料（円）</span><p class="font-medium mt-0.5">${Number(app.budget_amount).toLocaleString()}円</p></div>`
            }
            return `<div><span class="text-gray-400">手数料</span><p class="font-medium mt-0.5 text-gray-500">なし</p></div>`
          })()}

          ${app.kumiai_amount ? `<div><span class="text-gray-400">組合請求金額</span><p class="font-medium mt-0.5">${Number(app.kumiai_amount).toLocaleString()}円</p></div>` : ''}
          ${app.gyosha_amount != null ? `<div><span class="text-gray-400">業者支払金額</span><p class="font-medium mt-0.5">${Number(app.gyosha_amount).toLocaleString()}円</p></div>` : ''}
          ${(app.kumiai_amount && app.gyosha_amount != null) ? (() => {
            const profit = Number(app.kumiai_amount) - Number(app.gyosha_amount)
            const rate = Number(app.kumiai_amount) > 0 ? (profit / Number(app.kumiai_amount) * 100).toFixed(1) : '0.0'
            const color = profit >= 0 ? 'text-gray-800' : 'text-red-600'
            return `<div><span class="text-gray-400">利益額</span><p class="font-medium mt-0.5 ${color}">${profit >= 0 ? '' : '-'}${Math.abs(profit).toLocaleString()}円</p></div>
                    <div><span class="text-gray-400">利益率</span><p class="font-medium mt-0.5 ${color}">${rate}％</p></div>`
          })() : ''}
          ${app.remarks ? `<div class="col-span-2"><span class="text-gray-400">備考</span><p class="font-medium mt-0.5">${app.remarks}</p></div>` : ''}
        </div>
      </div>

      <!-- 添付ファイル -->
      ${(() => {
        // 元請セット申請A の場合、管理組合宛請求書PDFは上部バナーで既に大きく表示済みのため
        // 添付ファイル欄からは除外する（重複表示の解消）
        const isMotoukeA = app.payment_target === 'td' && app.td_type === 'motouke' && !motoukeSourceA
        const visibleAttachments = (attachments.results as any[]).filter((att: any) =>
          isMotoukeA ? att.file_type !== 'kumiai_invoice' : true
        )
        return visibleAttachments.length > 0 ? `
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div class="flex items-center gap-2 mb-4">
          <svg class="w-5 h-5 text-[#396999]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"/>
          </svg>
          <h3 class="font-semibold text-gray-800">添付ファイル</h3>
          <span class="text-xs text-gray-500">（クリックで内容を確認）</span>
          ${replCanAny ? '<span class="ml-auto text-xs text-orange-700">間違えたときは「🔁 差し替え」で入れ替えられます</span>' : ''}
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          ${visibleAttachments.map(att => {
            const labels: Record<string, string> = { invoice1: '請求書①', invoice2: '請求書②', invoice3: '請求書③', invoice4: '請求書④', invoice5: '請求書⑤', invoice6: '請求書⑥', other1: '添付資料①', other2: '添付資料②', kumiai_invoice: '管理組合宛請求書', estimate: '見積書' }
            const ext = (att.file_name.split('.').pop() || '').toLowerCase()
            const isPdf = ext === 'pdf'
            const isImg = ['jpg','jpeg','png','gif','webp'].includes(ext)
            const iconColor = isPdf ? 'text-red-500' : isImg ? 'text-blue-500' : 'text-gray-500'
            const icon = isPdf
              ? '<svg class="w-8 h-8 ' + iconColor + '" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4z" clip-rule="evenodd"/><text x="10" y="15" text-anchor="middle" fill="white" font-size="5" font-weight="bold">PDF</text></svg>'
              : isImg
              ? '<svg class="w-8 h-8 ' + iconColor + '" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>'
              : '<svg class="w-8 h-8 ' + iconColor + '" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>'
            const safeName = att.file_name.replace(/'/g, "\\'")
            const isKumiai = att.file_type === 'kumiai_invoice'
            const borderCls = isKumiai ? 'border-amber-300 bg-amber-50' : 'border-[#AECBE5] bg-white'
            return `
            <div class="flex items-center gap-3 border-2 ${borderCls} hover:border-[#396999] hover:shadow-md rounded-lg p-3 transition">
              <div class="flex-shrink-0">${icon}</div>
              <div class="flex-1 min-w-0">
                <p class="text-xs font-semibold ${isKumiai ? 'text-amber-800' : 'text-[#396999]'}">${labels[att.file_type] || att.file_type}</p>
                <p class="text-xs text-gray-600 truncate" title="${att.file_name}">${att.file_name}</p>
              </div>
              <div class="flex gap-1 flex-shrink-0">
                <button type="button" onclick="openSavedFilePreview('/files/${att.id}', '${safeName}')"
                  class="inline-flex items-center gap-1 bg-[#396999] hover:bg-[#2E5580] text-white text-xs font-semibold px-3 py-2 rounded transition">
                  <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/></svg>
                  確認
                </button>
                <a href="/files/${att.id}?dl=1" download="${att.file_name}"
                  class="inline-flex items-center gap-1 bg-white hover:bg-gray-50 text-gray-700 text-xs font-semibold px-3 py-2 rounded border border-gray-300 transition">
                  <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
                  DL
                </a>
                ${replOk[String(att.id)] && replPreview ? `<button type="button" disabled title="プレビュー中は押せません（本人の画面では押せます）"
                  class="att-replace-btn inline-flex items-center gap-1 bg-orange-50 text-orange-700 text-xs font-semibold px-3 py-2 rounded border border-orange-300 opacity-50 cursor-not-allowed">🔁 差し替え</button>` : ''}
                ${replOk[String(att.id)] && !replPreview ? `<button type="button" onclick="openReplace(this)" data-id="${att.id}" data-type="${escAttr(att.file_type)}" data-label="${escAttr(labels[att.file_type] || att.file_type)}" data-name="${escAttr(att.file_name)}"
                  class="att-replace-btn inline-flex items-center gap-1 bg-orange-50 hover:bg-orange-100 text-orange-700 text-xs font-semibold px-3 py-2 rounded border border-orange-300 transition">🔁 差し替え</button>` : ''}
              </div>
            </div>`
          }).join('')}
        </div>
      </div>
      ` : ''
      })()}
      ${inlineAttachmentViewer((attachments.results as any[]).filter((a: any) => !(a.file_type === 'kumiai_invoice' && app.payment_target === 'td' && app.td_type === 'motouke' && !motoukeSourceA)), 'detailAttViewer')}
      ${replHistory.length ? replaceHistoryHtml(replHistory) : ''}

      <!-- 差し戻し情報（差し戻し中または差し戻し再申請の場合） -->
      ${(app.status === 'returned' || app.returned_reason) ? `
      <div class="bg-orange-50 border border-orange-300 rounded-xl p-5 space-y-3">
        <h3 class="font-semibold text-orange-800 flex items-center gap-2">${String(app.returned_reason || '').match(/^【申請者が(取消|引き戻し)】/) ? '↩ 取消情報' : '↩ 差し戻し情報'}</h3>
        <div>
          <p class="text-xs font-medium text-orange-600 mb-1">${String(app.returned_reason || '').match(/^【申請者が(取消|引き戻し)】/) ? '取り消した理由' : '差し戻し理由'}</p>
          <p class="text-sm text-orange-900 bg-white rounded-lg p-3 border border-orange-200">${app.returned_reason || '-'}</p>
        </div>
        ${app.reapply_reason ? `
        <div>
          <p class="text-xs font-medium text-purple-600 mb-1">再申請理由・修正内容</p>
          <p class="text-sm text-purple-900 bg-white rounded-lg p-3 border border-purple-200">${app.reapply_reason}</p>
        </div>` : ''}
        ${isReturned && resubmitSuccessor ? `
        <div class="pt-2 border-t border-orange-200">
          <p class="text-xs text-emerald-700">
            ✅ この差し戻しには既に対応済みです。後続申請
            <a href="/applications/${resubmitSuccessor.id}" class="font-mono underline hover:text-emerald-900">${resubmitSuccessor.application_number}</a>
            をご確認ください。
          </p>
        </div>
        ` : ''}
      </div>` : ''}

      <!-- あなたに承認依頼が来ています -->
      ${myPendingStep ? `
      <div class="bg-gradient-to-r from-orange-50 to-amber-50 border-2 border-orange-300 rounded-xl p-5 shadow-sm">
        <div class="flex items-start gap-4">
          <div class="flex-shrink-0">
            <div class="w-12 h-12 bg-orange-500 rounded-full flex items-center justify-center animate-pulse">
              <svg class="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"/>
              </svg>
            </div>
          </div>
          <div class="flex-1">
            <h3 class="text-base font-bold text-orange-900 mb-1">🔔 あなたに承認依頼が来ています</h3>
            <p class="text-sm text-orange-800 mb-3">
              ステップ ${myPendingStep.step_number}（${stepLabels[myPendingStep.step_number] || 'レビュー'}）として、この申請の承認をお願いします。
            </p>
            <a href="/applications/${id}/review/${myPendingStep.id}"
              class="inline-flex items-center gap-2 bg-orange-500 hover:bg-orange-600 text-white font-semibold px-5 py-2.5 rounded-lg transition text-sm shadow">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
              </svg>
              承認・差し戻し画面へ進む →
            </a>
          </div>
        </div>
      </div>
      ` : ''}

      <!-- 回覧フロー タイムライン -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h3 class="font-semibold text-gray-800 mb-5">回覧フロー</h3>
        <div class="relative">
          <!-- 縦線 -->
          <div class="absolute left-4 top-0 bottom-0 w-0.5 bg-gray-200"></div>

          <div class="space-y-0">
            <!-- 申請者（回覧開始日） -->
            <div class="relative flex gap-4 pb-6">
              <div class="w-8 h-8 rounded-full bg-[#396999] border-2 border-[#396999] text-white flex items-center justify-center text-xs font-bold z-10 shrink-0">申</div>
              <div class="flex-1 border border-[#AECBE5] bg-[#EEF4FA] rounded-lg p-3 ml-1">
                <div class="flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <span class="text-sm font-semibold text-gray-800">${app.applicant_name}</span>
                    <span class="ml-2 text-xs text-gray-400">申請者</span>
                  </div>
                  <span class="text-xs font-medium bg-[#D5E5F2] text-[#2E5580] px-2 py-0.5 rounded-full">申請</span>
                </div>
                <div class="flex items-center gap-4 mt-1.5 flex-wrap">
                  <span class="text-xs text-gray-500">📅 申請日：${jst(app.created_at)}</span>
                  <span class="text-xs text-gray-500">🔄 回覧開始日：${app.circulation_start_date || '-'}</span>
                </div>
              </div>
            </div>

            <!-- 各承認ステップ -->
            ${(steps.results as any[]).map((step: any) => {
              const isCurrent = app.current_step === step.step_number && step.status === 'pending'
              const isMyTurn = isCurrent && step.reviewer_id === user.uid
              const c2 = timelineItemClass(step.status, isCurrent)
              const actionDateLabel =
                step.status === 'approved' ? '承認日時' :
                step.status === 'rejected' ? '否決日時' :
                step.status === 'returned' ? '差し戻し日時' :
                step.status === 'recalled' ? '取消日時' :
                step.status === 'on_hold'  ? '保留日時' : '対応日時'
              return `
            <div class="relative flex gap-4 pb-6">
              <div class="w-8 h-8 rounded-full ${c2.dot} border-2 text-white flex items-center justify-center text-xs font-bold z-10 shrink-0">${step.step_number}</div>
              <div class="flex-1 border ${c2.card} rounded-lg p-3 ml-1">
                <div class="flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <span class="text-sm font-semibold text-gray-800">${step.reviewer_name}</span>
                    <span class="ml-2 text-xs text-gray-400">${stepLabels[step.step_number] || 'レビュー'}</span>
                    ${isCurrent ? '<span class="ml-1 text-xs bg-[#EEF4FA] text-[#396999] px-1.5 py-0.5 rounded-full font-medium">承認待ち</span>' : ''}
                    ${isMyTurn ? '<span class="ml-1 text-xs bg-orange-100 text-orange-700 px-1.5 py-0.5 rounded-full font-medium">← あなたの番</span>' : ''}
                  </div>
                  <span class="text-xs font-medium px-2 py-0.5 rounded-full ${
                    step.status === 'approved' ? 'bg-green-100 text-green-700' :
                    step.status === 'rejected' ? 'bg-red-100 text-red-700' :
                    step.status === 'returned' ? 'bg-orange-100 text-orange-700' :
                    step.status === 'recalled' ? 'bg-gray-200 text-gray-700' :
                    step.status === 'on_hold'  ? 'bg-yellow-100 text-yellow-700' :
                    isCurrent ? 'bg-[#EEF4FA] text-[#396999]' : 'bg-gray-100 text-gray-400'
                  }">${statusLabel[step.status] || '待機中'}</span>
                </div>
                ${step.acted_at ? `
                <div class="mt-1.5">
                  <span class="text-xs text-gray-500">🕐 ${actionDateLabel}：<span class="font-medium text-gray-700">${jst(step.acted_at)}</span></span>
                </div>` : ''}
                ${step.action_comment ? `<p class="text-xs text-gray-600 mt-2 bg-white rounded p-2 border border-gray-200">${
                  step.status === 'on_hold' ? '❓ ' :
                  step.status === 'returned' ? '↩ 差し戻し理由：' :
                  step.status === 'recalled' ? '↩ 申請者が取り消した理由：' : '💬 '
                }${step.action_comment}</p>` : ''}
                ${step.hold_answer ? `<p class="text-xs text-[#396999] mt-1.5 bg-[#EEF4FA] rounded p-2 border border-[#D5E5F2]">📝 回答：${step.hold_answer}</p>` : ''}
                ${step.status === 'approved' && (step.approval_memo || step.reviewer_id === user.uid) && step.step_number === Math.max(...(steps.results as any[]).map((x: any) => x.step_number)) ? `
                <div class="mt-2">
                  ${step.approval_memo ? `<p class="text-sm text-amber-900 bg-amber-50 rounded p-2 border border-amber-200">📝 承認メモ：<strong>${escAttr(step.approval_memo)}</strong>${step.memo_updated_at ? `<span class="ml-2 text-[11px] text-amber-700">（${jst(step.memo_updated_at)} 修正）</span>` : ''}</p>` : ''}
                  ${step.reviewer_id === user.uid ? `
                  <details class="mt-1">
                    <summary class="text-xs text-[#396999] cursor-pointer hover:underline select-none">✏️ 承認メモを${step.approval_memo ? '直す' : '書く'}</summary>
                    <form method="POST" action="/applications/${id}/memo/${step.id}" class="mt-1.5 flex gap-2 items-start">
                      <textarea name="approval_memo" rows="2" maxlength="200" class="flex-1 px-2 py-1.5 border border-gray-300 rounded text-sm focus:ring-2 focus:ring-[#396999] outline-none resize-none" placeholder="例：11月計上／12月払">${escAttr(step.approval_memo || '')}</textarea>
                      <button type="submit" class="text-xs px-3 py-2 bg-[#396999] hover:bg-[#2E5580] text-white rounded whitespace-nowrap">保存</button>
                    </form>
                  </details>` : ''}
                </div>` : ''}
                ${isMyTurn ? `
                <div class="mt-2">
                  <a href="/applications/${id}/review/${step.id}"
                    class="inline-flex items-center gap-1 bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold px-3 py-1.5 rounded-lg transition">
                    ✅ 承認・差し戻し画面へ →
                  </a>
                </div>` : ''}
              </div>
            </div>`
            }).join('')}
          </div>
        </div>
      </div>

      <!-- 保留回答フォーム（自分が申請者で保留中の場合） -->
      ${myHoldStep && isApplicant ? `
      <div class="bg-yellow-50 border border-yellow-300 rounded-xl p-6">
        <h3 class="font-semibold text-yellow-800 mb-2">⏸ 保留中 - 回答が必要です</h3>
        <p class="text-sm text-yellow-700 mb-3 bg-white rounded p-3">${myHoldStep.action_comment}</p>
        <form method="POST" action="/applications/${id}/answer/${myHoldStep.id}">
          <textarea name="answer" required rows="3" placeholder="回答を入力してください"
            class="w-full px-3 py-2 border border-yellow-300 rounded-lg text-sm focus:ring-2 focus:ring-yellow-400 outline-none resize-none mb-3"></textarea>
          <button type="submit" class="bg-yellow-500 hover:bg-yellow-600 text-white font-semibold px-6 py-2 rounded-lg transition text-sm">
            回答を送信
          </button>
        </form>
      </div>
      ` : ''}

      <!-- 差し戻し・否決後の再申請ボタンは、ページ上部の通知バー（案A）と
           差し戻し理由ボックス内のボタン（案B）に統合したため、ここでは非表示。 -->


      <div class="flex gap-3">
        <a href="/applications" class="text-sm text-gray-500 hover:text-gray-700 flex items-center gap-1">
          ← 一覧に戻る
        </a>
      </div>
    </div>
  `
  return c.html(layout(`申請詳細: ${app.mansion_name || app.title}`, content, user))
})

// 承認アクション画面
applications.get('/:id/review/:stepId', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const { id, stepId } = c.req.param()

  const step = await db.prepare(
    'SELECT cs.*, u.name as reviewer_name FROM circulation_steps cs JOIN users u ON cs.reviewer_id = u.id WHERE cs.id = ? AND cs.application_id = ?'
  ).bind(stepId, id).first() as any

  if (!step || step.reviewer_id !== user.uid || step.status !== 'pending') {
    return c.redirect(`/applications/${id}`)
  }

  const app = await db.prepare(`
    SELECT a.*, m.name as mansion_name, m.mansion_number as mansion_number, u.name as applicant_name
    FROM applications a LEFT JOIN mansions m ON a.mansion_id = m.id
    LEFT JOIN users u ON a.applicant_id = u.id WHERE a.id = ?
  `).bind(id).first() as any

  // 自分の番でない場合（current_step が自分の step_number と一致しない）はリダイレクト
  if (!app || app.current_step !== step.step_number) {
    return c.redirect(`/applications/${id}`)
  }

  const attachments = await db.prepare('SELECT * FROM attachments WHERE application_id = ?').bind(id).all()
  const reviewReplHistory = ((await db.prepare('SELECT * FROM attachment_replacements WHERE application_id = ? ORDER BY id DESC').bind(id).all()).results || []) as any[]

  // 回覧ルート（申請者 → 上長 → 業務管理課 → 最終）
  const routeSteps = (await db.prepare(`
    SELECT cs.step_number, cs.status, cs.acted_at, u.name as reviewer_name
    FROM circulation_steps cs JOIN users u ON cs.reviewer_id = u.id
    WHERE cs.application_id = ? ORDER BY cs.step_number
  `).bind(id).all()).results as any[]
  const routeLabels: Record<number, string> = { 1: '上長', 2: '業務管理課', 3: '最終' }
  const nextRouteStep = routeSteps.find((s: any) => s.step_number > step.step_number)
  const routeHtml = `
      <!-- 回覧ルート -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h3 class="font-semibold text-gray-800 mb-4">回覧ルート</h3>
        <ol class="flex flex-wrap items-stretch gap-2">
          <li class="flex items-center gap-2">
            <div class="border border-gray-200 bg-gray-50 rounded-lg px-3 py-2 min-w-[110px]">
              <p class="text-[11px] text-gray-400">申請者</p>
              <p class="text-sm font-semibold text-gray-800">${app.applicant_name || '-'}</p>
              <p class="text-[11px] text-green-600 mt-0.5">申請済</p>
            </div>
          </li>
          ${routeSteps.map((rs: any) => {
            const isMe = rs.step_number === step.step_number
            const done = rs.status === 'approved'
            const cardCls = isMe
              ? 'border-2 border-orange-400 bg-orange-50'
              : done ? 'border border-green-200 bg-green-50' : 'border border-gray-200 bg-white'
            const stateText = isMe
              ? '<span class="text-orange-600 font-semibold">← あなた（承認待ち）</span>'
              : done ? '<span class="text-green-600">承認済</span>'
              : rs === nextRouteStep ? '<span class="text-[#396999] font-semibold">次の送信先</span>'
              : '<span class="text-gray-400">待機中</span>'
            return `
          <li class="flex items-center gap-2">
            <span class="text-gray-300 text-lg">→</span>
            <div class="${cardCls} rounded-lg px-3 py-2 min-w-[110px]">
              <p class="text-[11px] text-gray-400">${rs.step_number}. ${routeLabels[rs.step_number] || 'レビュー'}</p>
              <p class="text-sm font-semibold text-gray-800">${rs.reviewer_name}</p>
              <p class="text-[11px] mt-0.5">${stateText}</p>
            </div>
          </li>`
          }).join('')}
        </ol>
        <p class="text-xs text-gray-500 mt-3">${nextRouteStep
          ? `承認すると、次は <strong class="text-gray-700">${routeLabels[nextRouteStep.step_number] || ''}（${nextRouteStep.reviewer_name}）</strong> に送信されます。`
          : 'あなたが最終承認者です。承認すると回覧が完了します。'}</p>
      </div>
  `

  // 元請かつ本橋(業務管理課=step2)の承認時のみ、管理組合宛請求書PDFアップロード欄を表示
  const isMotoukeStep2 = app.payment_target === 'td' && app.td_type === 'motouke' && step.step_number === 2
  // 既にアップロード済みかチェック
  const kumiaiInvoiceExists = (attachments.results as any[]).some((a: any) => a.file_type === 'kumiai_invoice')
  // 既に後続申請Bが作成されているかチェック
  const successorApp = await db.prepare(
    'SELECT id, application_number, status FROM applications WHERE original_application_id = ? ORDER BY id DESC LIMIT 1'
  ).bind(id).first() as any

  const content = `
    <div class="max-w-2xl space-y-6">
      <!-- 申請概要 -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div class="flex items-center gap-2 mb-4">
          <span class="text-xs text-gray-400">${app.application_number}</span>
          ${app.resubmit_count > 0 ? `<span class="bg-purple-100 text-purple-600 text-xs font-semibold px-2 py-0.5 rounded-full">再提出 ${app.resubmit_count}回目</span>` : ''}
          ${(app.payment_target === 'td' && app.td_type === 'motouke') ? '<span class="bg-amber-100 text-amber-700 text-xs font-semibold px-2 py-0.5 rounded-full">元請</span>' : ''}
        </div>
        <h2 class="text-lg font-bold text-gray-800 ${budgetConfigured(c.env) && app.mansion_number ? 'mb-1' : 'mb-4'}">${app.mansion_name || app.title}</h2>
        ${budgetConfigured(c.env) && app.mansion_number ? `<div class="mb-4">${detailBudgetBlock(app.mansion_number, true)}</div>` : ''}
        <div class="grid grid-cols-2 gap-3 text-sm">
          <div><span class="text-gray-400">申請者</span><p class="font-medium">${app.applicant_name}</p></div>
          <div><span class="text-gray-400">支払先</span><p class="font-medium">${paymentLabel(app.payment_target, app.td_type)}</p></div>
          <div><span class="text-gray-400">請求金額（税込）</span><p class="font-medium">${yenCell(app.invoice_amount, app.amount_status)}${app.amount_status === 'ok' ? '<span class="ml-1 text-[11px] text-gray-400">請求書から読み取り</span>' : ''}</p></div>
          <div><span class="text-gray-400">請求業者</span><p class="font-medium">${vendorCell(app.vendor_name, app.vendor_status, 'max-w-full whitespace-normal')}</p></div>
          ${app.account_item ? `<div><span class="text-gray-400">勘定科目</span><p class="font-medium">${app.account_item}</p></div>` : ''}
          ${(() => {
            if (app.fee_type === 'regulation') {
              return `<div><span class="text-gray-400">手数料</span><p class="font-medium">規定の通り<span class="text-xs text-gray-500">（定期点検）</span></p></div>`
            }
            if (app.commission_rate != null) {
              return `<div><span class="text-gray-400">手数料（％）</span><p class="font-medium">${app.commission_rate}%</p></div>`
            }
            if (Number(app.budget_amount) > 0) {
              return `<div><span class="text-gray-400">手数料（円）</span><p class="font-medium">${Number(app.budget_amount).toLocaleString()}円</p></div>`
            }
            return `<div><span class="text-gray-400">手数料</span><p class="font-medium text-gray-500">なし</p></div>`
          })()}

          ${app.kumiai_amount ? `<div><span class="text-gray-400">組合請求金額</span><p class="font-medium">${Number(app.kumiai_amount).toLocaleString()}円</p></div>` : ''}
          ${app.gyosha_amount != null ? `<div><span class="text-gray-400">業者支払金額</span><p class="font-medium">${Number(app.gyosha_amount).toLocaleString()}円</p></div>` : ''}
          ${(app.kumiai_amount && app.gyosha_amount != null) ? (() => {
            const profit = Number(app.kumiai_amount) - Number(app.gyosha_amount)
            const rate = Number(app.kumiai_amount) > 0 ? (profit / Number(app.kumiai_amount) * 100).toFixed(1) : '0.0'
            const color = profit >= 0 ? 'text-gray-800' : 'text-red-600'
            return `<div><span class="text-gray-400">利益額</span><p class="font-medium ${color}">${profit >= 0 ? '' : '-'}${Math.abs(profit).toLocaleString()}円</p></div>
                    <div><span class="text-gray-400">利益率</span><p class="font-medium ${color}">${rate}％</p></div>`
          })() : ''}
          ${app.remarks ? `<div class="col-span-2"><span class="text-gray-400">備考</span><p class="font-medium">${app.remarks}</p></div>` : ''}
        </div>
        ${(attachments.results as any[]).filter((a: any) => a.file_type !== 'kumiai_invoice').length > 0 ? `
          <div class="mt-4 pt-4 border-t border-gray-100">
            <div class="flex items-center gap-2 mb-3">
              <svg class="w-4 h-4 text-[#396999]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"/>
              </svg>
              <p class="text-sm font-semibold text-gray-700">添付ファイル</p>
              <span class="text-xs text-orange-600 bg-orange-50 border border-orange-200 px-2 py-0.5 rounded-full font-medium">👉 承認前に必ずご確認ください</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              ${(attachments.results as any[]).filter((a: any) => a.file_type !== 'kumiai_invoice').map(att => {
                const labels: Record<string, string> = { invoice1: '請求書①', invoice2: '請求書②', invoice3: '請求書③', invoice4: '請求書④', invoice5: '請求書⑤', invoice6: '請求書⑥', other1: '添付①', other2: '添付②', estimate: '見積書' }
                const ext = (att.file_name.split('.').pop() || '').toLowerCase()
                const isPdf = ext === 'pdf'
                const isImg = ['jpg','jpeg','png','gif','webp'].includes(ext)
                const iconColor = isPdf ? 'text-red-500' : isImg ? 'text-blue-500' : 'text-gray-500'
                const icon = isPdf
                  ? '<svg class="w-8 h-8 ' + iconColor + '" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4z" clip-rule="evenodd"/><text x="10" y="15" text-anchor="middle" fill="white" font-size="5" font-weight="bold">PDF</text></svg>'
                  : isImg
                  ? '<svg class="w-8 h-8 ' + iconColor + '" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>'
                  : '<svg class="w-8 h-8 ' + iconColor + '" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>'
                const safeName = att.file_name.replace(/'/g, "\\'")
                return `
                <div class="flex items-center gap-3 bg-white border-2 border-[#AECBE5] hover:border-[#396999] hover:shadow-md rounded-lg p-3 transition group">
                  <div class="flex-shrink-0">${icon}</div>
                  <div class="flex-1 min-w-0">
                    <p class="text-xs font-semibold text-[#396999]">${labels[att.file_type] || att.file_type}</p>
                    <p class="text-xs text-gray-600 truncate" title="${att.file_name}">${att.file_name}</p>
                  </div>
                  <div class="flex gap-1 flex-shrink-0">
                    <button type="button" onclick="openSavedFilePreview('/files/${att.id}', '${safeName}')"
                      class="inline-flex items-center gap-1 bg-[#396999] hover:bg-[#2E5580] text-white text-xs font-semibold px-3 py-2 rounded transition">
                      <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/></svg>
                      確認
                    </button>
                    <a href="/files/${att.id}?dl=1" download="${att.file_name}"
                      class="inline-flex items-center gap-1 bg-white hover:bg-gray-50 text-gray-700 text-xs font-semibold px-3 py-2 rounded border border-gray-300 transition">
                      <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
                      DL
                    </a>
                  </div>
                </div>`
              }).join('')}
            </div>
          </div>
        ` : ''}
      </div>
      ${inlineAttachmentViewer((attachments.results as any[]).filter((a: any) => a.file_type !== 'kumiai_invoice'), 'reviewAttViewer')}
      ${reviewReplHistory.length ? replaceHistoryHtml(reviewReplHistory, true) : ''}

      <!-- 差し戻し理由・再申請理由（再申請の場合のみ表示） -->
      ${app.returned_reason ? `
      <div class="bg-red-50 border border-red-200 rounded-xl p-4 space-y-2">
        <p class="text-xs font-semibold text-red-700">⚠️ この申請は差し戻し後の再申請です</p>
        <div>
          <p class="text-xs text-red-500 font-medium">差し戻し理由</p>
          <p class="text-sm text-red-800 bg-white rounded p-2 border border-red-200 mt-1">${app.returned_reason}</p>
        </div>
        ${app.reapply_reason ? `
        <div>
          <p class="text-xs text-purple-500 font-medium">再申請理由・修正内容</p>
          <p class="text-sm text-purple-800 bg-white rounded p-2 border border-purple-200 mt-1">${app.reapply_reason}</p>
        </div>` : ''}
      </div>` : ''}

      ${isMotoukeStep2 ? `
      <!-- 元請の場合: 管理組合宛請求書PDFアップロード -->
      <div class="bg-amber-50 border-2 border-amber-300 rounded-xl p-6">
        <div class="flex items-start gap-3 mb-4">
          <div class="w-10 h-10 bg-amber-100 rounded-full flex items-center justify-center flex-shrink-0">
            <svg class="w-5 h-5 text-amber-700" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
          </div>
          <div class="flex-1">
            <h3 class="font-bold text-amber-900 text-base mb-1">📎 管理組合宛請求書（元請セット申請）</h3>
            <p class="text-xs text-amber-800 leading-relaxed">
              元請の場合、業者請求書の回覧と<strong>同時に</strong>管理組合宛請求書の回覧が必要です。<br>
              PDFをアップロードすると、承認時に申請者へ<strong>後続申請Bの作成依頼</strong>が通知されます。
            </p>
          </div>
        </div>
        ${kumiaiInvoiceExists ? `
          <div class="bg-white border border-amber-200 rounded-lg px-4 py-3 mb-3">
            <div class="flex items-center gap-2 text-sm text-green-700 mb-2">
              <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clip-rule="evenodd"/></svg>
              <span class="font-semibold">アップロード済み</span>
            </div>
            ${(attachments.results as any[]).filter(a => a.file_type === 'kumiai_invoice').map(a => `
              <div class="text-xs text-gray-600 flex items-center justify-between">
                <button type="button" onclick="openSavedFilePreview('/files/${a.id}', '${a.file_name.replace(/'/g, "\\'")}')"
                  class="text-[#396999] hover:underline flex items-center gap-1">
                  👁 ${a.file_name}
                </button>
                <form method="POST" action="/applications/${id}/kumiai-invoice/delete" class="inline" onsubmit="return confirm('削除しますか？')">
                  <input type="hidden" name="att_id" value="${a.id}">
                  <button type="submit" class="text-xs text-red-500 hover:underline">削除</button>
                </form>
              </div>
            `).join('')}
            <p class="text-xs text-gray-400 mt-2">承認時に申請者へ「後続申請Bの作成依頼」通知が送信されます</p>
          </div>
        ` : ''}
        ${successorApp ? `
          <div class="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 mb-3 text-xs text-blue-800">
            <p class="font-semibold mb-1">🔗 後続申請Bが既に作成されています</p>
            <a href="/applications/${successorApp.id}" class="text-blue-700 hover:underline font-mono">${successorApp.application_number}</a>
            <span class="ml-2">(状態: ${successorApp.status})</span>
          </div>
        ` : ''}
        <form method="POST" action="/applications/${id}/kumiai-invoice/upload" enctype="multipart/form-data" class="space-y-3">
          <input type="file" name="kumiai_invoice" accept="application/pdf,image/*" required
            class="block w-full text-sm text-gray-700 file:mr-3 file:py-2 file:px-4 file:rounded-lg file:border-0 file:bg-amber-100 file:text-amber-800 file:font-semibold hover:file:bg-amber-200">
          <button type="submit"
            class="bg-amber-600 hover:bg-amber-700 text-white font-semibold px-4 py-2 rounded-lg text-sm transition inline-flex items-center gap-2">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1M12 12V4m0 0L8 8m4-4l4 4"/></svg>
            管理組合宛請求書を${kumiaiInvoiceExists ? '追加' : 'アップロード'}
          </button>
          <p class="text-xs text-gray-500">※ 承認前にアップロードしなくても承認は可能です（後で追加もできます）</p>
        </form>
      </div>
      ` : ''}

      ${routeHtml}

      <!-- アクションフォーム -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <h3 class="font-semibold text-gray-800 mb-4">承認アクション</h3>
        <form method="POST" action="/applications/${id}/review/${stepId}" id="reviewForm">
          <input type="hidden" name="action" id="actionInput">
          <input type="hidden" name="return_to" id="returnToInput">
          <script>
            // 来た画面（申請一覧・ダッシュボード）を覚えておき、承認などのあとにそこへ戻る
            try { document.getElementById('returnToInput').value = sessionStorage.getItem('reviewReturnTo') || '' } catch (e) {}
          </script>
          <input type="hidden" name="comment" id="commentHidden">
          ${!nextRouteStep ? `
          <!-- 最終承認者だけ: 承認メモ（任意） -->
          <div class="mb-4">
            <label for="approvalMemo" class="block text-sm font-semibold text-gray-700 mb-1">📝 承認メモ <span class="text-xs font-normal text-gray-400">（任意・例：11月計上／12月払）</span></label>
            <div class="flex flex-wrap gap-1.5 mb-2">
              ${memoQuickChips().map(t => `<button type="button" onclick="addMemo('${t}')" class="text-xs px-2.5 py-1 rounded-full border border-[#AECBE5] bg-[#EEF4FA] text-[#396999] hover:bg-[#D5E5F2]">＋ ${t}</button>`).join('')}
            </div>
            <textarea name="approval_memo" id="approvalMemo" rows="2" maxlength="200" placeholder="会計処理のメモなど（承認すると回覧の記録に残ります）"
              class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#396999] outline-none resize-none"></textarea>
          </div>` : ''}
          <div class="flex gap-3">
            <button type="button" onclick="submitAction('approve')"
              class="flex-1 bg-green-500 hover:bg-green-600 text-white font-semibold py-3 rounded-lg transition text-sm flex items-center justify-center gap-2">
              ✅ 承認
            </button>
            <button type="button" onclick="openModal('return')"
              class="flex-1 bg-orange-500 hover:bg-orange-600 text-white font-semibold py-3 rounded-lg transition text-sm flex items-center justify-center gap-2">
              ↩ 差し戻し
            </button>
            <!--
              保留ボタン: 業務判断により非表示化中（案B）。復活させる場合は以下のコメントを解除してください。
              関連機能（サーバー側の保留処理、保留回答フォーム、on_holdステータス）は残してあります。
            <button type="button" onclick="openModal('hold')"
              class="flex-1 bg-yellow-500 hover:bg-yellow-600 text-white font-semibold py-3 rounded-lg transition text-sm flex items-center justify-center gap-2">
              ⏸ 保留
            </button>
            -->
          </div>
        </form>
      </div>

      <a href="/applications/${id}" class="text-sm text-gray-500 hover:text-gray-700">← 詳細に戻る</a>
    </div>

    <!-- 差し戻し・保留 モーダル -->
    <div id="actionModal" class="hidden fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div class="bg-white rounded-xl shadow-xl w-full max-w-md p-6">
        <h3 id="modalTitle" class="font-bold text-gray-800 text-lg mb-3"></h3>
        <p id="modalDesc" class="text-sm text-gray-500 mb-3"></p>
        <textarea id="modalComment" rows="4" required
          class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-orange-400 outline-none resize-none mb-4"
          placeholder="理由を入力してください（必須）"></textarea>
        <div class="flex gap-3">
          <button type="button" onclick="closeModal()"
            class="flex-1 bg-gray-100 hover:bg-gray-200 text-gray-700 font-semibold py-2.5 rounded-lg transition text-sm">
            キャンセル
          </button>
          <button type="button" id="modalSubmitBtn" onclick="submitModal()"
            class="flex-1 text-white font-semibold py-2.5 rounded-lg transition text-sm">
            送信する
          </button>
        </div>
      </div>
    </div>

    <script>
      let currentAction = ''

      function addMemo(t) {
        const el = document.getElementById('approvalMemo')
        if (!el) return
        const v = el.value.trim()
        el.value = v ? (v.endsWith('／') ? v + t : v + '／' + t) : t
        el.focus()
      }
      function submitAction(action) {
        const memoEl = document.getElementById('approvalMemo')
        const memo = memoEl ? memoEl.value.trim() : ''
        if (action === 'approve' && !confirm('この申請を承認しますか？' + (memo ? '\\n\\n承認メモ：' + memo : ''))) return
        document.getElementById('actionInput').value = action
        document.getElementById('commentHidden').value = ''
        document.getElementById('reviewForm').submit()
      }

      function openModal(action) {
        currentAction = action
        const modal = document.getElementById('actionModal')
        const title = document.getElementById('modalTitle')
        const desc = document.getElementById('modalDesc')
        const btn = document.getElementById('modalSubmitBtn')
        if (action === 'return') {
          title.textContent = '↩ 差し戻し'
          desc.textContent = '差し戻し理由を入力してください。申請者にメールで通知されます。'
          btn.className = btn.className.replace(/bg-\\S+/, '') 
          btn.style.background = '#f97316'
        } else {
          title.textContent = '⏸ 保留（質問）'
          desc.textContent = '質問内容を入力してください。申請者にメールで通知されます。'
          btn.style.background = '#eab308'
        }
        document.getElementById('modalComment').value = ''
        modal.classList.remove('hidden')
        setTimeout(() => document.getElementById('modalComment').focus(), 100)
      }

      function closeModal() {
        document.getElementById('actionModal').classList.add('hidden')
      }

      function submitModal() {
        const comment = document.getElementById('modalComment').value.trim()
        if (!comment) {
          alert('理由を入力してください')
          document.getElementById('modalComment').focus()
          return
        }
        document.getElementById('actionInput').value = currentAction
        document.getElementById('commentHidden').value = comment
        document.getElementById('reviewForm').submit()
      }

      // モーダル外クリックで閉じる
      document.getElementById('actionModal').addEventListener('click', function(e) {
        if (e.target === this) closeModal()
      })
    </script>
  `
  return c.html(layout('承認・差し戻し', content, user))
})

// ============================================================
// 管理組合宛請求書PDFのアップロード（元請セット申請用）
// ============================================================
applications.post('/:id/kumiai-invoice/upload', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const id = c.req.param('id')

  const app = await db.prepare('SELECT * FROM applications WHERE id = ?').bind(id).first() as any
  if (!app) return c.notFound()

  // 元請でない場合は拒否
  if (app.payment_target !== 'td' || app.td_type !== 'motouke') {
    return c.redirect(`/applications/${id}?err=not_motouke`)
  }

  const body = await c.req.parseBody()
  const file = body.kumiai_invoice as File | undefined
  if (!file || file.size === 0) {
    return c.redirect(`/applications/${id}?err=no_file`)
  }

  // R2に保存
  const ext = (file.name.split('.').pop() || 'pdf').toLowerCase()
  const fileKey = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const key = `attachments/${app.application_number}/kumiai_${fileKey}.${ext}`
  await c.env.R2.put(key, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type || 'application/pdf' }
  })

  // attachments に登録
  await db.prepare(
    'INSERT INTO attachments (application_id, file_type, file_name, file_key) VALUES (?, ?, ?, ?)'
  ).bind(id, 'kumiai_invoice', file.name, key).run()

  // 直前のURL（承認画面）に戻す
  const referer = c.req.header('Referer')
  return c.redirect(referer && referer.includes('/review/') ? referer : `/applications/${id}`)
})

// 管理組合宛請求書PDFの削除
applications.post('/:id/kumiai-invoice/delete', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const id = c.req.param('id')
  const body = await c.req.parseBody() as any
  const attId = body.att_id

  const att = await db.prepare(
    'SELECT * FROM attachments WHERE id = ? AND application_id = ? AND file_type = ?'
  ).bind(attId, id, 'kumiai_invoice').first() as any

  if (att) {
    try { await c.env.R2.delete(att.file_key) } catch {}
    await db.prepare('DELETE FROM attachments WHERE id = ?').bind(attId).run()
  }

  const referer = c.req.header('Referer')
  return c.redirect(referer && referer.includes('/review/') ? referer : `/applications/${id}`)
})

// 手動リマインド送信（申請B作成が滞っている申請者向け）
//
// ⚠️ 【現在このエンドポイントを叩くUIは非表示化されています】(A案)
//    - 申請詳細画面のバナーは src/routes/applications.ts の (false && ...) 条件で非表示
//    - 管理組合宛請求書アップロード時の自動通知で十分カバーできるため
//    - 将来「N日以上滞留申請の一括催促」など別要件で再利用する可能性があるため
//      エンドポイント本体は削除せず残置しています
//    - 復活させる場合はバナー側の `false && ` を削除するだけで動きます
applications.post('/:id/motouke-remind', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const id = c.req.param('id')

  const app = await db.prepare(`
    SELECT a.*, u.name as applicant_name
    FROM applications a JOIN users u ON a.applicant_id = u.id
    WHERE a.id = ?
  `).bind(id).first() as any
  if (!app) return c.notFound()

  // 元請以外は拒否
  if (app.payment_target !== 'td' || app.td_type !== 'motouke') {
    return c.redirect(`/applications/${id}`)
  }

  // 既に後続Bがある場合はスキップ
  const existingB = await db.prepare(
    'SELECT id FROM applications WHERE original_application_id = ? LIMIT 1'
  ).bind(id).first() as any
  if (existingB) {
    return c.redirect(`/applications/${id}?motouke_remind=already`)
  }

  // 管理組合宛請求書がアップロードされているか確認
  const kumiaiAtt = await db.prepare(
    'SELECT id FROM attachments WHERE application_id = ? AND file_type = ? LIMIT 1'
  ).bind(id, 'kumiai_invoice').first() as any
  if (!kumiaiAtt) {
    return c.redirect(`/applications/${id}?motouke_remind=no_pdf`)
  }

  const origin = new URL(c.req.url).origin
  const newAppUrl = `${origin}/applications/${id}/motouke-b/confirm`
  const isTestApp = app.is_test === 1

  runInBackground(c, async () => {
    await sendNotification(db, 'motouke_next', app.applicant_id, {
      appNumber: app.application_number,
      title: app.title,
      applicantName: app.applicant_name,
      appUrl: newAppUrl,
      isTest: isTestApp,
    } as any)

    await db.prepare(
      'INSERT INTO notification_logs (application_id, recipient_id, notification_type, email_to, subject, status) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(id, app.applicant_id, 'motouke_next_remind', '', (isTestApp ? '[TEST] ' : '') + `【再送信】${app.application_number} - 管理組合宛の請求書の承認・回覧開始のお願い`, 'sent').run()
  })

  return c.redirect(`/applications/${id}?motouke_remind=ok`)
})

// ============================================================
// 元請セット申請B: ワンクリック確認画面 → 回覧開始
// ============================================================
applications.get('/:id/motouke-b/confirm', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const id = c.req.param('id')

  // 元申請A取得
  const sourceApp = await db.prepare(`
    SELECT a.*, m.name as mansion_name, m.mansion_number, m.accounting_user_id
    FROM applications a
    LEFT JOIN mansions m ON a.mansion_id = m.id
    WHERE a.id = ? AND a.payment_target = 'td' AND a.td_type = 'motouke'
  `).bind(id).first() as any

  if (!sourceApp) {
    return c.html(`<p style="padding:2rem;color:#dc2626">⛔ 元請申請が見つかりません</p>`, 404)
  }

  // 権限: 申請者本人 or 管理者のみ
  if (sourceApp.applicant_id !== user.uid && !user.is_admin) {
    return c.html(`<p style="padding:2rem;color:#dc2626">⛔ この元請セット申請Bの作成権限がありません（元申請の申請者本人のみ作成できます）</p>`, 403)
  }

  // 既に後続Bが作成されている場合はそちらへリダイレクト
  const existingB = await db.prepare(
    'SELECT id, application_number FROM applications WHERE original_application_id = ? LIMIT 1'
  ).bind(id).first() as any
  if (existingB) {
    return c.redirect(`/applications/${existingB.id}?motouke_dup=1`)
  }

  // 管理組合宛請求書PDFを取得
  const kumiaiAtt = await db.prepare(
    'SELECT * FROM attachments WHERE application_id = ? AND file_type = ? ORDER BY id DESC LIMIT 1'
  ).bind(id, 'kumiai_invoice').first() as any
  if (!kumiaiAtt) {
    return c.html(`<p style="padding:2rem;color:#dc2626">⛔ 元申請にまだ管理組合宛請求書PDFがアップロードされていません。本橋（業務管理課）のアップロード完了をお待ちください。</p>`, 400)
  }

  // 元申請の回覧ステップ（Step1・Step2の担当者）を取得
  const sourceSteps = await db.prepare(`
    SELECT cs.step_number, cs.reviewer_id, u.name as reviewer_name, u.role as reviewer_role
    FROM circulation_steps cs JOIN users u ON cs.reviewer_id = u.id
    WHERE cs.application_id = ? ORDER BY cs.step_number
  `).bind(id).all()

  const step1 = (sourceSteps.results as any[]).find(s => s.step_number === 1)
  const step2 = (sourceSteps.results as any[]).find(s => s.step_number === 2)

  // Step3: マンションマスタから会計担当を取得
  //  - マンションに会計担当が設定済み → その人で固定表示
  //  - マンションに会計担当が未設定 → プルダウンで選択させる（accountingロールから）
  //    ※ フォールバックで勝手に誰かを選ぶのはやめる（意図しない人に承認依頼が飛ぶのを防ぐ）
  //  - テストモード（user.test_mode=1 かつ admin）→ 常にプルダウンを表示し、
  //    会計ロール＋本橋・山崎から選択可（テスト用途）
  const isTestMode = user.is_admin && user.test_mode === 1
  let step3User: any = null
  let step3IsFixed = false  // true: マンションマスタで確定, false: 未設定なのでユーザーが選ぶ
  if (sourceApp.accounting_user_id) {
    step3User = await db.prepare(
      "SELECT id, name, role FROM users WHERE id = ? AND is_active = 1"
    ).bind(sourceApp.accounting_user_id).first() as any
    step3IsFixed = !!step3User
  }
  // テストモード時は必ずプルダウン表示（固定化を上書き）
  if (isTestMode) {
    step3IsFixed = false
  }
  // 候補一覧の取得
  //   - 通常時: accountingロールのみ
  //   - テストモード時: 全アクティブユーザー（ロール表記付き）
  const step3Candidates = step3IsFixed
    ? []
    : isTestMode
      ? ((await db.prepare(
          "SELECT id, name, role FROM users WHERE is_active = 1 AND (role = 'accounting' OR employee_number IN ('030','049')) ORDER BY CASE WHEN role = 'accounting' THEN 0 ELSE 1 END, name"
        ).all()).results as any[])
      : ((await db.prepare(
          "SELECT id, name, role FROM users WHERE role = 'accounting' AND is_active = 1 ORDER BY name"
        ).all()).results as any[])

  // エラー表示
  const err = c.req.query('err')
  let errHtml = ''
  if (err === 'no_step1') errHtml = '<div class="bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3 rounded-lg mb-4">❌ 元申請Aに上長（Step1）が設定されていません</div>'
  else if (err === 'no_step2') errHtml = '<div class="bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3 rounded-lg mb-4">❌ 元申請Aに業務管理課（Step2）が設定されていません</div>'
  else if (err === 'no_step3') errHtml = '<div class="bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3 rounded-lg mb-4">❌ マンションに会計担当（マンション会計）が設定されていません。管理画面 → マンション管理マスタから会計担当を設定してください</div>'
  else if (err) errHtml = `<div class="bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3 rounded-lg mb-4">❌ ${err}</div>`

  const isTestApp = sourceApp.is_test === 1
  const kumiaiAmount = sourceApp.kumiai_amount || 0

  const content = `
    <div class="max-w-2xl mx-auto space-y-5">
      ${errHtml}

      <!-- ヘッダー -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div class="flex items-center gap-2 mb-2 flex-wrap">
          <span class="bg-emerald-100 text-emerald-700 text-xs font-bold px-2 py-0.5 rounded-full">🔗 元請セット申請B（後続）</span>
          ${isTestApp ? '<span class="bg-yellow-100 text-yellow-800 text-xs font-bold px-2 py-0.5 rounded-full border border-yellow-300">🧪 テスト申請</span>' : ''}
        </div>
        <h2 class="text-xl font-bold text-gray-800 mb-4">${sourceApp.mansion_name || sourceApp.title} - 管理組合宛請求書の回覧</h2>

        <!-- 業務ユーザー向けの説明バナー -->
        <div class="bg-amber-50 border-2 border-amber-300 rounded-lg p-4 mb-3 flex items-start gap-3">
          <span class="text-2xl">📬</span>
          <div class="flex-1 text-sm">
            <p class="font-bold text-amber-900 mb-1">管理組合宛の請求書ができました</p>
            <p class="text-amber-800 leading-relaxed">
              業務管理課が作成した<strong>管理組合宛の請求書</strong>を下に表示しています。<br>
              内容を確認して問題なければ、ページ下の <strong>「承認・回覧開始」</strong> ボタンを押してください。<br>
              押すと、この請求書が上長へ回覧されます（金額・回覧先は自動設定済）。
            </p>
          </div>
        </div>

        <div class="bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-sm">
          <p class="text-emerald-800">
            <strong>🔗 元申請A:</strong>
            <a href="/applications/${sourceApp.id}" class="text-emerald-700 hover:underline font-mono ml-1">${sourceApp.application_number}</a>
            <span class="text-emerald-600 text-xs ml-2">（業者請求書の回覧）</span>
          </p>
        </div>
      </div>

      <!-- 注意書き + 実行ボタン（申請内容の上に配置） -->
      <div class="bg-blue-50 border-2 border-blue-200 rounded-xl p-5">
        <p class="text-sm text-blue-900 mb-4">
          ⚠️ <strong>管理組合宛の請求書の内容を前の画面でご確認</strong>いただけましたでしょうか？<br>
          下のボタンを押すと、この請求書が<strong>上長 → 業務管理課 → マンション会計課</strong>の順で回覧されます。
        </p>
        <form method="POST" action="/applications/${id}/motouke-b/confirm" id="motoukeBForm">
          <div class="flex gap-3 flex-wrap">
            <button type="submit" id="startBtn"
              class="flex-1 min-w-[200px] bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-6 py-3 rounded-lg transition text-base shadow-md flex items-center justify-center gap-2">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
              </svg>
              承認・回覧開始 →
            </button>
            <a href="/applications/${id}"
              class="px-5 py-3 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50 transition flex items-center justify-center">
              ← 前の画面に戻ってPDFを再確認
            </a>
          </div>
        </form>
      </div>

      <!-- 申請内容 -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div class="flex items-center gap-2 mb-4">
          <svg class="w-5 h-5 text-[#396999]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>
          </svg>
          <h3 class="font-semibold text-gray-800">申請内容（自動設定）</h3>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
          <div>
            <p class="text-xs text-gray-400">マンション</p>
            <p class="font-medium mt-0.5">${sourceApp.mansion_name || '-'}</p>
          </div>
          <div>
            <p class="text-xs text-gray-400">支払先</p>
            <p class="font-medium mt-0.5"><span class="bg-green-100 text-green-700 text-xs px-2 py-0.5 rounded-full">管理組合</span></p>
          </div>
          <div>
            <p class="text-xs text-gray-400">管理組合請求金額</p>
            <p class="font-medium mt-0.5 text-lg">${Number(kumiaiAmount).toLocaleString()}円</p>
          </div>
          <div>
            <p class="text-xs text-gray-400">申請者</p>
            <p class="font-medium mt-0.5">${user.name}</p>
          </div>
          ${sourceApp.remarks ? `
          <div class="col-span-full">
            <p class="text-xs text-gray-400">備考（元申請Aから継承）</p>
            <p class="text-sm mt-0.5 bg-gray-50 border border-gray-200 rounded p-2">${sourceApp.remarks}</p>
          </div>
          ` : ''}
        </div>
      </div>

      <!-- 回覧経路 -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div class="flex items-center gap-2 mb-4">
          <svg class="w-5 h-5 text-purple-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0"/>
          </svg>
          <h3 class="font-semibold text-gray-800">回覧経路（元申請Aから自動流用）</h3>
        </div>
        <div class="space-y-2">
          <div class="flex items-center gap-3 border border-[#AECBE5] bg-[#EEF4FA] rounded-lg p-3">
            <span class="inline-flex items-center justify-center w-7 h-7 bg-[#D5E5F2] text-[#2E5580] rounded-full text-xs font-bold">1</span>
            <span class="text-xs text-gray-500 w-16 shrink-0">上長</span>
            <span class="text-sm font-medium text-gray-800 flex-1">${step1 ? step1.reviewer_name : '<span class="text-red-500">未設定</span>'}</span>
          </div>
          <div class="flex items-center gap-3 border border-orange-200 bg-orange-50 rounded-lg p-3">
            <span class="inline-flex items-center justify-center w-7 h-7 bg-orange-100 text-orange-700 rounded-full text-xs font-bold">2</span>
            <span class="text-xs text-gray-500 w-16 shrink-0">業務管理課</span>
            <span class="text-sm font-medium text-gray-800 flex-1">${step2 ? step2.reviewer_name : '<span class="text-red-500">未設定</span>'}</span>
          </div>
          <div class="flex items-center gap-3 border ${step3IsFixed ? 'border-green-200 bg-green-50' : isTestMode ? 'border-yellow-400 bg-yellow-50' : 'border-amber-300 bg-amber-50'} rounded-lg p-3">
            <span class="inline-flex items-center justify-center w-7 h-7 ${step3IsFixed ? 'bg-green-100 text-green-700' : isTestMode ? 'bg-yellow-100 text-yellow-800' : 'bg-amber-100 text-amber-800'} rounded-full text-xs font-bold">3</span>
            <span class="text-xs text-gray-500 w-16 shrink-0">マンション会計</span>
            ${step3IsFixed
              ? `<span class="text-sm font-medium text-gray-800 flex-1">${step3User.name}</span>`
              : step3Candidates.length > 0
                ? `
                  <div class="flex-1">
                    ${isTestMode ? `
                      <div class="flex items-center gap-2 mb-1">
                        <span class="text-xs font-bold text-yellow-800 bg-yellow-200 px-2 py-0.5 rounded-full">🧪 テストモード</span>
                      </div>
                    ` : ''}
                    <select name="step3_user_id" form="motoukeBForm" required
                      class="w-full text-sm font-medium text-gray-800 px-3 py-1.5 border ${isTestMode ? 'border-yellow-400 bg-white focus:ring-yellow-500' : 'border-amber-400 bg-white focus:ring-amber-500'} rounded focus:ring-2 outline-none">
                      <option value="">▼ ${isTestMode ? 'ユーザーを選択してください' : '会計担当者を選択してください'}</option>
                      ${step3Candidates.map((u: any) => {
                        const roleTag = ''  // 役職の英語表記 [role] は非表示
                        // マンションマスタで元々設定されていた人がいれば初期選択
                        const isDefault = sourceApp.accounting_user_id && u.id === sourceApp.accounting_user_id
                        return `<option value="${u.id}" ${isDefault ? 'selected' : ''}>${u.name}${roleTag}</option>`
                      }).join('')}
                    </select>
                    ${isTestMode
                      ? `<p class="text-xs text-yellow-800 mt-1 leading-relaxed">
                          🧪 <strong>テストモード</strong>: ロール制限を解除して全アクティブユーザーから選択できます。<br>
                          本番運用では accounting ロールのユーザーのみが候補になります。
                        </p>`
                      : `<p class="text-xs text-amber-800 mt-1 leading-relaxed">
                          ⚠️ このマンションには会計担当が未設定のため、今回はこちらから選んでください。<br>
                          恒久設定は <a href="/admin/mansions" target="_blank" class="text-amber-900 underline font-semibold">マンション管理マスタ</a> から行うのが本来です。
                        </p>`
                    }
                  </div>
                `
                : `<span class="text-sm text-red-600 flex-1">❌ accountingロールのユーザーが1人も登録されていません。管理者にお問い合わせください</span>`
            }
          </div>
        </div>
      </div>

      <!--
        【削除】管理組合宛請求書PDF セクション（案②）
        削除理由:
          - 直前の申請詳細画面のバナー内で既に大きくPDFプレビュー/DLボタンを表示済み
          - 同じPDFを2画面で見せるのは冗長 (ユーザー要望による整理)
        補足:
          - PDF取得ロジック (kumiaiAtt fetch) は上部で残しており
            未アップロード時のエラー画面表示に引き続き使用されます
        【移動】注意書き + 実行ボタンは「申請内容」ブロックの上に移動しました
          （申請者がスクロールせずに承認・回覧開始ボタンに到達できるよう改善）
      -->
    </div>

    <script>
      // 二重送信防止
      document.getElementById('motoukeBForm').addEventListener('submit', function(e) {
        const btn = document.getElementById('startBtn')
        btn.disabled = true
        btn.innerHTML = '<svg class="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" class="opacity-75"></path></svg>回覧を開始しています...'
      })
    </script>
  `
  return c.html(layout('管理組合宛の請求書 - 承認・回覧開始', content, user))
})

// 元請セット申請B の作成実行（確認画面からの POST）
applications.post('/:id/motouke-b/confirm', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const id = c.req.param('id')

  // 元申請A取得
  const sourceApp = await db.prepare(`
    SELECT a.*, m.name as mansion_name, m.accounting_user_id
    FROM applications a LEFT JOIN mansions m ON a.mansion_id = m.id
    WHERE a.id = ? AND a.payment_target = 'td' AND a.td_type = 'motouke'
  `).bind(id).first() as any

  if (!sourceApp) {
    return c.html(`<p style="padding:2rem;color:#dc2626">⛔ 元請申請が見つかりません</p>`, 404)
  }
  if (sourceApp.applicant_id !== user.uid && !user.is_admin) {
    return c.html(`<p style="padding:2rem;color:#dc2626">⛔ 作成権限がありません</p>`, 403)
  }

  // 二重作成防止
  const existingB = await db.prepare(
    'SELECT id FROM applications WHERE original_application_id = ? LIMIT 1'
  ).bind(id).first() as any
  if (existingB) {
    return c.redirect(`/applications/${existingB.id}?motouke_dup=1`)
  }

  // 管理組合宛請求書取得
  const kumiaiAtt = await db.prepare(
    'SELECT * FROM attachments WHERE application_id = ? AND file_type = ? ORDER BY id DESC LIMIT 1'
  ).bind(id, 'kumiai_invoice').first() as any
  if (!kumiaiAtt) {
    return c.redirect(`/applications/${id}/motouke-b/confirm?err=${encodeURIComponent('管理組合宛請求書PDFが未アップロードです')}`)
  }

  // 元申請の Step1/Step2 担当者を取得
  const sourceSteps = await db.prepare(
    'SELECT step_number, reviewer_id FROM circulation_steps WHERE application_id = ? ORDER BY step_number'
  ).bind(id).all()
  const step1 = (sourceSteps.results as any[]).find(s => s.step_number === 1)
  const step2 = (sourceSteps.results as any[]).find(s => s.step_number === 2)

  if (!step1) return c.redirect(`/applications/${id}/motouke-b/confirm?err=no_step1`)
  if (!step2) return c.redirect(`/applications/${id}/motouke-b/confirm?err=no_step2`)

  // Step3: マンションの会計担当を決定
  //   優先順位:
  //     0) テストモード ON かつ プルダウンから選ばれた場合 → その値を優先（会計＋本橋・山崎）
  //     1) マンションマスタに accounting_user_id が設定済み → それを使用（プルダウン非表示）
  //     2) マンションマスタ未設定 → 確認画面のプルダウンから選ばれた step3_user_id を使用
  //   ※ フォールバックで勝手に誰かを選ぶのはやめる（意図しない承認依頼を防ぐ）
  const isTestModePost = user.is_admin && user.test_mode === 1
  const body = await c.req.parseBody() as any
  const submittedStep3 = body.step3_user_id ? parseInt(String(body.step3_user_id)) : null

  let step3Id: number | null = null

  if (isTestModePost && submittedStep3) {
    // テストモード: プルダウン優先、会計ロール＋本橋・山崎を許容
    const target = await db.prepare(
      "SELECT id, role, is_active FROM users WHERE id = ? AND (role = 'accounting' OR employee_number IN ('030','049'))"
    ).bind(submittedStep3).first() as any
    if (!target || !target.is_active) {
      return c.redirect(`/applications/${id}/motouke-b/confirm?err=${encodeURIComponent('選択されたユーザーが存在しないか無効化されています')}`)
    }
    step3Id = target.id
  } else if (sourceApp.accounting_user_id) {
    // 通常: マンションマスタ優先
    step3Id = sourceApp.accounting_user_id
  } else if (submittedStep3) {
    // 通常＋マスタ未設定: プルダウンから accountingロール限定で選択
    const target = await db.prepare(
      "SELECT id, role, is_active FROM users WHERE id = ? AND (role = 'accounting' OR employee_number IN ('030','049'))"
    ).bind(submittedStep3).first() as any
    if (!target || !target.is_active) {
      return c.redirect(`/applications/${id}/motouke-b/confirm?err=${encodeURIComponent('選択されたユーザーが存在しないか無効化されています')}`)
    }
    if (target.role !== 'accounting') {
      return c.redirect(`/applications/${id}/motouke-b/confirm?err=${encodeURIComponent('マンション会計課ロールのユーザーを選択してください')}`)
    }
    step3Id = target.id
  } else {
    return c.redirect(`/applications/${id}/motouke-b/confirm?err=${encodeURIComponent('マンション会計課の担当者を選択してください')}`)
  }
  if (!step3Id) return c.redirect(`/applications/${id}/motouke-b/confirm?err=no_step3`)

  // 申請B の application_number を生成
  const appNumber = generateApplicationNumber()

  // 元申請の is_test を継承
  const isTestFlag = sourceApp.is_test === 1 ? 1 : 0

  // 回覧開始日: 本日
  const today = jstToday()

  // 申請B を INSERT
  const result = await db.prepare(`
    INSERT INTO applications (
      application_number, title, mansion_id, applicant_id, circulation_start_date,
      payment_target, account_item, td_type, kumiai_amount, gyosha_amount, budget_amount,
      commission_rate, remarks, status, current_step, resubmit_count, original_application_id, is_test
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'circulating', 1, 0, ?, ?)
  `).bind(
    appNumber,
    sourceApp.title || sourceApp.mansion_name || '',   // タイトルは元申請A から継承
    sourceApp.mansion_id,
    user.uid,
    today,
    'kumiai',                     // 支払先: 管理組合
    null,                         // account_item は元請Bでは未設定（必要なら申請Aから継承も可）
    null,                         // td_type: 元請Bは kumiai なので null
    sourceApp.kumiai_amount,      // 組合請求金額
    null,                         // 業者支払金額は kumiai には不要
    0,                            // 手数料（円）: 完全スキップ = 0（Q2 案A）
    null,                         // 手数料（％）: なし
    sourceApp.remarks || null,    // 備考は元申請Aから継承（Q3 案A）
    id,                           // original_application_id: 元申請AのID
    isTestFlag                    // is_test 継承
  ).run()

  const appId = result.meta.last_row_id as number
  // 請求金額：管理組合宛の請求金額を使う（無ければ請求書を裏で読む）
  if (sourceApp.kumiai_amount) {
    await db.prepare(`UPDATE applications SET invoice_amount = ?, amount_status = 'manual' WHERE id = ?`).bind(sourceApp.kumiai_amount, appId).run()
    runInBackground(c, () => readAppVendor(c.env, appId))
  } else {
    runInBackground(c, () => readAppAmount(c.env, appId))
  }

  // 添付ファイル: 管理組合宛請求書PDFを invoice1 として引き継ぐ（同じR2キーを参照）
  await db.prepare(
    'INSERT INTO attachments (application_id, file_type, file_name, file_key) VALUES (?, ?, ?, ?)'
  ).bind(appId, 'invoice1', kumiaiAtt.file_name, kumiaiAtt.file_key).run()

  // 回覧ステップを直接 INSERT（元申請Aから流用した担当者ID）
  await db.prepare(
    'INSERT INTO circulation_steps (application_id, step_number, reviewer_id, status) VALUES (?, 1, ?, "pending")'
  ).bind(appId, step1.reviewer_id).run()
  await db.prepare(
    'INSERT INTO circulation_steps (application_id, step_number, reviewer_id, status) VALUES (?, 2, ?, "pending")'
  ).bind(appId, step2.reviewer_id).run()
  await db.prepare(
    'INSERT INTO circulation_steps (application_id, step_number, reviewer_id, status) VALUES (?, 3, ?, "pending")'
  ).bind(appId, step3Id).run()

  // 最初の承認者（上長）にメール/LINE WORKS通知
  const firstStep = await db.prepare(
    'SELECT cs.*, u.email, u.name FROM circulation_steps cs JOIN users u ON cs.reviewer_id = u.id WHERE cs.application_id = ? AND cs.step_number = 1'
  ).bind(appId).first() as any

  if (firstStep) {
    const appUrl = `${new URL(c.req.url).origin}/applications/${appId}`
    runInBackground(c, async () => {
      await sendNotification(db, 'review_request', firstStep.reviewer_id, {
        appNumber,
        title: sourceApp.title || sourceApp.mansion_name || '',
        applicantName: user.name,
        appUrl,
        isTest: isTestFlag === 1
      })
      await db.prepare(
        'INSERT INTO notification_logs (application_id, recipient_id, notification_type, email_to, subject, status) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(appId, firstStep.reviewer_id, 'review_request', firstStep.email,
        (isTestFlag === 1 ? '[TEST] ' : '') + buildMailSubject('review_request', appNumber), 'sent'
      ).run()
    })
  }

  // 完了 → 申請B詳細画面へ
  return c.redirect(`/applications/${appId}?motouke_b_created=1`)
})

// 承認アクション処理
applications.post('/:id/review/:stepId', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const { id, stepId } = c.req.param()
  const body = await c.req.parseBody() as any
  const { action, comment } = body

  const step = await db.prepare(
    'SELECT * FROM circulation_steps WHERE id = ? AND application_id = ?'
  ).bind(stepId, id).first() as any
  if (!step || step.reviewer_id !== user.uid) return c.redirect(`/applications/${id}`)

  const app = await db.prepare(`
    SELECT a.*, u.email as applicant_email, u.name as applicant_name, m.name as mansion_name
    FROM applications a JOIN users u ON a.applicant_id = u.id LEFT JOIN mansions m ON m.id = a.mansion_id WHERE a.id = ?
  `).bind(id).first() as any
  if (!app) return c.redirect(`/applications/${id}`)
  if (step.status === 'recalled' || (app.recalled_at && app.status === 'returned')) {
    return c.redirect(`/applications/${id}?recall_blocked=1`)
  }

  const appUrl = `${new URL(c.req.url).origin}/applications/${id}`
  const isTestApp = app.is_test === 1

  if (action === 'approve') {
    // 最終承認者（この申請で一番後ろの段階）だけ承認メモを残せる
    const lastStep = await db.prepare('SELECT MAX(step_number) AS n FROM circulation_steps WHERE application_id = ?').bind(id).first() as any
    const isFinal = lastStep && Number(lastStep.n) === Number(step.step_number)
    const memo = isFinal ? String(body.approval_memo || '').trim().slice(0, 200) : ''
    // ステップを承認
    await db.prepare(
      'UPDATE circulation_steps SET status = "approved", acted_at = datetime("now"), approval_memo = ? WHERE id = ?'
    ).bind(memo || null, stepId).run()

    // 次のステップへ
    const nextStep = await db.prepare(
      'SELECT cs.*, u.email, u.name FROM circulation_steps cs JOIN users u ON cs.reviewer_id = u.id WHERE cs.application_id = ? AND cs.step_number > ? AND cs.status = "pending" ORDER BY cs.step_number ASC LIMIT 1'
    ).bind(id, step.step_number).first() as any

    if (nextStep) {
      await db.prepare('UPDATE applications SET current_step = ?, updated_at = datetime("now") WHERE id = ?').bind(nextStep.step_number, id).run()
      // 通知はバックグラウンドで送信
      runInBackground(c, async () => {
        await sendNotification(db, 'review_request', nextStep.reviewer_id, {
          appNumber: app.application_number, title: app.title, applicantName: app.applicant_name, appUrl,
          isTest: isTestApp
        })
      })
    } else {
      // 全ステップ完了
      await db.prepare('UPDATE applications SET status = "completed", updated_at = datetime("now") WHERE id = ?').bind(id).run()
      runInBackground(c, async () => {
        await sendNotification(db, 'completed', app.applicant_id, {
          appNumber: app.application_number, title: app.title, applicantName: app.applicant_name, appUrl,
          isTest: isTestApp
        })
      })
    }

    // === 個人用の自動保存: 承認した人に「個人用の自動保存」が設定されていれば、請求書PDFをその人のフォルダへ保存 ===
    {
      const approverUid = Number(user.uid)
      const appIdForPersonal = Number(id)
      runInBackground(c, () => runPersonalOnApprove(c.env as SyncEnv, approverUid, appIdForPersonal))
    }

    // === Google Drive 自動保存: 業務管理課(Step2)承認時に全添付ファイルを共有ドライブへ保存 ===
    // 業務を止めないよう waitUntil でバックグラウンド実行。失敗時は drive_uploads に記録される
    // (管理者メニュー「Drive自動保存」から失敗一覧確認・再試行可能)
    if (step.step_number === 2) {
      const driveEnv = c.env as SyncEnv
      // Secret未設定の環境ではスキップ (初期セットアップ前)
      if (driveEnv.GOOGLE_OAUTH_CLIENT_ID && driveEnv.DRIVE_ROOT_FOLDER_ID) {
        const appId = Number(id)
        runInBackground(c, async () => {
          try {
            const r = await syncApplicationToDrive(driveEnv, appId)
            console.log(`[drive-sync] app=${appId} success=${r.success} failed=${r.failed} skipped=${r.skipped}`)
          } catch (e) {
            console.error(`[drive-sync] app=${appId} 全体エラー:`, (e as any)?.message || e)
          }
        })
      } else {
        console.log('[drive-sync] Secret未設定のためスキップ (GOOGLE_OAUTH_CLIENT_ID / DRIVE_ROOT_FOLDER_ID)')
      }
    }

    // === 見積書・請求書作成 管理簿: 元請の回覧は 業務管理課(Step2)承認時に見積書を指定フォルダへ保存し管理簿に追加 ===
    if (step.step_number === 2 && app.payment_target === 'td' && app.td_type === 'motouke') {
      const appIdForLedger = Number(id)
      runInBackground(c, async () => {
        const r = await registerEstimate(c.env, appIdForLedger)
        console.log(`[estimate-ledger] app=${appIdForLedger} ${r.status} ledger=${r.ledgerId ?? '-'}`)
      })
    }

    // === 元請セット申請: 本橋(step2)承認時に、管理組合宛PDFがアップロードされていれば申請者に後続申請通知 ===
    if (step.step_number === 2 && app.payment_target === 'td' && app.td_type === 'motouke') {
      // 既に後続Bが作成されていないかチェック
      const existingB = await db.prepare(
        'SELECT id FROM applications WHERE original_application_id = ? LIMIT 1'
      ).bind(id).first() as any

      // 管理組合宛請求書がアップロードされているか確認
      const kumiaiAtt = await db.prepare(
        'SELECT id FROM attachments WHERE application_id = ? AND file_type = ? LIMIT 1'
      ).bind(id, 'kumiai_invoice').first() as any

      if (!existingB && kumiaiAtt) {
        const origin = new URL(c.req.url).origin
        const newAppUrl = `${origin}/applications/${id}/motouke-b/confirm`
        runInBackground(c, async () => {
          await sendNotification(db, 'motouke_next', app.applicant_id, {
            appNumber: app.application_number,
            title: app.title,
            applicantName: app.applicant_name,
            appUrl: newAppUrl,
            isTest: isTestApp,
          } as any)
          await db.prepare(
            'INSERT INTO notification_logs (application_id, recipient_id, notification_type, email_to, subject, status) VALUES (?, ?, ?, ?, ?, ?)'
          ).bind(id, app.applicant_id, 'motouke_next', app.applicant_email || '',
            (isTestApp ? '[TEST] ' : '') + `【元請セット申請】${app.application_number} - 管理組合宛請求書の申請をお願いします`, 'sent').run()
        })
      }
    }

  } else if (action === 'reject') {
    await db.prepare(
      'UPDATE circulation_steps SET status = "rejected", action_comment = ?, acted_at = datetime("now") WHERE id = ?'
    ).bind(comment, stepId).run()
    await db.prepare('UPDATE applications SET status = "rejected", updated_at = datetime("now") WHERE id = ?').bind(id).run()
    runInBackground(c, async () => {
      await sendNotification(db, 'rejected', app.applicant_id, {
        appNumber: app.application_number, title: app.title, applicantName: app.applicant_name, comment, appUrl,
        isTest: isTestApp
      })
    })

  } else if (action === 'hold') {
    await db.prepare(
      'UPDATE circulation_steps SET status = "on_hold", action_comment = ?, acted_at = datetime("now") WHERE id = ?'
    ).bind(comment, stepId).run()
    await db.prepare('UPDATE applications SET status = "on_hold", updated_at = datetime("now") WHERE id = ?').bind(id).run()
    runInBackground(c, async () => {
      await sendNotification(db, 'on_hold', app.applicant_id, {
        appNumber: app.application_number, title: app.title, applicantName: app.applicant_name, comment, appUrl,
        isTest: isTestApp
      })
    })

  } else if (action === 'return') {
    // 差し戻し：申請者に戻す
    await db.prepare(
      'UPDATE circulation_steps SET status = "returned", action_comment = ?, acted_at = datetime("now") WHERE id = ?'
    ).bind(comment, stepId).run()
    await db.prepare(`
      UPDATE applications SET
        status = "returned",
        returned_reason = ?,
        returned_from_step = ?,
        returned_by_id = ?,
        updated_at = datetime("now")
      WHERE id = ?
    `).bind(comment, step.step_number, user.uid, id).run()

    // 申請者へ統合通知（メール + LINE WORKS）はバックグラウンドで送信
    runInBackground(c, async () => {
      await sendNotification(db, 'returned', app.applicant_id, {
        appNumber: app.application_number,
        title: app.title,
        applicantName: app.applicant_name,
        returnedReason: comment,
        returnedFromStep: step.step_number,
        returnedByName: user.name,
        appUrl,
        isTest: isTestApp
      })
    })
  }

  // 承認・否決・保留・差し戻しのあとは、来た画面（申請一覧／ダッシュボード）に戻る
  //   来た画面がわからないとき（メールのリンクから直接開いた等）は申請一覧へ
  if (['approve', 'reject', 'hold', 'return'].includes(String(action))) {
    const doneMsg: Record<string, string> = { approve: '承認しました', reject: '否決しました', hold: '保留にしました', return: '差し戻しました' }
    const back = safeReturnTo(body.return_to)
    const u = new URL(back, 'http://x')
    u.searchParams.set('done', doneMsg[String(action)])
    u.searchParams.set('done_app', `${app.mansion_name || app.title || ''}（${app.application_number}）`)
    return c.redirect(u.pathname + u.search)
  }
  return c.redirect(`/applications/${id}`)
})

// 戻り先として使ってよいのは、このシステムの申請一覧とダッシュボードだけ
function safeReturnTo(v: any): string {
  const raw = String(v || '').trim()
  if (!raw.startsWith('/') || raw.startsWith('//')) return '/applications'
  let u: URL
  try { u = new URL(raw, 'http://x') } catch { return '/applications' }
  if (u.pathname !== '/' && u.pathname !== '/applications') return '/applications'
  u.searchParams.delete('done'); u.searchParams.delete('done_app')
  return u.pathname + u.search
}

// 保留回答
applications.post('/:id/answer/:stepId', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const { id, stepId } = c.req.param()
  const body = await c.req.parseBody() as any

  // 取消・差し戻し等で保留中でなくなった申請には回答できない（回覧が勝手に再開しないように）
  const holdApp = await db.prepare("SELECT status FROM applications WHERE id = ?").bind(id).first() as any
  const holdStep = await db.prepare("SELECT status FROM circulation_steps WHERE id = ? AND application_id = ?").bind(stepId, id).first() as any
  if (!holdApp || holdApp.status !== 'on_hold' || !holdStep || holdStep.status !== 'on_hold') {
    return c.redirect(`/applications/${id}`)
  }

  await db.prepare(
    'UPDATE circulation_steps SET hold_answer = ?, status = "pending", acted_at = datetime("now") WHERE id = ?'
  ).bind(body.answer, stepId).run()
  await db.prepare('UPDATE applications SET status = "circulating", updated_at = datetime("now") WHERE id = ?').bind(id).run()

  const step = await db.prepare(
    'SELECT cs.*, u.email FROM circulation_steps cs JOIN users u ON cs.reviewer_id = u.id WHERE cs.id = ?'
  ).bind(stepId).first() as any
  const app = await db.prepare('SELECT * FROM applications WHERE id = ?').bind(id).first() as any

  if (step && app) {
    const appUrl = `${new URL(c.req.url).origin}/applications/${id}`
    runInBackground(c, async () => {
      await sendNotification(db, 'answered', (step as any).reviewer_id, {
        appNumber: (app as any).application_number,
        title: (app as any).title,
        applicantName: user.name,
        comment: body.answer,
        appUrl
      })
    })
  }

  return c.redirect(`/applications/${id}`)
})

// 再提出
applications.post('/:id/resubmit', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const db = c.env.DB
  const id = c.req.param('id')

  // rejected（否決）または returned（差し戻し）のどちらからも再申請可能
  const orig = await db.prepare(
    'SELECT * FROM applications WHERE id = ? AND applicant_id = ? AND (status = "rejected" OR status = "returned")'
  ).bind(id, user.uid).first() as any
  if (!orig) return c.redirect(`/applications/${id}`)

  const body = await c.req.parseBody({ all: true }) as any
  const reapplyReason = body.reapply_reason || null
  const isReturned = orig.status === 'returned'

  // === 編集後の値を取得（未入力 or フォームから来ていない場合は元申請の値を使用） ===
  const editedTitle = body.title || orig.title
  const editedMansionId = body.mansion_id ? parseInt(body.mansion_id) : orig.mansion_id
  if (!editedMansionId) {
    return c.redirect(`/applications/new?resubmit_id=${id}&error=mansion_required`)
  }
  const editedStartDate = body.circulation_start_date || orig.circulation_start_date
  const editedPaymentTarget = body.payment_target || orig.payment_target
  // 勘定科目: 手入力・10文字上限（管理組合の場合のみ）
  let editedAccountItem: any = body.account_item !== undefined && body.account_item !== '' ? String(body.account_item).trim() : (editedPaymentTarget === 'kumiai' ? orig.account_item : null)
  if (editedPaymentTarget === 'kumiai') {
    if (!editedAccountItem) {
      return c.redirect(`/applications/new?resubmit_id=${id}&error=account_item_required`)
    }
    if (typeof editedAccountItem === 'string' && editedAccountItem.length > 10) {
      return c.redirect(`/applications/new?resubmit_id=${id}&error=account_item_too_long`)
    }
  }
  const editedTdType = editedPaymentTarget === 'td' ? (body.td_type || orig.td_type) : null
  const editedKumiaiAmount = body.kumiai_amount !== undefined && body.kumiai_amount !== ''
    ? parseInt(String(body.kumiai_amount).replace(/,/g, ''))
    : (editedTdType === 'motouke' ? orig.kumiai_amount : null)
  const editedGyoshaAmount = body.gyosha_amount !== undefined && body.gyosha_amount !== ''
    ? parseInt(String(body.gyosha_amount).replace(/,/g, ''))
    : (editedTdType === 'motouke' ? orig.gyosha_amount : null)
  // 手数料：画面で選んだ種別（円／％／なし）どおりに保存する（新規申請と同じ考え方）
  //   以前は入力欄が空だと元の申請の値を引き継いでいたため、「なし」に直しても 10% などが残る不具合があった
  if (editedPaymentTarget === 'kumiai' && isOwnCompanyVendor(body.vendor_name)) {
    body.fee_type = 'none'; body.budget_amount = ''; body.commission_rate = ''
  }
  const resubFeeType = String(body.fee_type || '')
  const resubRawBudget = parseInt(String(body.budget_amount || '0').replace(/,/g, '')) || 0
  const resubRawCommission = body.commission_rate !== undefined && body.commission_rate !== '' ? parseFloat(body.commission_rate) : null
  let editedBudgetAmount: any
  let editedCommissionRate: any
  if (editedPaymentTarget !== 'td' && (resubFeeType === 'none' || resubFeeType === 'regulation')) {
    editedBudgetAmount = 0; editedCommissionRate = null
  } else if (editedPaymentTarget !== 'td' && resubFeeType === 'amount') {
    if (body.budget_amount === undefined || body.budget_amount === '') return c.redirect(`/applications/new?resubmit_id=${id}&error=fee_amount_required`)
    editedBudgetAmount = resubRawBudget; editedCommissionRate = null
  } else if (editedPaymentTarget !== 'td' && resubFeeType === 'rate') {
    if (resubRawCommission === null || isNaN(resubRawCommission)) return c.redirect(`/applications/new?resubmit_id=${id}&error=fee_rate_required`)
    editedBudgetAmount = 0; editedCommissionRate = resubRawCommission
  } else {
    // 種別が送られてこなかった場合（会社(TD)など）はこれまでどおり
    editedBudgetAmount = body.budget_amount !== undefined && body.budget_amount !== ''
      ? (parseInt(String(body.budget_amount).replace(/,/g, '')) || 0)
      : orig.budget_amount
    editedCommissionRate = body.commission_rate !== undefined && body.commission_rate !== ''
      ? parseFloat(body.commission_rate)
      : orig.commission_rate
  }
  const editedRemarks = body.remarks !== undefined ? body.remarks : orig.remarks
  const editedFeeType = editedPaymentTarget === 'td' ? null
    : (['amount', 'rate', 'none', 'regulation'].includes(resubFeeType) ? resubFeeType : (orig.fee_type || null))

  // 手数料バリデーション（管理組合の場合、円/％/なし の3択いずれか）
  //   再申請の場合、元申請の値が正しく引き継がれていれば
  //   budget=0 かつ commission=null (=「なし」) も許容する
  if (editedPaymentTarget !== 'td') {
    // 値が全く決定できなかった場合のみエラー
    // (通常は元申請の値がフォールバックで入るため到達しないが念のため)
    if (editedBudgetAmount === null || editedBudgetAmount === undefined || editedBudgetAmount === '') {
      const hasCommission = editedCommissionRate !== null && editedCommissionRate !== undefined && !isNaN(editedCommissionRate)
      if (!hasCommission) {
        return c.redirect(`/applications/new?resubmit_id=${id}&error=fee_required`)
      }
    }
  }

  // 見積書はPDFのみ（新しく選んだファイルだけ確かめる。元申請から引き継いだ見積書はそのまま）
  {
    const est = body.estimate as File | undefined
    if (est && typeof est === 'object' && est.size > 0 && !/\.pdf$/i.test(est.name || '')) {
      return c.redirect(`/applications/new?resubmit_id=${id}&error=estimate_pdf_only`)
    }
  }

  // 元請: 見積書必須チェック（新規アップロード or 元申請からの引き継ぎがあればOK）
  if (editedPaymentTarget === 'td' && editedTdType === 'motouke') {
    const est = body.estimate as File | undefined
    const hasNewEst = !!(est && typeof est === 'object' && est.size > 0)
    if (!hasNewEst) {
      const origEst = await db.prepare(
        "SELECT id FROM attachments WHERE application_id = ? AND file_type = 'estimate' LIMIT 1"
      ).bind(id).first()
      if (!origEst) {
        return c.redirect(`/applications/new?resubmit_id=${id}&error=estimate_required`)
      }
    }
  }

  const newNumber = generateApplicationNumber()
  const result = await db.prepare(`
    INSERT INTO applications (
      application_number, title, mansion_id, applicant_id, circulation_start_date,
      payment_target, account_item, td_type, kumiai_amount, gyosha_amount, budget_amount,
      commission_rate, remarks, status, current_step, resubmit_count, original_application_id,
      returned_reason, reapply_reason, returned_from_step, returned_by_id, is_test, fee_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'circulating', 1, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    newNumber, editedTitle, editedMansionId, orig.applicant_id, editedStartDate,
    editedPaymentTarget, editedAccountItem, editedTdType, editedKumiaiAmount, editedGyoshaAmount, editedBudgetAmount,
    editedCommissionRate, editedRemarks, (orig.resubmit_count || 0) + 1, orig.id,
    isReturned ? orig.returned_reason : null,
    reapplyReason,
    isReturned ? orig.returned_from_step : null,
    isReturned ? orig.returned_by_id : null,
    orig.is_test || 0,
    editedFeeType
  ).run()

  const newId = result.meta.last_row_id as number

  // === 添付ファイル処理: 新しいファイルがあればR2にアップロード、なければ元申請の添付をコピー ===
  const origAttachments = (await db.prepare('SELECT * FROM attachments WHERE application_id = ?').bind(id).all()).results as any[]
  const origAttMap: Record<string, any> = {}
  for (const att of origAttachments) {
    origAttMap[att.file_type] = att
  }

  // invoice1〜invoice6, other1, other2, estimate（元請時のみ必須）それぞれ処理
  const fileTypes = ['invoice1', 'invoice2', 'invoice3', 'invoice4', 'invoice5', 'invoice6', 'other1', 'other2', 'estimate']
  // 受付（業務管理課が登録）由来の請求書は再申請でも差し替え不可 → 請求書のアップロードは無視し元申請を引き継ぐ
  //   ただし請求書①は選び直せる（受付由来のまま保存して、②以降の追加不可を保つ）
  const resubmitInvoiceLocked = String(origAttMap['invoice1']?.file_key || '').startsWith('inbox/')
  for (const fileType of fileTypes) {
    const uploaded = body[fileType] as File | undefined
    const skipUpload = resubmitInvoiceLocked && fileType.startsWith('invoice') && fileType !== 'invoice1'
    if (uploaded && typeof uploaded === 'object' && uploaded.size > 0 && !skipUpload) {
      // 新規アップロード: R2に保存
      const ext = uploaded.name.split('.').pop()
      const key = resubmitInvoiceLocked && fileType === 'invoice1'
        ? `inbox/${Date.now()}_r_${String(uploaded.name).replace(/[^a-zA-Z0-9._-]/g, '_')}`
        : `attachments/${newNumber}/${fileType}.${ext}`
      await c.env.R2.put(key, await uploaded.arrayBuffer(), {
        httpMetadata: { contentType: uploaded.type }
      })
      await db.prepare(
        'INSERT INTO attachments (application_id, file_type, file_name, file_key) VALUES (?, ?, ?, ?)'
      ).bind(newId, fileType, uploaded.name, key).run()
    } else if (origAttMap[fileType]) {
      // 元申請から引き継ぎ（file_keyを共有）
      const orig_att = origAttMap[fileType]
      await db.prepare(
        'INSERT INTO attachments (application_id, file_type, file_name, file_key) VALUES (?, ?, ?, ?)'
      ).bind(newId, fileType, orig_att.file_name, orig_att.file_key).run()
    }
  }

  // kumiai_invoice など、フォームに現れないその他の添付タイプも引き継ぐ
  for (const att of origAttachments) {
    if (!fileTypes.includes(att.file_type)) {
      await db.prepare(
        'INSERT INTO attachments (application_id, file_type, file_name, file_key) VALUES (?, ?, ?, ?)'
      ).bind(newId, att.file_type, att.file_name, att.file_key).run()
    }
  }

  // 請求金額（税込）・請求業者：画面の値を保存。空なら請求書①を裏で読む
  {
    const ven = vendorFromBody(body)
    if (ven.vendor) await db.prepare('UPDATE applications SET vendor_name = ?, vendor_status = ? WHERE id = ?').bind(ven.vendor, ven.status, newId).run()
    const amt = amountFromBody(body)
    if (amt.amount != null) {
      await db.prepare('UPDATE applications SET invoice_amount = ?, amount_status = ? WHERE id = ?').bind(amt.amount, amt.status, newId).run()
      if (!ven.vendor) runInBackground(c, () => readAppVendor(c.env, newId))
    } else {
      runInBackground(c, () => readAppAmount(c.env, newId))
    }
  }

  // === 回覧ステップ作成（編集後のフォーム値を優先） ===
  const reviewerStep1 = body.reviewer_step1 ? parseInt(body.reviewer_step1) : null
  const reviewerStep2 = body.reviewer_step2 ? parseInt(body.reviewer_step2) : null
  const reviewerStep3 = body.reviewer_step3 ? parseInt(body.reviewer_step3) : null
  // 元申請が①上長なし（請求書受付→担当者/上司 申請）だった場合は、再申請でも①を飛ばす
  const origHasStep1 = await db.prepare(
    'SELECT id FROM circulation_steps WHERE application_id = ? AND step_number = 1 LIMIT 1'
  ).bind(id).first()
  const resubmitSkipStep1 = !origHasStep1
  await createCirculationSteps(db, newId, user.uid, editedPaymentTarget, editedMansionId, reviewerStep1, reviewerStep2, reviewerStep3, orig.is_test === 1, resubmitSkipStep1)
  // current_step を最初のステップ番号に合わせる
  const resFirst = await db.prepare(
    'SELECT step_number FROM circulation_steps WHERE application_id = ? ORDER BY step_number ASC LIMIT 1'
  ).bind(newId).first() as any
  if (resFirst && resFirst.step_number !== 1) {
    await db.prepare('UPDATE applications SET current_step = ? WHERE id = ?').bind(resFirst.step_number, newId).run()
  }

  // === 通知送信はバックグラウンドで実行（画面遷移を先に返す）===
  const appUrl = `${new URL(c.req.url).origin}/applications/${newId}`
  if (isReturned) {
    // 差し戻し再申請の場合、全承認者に統合通知
    const stepsRes = await db.prepare(
      'SELECT cs.reviewer_id FROM circulation_steps cs WHERE cs.application_id = ?'
    ).bind(newId).all()
    const reviewerIds = (stepsRes.results as any[]).map(s => s.reviewer_id)
    runInBackground(c, async () => {
      for (const reviewerId of reviewerIds) {
        await sendNotification(db, 'reapplied', reviewerId, {
          appNumber: newNumber,
          title: editedTitle,
          applicantName: user.name,
          returnedReason: orig.returned_reason,
          reapplyReason,
          appUrl,
          isTest: orig.is_test === 1
        })
      }
    })
  } else {
    // rejected からの再提出: 最初の承認者にのみ通知（新規申請と同じ挙動）
    const firstStep = await db.prepare(
      'SELECT cs.*, u.email, u.name FROM circulation_steps cs JOIN users u ON cs.reviewer_id = u.id WHERE cs.application_id = ? ORDER BY cs.step_number ASC LIMIT 1'
    ).bind(newId).first() as any
    if (firstStep) {
      runInBackground(c, async () => {
        await sendNotification(db, 'review_request', firstStep.reviewer_id, {
          appNumber: newNumber, title: editedTitle, applicantName: user.name, appUrl,
          isTest: orig.is_test === 1
        })
      })
    }
  }

  // 一覧画面へリダイレクト + 成功トースト用パラメータ付与（新規申請と同じ挙動）
  return c.redirect(`/applications?created=${encodeURIComponent(newNumber)}`)
})

// ファイルダウンロード
// テスト申請の削除（管理者のみ・is_test=1 の申請だけ）
// 最終承認者: 承認メモをあとから直す（書いた本人だけ）
applications.post('/:id/memo/:stepId', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  const db = c.env.DB
  const id = parseInt(c.req.param('id'))
  const stepId = parseInt(c.req.param('stepId'))
  const body = await c.req.parseBody() as any
  const memo = String(body.approval_memo || '').trim().slice(0, 200)
  await db.prepare(`
    UPDATE circulation_steps SET approval_memo = ?, memo_updated_at = datetime('now')
    WHERE id = ? AND application_id = ? AND reviewer_id = ? AND status = 'approved'
      AND step_number = (SELECT MAX(step_number) FROM circulation_steps WHERE application_id = ?)
  `).bind(memo || null, stepId, id, user.uid, id).run()
  return c.redirect(`/applications/${id}?memo_saved=1`)
})

// 管理者: 通常の申請を「テスト申請」扱いにする（試しに出された申請を片付けるため）
applications.post('/:id/mark-test', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  const id = parseInt(c.req.param('id'))
  if (!user.is_admin) return c.redirect(`/applications/${id}`)
  await c.env.DB.prepare('UPDATE applications SET is_test = 1, updated_at = datetime("now") WHERE id = ?').bind(id).run()
  return c.redirect(`/applications/${id}?marked_test=1`)
})

// 申請者本人: 差し戻し・否決のまま再申請していない申請を取り下げる
// 申請者による取消：回覧中・保留中の申請を完了前に自分の手元へ戻す（差し戻しと同じ状態にする）
applications.post('/:id/recall', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  const db = c.env.DB
  const id = parseInt(c.req.param('id'))
  const body = await c.req.parseBody() as any
  const reason = String(body.recall_reason || '').trim().slice(0, 500)
  const fail = (msg: string) => c.redirect(`/applications/${id}?recall_error=${encodeURIComponent(msg)}#recall`)
  if (!reason) return fail('取消の理由を入力してください')

  const app = await db.prepare(
    'SELECT a.*, u.name AS applicant_name FROM applications a JOIN users u ON u.id = a.applicant_id WHERE a.id = ?'
  ).bind(id).first() as any
  if (!app || app.applicant_id !== user.uid) return fail('申請者本人だけが取り消せます')
  if (app.status !== 'circulating' && app.status !== 'on_hold') return fail('回覧中の申請だけ取り消せます（完了・差し戻し・否決の申請は取り消せません）')
  const succ = await db.prepare('SELECT 1 FROM applications WHERE original_application_id = ? LIMIT 1').bind(id).first()
  if (succ) return fail('この申請には続きの申請（元請の管理組合宛など）があるため取り消せません')

  const cur = await db.prepare(
    "SELECT * FROM circulation_steps WHERE application_id = ? AND step_number = ? AND status IN ('pending', 'on_hold') ORDER BY id DESC LIMIT 1"
  ).bind(id, app.current_step).first() as any

  // 同時に承認された場合に備え、状態を条件にして更新
  const res = await db.prepare(`
    UPDATE applications SET status = 'returned', returned_reason = ?, returned_from_step = ?, returned_by_id = ?,
      recalled_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ? AND applicant_id = ? AND status IN ('circulating', 'on_hold')
  `).bind(`【申請者が取消】${reason}`, app.current_step, user.uid, id, user.uid).run()
  if (!res.meta.changes) return fail('ちょうど状態が変わったため取り消せませんでした。画面を開き直してください')
  if (cur) {
    await db.prepare("UPDATE circulation_steps SET status = 'recalled', action_comment = ?, acted_at = datetime('now') WHERE id = ?")
      .bind(reason, cur.id).run()
    const appUrl = `${new URL(c.req.url).origin}/applications/${id}`
    runInBackground(c, async () => {
      await sendNotification(db, 'recalled', cur.reviewer_id, {
        appNumber: app.application_number, title: app.title, applicantName: app.applicant_name,
        comment: reason, appUrl, isTest: app.is_test === 1,
      })
    })
  }
  return c.redirect(`/applications/${id}?recalled=1`)
})

applications.post('/:id/withdraw', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  const db = c.env.DB
  const id = parseInt(c.req.param('id'))
  const res = await db.prepare(`
    UPDATE applications SET status = 'withdrawn', withdrawn_at = datetime('now'), withdrawn_by = ?, updated_at = datetime('now')
    WHERE id = ? AND applicant_id = ? AND status IN ('returned', 'rejected')
      AND NOT EXISTS (SELECT 1 FROM applications a2 WHERE a2.original_application_id = applications.id)
  `).bind(user.uid, id, user.uid).run()
  if (!res.meta.changes) return c.redirect(`/applications/${id}?delete_error=${encodeURIComponent('この申請は取り下げできません（申請者本人の、差し戻し・否決で再申請していない申請だけ取り下げできます）')}`)
  return c.redirect(`/applications/${id}?withdrawn=1`)
})

applications.post('/:id/delete-test', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  const id = parseInt(c.req.param('id'))
  if (!user.is_admin) return c.redirect(`/applications/${id}`)
  const r = await deleteTestApplication(c.env, id)
  if (!r.ok) return c.redirect(`/applications/${id}?delete_error=${encodeURIComponent(r.message)}`)
  let msg = r.message
  if (r.driveTrashed) msg += `（Googleドライブのファイル ${r.driveTrashed}件 をゴミ箱へ移動）`
  if (r.driveFailed && r.driveFailed.length) msg += `　※Googleドライブのファイル ${r.driveFailed.length}件 は移動できませんでした。ドライブで直接削除してください`
  return c.redirect('/applications?deleted=' + encodeURIComponent(msg))
})

// 添付の差し替え
applications.post('/:id/replace-attachment', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  const db = c.env.DB
  const id = parseInt(c.req.param('id'))
  const fail = (msg: string) => c.redirect(`/applications/${id}?replace_error=${encodeURIComponent(msg)}`)
  const body = await c.req.parseBody() as any
  const reason = String(body.reason || '').trim().slice(0, 300)
  const file = body.file as File | undefined
  if (!file || typeof file !== 'object' || !file.size) return fail('新しいファイルを選んでください')
  if (file.size > 10 * 1024 * 1024) return fail('ファイルが大きすぎます（10MBまで）')

  const app = await db.prepare(`SELECT a.*, u.name AS applicant_name FROM applications a JOIN users u ON u.id = a.applicant_id WHERE a.id = ?`).bind(id).first() as any
  if (!app) return c.redirect('/applications')
  const att = await db.prepare('SELECT * FROM attachments WHERE id = ? AND application_id = ?').bind(parseInt(String(body.attachment_id || 0)), id).first() as any
  if (!att) return fail('差し替えるファイルを選んでください')
  const hasSuccessor = !!(await db.prepare('SELECT 1 FROM applications WHERE original_application_id = ? LIMIT 1').bind(id).first())
  const block = replaceBlockReason(user, app, att, hasSuccessor)
  if (block) return fail(block)
  if (!replaceExtOk(att.file_type, file.name)) return fail(att.file_type === 'estimate' ? '見積書はPDFだけ添付できます' : 'PDF・JPG・PNGのファイルを選んでください')

  // 新しいファイルを別の名前で保存（元のファイルは残す）
  const ext = String(file.name).slice(String(file.name).lastIndexOf('.') + 1).toLowerCase()
  // 受付から届いた請求書は差し替え後も「受付由来」のまま（再申請で担当者が差し替えられないロックを保つ）
  const fromInbox = String(att.file_key || '').startsWith('inbox/')
  const newKey = fromInbox
    ? `inbox/${Date.now()}_r_${String(file.name).replace(/[^a-zA-Z0-9._-]/g, '_')}`
    : `attachments/${app.application_number}/${att.file_type}_r${Date.now()}.${ext}`
  await c.env.R2.put(newKey, await file.arrayBuffer(), { httpMetadata: { contentType: file.type || (ext === 'pdf' ? 'application/pdf' : 'application/octet-stream') } })
  const upd = await db.prepare('UPDATE attachments SET file_name = ?, file_key = ? WHERE id = ? AND file_key = ?').bind(file.name, newKey, att.id, att.file_key).run()
  if (!upd.meta.changes) return fail('ちょうど別の人が差し替えたため、できませんでした。画面を開き直してください')

  // すでに承認した人がいる回覧中の申請 → 最初からやり直す
  const steps = ((await db.prepare('SELECT cs.*, u.name AS reviewer_name FROM circulation_steps cs JOIN users u ON u.id = cs.reviewer_id WHERE cs.application_id = ? ORDER BY cs.step_number').bind(id).all()).results || []) as any[]
  const approved = steps.filter((s: any) => s.status === 'approved')
  const isOpen = app.status === 'circulating' || app.status === 'on_hold'
  const oldCurrent = steps.find((s: any) => s.step_number === app.current_step && (s.status === 'pending' || s.status === 'on_hold'))
  let restarted = false
  if (isOpen && approved.length) {
    const r = await db.prepare("UPDATE applications SET status = 'circulating', current_step = 1, updated_at = datetime('now') WHERE id = ? AND status IN ('circulating', 'on_hold')").bind(id).run()
    if (r.meta.changes) {
      await db.prepare(`UPDATE circulation_steps SET status = 'pending', acted_at = NULL, approval_memo = NULL, memo_updated_at = NULL,
        action_comment = NULL, hold_answer = NULL, remind_count = 0, last_reminded_at = NULL WHERE application_id = ?`).bind(id).run()
      restarted = true
      // Drive・個人用の自動保存：次の承認で新しいファイルを保存し直す
      await db.prepare(`UPDATE drive_uploads SET status = 'pending', r2_key = ?, error_message = '添付が差し替えられました（次の承認で保存し直します）', updated_at = datetime('now')
        WHERE application_id = ? AND file_type = ?`).bind(newKey, id, att.file_type).run()
    }
  } else {
    await db.prepare("UPDATE applications SET updated_at = datetime('now') WHERE id = ?").bind(id).run()
  }
  // 見積書・請求書作成 管理簿：見積書なら付け替え
  if (att.file_type === 'estimate') {
    await db.prepare(`UPDATE estimate_ledger SET r2_key = ?, original_file_name = ?, drive_status = 'pending', drive_error = '見積書が差し替えられました', updated_at = datetime('now')
      WHERE application_id = ? AND r2_key = ?`).bind(newKey, file.name, id, att.file_key).run().catch(() => null)
  }
  await db.prepare(`INSERT INTO attachment_replacements (application_id, attachment_id, file_type, old_file_name, old_file_key, new_file_name, new_file_key, reason, replaced_by, replaced_by_name, app_status, restarted, cleared_approvals)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, att.id, att.file_type, att.file_name, att.file_key, file.name, newKey, reason, user.uid, user.name, app.status,
    restarted ? 1 : 0, restarted ? approved.map((s: any) => `${s.step_number}:${s.reviewer_name}`).join(', ') : null).run()

  // 請求書①なら金額・業者を読み直す
  if (att.file_type === 'invoice1') {
    await db.prepare('UPDATE applications SET invoice_amount = NULL, amount_status = NULL, vendor_name = NULL, vendor_status = NULL WHERE id = ?').bind(id).run()
    runInBackground(c, () => readAppAmount(c.env, id))
  }

  // お知らせ：申請者以外が差し替えたときは申請者へ
  if (app.applicant_id !== user.uid) {
    const appUrl = `${new URL(c.req.url).origin}/applications/${id}`
    const label = ATT_LABELS[att.file_type] || att.file_type
    const text = `${label}「${att.file_name}」→「${file.name}」（差し替えた人：${user.name}）${reason ? '　ひとこと：' + reason : ''}` + (isOpen ? '' : '　再申請すると、差し替えたファイルが引き継がれます。')
    const isTest = app.is_test === 1
    runInBackground(c, () => sendNotification(db, 'att_replaced', app.applicant_id, { appNumber: app.application_number, title: app.title, applicantName: app.applicant_name, comment: text, appUrl, isTest }, { toApplicant: true }))
  }
  // お知らせ：今の確認者（やり直しなら最初の確認者）と、やり直しで順番が外れた人
  if (isOpen) {
    const appUrl = `${new URL(c.req.url).origin}/applications/${id}`
    const label = ATT_LABELS[att.file_type] || att.file_type
    const comment = `${label}「${att.file_name}」→「${file.name}」（差し替えた人：${user.name}）${reason ? '　ひとこと：' + reason : ''}`
    const first = steps.find((s: any) => s.step_number === 1)
    const targets: { uid: number; text: string }[] = []
    if (restarted) {
      if (first) targets.push({ uid: first.reviewer_id, text: comment + '　※すでに承認した人がいたため、回覧を最初からやり直しています。確認をお願いします。' })
      if (oldCurrent && (!first || oldCurrent.reviewer_id !== first.reviewer_id)) targets.push({ uid: oldCurrent.reviewer_id, text: comment + '　※回覧を最初からやり直したため、あらためて順番が来たらお知らせします。' })
    } else if (oldCurrent) {
      targets.push({ uid: oldCurrent.reviewer_id, text: comment + '　差し替え後のファイルで確認をお願いします。' })
    }
    const isTest = app.is_test === 1
    runInBackground(c, async () => {
      for (const t of targets) {
        await sendNotification(db, 'att_replaced', t.uid, { appNumber: app.application_number, title: app.title, applicantName: app.applicant_name, comment: t.text, appUrl, isTest })
      }
    })
  }
  return c.redirect(`/applications/${id}?replaced=1${restarted ? '&restarted=1' : ''}`)
})

// 差し替えの履歴：元のファイルを見る
applications.get('/replaced/:rid/:which', async (c) => {
  const user = await getSessionUser(c.env.DB, getSessionIdFromCookie(c.req.header('Cookie')))
  if (!user) return c.redirect('/login')
  const r = await c.env.DB.prepare('SELECT * FROM attachment_replacements WHERE id = ?').bind(c.req.param('rid')).first() as any
  if (!r) return c.notFound()
  const old = c.req.param('which') !== 'new'
  const key = old ? r.old_file_key : r.new_file_key
  const name = (old ? r.old_file_name : r.new_file_name) || 'file'
  const obj = key ? await c.env.R2.get(key) : null
  if (!obj) return c.notFound()
  return new Response(obj.body, { headers: {
    'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
    'Content-Disposition': `${c.req.query('dl') ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
  } })
})

applications.get('/files/:attachId', async (c) => {
  const cookie = c.req.header('Cookie')
  const sessionId = getSessionIdFromCookie(cookie)
  const user = await getSessionUser(c.env.DB, sessionId)
  if (!user) return c.redirect('/login')

  const att = await c.env.DB.prepare('SELECT * FROM attachments WHERE id = ?').bind(c.req.param('attachId')).first() as any
  if (!att) return c.notFound()

  const obj = await c.env.R2.get(att.file_key)
  if (!obj) return c.notFound()

  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'Content-Disposition': `${c.req.query('dl') ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(att.file_name)}`,
    }
  })
})

export default applications
