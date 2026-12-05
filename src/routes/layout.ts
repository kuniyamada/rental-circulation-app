import { isProtoUser } from '../lib/proto-access'

// ============================================================
// 役割プレビュー（管理者専用・見るだけ）の共通UI
// ============================================================
const PREVIEW_ROLE_OPTIONS: Array<[string, string]> = [
  ['front', '担当者'],
  ['front_supervisor', '担当者/上司'],
  ['operations', '業務管理課'],
  ['accounting', '会計'],
  ['honsha', '本社経理'],
]

const ROLE_JA: Record<string, string> = { front: '担当者', front_supervisor: '担当者/上司', operations: '業務管理課', accounting: '会計', honsha: '本社経理', admin: '管理者' }
function escP(v: any): string {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
}
/** 個人名プレビューの選択肢 */
function previewUserOptions(user: any): string {
  const cur = user.preview_user ? String(user.preview_user.id) : ''
  return (user.preview_user_options || []).map((u: any) =>
    `<option value="${u.id}" ${cur === String(u.id) ? 'selected' : ''}>${escP(u.employee_number)} ${escP(u.name)}（${escP(ROLE_JA[u.role] || u.role)}）</option>`
  ).join('')
}
/** 上部バーに置く「役割プレビュー」「個人名プレビュー」切替（本来の管理者のみ表示・PC用） */
export function previewRoleHeader(user: any): string {
  if (!user || !user.real_is_admin) return ''
  const cur = user.preview_role || ''
  return `
        <form method="POST" action="/preview-role" class="hidden md:flex items-center gap-1.5 px-2 py-1 rounded-lg border ${cur ? 'border-purple-300 bg-purple-50' : 'border-gray-200 bg-gray-50'}"
              title="選んだ役割から見た画面を確認できます（見るだけ）">
          <label class="text-xs font-bold ${cur ? 'text-purple-700' : 'text-gray-500'} whitespace-nowrap">👁 役割プレビュー</label>
          <select name="role" onchange="this.form.submit()"
            class="px-1.5 py-0.5 border border-gray-300 rounded text-xs bg-white focus:ring-2 focus:ring-purple-400 outline-none">
            <option value="">（通常表示）</option>
            ${PREVIEW_ROLE_OPTIONS.map(([v, l]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </form>
        <form method="POST" action="/preview-user" class="hidden md:flex items-center gap-1.5 px-2 py-1 rounded-lg border ${user.preview_user ? 'border-purple-300 bg-purple-50' : 'border-gray-200 bg-gray-50'}"
              title="選んだ人から見た画面を確認できます（見るだけ）">
          <label class="text-xs font-bold ${user.preview_user ? 'text-purple-700' : 'text-gray-500'} whitespace-nowrap">👤 この人として見る</label>
          <select name="user_id" onchange="this.form.submit()"
            class="max-w-[190px] px-1.5 py-0.5 border border-gray-300 rounded text-xs bg-white focus:ring-2 focus:ring-purple-400 outline-none">
            <option value="">（自分）</option>
            ${previewUserOptions(user)}
          </select>
        </form>`
}

/** スマホ用: 左メニューの先頭に置く「役割プレビュー」（PCでは上部バーにあるので非表示） */
export function previewRoleSelector(user: any): string {
  if (!user || !user.real_is_admin) return ''
  const cur = user.preview_role || ''
  return `
        <div class="md:hidden mb-2 mx-1 p-2.5 rounded-lg border ${cur || user.preview_user ? 'border-purple-300 bg-purple-50' : 'border-gray-200 bg-gray-50'}">
          <form method="POST" action="/preview-role">
            <label class="block text-xs font-bold ${cur ? 'text-purple-700' : 'text-gray-500'} mb-1">👁 役割プレビュー（見るだけ）</label>
            <select name="role" onchange="this.form.submit()"
              class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-purple-400 outline-none">
              <option value="">（通常表示）</option>
              ${PREVIEW_ROLE_OPTIONS.map(([v, l]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </form>
          <form method="POST" action="/preview-user" class="mt-2">
            <label class="block text-xs font-bold ${user.preview_user ? 'text-purple-700' : 'text-gray-500'} mb-1">👤 この人として見る（見るだけ）</label>
            <select name="user_id" onchange="this.form.submit()"
              class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-purple-400 outline-none">
              <option value="">（自分）</option>
              ${previewUserOptions(user)}
            </select>
          </form>
        </div>`
}

/** プレビュー中に画面上部に出す帯 */
export function previewRoleBanner(user: any): string {
  if (user && user.real_is_admin && user.preview_user) {
    const pu = user.preview_user
    return `
  <div class="fixed top-14 left-0 right-0 z-[45] bg-purple-600 text-white text-xs sm:text-sm px-4 py-1.5 flex items-center justify-center gap-3 shadow">
    <span>👤 個人名プレビュー中：<strong>${escP(pu.name)}（${escP(pu.employee_number)}・${escP(ROLE_JA[user.role] || user.role)}）</strong> さんから見た画面です（見るだけ・操作はできません）</span>
    <form method="POST" action="/preview-user" class="inline"><input type="hidden" name="user_id" value="">
      <button class="bg-white text-purple-700 font-semibold px-2.5 py-0.5 rounded hover:bg-purple-50">自分の画面に戻る</button>
    </form>
  </div>
  <div class="h-8"></div>`
  }
  if (!user || !user.real_is_admin || !user.preview_role) return ''
  const label = (PREVIEW_ROLE_OPTIONS.find(([v]) => v === user.preview_role) || ['', user.preview_role])[1]
  return `
  <div class="fixed top-14 left-0 right-0 z-[45] bg-purple-600 text-white text-xs sm:text-sm px-4 py-1.5 flex items-center justify-center gap-3 shadow">
    <span>👁 役割プレビュー中：<strong>${label}</strong> から見た画面です（見るだけ・操作はできません）</span>
    <form method="POST" action="/preview-role" class="inline"><input type="hidden" name="role" value="">
      <button class="bg-white text-purple-700 font-semibold px-2.5 py-0.5 rounded hover:bg-purple-50">解除する</button>
    </form>
  </div>
  <div class="h-8"></div>`
}


/** 左メニュー・スマホ下部メニューの見た目（Tailwind CDN では <style> 内の @apply が効かないため素のCSS） */
export const SIDEBAR_CSS = `<style>
    .sidebar-item { display: flex; align-items: center; gap: .75rem; padding: .625rem 1rem; border-radius: .5rem; font-size: .875rem; line-height: 1.25rem; color: #4b5563; transition: background-color .15s, color .15s; cursor: pointer; }
    .sidebar-item:hover { background-color: #EEF4FA; color: #396999; }
    .sidebar-item.active { background-color: #EEF4FA; color: #396999; font-weight: 600; }
    .sidebar-item svg { flex-shrink: 0; }
    .sidebar-item.sidebar-sub { padding: .3rem .75rem; font-size: .8125rem; line-height: 1.15rem; }
    .send-group { margin: .375rem 0 .5rem; padding: .5rem; border: 1px solid #fed7aa; background: #fff7ed; border-radius: .625rem; }
    .send-group-title { font-size: 11px; font-weight: 700; color: #c2410c; padding: 0 .25rem .375rem; }
    .send-btn { display: flex; align-items: center; gap: .625rem; padding: .5rem .75rem; margin-top: .25rem; border-radius: .5rem; font-size: .8125rem; font-weight: 700; color: #fff; background: linear-gradient(90deg, #f97316, #f59e0b); box-shadow: 0 1px 2px rgba(0,0,0,.08); transition: filter .15s; }
    .send-btn:hover { filter: brightness(.93); }
    .send-btn.is-active { outline: 2px solid #ea580c; outline-offset: 2px; }
    .send-btn-icon { width: 1.25rem; text-align: center; font-size: .9rem; line-height: 1; }
    .send-btn-sub { display: block; font-size: 10px; font-weight: 500; opacity: .9; margin-top: 1px; }
    .admin-menu > summary { list-style: none; }
    .admin-menu > summary::-webkit-details-marker { display: none; }
    .admin-menu[open] .admin-chevron { transform: rotate(90deg); }
    .bottom-nav-item { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .125rem; color: #6b7280; padding: .5rem .75rem; border-radius: .5rem; transition: color .15s; }
    .bottom-nav-item.active { color: #396999; }
    .bottom-nav-item svg { width: 1.25rem; height: 1.25rem; }
    .bottom-nav-item span { font-size: 10px; font-weight: 500; line-height: 1; }
    /* PC：左メニューを「アイコンだけの細い帯」にたたんで画面を広く使う（状態は記憶） */
    .sb-label-show { display: none; }
    html.sidebar-collapsed .sb-label-show { display: inline; }
    html.sidebar-collapsed .sb-label-hide { display: none; }
    @media (min-width: 1024px) {
      #sidebar { transition: width .2s; }
      html.sidebar-collapsed #sidebar { width: 4rem !important; transform: none !important; overflow-x: hidden; }
      html.sidebar-collapsed .main-area { margin-left: 4rem !important; }
      html.sidebar-collapsed #sidebar nav { padding: .5rem; }
      html.sidebar-collapsed #sidebar .sb-text { display: none !important; }
      html.sidebar-collapsed #sidebar .sidebar-item { justify-content: center; gap: 0; padding: .625rem 0; }
      html.sidebar-collapsed #sidebar .sidebar-item.sidebar-sub { padding: .4rem 0; }
      html.sidebar-collapsed #sidebar .send-group { padding: .25rem; margin: .25rem 0; }
      html.sidebar-collapsed #sidebar .send-btn { justify-content: center; gap: 0; padding: .5rem 0; }
      html.sidebar-collapsed #sidebar .sb-sub { margin-left: 0; padding-left: 0; border-left: 0; }
    }
  </style>
  <script>
    try { if (localStorage.getItem('sidebarCollapsed') === '1') document.documentElement.classList.add('sidebar-collapsed') } catch (e) {}
    // たたんでいるときだけ、アイコンにマウスを乗せると名前が出るようにする
    function sbApplyTips() {
      var on = document.documentElement.classList.contains('sidebar-collapsed')
      document.querySelectorAll('#sidebar [data-tip]').forEach(function (el) {
        if (on) el.setAttribute('title', el.getAttribute('data-tip')); else el.removeAttribute('title')
      })
    }
    document.addEventListener('DOMContentLoaded', sbApplyTips)
    function toggleSidebarCollapse() {
      var on = document.documentElement.classList.toggle('sidebar-collapsed')
      try { localStorage.setItem('sidebarCollapsed', on ? '1' : '0') } catch (e) {}
      sbApplyTips()
    }
  </script>`

/** 添付PDFの表示：枠を画面の横幅いっぱいに広げ、「幅に合わせる」で表示。標準／大／特大を選べる（選んだ大きさは記憶）
 *  - 広げる枠：data-pdfwide を付けた要素（右側の空きまで広げる）
 *  - PDFの枠：iframe の data-base にファイルのURL。表示は PdfView.load(frame, url) で行う
 *  - 画像：img に data-zoomimg
 *  ※ この中では正規表現・バックスラッシュを使わない（テンプレートで消えるため） */
/** 一覧の列幅をマウスで変える（Excelのように見出しの区切り線を引っぱる）
 *  - 対象：table に data-colresize="一覧の名前" を付けたもの
 *  - 幅はこのパソコン（ブラウザ）に一覧ごとに覚える（localStorage colw:名前）
 *  - ダブルクリックで中身に合わせる／「列幅を元に戻す」で最初に戻す
 *  - 画面の幅が 1024px 未満（スマホ・タブレット縦）では付けない
 *  ※ インラインのスクリプトなのでバックスラッシュ・正規表現は使わない
 */
export const COLRESIZE_SCRIPT = `<style>
  .cr-handle { position: absolute; top: 0; right: 0; width: 9px; height: 100%; cursor: col-resize; z-index: 5; user-select: none; }
  .cr-handle::after { content: ''; position: absolute; top: 22%; bottom: 22%; right: 2px; width: 1px; background: currentColor; opacity: .3; border-radius: 1px; transition: all .12s; }
  thead tr:hover .cr-handle::after { opacity: .65; top: 12%; bottom: 12%; }
  .cr-handle:hover::after, .cr-handle-on::after { opacity: 1 !important; top: 0 !important; bottom: 0 !important; width: 3px; right: 1px; background: #396999; }
  .cr-hint { font-size: 11px; color: #6b7280; }
  table.cr-fixed th, table.cr-fixed td { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  body.cr-dragging, body.cr-dragging * { cursor: col-resize !important; user-select: none !important; }

</style>
<script>
  window.ColResize = (function () {
    var MIN = 40, MAXFIT = 600
    function key(t) { return 'colw:' + t.getAttribute('data-colresize') }
    function heads(t) { var r = t.tHead && t.tHead.rows[0]; return r ? Array.prototype.slice.call(r.cells) : [] }
    function widthOf(el) { return Math.round(el.getBoundingClientRect().width) }
    function load(t, n) {
      try { var a = JSON.parse(localStorage.getItem(key(t)) || 'null'); return (a && a.length === n) ? a : null } catch (e) { return null }
    }
    function hintSeen() { try { return localStorage.getItem('colwHintSeen') === '1' } catch (e) { return true } }
    function save(t) {
      try { localStorage.setItem(key(t), JSON.stringify(heads(t).map(widthOf))); localStorage.setItem('colwHintSeen', '1') } catch (e) {}
      document.querySelectorAll('.cr-hint').forEach(function (h) { h.remove() })
      showReset(t)
    }
    function total(t) { var s = 0; heads(t).forEach(function (th) { s += parseFloat(th.style.width) || widthOf(th) }); return s }
    function apply(t, ws) {
      heads(t).forEach(function (th, i) { th.style.width = Math.max(MIN, ws[i]) + 'px' })
      t.style.tableLayout = 'fixed'
      t.classList.add('cr-fixed')
      t.style.width = total(t) + 'px'
    }
    function freeze(t) { if (!t.classList.contains('cr-fixed')) apply(t, heads(t).map(widthOf)) }
    function setW(t, i, w) { heads(t)[i].style.width = Math.max(MIN, Math.round(w)) + 'px'; t.style.width = total(t) + 'px' }
    function fit(t, i) {
      freeze(t)
      setW(t, i, MIN)
      var max = MIN
      Array.prototype.forEach.call(t.rows, function (r) {
        var c = r.cells[i]
        if (!c || c.colSpan > 1) return
        max = Math.max(max, c.scrollWidth + 4)
      })
      setW(t, i, Math.min(MAXFIT, max))
      save(t)
    }
    function bar(t) {
      if (t._crBar) return t._crBar
      var wrap = t.parentElement
      if (!wrap || !wrap.parentNode) return null
      var b = document.createElement('div')
      b.className = 'cr-bar flex items-center justify-end gap-2 mb-1'
      wrap.parentNode.insertBefore(b, wrap)
      t._crBar = b
      return b
    }
    function showHint(t) {
      if (hintSeen()) return
      var b = bar(t); if (!b || b.querySelector('.cr-hint')) return
      var s = document.createElement('span')
      s.className = 'cr-hint'
      s.textContent = '↔ 見出しの縦線を左右に引っぱると、列の幅を変えられます（ダブルクリックで中身に合わせる）'
      b.insertBefore(s, b.firstChild)
    }
    function showReset(t) {
      var b0 = bar(t); if (!b0 || b0.querySelector('.cr-reset')) return
      var b = document.createElement('button')
      b.type = 'button'
      b.className = 'cr-reset text-[11px] px-2 py-0.5 rounded border border-gray-300 bg-white text-gray-500 hover:bg-gray-50'
      b.textContent = '↔ 列幅を元に戻す'
      b.title = 'この一覧の列幅を最初の幅に戻します'
      b.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation()
        try { localStorage.removeItem(key(t)) } catch (x) {}
        location.reload()
      })
      b0.appendChild(b)
    }
    function init(t) {
      if (t.getAttribute('data-cr-ready')) return
      var hs = heads(t)
      if (!hs.length) return
      t.setAttribute('data-cr-ready', '1')
      var saved = load(t, hs.length)
      if (saved) { apply(t, saved); showReset(t) }
      showHint(t)
      hs.forEach(function (th, i) {
        th.style.position = 'relative'
        var h = document.createElement('span')
        h.className = 'cr-handle'
        h.title = '引っぱると列の幅を変えられます（ダブルクリックで中身に合わせる）'
        h.addEventListener('mousedown', function (e) {
          if (e.button !== 0) return
          e.preventDefault(); e.stopPropagation()
          freeze(t)
          var x0 = e.clientX, w0 = widthOf(th)
          h.classList.add('cr-handle-on')
          document.body.classList.add('cr-dragging')
          function mv(ev) { setW(t, i, w0 + ev.clientX - x0) }
          function up() {
            document.removeEventListener('mousemove', mv)
            document.removeEventListener('mouseup', up)
            document.body.classList.remove('cr-dragging')
            h.classList.remove('cr-handle-on')
            save(t)
          }
          document.addEventListener('mousemove', mv)
          document.addEventListener('mouseup', up)
        })
        h.addEventListener('dblclick', function (e) { e.preventDefault(); e.stopPropagation(); fit(t, i) })
        h.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation() })
        th.appendChild(h)
      })
    }
    function initAll() {
      if (window.innerWidth < 1024) return
      document.querySelectorAll('table[data-colresize]').forEach(init)
    }
    document.addEventListener('DOMContentLoaded', initAll)
    // 狭くして文字が隠れたセルは、マウスを乗せると全文が出る
    document.addEventListener('mouseover', function (e) {
      var td = e.target && e.target.closest ? e.target.closest('table.cr-fixed td') : null
      if (!td || td.getAttribute('title')) return
      if (td.scrollWidth > td.clientWidth + 1) td.setAttribute('title', (td.innerText || '').trim())
    })
    return { init: initAll }
  })()
</script>`

export const PDF_VIEW_SCRIPT = `<script>
  window.PdfView = (function () {
    var F = { std: 1, lg: 1.25, xl: 1.5 }
    function level() { try { var v = localStorage.getItem('pdfZoom'); return F[v] ? v : 'std' } catch (e) { return 'std' } }
    function strip(u) { u = String(u || ''); var i = u.indexOf('#'); return i >= 0 ? u.slice(0, i) : u }
    function urlFor(base, frame) {
      var lv = level()
      if (lv === 'std') return strip(base) + '#view=FitH'
      var w = (frame && frame.clientWidth) || 800
      return strip(base) + '#zoom=' + Math.max(50, Math.round((w - 40) / 8.16 * F[lv]))
    }
    function ready() { return document.readyState !== 'loading' }
    function load(frame, base) {
      if (!frame || !base) return
      frame.setAttribute('data-base', base)
      var fr = frame.closest('[data-pdfwide]')
      if (fr && fr.getAttribute('data-folded')) { setFold(fr, true) }
      if (!ready()) return
      frame.src = 'about:blank'
      setTimeout(function () { frame.src = urlFor(base, frame) }, 30)
    }
    function styleImgs() {
      var lv = level()
      document.querySelectorAll('img[data-zoomimg]').forEach(function (img) {
        if (lv === 'std') { img.style.width = ''; img.style.maxWidth = '' }
        else { img.style.width = (F[lv] * 100) + '%'; img.style.maxWidth = 'none' }
      })
    }
    function paintBars() {
      var lv = level()
      document.querySelectorAll('.pdf-zoom-btn').forEach(function (b) {
        var on = b.getAttribute('data-z') === lv
        b.classList.toggle('bg-[#396999]', on); b.classList.toggle('text-white', on); b.classList.toggle('border-[#396999]', on)
        b.classList.toggle('bg-white', !on); b.classList.toggle('text-[#396999]', !on)
      })
    }
    function reloadAll() {
      document.querySelectorAll('iframe[data-base]').forEach(function (f) {
        if (!f.classList.contains('hidden')) load(f, f.getAttribute('data-base'))
      })
    }
    function setLevel(lv) { try { localStorage.setItem('pdfZoom', lv) } catch (e) {} paintBars(); styleImgs(); reloadAll() }
    function widen() {
      var main = document.querySelector('.main-area'); if (!main) return
      var right = main.getBoundingClientRect().right - parseFloat(getComputedStyle(main).paddingRight || '0')
      document.querySelectorAll('[data-pdfwide]').forEach(function (el) {
        el.style.width = ''
        if (el.offsetParent === null) return
        var r = el.getBoundingClientRect()
        var avail = Math.floor(right - r.left)
        if (avail > r.width + 8) el.style.width = avail + 'px'
      })
    }
    document.addEventListener('DOMContentLoaded', function () {
      widen(); paintBars(); styleImgs()
      document.querySelectorAll('iframe[data-base]').forEach(function (f) {
        if (!f.classList.contains('hidden')) f.src = urlFor(f.getAttribute('data-base'), f)
      })
      var main = document.querySelector('.main-area')
      if (main && window.ResizeObserver) {
        var t = null, lastW = main.clientWidth
        new ResizeObserver(function () {
          clearTimeout(t)
          t = setTimeout(function () {
            if (Math.abs(main.clientWidth - lastW) < 4) return
            lastW = main.clientWidth
            widen()
            if (level() !== 'std') reloadAll()
          }, 250)
        }).observe(main)
      }
    })
    // 添付の中身の「たたむ／中身を表示」
    function setFold(root, open) {
      if (!root) return
      var body = root.querySelector('.pdf-fold-body'); if (!body) return
      body.classList.toggle('hidden', !open)
      root.querySelectorAll('.pdf-fold-hide').forEach(function (el) { el.classList.toggle('hidden', !open) })
      root.querySelectorAll('.pdf-fold-btn').forEach(function (b) { b.textContent = open ? '▲ たたむ' : '▼ 中身を表示' })
      root.setAttribute('data-folded', open ? '' : '1')
      if (open) {
        widen()
        body.querySelectorAll('iframe[data-base]').forEach(function (f) {
          if (!f.classList.contains('hidden')) { var s = f.getAttribute('src') || ''; if (!s || s === 'about:blank') f.src = urlFor(f.getAttribute('data-base'), f) }
        })
      }
    }
    function toggle(btn) { var root = btn.closest('[data-pdfwide]'); setFold(root, !!(root && root.getAttribute('data-folded'))) }
    return { load: load, setLevel: setLevel, widen: widen, level: level, toggle: toggle, setFold: setFold }
  })()
</script>`

/** 添付PDFの「表示の大きさ」ボタン（標準／大／特大） */
export function pdfZoomBar(): string {
  const b = (z: string, t: string, tip: string) =>
    `<button type="button" class="pdf-zoom-btn text-xs px-2 py-1 rounded border border-[#AECBE5] bg-white text-[#396999] hover:opacity-90" data-z="${z}" title="${tip}" onclick="PdfView.setLevel('${z}')">${t}</button>`
  return `<span class="inline-flex items-center gap-1 whitespace-nowrap"><span class="text-xs text-gray-500">表示の大きさ</span>${b('std', '標準', '枠の幅に合わせて表示します')}${b('lg', '大', '標準の1.25倍で表示します')}${b('xl', '特大', '標準の1.5倍で表示します')}</span>`
}

/** 添付の中身を「たたむ／中身を表示」するボタン（枠に data-pdfwide、中身に pdf-fold-body を付ける） */
export function pdfFoldBtn(): string {
  return `<button type="button" class="pdf-fold-btn text-xs px-2.5 py-1 rounded-md border border-gray-300 bg-white text-gray-600 hover:bg-gray-50 whitespace-nowrap" title="添付の中身をたたむ／表示する" onclick="PdfView.toggle(this)">▲ たたむ</button>`
}

/** PC用：左メニューを隠す／表示するボタン（上部バーの左に置く） */
export function sidebarCollapseBtn(): string {
  return `<button type="button" onclick="toggleSidebarCollapse()" title="左のメニューをアイコンだけの細い帯にたたんで、画面を広く使えます（もう一度押すと元に戻ります）"
    class="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 text-xs font-semibold text-gray-600 hover:bg-gray-100 transition whitespace-nowrap">
    <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"/></svg>
    <span class="sb-label-hide">メニューをたたむ</span><span class="sb-label-show">メニューを広げる</span>
  </button>`
}

/** 左メニュー（全画面共通。ダッシュボードもこれを使う）
 *  - 主要項目を「請求書」「回覧」に分けて表示
 *  - 管理者メニューは「⚙️ 管理者設定」に折りたたみ（管理者設定の画面にいるときは自動で開く・開閉状態は記憶）
 *  - 役割プレビューは上部バーへ移動（スマホのみメニュー先頭に表示）
 */
export function sidebarNav(user: any, title: string): string {
  // 新規申請: 申請画面に入れる人（担当者・担当者/上司・管理者）
  const showNewApp = user.is_admin || ['admin', 'front', 'front_supervisor'].includes(user.role)
  const showInbox  = user.role === 'operations' || user.is_admin
  const I: Record<string, string> = {"ダッシュボード": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6\"/></svg>", "新規申請": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M12 4v16m8-8H4\"/></svg>", "申請一覧・検索": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2\"/></svg>", "パスワード変更": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z\"/></svg>", "ユーザー管理": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z\"/></svg>", "役割管理": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z\"/></svg>", "マンション管理マスタ": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-2 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4\"/></svg>", "担当者設定": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z\"/></svg>", "メール設定": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z\"/></svg>", "リマインダー設定": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9\"/></svg>", "LINE WORKS設定": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z\"/></svg>", "ログイン履歴": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M11 16l-4-4m0 0l4-4m-4 4h14m-5 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h7a3 3 0 013 3v1\"/></svg>", "データバックアップ": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4\"/></svg>", "Drive自動保存": "<svg class=\"w-4 h-4\" fill=\"none\" stroke=\"currentColor\" viewBox=\"0 0 24 24\"><path stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"2\" d=\"M3 15a4 4 0 004 4h9a5 5 0 10-.1-9.999 5.002 5.002 0 10-9.78 2.096A4.001 4.001 0 003 15z\"/></svg>"}

  const item = (href: string, label: string, active: boolean, icon: string, extra = '') =>
    `<a href="${href}" class="sidebar-item ${active ? 'active' : ''} ${extra}" data-tip="${label}">${icon}<span class="truncate sb-text">${label}</span></a>`
  const heading = (t: string) =>
    `<p class="sb-text pt-3 pb-1 px-4 text-[11px] font-semibold text-gray-400 tracking-wider">${t}</p>`

  // 管理者設定（3グループ）
  const adminGroups: { name: string; items: { href: string; label: string; active: boolean; icon: string; extra?: string }[] }[] = [
    { name: 'マスタ', items: [
      { href: '/admin/users',    label: 'ユーザー管理',         active: title.includes('ユーザー'),   icon: I['ユーザー管理'] },
      { href: '/admin/roles',    label: '役割管理',             active: title.includes('役割管理'),   icon: I['役割管理'] },
      { href: '/admin/mansions', label: 'マンション管理マスタ', active: title.includes('マンション'), icon: I['マンション管理マスタ'] },
      { href: '/admin/staff',    label: '担当者設定',           active: title.includes('スタッフ') || title.includes('担当者設定'), icon: I['担当者設定'] },
    ]},
    { name: '通知', items: [
      { href: '/admin/smtp',      label: 'メール設定',       active: title.includes('メール'),       icon: I['メール設定'] },
      { href: '/admin/lineworks', label: 'LINE WORKS設定',   active: title.includes('LINE WORKS'),   icon: I['LINE WORKS設定'] },
      { href: '/admin/reminder',  label: 'リマインダー設定', active: title.includes('リマインダー'), icon: I['リマインダー設定'] },
      { href: '/admin/notify-logs', label: '通知履歴',       active: title === '通知履歴',           icon: '<span class="w-4 text-center text-sm leading-none">🔔</span>' },
    ]},
    { name: 'システム', items: [
      { href: '/admin/login-logs', label: 'ログイン履歴',       active: title === 'ログイン履歴',        icon: I['ログイン履歴'] },
      { href: '/admin/backup',     label: 'データバックアップ', active: title.includes('バックアップ'), icon: I['データバックアップ'] },
      { href: '/admin/drive',      label: 'Drive自動保存',      active: title.includes('Drive'),         icon: I['Drive自動保存'] },
      { href: '/admin/test-mode',  label: `テストモード${user.test_mode ? ' (ON)' : ''}`, active: title.includes('テストモード'),
        icon: '<span class="w-4 text-center text-sm leading-none">🧪</span>', extra: user.test_mode ? 'text-yellow-600 font-semibold' : '' },
    ]},
  ]
  const adminActive = adminGroups.some(g => g.items.some(i => i.active))

  return `
      <nav class="p-3 space-y-0.5">
        ${previewRoleSelector(user)}
        ${item('/', 'ダッシュボード', title === 'ダッシュボード', I['ダッシュボード'])}

        ${showInbox ? `
        ${heading('請求書')}
        ${item('/inbox', '請求書受付管理（一覧）', title.includes('請求書受付'), '<span class="w-4 text-center text-sm leading-none">📥</span>')}
        <!-- 担当者へ送る（2つの送り方を同じ色・同じ枠でまとめる） -->
        <div class="send-group">
          <p class="send-group-title sb-text">📤 担当者へ請求書を送る</p>
          <a href="/inbox/new" class="send-btn ${title.includes('請求書登録') ? 'is-active' : ''}" data-tip="担当者へ請求書を送る：1件ずつ登録・送信">
            <span class="send-btn-icon">＋</span>
            <span class="flex-1 leading-tight sb-text">1件ずつ登録・送信</span>
          </a>
          <a href="/inbox/bulk" class="send-btn ${title.includes('まとめて登録') ? 'is-active' : ''}" data-tip="担当者へ請求書を送る：まとめて登録・送信">
            <span class="send-btn-icon">📚</span>
            <span class="flex-1 leading-tight sb-text">まとめて登録・送信<span class="send-btn-sub">複数の物件を一度に</span></span>
          </a>
        </div>
        ${item('/inbox/estimates', '見積書・請求書作成 管理簿', title.includes('管理簿'), '<span class="w-4 text-center text-sm leading-none">📒</span>')}
        ${item('/contracts', '業者契約台帳', title.includes('業者契約台帳'), '<span class="w-4 text-center text-sm leading-none">📑</span>')}
        ` : ''}

        ${isProtoUser(user) ? `
        ${heading('試作（山崎さんだけ）')}
        ${item('/proto/motouke', '元請の利益一覧', title.includes('元請の利益一覧'), '<span class="w-4 text-center text-sm leading-none">💹</span>')}
        ${item('/proto/links', '回覧と台帳のつなぎ', title.includes('回覧と台帳のつなぎ'), '<span class="w-4 text-center text-sm leading-none">🔗</span>')}
        ${item('/proto/bukken', '物件ごとの年間計画', title.includes('物件ごとの年間計画'), '<span class="w-4 text-center text-sm leading-none">🏠</span>')}
        ${item('/proto/annual', '年間推移表', title.includes('年間推移表'), '<span class="w-4 text-center text-sm leading-none">📅</span>')}
        ${item('/proto/past', '過去の実績（勘定奉行）', title.includes('過去の実績'), '<span class="w-4 text-center text-sm leading-none">📒</span>')}
        ` : ''}

        ${heading('回覧')}
        ${showNewApp ? item('/applications/new', '新規申請', title === '新規申請', I['新規申請']) : ''}
        ${item('/applications', '申請一覧・検索', title === '申請一覧', I['申請一覧・検索'])}

        <div class="my-2 border-t border-gray-100"></div>
        ${item('/change-password', 'パスワード変更', title === 'パスワード変更', I['パスワード変更'])}

        ${user.is_admin ? `
        <details id="adminMenu" class="admin-menu" ${adminActive ? 'open data-forced="1"' : ''}>
          <summary class="sidebar-item select-none ${adminActive ? 'text-[#396999] font-semibold' : ''}" data-tip="管理者設定（押すと開きます）">
            <span class="w-4 text-center text-sm leading-none">⚙️</span>
            <span class="flex-1 sb-text">管理者設定</span>
            ${user.test_mode ? '<span class="sb-text text-[10px] bg-yellow-100 text-yellow-800 border border-yellow-300 px-1.5 rounded-full">🧪ON</span>' : ''}
            <svg class="sb-text admin-chevron w-3.5 h-3.5 text-gray-400 transition-transform" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"/></svg>
          </summary>
          <div class="sb-sub ml-3 pl-2 border-l border-gray-200 pb-1">
            ${adminGroups.map(g => `
              <p class="sb-text pt-1.5 px-3 text-[10px] font-semibold text-gray-400 tracking-wider">${g.name}</p>
              ${g.items.map(i => item(i.href, i.label, i.active, i.icon, (i.extra || '') + ' sidebar-sub')).join('')}
            `).join('')}
          </div>
        </details>
        <script>
          (function () {
            var d = document.getElementById('adminMenu');
            if (!d) return;
            try {
              if (!d.dataset.forced && localStorage.getItem('adminMenuOpen') === '1') d.open = true;
              d.addEventListener('toggle', function () { localStorage.setItem('adminMenuOpen', d.open ? '1' : '0'); });
            } catch (e) {}
          })();
        </script>
        ` : ''}
      </nav>
`
}

// 承認などのあとに「来た画面（申請一覧・ダッシュボード）」へ戻るための記録と、戻ったときのお知らせ
//   共通レイアウトとダッシュボード（index.tsx で独自に組み立て）の両方で使う
export function reviewReturnScriptBody(): string {
  return `
    // 承認などのあとに戻る画面を覚える：申請一覧・ダッシュボードを開いたら記録、
    // 詳細・承認画面はそのまま、それ以外の画面に行ったら消す
    (function() {
      try {
        const p = location.pathname
        if (p === '/' || p === '/applications') {
          const q = new URLSearchParams(location.search); q.delete('done'); q.delete('done_app')
          const qs = q.toString()
          sessionStorage.setItem('reviewReturnTo', p + (qs ? '?' + qs : ''))
        } else {
          // 申請の詳細（/applications/数字）と承認画面（/applications/数字/review/数字）では消さない
          const seg = p.split('/')
          const isNum = function(v) { return !!v && String(Number(v)) === v }
          const keep = seg[1] === 'applications' && isNum(seg[2]) &&
            (seg.length === 3 || (seg.length === 5 && seg[3] === 'review' && isNum(seg[4])))
          if (!keep) sessionStorage.removeItem('reviewReturnTo')
        }
      } catch (e) {}
    })();
    // 承認・差し戻しなどのあとに戻ってきたとき、上に短くお知らせを出す
    (function() {
      const q = new URLSearchParams(location.search)
      const done = q.get('done')
      if (!done) return
      const box = document.createElement('div')
      box.id = 'done-toast'
      box.className = 'fixed top-4 left-1/2 -translate-x-1/2 z-[60] bg-emerald-600 text-white text-sm font-semibold px-5 py-3 rounded-lg shadow-lg max-w-[90vw]'
      box.textContent = '✅ ' + (q.get('done_app') ? q.get('done_app') + ' を' : '') + done
      document.addEventListener('DOMContentLoaded', function() { document.body.appendChild(box) })
      if (document.body) document.body.appendChild(box)
      setTimeout(function() { box.style.transition = 'opacity .5s'; box.style.opacity = '0'; setTimeout(function() { box.remove() }, 600) }, 4000)
      q.delete('done'); q.delete('done_app')
      const qs = q.toString()
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash)
    })();
`
}
export function reviewReturnScript(): string {
  return `<script>${reviewReturnScriptBody()}</script>`
}

// opts.compact: ページ見出し（h1）を出さず、余白を小さくする（表を広く見せたい画面用）
export function layout(title: string, content: string, user: any, opts: { compact?: boolean } = {}): string {
  const roleLabel: Record<string, string> = {
    front: '担当者',
    front_supervisor: '担当者/上司',
    manager: '業務管理課',
    operations: '業務管理課',
    accounting: '会計課',
    honsha: '本社経理',
    admin: '管理者',
  }

  const showNewApp = ['admin','front','front_supervisor'].includes(user.role)
  const showInbox  = user.role === 'operations' || user.is_admin

  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} - 建物管理部 請求回覧</title>
  <link rel="icon" type="image/svg+xml" href="/static/favicon.svg">
  <link rel="apple-touch-icon" href="/static/apple-touch-icon.svg">
  <meta name="theme-color" content="#396999">
  <script src="https://cdn.tailwindcss.com"></script>
  ${SIDEBAR_CSS}
  ${PDF_VIEW_SCRIPT}
  ${COLRESIZE_SCRIPT}
</head>
<body class="bg-gray-50 min-h-screen">
  <!-- ヘッダー -->
  <header class="bg-white border-b border-gray-200 fixed top-0 left-0 right-0 z-50">
    <div class="flex items-center justify-between px-4 h-14">
      <div class="flex items-center gap-3">
        <button onclick="toggleSidebar()" class="p-1.5 rounded-lg hover:bg-gray-100 transition lg:hidden">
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
        ${user.test_mode ? `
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
          <button type="submit" class="text-xs text-gray-500 hover:text-red-500 border border-gray-200 px-3 py-1.5 rounded-lg hover:border-red-200 transition">
            ログアウト
          </button>
        </form>
      </div>
    </div>
  </header>
  ${previewRoleBanner(user)}

  <div class="flex pt-14">
    <!-- サイドバー（PC: 常時表示 / スマホ: ドロワー） -->
    <aside id="sidebar" class="w-64 bg-white border-r border-gray-200 fixed left-0 top-14 bottom-0 overflow-y-auto z-40 transform -translate-x-full lg:translate-x-0 transition-transform duration-200">
      ${sidebarNav(user, title)}
    </aside>

    <!-- オーバーレイ（モバイル） -->
    <div id="overlay" onclick="toggleSidebar()" class="fixed inset-0 bg-black bg-opacity-40 z-30 hidden lg:hidden"></div>

    <!-- メインコンテンツ -->
    <main class="main-area flex-1 min-w-0 lg:ml-64 ${opts.compact ? 'p-2 sm:p-3 pb-20 lg:pb-3' : 'p-3 sm:p-4 lg:p-6 pb-20 lg:pb-6'} transition-[margin] duration-200">
      <div class="max-w-[1920px] mx-auto">
        ${opts.compact ? '' : `<h1 class="text-lg sm:text-xl font-bold text-gray-800 mb-4 sm:mb-6">${title}</h1>`}
        ${content}
      </div>
    </main>
  </div>

  <!-- ボトムナビゲーション（スマホのみ） -->
  <nav class="lg:hidden fixed bottom-0 left-0 right-0 bg-white border-t border-gray-200 z-50 safe-area-bottom">
    <div class="flex items-center justify-around px-2 py-1">
      <a href="/" class="bottom-nav-item ${title === 'ダッシュボード' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"/></svg>
        <span>ホーム</span>
      </a>
      ${showNewApp ? `
      <a href="/applications/new" class="bottom-nav-item ${title === '新規申請' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
        <span>新規申請</span>
      </a>
      ` : ''}
      <a href="/applications" class="bottom-nav-item ${title === '申請一覧' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/></svg>
        <span>申請一覧</span>
      </a>
      ${showInbox ? `
      <a href="/inbox" class="bottom-nav-item ${title.includes('請求書受付') ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4"/></svg>
        <span>受付</span>
      </a>
      ` : ''}
      <button onclick="toggleSidebar()" class="bottom-nav-item">
        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"/></svg>
        <span>メニュー</span>
      </button>
    </div>
  </nav>

  <!-- 保存済みファイルプレビューモーダル（詳細/承認画面共通） -->
  <div id="savedFilePreviewModal" class="hidden fixed inset-0 bg-black/70 z-[60] items-center justify-center p-2 sm:p-4">
    <div class="bg-white rounded-xl shadow-2xl w-full max-w-5xl h-[90vh] flex flex-col overflow-hidden">
      <div class="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50">
        <h3 id="savedFilePreviewTitle" class="font-semibold text-gray-800 text-sm truncate pr-4"></h3>
        <div class="flex items-center gap-2 shrink-0">
          <a id="savedFilePreviewDL" href="#" download
            class="inline-flex items-center gap-1 text-xs px-3 py-1.5 bg-white border border-gray-300 rounded hover:bg-gray-50">
            ⬇ DL
          </a>
          <a id="savedFilePreviewNewTab" href="#" target="_blank"
            class="inline-flex items-center gap-1 text-xs px-3 py-1.5 bg-white border border-gray-300 rounded hover:bg-gray-50">
            🗗 別タブで開く
          </a>
          <button type="button" onclick="closeSavedFilePreview()"
            class="text-gray-500 hover:text-gray-700 text-2xl leading-none p-1">×</button>
        </div>
      </div>
      <div class="flex-1 bg-gray-100 overflow-hidden">
        <iframe id="savedFilePreviewFrame" class="w-full h-full border-0 bg-white" src=""></iframe>
        <div id="savedFilePreviewFallback" class="hidden h-full flex items-center justify-center p-6">
          <div class="text-center max-w-md">
            <p class="text-sm text-gray-600 mb-3">
              このブラウザではプレビュー表示できませんでした。<br>
              下のボタンからダウンロードまたは新しいタブで開いてください。
            </p>
            <a id="savedFilePreviewFallbackDL" href="#" target="_blank"
              class="inline-flex items-center gap-1 px-4 py-2 bg-[#396999] text-white text-sm rounded-lg hover:bg-[#2E5580]">
              新しいタブで開く
            </a>
          </div>
        </div>
      </div>
    </div>
  </div>

  <script>
    ${reviewReturnScriptBody()}
    function toggleSidebar() {
      const sidebar = document.getElementById('sidebar')
      const overlay = document.getElementById('overlay')
      sidebar.classList.toggle('-translate-x-full')
      overlay.classList.toggle('hidden')
    }

    // 保存済みファイル（R2上のPDF/画像）のプレビュー
    function openSavedFilePreview(url, filename) {
      const modal = document.getElementById('savedFilePreviewModal')
      if (!modal) { window.open(url, '_blank'); return; }
      document.getElementById('savedFilePreviewTitle').textContent = filename || 'プレビュー'
      const frame = document.getElementById('savedFilePreviewFrame')
      const fallback = document.getElementById('savedFilePreviewFallback')
      const dlLink = document.getElementById('savedFilePreviewDL')
      const newTabLink = document.getElementById('savedFilePreviewNewTab')
      const fallbackDL = document.getElementById('savedFilePreviewFallbackDL')

      // モバイル判定: iframe内PDF表示に対応していない環境（iOS Safari など）
      const ua = navigator.userAgent || ''
      const isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream
      const isMobile = /Android|iPhone|iPad|iPod|Mobile/.test(ua)
      const nameLower = (filename || '').toLowerCase()
      const urlLower = (url || '').toLowerCase()
      const isPDF = nameLower.endsWith('.pdf') || urlLower.indexOf('.pdf') > -1

      dlLink.href = url
      dlLink.setAttribute('download', filename || '')
      newTabLink.href = url
      fallbackDL.href = url

      if (isIOS && isPDF) {
        // iOS Safari では iframe 内 PDF が動かないのでフォールバック表示
        frame.style.display = 'none'
        frame.src = ''
        fallback.classList.remove('hidden')
        fallback.classList.add('flex')
      } else {
        frame.style.display = ''
        frame.src = url
        fallback.classList.add('hidden')
        fallback.classList.remove('flex')
      }
      modal.classList.remove('hidden')
      modal.classList.add('flex')
    }

    function closeSavedFilePreview() {
      const modal = document.getElementById('savedFilePreviewModal')
      if (!modal) return
      modal.classList.add('hidden')
      modal.classList.remove('flex')
      const frame = document.getElementById('savedFilePreviewFrame')
      if (frame) frame.src = ''
    }

    // 背景クリックで閉じる
    document.addEventListener('DOMContentLoaded', function() {
      const modal = document.getElementById('savedFilePreviewModal')
      if (modal) {
        modal.addEventListener('click', function(e) {
          if (e.target === modal) closeSavedFilePreview()
        })
      }
      // Escキーで閉じる
      document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape') {
          const m = document.getElementById('savedFilePreviewModal')
          if (m && !m.classList.contains('hidden')) closeSavedFilePreview()
        }
      })
    })
  </script>
</body>
</html>`
}

export function statusBadge(status: string): string {
  const map: Record<string, { label: string; cls: string }> = {
    draft:       { label: '下書き',       cls: 'bg-gray-100 text-gray-600' },
    circulating: { label: '回覧中',       cls: 'bg-[#D5E5F2] text-[#396999]' },
    approved:    { label: '承認済',       cls: 'bg-green-100 text-green-700' },
    rejected:    { label: '否決',         cls: 'bg-red-100 text-red-600' },
    returned:    { label: '差し戻し',     cls: 'bg-orange-100 text-orange-700' },
    on_hold:     { label: '保留中',       cls: 'bg-yellow-100 text-yellow-700' },
    completed:   { label: '完了',         cls: 'bg-purple-100 text-purple-700' },
    withdrawn:   { label: '取り下げ',     cls: 'bg-gray-100 text-gray-500' },
  }
  const s = map[status] || { label: status, cls: 'bg-gray-100 text-gray-600' }
  return `<span class="text-xs font-semibold px-2 py-0.5 rounded-full ${s.cls}">${s.label}</span>`
}

export function paymentLabel(target: string, tdType?: string): string {
  if (target === 'kumiai') return '管理組合'
  if (tdType === 'ittaku') return '会社（委託内）'
  if (tdType === 'motouke') return '会社（元請）'
  return '会社（TD）'
}
