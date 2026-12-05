// 試作：過去の実績（勘定奉行）の取り込み
//   Excel をブラウザで読み（SheetJS）、見出し「伝票日付」「摘要」のあるシートの行を /proto/past/import に送る
(function () {
  var fileEl = document.getElementById('pastFile')
  var sheetsEl = document.getElementById('pastSheets')
  var prevEl = document.getElementById('pastPreview')
  var btn = document.getElementById('pastImportBtn')
  var statusEl = document.getElementById('pastStatus')
  var offsetEl = document.getElementById('pastOffset')
  if (!fileEl || !window.XLSX) return
  var parsed = [] // { name, rows: [...] }
  var fileName = ''

  function pad(n) { return (n < 10 ? '0' : '') + n }
  function toDate(v) {
    if (v instanceof Date && !isNaN(v)) return v.getFullYear() + '-' + pad(v.getMonth() + 1) + '-' + pad(v.getDate())
    var s = String(v == null ? '' : v).trim()
    if (s.length >= 10 && s.charAt(4) === '/' ) s = s.split('/').join('-')
    if (s.length >= 10 && s.charAt(4) === '-' && s.charAt(7) === '-') return s.slice(0, 10)
    return ''
  }
  function num(v) {
    if (v == null || v === '') return 0
    if (typeof v === 'number') return v
    var s = String(v), d = '', neg = false
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i)
      if (ch >= '0' && ch <= '9') d += ch
      else if (ch === '-' || ch === '△' || ch === '▲') neg = true
    }
    var n = d ? parseInt(d, 10) : 0
    return neg ? -n : n
  }
  function yen(n) { return Math.round(n).toLocaleString() }
  function esc(s) { return String(s == null ? '' : s).split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;') }

  // FRONT INFO（会計情報 > 債権債務 > 支払一覧）の明細シート：物件No・仕訳日・支払内容・金額 の見出し
  function parseFront(aoa, h, col, name) {
    var get = function (row, k) { return col[k] == null ? '' : row[col[k]] }
    var rows = [], skipped = 0
    for (var k = h + 1; k < aoa.length; k++) {
      var row = aoa[k]
      var no = String(get(row, '物件No') || '').trim()
      var date = toDate(get(row, '仕訳日'))
      var amount = num(get(row, '金額'))
      if (!no || !date || !amount) continue
      var kubun = String(get(row, '支払区分') || '').trim()
      if (kubun === '仕訳') { skipped++; continue }
      rows.push({ sheet: name, no: no, name: String(get(row, '組合名') || ''), date: date, seiri: String(get(row, '整理No') || ''), kubun: kubun,
        naiyo: String(get(row, '支払内容') || ''), vendor: String(get(row, '支払先') || ''), kaikei: String(get(row, '会計単位') || ''),
        kamoku: String(get(row, '科目') || ''), amount: amount, biko: String(get(row, '備考') || '') })
    }
    return { name: name, kind: 'front', rows: rows, skipped: skipped }
  }

  function parseSheet(ws, name) {
    var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' })
    var h = -1, col = {}, kind = ''
    for (var i = 0; i < Math.min(aoa.length, 15); i++) {
      var r = aoa[i].map(function (x) { return String(x).trim() })
      if (r.indexOf('伝票日付') >= 0 && r.indexOf('摘要') >= 0) kind = 'kanjo'
      else if (r.indexOf('物件No') >= 0 && r.indexOf('支払内容') >= 0 && r.indexOf('金額') >= 0) kind = 'front'
      if (kind) {
        h = i
        r.forEach(function (t, j) { col[t] = j })
        break
      }
    }
    if (h < 0) return null
    if (kind === 'front') return parseFront(aoa, h, col, name)
    var get = function (row, k) { return col[k] == null ? '' : row[col[k]] }
    var rows = []
    for (var k = h + 1; k < aoa.length; k++) {
      var row = aoa[k]
      var date = toDate(get(row, '伝票日付'))
      var summary = String(get(row, '摘要') || '').trim()
      var debit = num(get(row, '借方本体金額') !== '' ? get(row, '借方本体金額') : get(row, '借方金額'))
      var credit = num(get(row, '貸方本体金額') !== '' ? get(row, '貸方本体金額') : get(row, '貸方金額'))
      if (!date || !summary || (debit - credit) === 0) continue
      rows.push({ sheet: name, date: date, acc: String(get(row, '勘定科目コード') || ''), sub: String(get(row, '補助科目コード') || ''), no: String(get(row, '伝票No.') || ''),
        summary: summary, debit: debit, credit: credit, dept: String(get(row, '部門') || '') })
    }
    return { name: name, kind: 'kanjo', rows: rows }
  }

  function chosenKinds() {
    var k = {}
    parsed.forEach(function (s, i) { var cb = document.getElementById('pastSheet' + i); if (cb && cb.checked) k[s.kind] = 1 })
    return Object.keys(k)
  }
  function chosen() {
    var out = []
    parsed.forEach(function (s, i) {
      var cb = document.getElementById('pastSheet' + i)
      if (cb && cb.checked) out = out.concat(s.rows)
    })
    return out
  }
  function preview() {
    var rows = chosen()
    var kinds = chosenKinds()
    if (!rows.length) { prevEl.innerHTML = ''; btn.disabled = true; return }
    if (kinds.length > 1) { prevEl.innerHTML = '<span class="text-red-600">勘定奉行のシートと FRONT INFO のシートは、別々に取り込んでください</span>'; btn.disabled = true; return }
    offsetEl.disabled = kinds[0] === 'front'
    if (kinds[0] === 'front') {
      var fsum = 0, fmn = '9999', fmx = '0000', fv = {}, fno = {}, skip = 0
      rows.forEach(function (r) {
        fsum += r.amount
        if (r.date < fmn) fmn = r.date
        if (r.date > fmx) fmx = r.date
        fv[r.vendor || '（支払先なし）'] = (fv[r.vendor || '（支払先なし）'] || 0) + 1
        fno[r.no] = 1
      })
      parsed.forEach(function (s, i) { var cb = document.getElementById('pastSheet' + i); if (cb && cb.checked) skip += s.skipped || 0 })
      var fvs = Object.keys(fv).map(function (v) { return esc(v) + ' ' + fv[v] + '件' }).join('、')
      prevEl.innerHTML = '<b class="text-teal-700">FRONT INFO（組合の会計から業者への支払い）</b>：<b>' + rows.length + '行</b>・合計 <b>' + yen(fsum) + '円</b>・<b>' + Object.keys(fno).length + '組合</b>・仕訳日 ' + fmn + '〜' + fmx +
        '<br>支払先：' + fvs + (skip ? '<br><span class="text-gray-400">支払区分「仕訳」の ' + skip + '行（振替など）は入れません。</span>' : '') +
        '<br><span class="text-gray-400">物件Noでマンションを決めます。実施月は支払内容の「(◯月分)」から（無ければ仕訳日の月）。年間推移表では「🧾 請求」の見方に出ます。</span>'
      btn.disabled = false
      return
    }
    var sum = 0, mn = '9999', mx = '0000', vendors = {}
    rows.forEach(function (r) {
      sum += r.debit - r.credit
      if (r.date < mn) mn = r.date
      if (r.date > mx) mx = r.date
      var parts = r.summary.split('　')
      var v = parts.length > 1 ? parts[parts.length - 1] : '（業者なし）'
      vendors[v] = (vendors[v] || 0) + 1
    })
    var vs = Object.keys(vendors).sort(function (a, b) { return vendors[b] - vendors[a] }).slice(0, 8).map(function (v) { return esc(v) + ' ' + vendors[v] + '件' }).join('、')
    prevEl.innerHTML = '選んだシートの金額のある行：<b>' + rows.length + '行</b>・合計 <b>' + yen(sum) + '円</b>・伝票日付 ' + mn + '〜' + mx + '<br>業者：' + vs +
      '<br><span class="text-gray-400">金額が空の行は入れません。シートを両方選んでも、同じ行は1回分だけです。</span>'
    btn.disabled = false
  }

  fileEl.addEventListener('change', function () {
    var f = fileEl.files && fileEl.files[0]
    parsed = []; sheetsEl.innerHTML = ''; prevEl.innerHTML = ''; btn.disabled = true; statusEl.textContent = ''
    if (!f) return
    fileName = f.name
    statusEl.textContent = '読んでいます…'
    var rd = new FileReader()
    rd.onload = function (e) {
      try {
        var wb = XLSX.read(new Uint8Array(e.target.result), { type: 'array', cellDates: true })
        wb.SheetNames.forEach(function (n) { var s = parseSheet(wb.Sheets[n], n); if (s) parsed.push(s) })
      } catch (err) { statusEl.textContent = '読めませんでした：' + err; return }
      statusEl.textContent = ''
      if (!parsed.length) { sheetsEl.innerHTML = '<span class="text-red-600 text-xs">勘定奉行（「伝票日付」「摘要」）か FRONT INFO（「物件No」「支払内容」「金額」）の見出しがあるシートが見つかりませんでした</span>'; return }
      var hasFront = parsed.some(function (s) { return s.kind === 'front' })
      sheetsEl.innerHTML = '<div class="text-xs text-gray-600 mb-1">取り込むシート：</div>' + parsed.map(function (s, i) {
        var on = hasFront ? s.kind === 'front' : i === parsed.length - 1
        var tag = s.kind === 'front' ? '<span class="text-[10px] px-1 rounded bg-teal-50 text-teal-700 border border-teal-200">FRONT INFO</span>' : '<span class="text-[10px] px-1 rounded bg-violet-50 text-violet-700 border border-violet-200">勘定奉行</span>'
        return '<label class="inline-flex items-center gap-1 mr-4 text-sm"><input type="checkbox" id="pastSheet' + i + '" ' + (on ? 'checked' : '') + '> ' + tag + ' ' + esc(s.name) + ' <span class="text-xs text-gray-400">（' + s.rows.length + '行）</span></label>'
      }).join('')
      parsed.forEach(function (_, i) { document.getElementById('pastSheet' + i).addEventListener('change', preview) })
      preview()
    }
    rd.readAsArrayBuffer(f)
  })

  btn.addEventListener('click', function () {
    var rows = chosen()
    if (!rows.length) return
    if (!confirm(rows.length + '行を取り込みます。よろしいですか？')) return
    btn.disabled = true
    statusEl.textContent = '取り込んでいます…（1〜2分かかることがあります）'
    fetch('/proto/past/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ kind: chosenKinds()[0] || 'kanjo', file_name: fileName, month_offset: parseInt(offsetEl.value, 10), rows: rows }) })
      .then(function (r) { return r.json() })
      .then(function (j) {
        if (!j.ok) { statusEl.textContent = 'できませんでした：' + (j.error || ''); btn.disabled = false; return }
        alert('取り込みました。\n新しく入った行：' + j.added + '行（' + yen(j.total) + '円）\nすでに入っていた行：' + j.skipped + '行')
        location.href = '/proto/past'
      })
      .catch(function (e) { statusEl.textContent = 'できませんでした：' + e; btn.disabled = false })
  })
})()
