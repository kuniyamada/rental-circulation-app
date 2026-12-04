// 請求書受付の「請求金額（税込）」欄
//   ・新規登録：請求書PDF（1つ目）を付けると AI が合計金額を読み取って入れる（手で直した金額は上書きしない）
//   ・明細の1行分だけ確認してもらうときは、その金額（税込）に直して送る
//   ・「×1.1（税抜→税込）」「請求書の合計に戻す」ボタン
//   ・送信前の確認に金額を出す（InboxAmount.confirmLine）
(function () {
  var box = document.getElementById('inboxAmountBox')
  if (!box) return
  var input = document.getElementById('inboxAmountInput')
  var ai = document.getElementById('inboxAmountAi')
  var venAi = document.getElementById('inboxVendorAi')
  var st = document.getElementById('inboxAmountStatus')
  var resetBtn = document.getElementById('inboxAmountReset')
  var taxBtn = document.getElementById('inboxAmountTax')
  var OCR_ON = box.getAttribute('data-ocr') === '1'
  var touched = false
  var lastFile = null
  var seq = 0

  function digits(v) {
    return String(v || '').replace(/[０-９]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0) }).replace(/[^0-9]/g, '')
  }
  function fmt(v) { var d = digits(v); return d ? Number(d).toLocaleString() : '' }
  function setStatus(text, cls) { if (st) { st.textContent = text; st.className = 'text-xs ' + (cls || 'text-gray-500') } }
  function refresh() {
    var a = digits(ai && ai.value), v = digits(input.value)
    var changed = a && v && a !== v
    if (resetBtn) resetBtn.classList.toggle('hidden', !changed)
    input.classList.toggle('border-amber-400', !!changed)
    input.classList.toggle('bg-amber-50', !!changed)
    if (changed) setStatus('✏️ 請求書の合計（' + Number(a).toLocaleString() + '円）から変更しています', 'text-amber-700 font-semibold')
    else if (a && v) setStatus('✓ 請求書の合計を読み取りました。明細の一部だけ確認してもらうときは、その金額（税込）に直してください', 'text-emerald-700')
  }

  input.addEventListener('input', function () { touched = true; input.value = fmt(input.value); refresh() })
  if (taxBtn) taxBtn.addEventListener('click', function () {
    var d = digits(input.value)
    if (!d) { alert('先に税抜の金額を入力してください'); input.focus(); return }
    input.value = Math.floor(Number(d) * 11 / 10).toLocaleString()
    touched = true
    refresh()
  })
  if (resetBtn) resetBtn.addEventListener('click', function () {
    var a = digits(ai && ai.value)
    if (!a) return
    input.value = Number(a).toLocaleString()
    touched = false
    refresh()
  })

  // 1つ目の請求書PDFが変わったら読み取る（新規登録のときだけ）
  document.addEventListener('inboxpdfs', function (e) {
    if (!OCR_ON) return
    var f = e.detail && e.detail.first
    if (f === lastFile) return
    lastFile = f
    if (!f) {
      if (ai) ai.value = ''
      if (venAi) venAi.value = ''
      if (!touched) { input.value = ''; setStatus('') }
      refresh()
      return
    }
    var my = ++seq
    setStatus('🤖 AIが請求書の合計を読み取っています…', 'text-[#396999] font-semibold')
    var fd = new FormData(); fd.append('file', f)
    fetch('/applications/ocr-amount', { method: 'POST', body: fd, credentials: 'same-origin' })
      .then(function (r) { return r.json().catch(function () { return { error: '読み取りの返事を読めませんでした（' + r.status + '）' } }) })
      .then(function (j) {
        if (my !== seq) return
        if (venAi) venAi.value = (j && j.vendor) ? j.vendor : ''
        if (j && j.amount > 0) {
          if (ai) ai.value = String(j.amount)
          if (!touched || !digits(input.value)) { input.value = Number(j.amount).toLocaleString(); touched = false }
          refresh()
        } else {
          if (ai) ai.value = ''
          setStatus('⚠ ' + ((j && j.error) ? j.error : '金額を読み取れませんでした') + '。わかれば入力してください（空のままでも登録後にもう一度読み取ります）', 'text-amber-700')
        }
      })
      .catch(function (err) {
        if (my !== seq) return
        setStatus('⚠ 読み取りに失敗しました（' + (err && err.message ? err.message : '通信エラー') + '）。わかれば入力してください', 'text-amber-700')
      })
  })

  window.InboxAmount = {
    // 送信前の確認ダイアログに出す1行
    confirmLine: function () {
      var v = digits(input.value), a = digits(ai && ai.value)
      if (!v) return '\n請求金額（税込）：空欄（請求書から自動で読み取ります）'
      return '\n請求金額（税込）：' + Number(v).toLocaleString() + '円' + (a && a !== v ? '（請求書の合計 ' + Number(a).toLocaleString() + '円 から変更）' : '')
    },
  }
  refresh()
})()
