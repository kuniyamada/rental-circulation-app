/**
 * 試作：過去の実績（勘定奉行）（山崎さん 049 だけ。/proto の中なので、ほかの人は「見つかりません」）
 *   /proto/past                  取り込み（Excel をブラウザで読んで送る）・略称とマンションの確認・取り込み履歴
 *   /proto/past/alias?a=略称     1つの略称：作業ごとに台帳の行を決める
 *   POST /proto/past/import      取り込み（JSON）
 *   POST /proto/past/alias       略称のマンションを決める／該当なし
 *   POST /proto/past/work        略称＋作業 の台帳の行を決める／台帳にない／自動に戻す
 *   POST /proto/past/batch/:id/delete  取り込みを取り消す
 *   取り込んだ行（台帳の行につながったもの）は、年間推移表に「過去の実績」として出る
 */
import { Hono } from 'hono'
import { layout } from './layout'
import { jst } from '../lib/notify-log'
import { CONTRACT_TYPES } from './contracts'
import { importPast, importFront, rematch, expandAlias } from '../lib/past-payments'

type Bindings = { DB: D1Database; R2: R2Bucket; [k: string]: any }
const past = new Hono<{ Bindings: Bindings }>()

const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
const yen = (n: any) => (n === null || n === undefined || n === '' || !isFinite(Number(n))) ? '—' : Math.round(Number(n)).toLocaleString()
const no3 = (n: any) => n != null && n !== '' ? String(n).padStart(3, '0') : ''
const short = (n: any) => String(n || '').replace(' 管理組合', '').replace('管理組合', '').trim()

const ALIAS_ST: Record<string, { label: string; cls: string }> = {
  auto:      { label: '自動（名前が一致）', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  guess:     { label: '自動（推定）・要確認', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  confirmed: { label: '確認済み', cls: 'bg-[#EEF4FA] text-[#396999] border-[#C9DCEC]' },
  none:      { label: '対象外', cls: 'bg-gray-100 text-gray-500 border-gray-200' },
  unknown:   { label: '分からない・要確認', cls: 'bg-red-50 text-red-700 border-red-200' },
}
const badge = (st: string) => { const s = ALIAS_ST[st] || ALIAS_ST.unknown; return `<span class="inline-block text-[10px] px-1.5 py-px rounded border whitespace-nowrap ${s.cls}">${s.label}</span>` }
const typeBadge = (t: string) => { const ct = (CONTRACT_TYPES as any)[t] || CONTRACT_TYPES.unknown; return `<span class="inline-block text-[10px] px-1 py-px rounded border ${ct.cls}">${esc(ct.label)}</span>` }

async function mansionOptions(db: D1Database) {
  return (await db.prepare(`SELECT id, mansion_number, name FROM mansions WHERE COALESCE(mansion_number, 0) < 900 ORDER BY mansion_number`).all()).results as any[]
}

past.get('/', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const msg = c.req.query('msg') || ''
  const st = c.req.query('st') || ''
  const years = ((await db.prepare(`SELECT substr(work_month, 1, 4) AS y, COUNT(*) AS n FROM past_payments WHERE excluded = 0 AND contract_id IS NOT NULL GROUP BY 1 ORDER BY 1`).all()).results || []) as any[]
  const [tot, aliases, batches, mansions, nomatch] = await Promise.all([
    db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) s, MIN(voucher_date) mn, MAX(voucher_date) mx,
        SUM(CASE WHEN contract_id IS NOT NULL THEN 1 ELSE 0 END) linked, SUM(CASE WHEN mansion_id IS NOT NULL THEN 1 ELSE 0 END) withM FROM past_payments WHERE excluded = 0`).first() as any,
    db.prepare(`SELECT p.prop_alias AS alias, COUNT(*) n, SUM(p.amount) s, MIN(p.work_month) mn, MAX(p.work_month) mx,
        SUM(CASE WHEN p.contract_id IS NOT NULL THEN 1 ELSE 0 END) linked, GROUP_CONCAT(DISTINCT p.work) works, GROUP_CONCAT(DISTINCT p.vendor) vendors, GROUP_CONCAT(DISTINCT p.source) sources,
        pa.status, pa.mansion_id, m.mansion_number, m.name AS mansion_name
      FROM past_payments p LEFT JOIN past_aliases pa ON pa.alias = p.prop_alias LEFT JOIN mansions m ON m.id = pa.mansion_id
      WHERE p.excluded = 0 GROUP BY p.prop_alias ORDER BY CASE pa.status WHEN 'unknown' THEN 0 WHEN 'guess' THEN 1 WHEN 'auto' THEN 2 WHEN 'confirmed' THEN 3 ELSE 4 END, p.prop_alias`).all(),
    db.prepare(`SELECT b.*, u.name AS user_name, (SELECT COUNT(*) FROM past_payments p WHERE p.batch_id = b.id) AS live FROM past_import_batches b LEFT JOIN users u ON u.id = b.created_by ORDER BY b.id DESC LIMIT 30`).all(),
    mansionOptions(db),
    db.prepare(`SELECT COUNT(*) n FROM past_payments p WHERE p.excluded = 0 AND p.mansion_id IS NOT NULL AND p.contract_id IS NULL`).first() as any,
  ])
  let al = (aliases.results || []) as any[]
  const cnt = (k: string) => al.filter((a) => (a.status || 'unknown') === k).length
  if (st) al = al.filter((a) => (a.status || 'unknown') === st || (st === 'todo' && ['guess', 'unknown'].includes(a.status || 'unknown')))
  const mopts = (sel: any) => `<option value="">（選んでください）</option>` + mansions.map((m: any) => `<option value="${m.id}" ${String(sel) === String(m.id) ? 'selected' : ''}>${no3(m.mansion_number)} ${esc(short(m.name))}</option>`).join('')
  const stBtn = (v: string, label: string) => `<a href="/proto/past${v ? '?st=' + v : ''}" class="px-2.5 py-1 rounded-full text-xs border whitespace-nowrap ${st === v ? 'bg-[#396999] text-white border-[#396999]' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}">${label}</a>`
  const MSG: Record<string, string> = { alias: '略称のマンションを保存しました（台帳の行も当て直しました）', del: '取り込みを取り消しました', rematch: '台帳の行を当て直しました' }

  const content = `
  <div class="max-w-[1400px] mx-auto space-y-3">
    <div class="flex items-center gap-2 flex-wrap">
      <h2 class="text-base font-bold text-gray-800">📒 過去の実績（勘定奉行）</h2>
      <span class="text-[10px] font-semibold bg-purple-100 text-purple-700 border border-purple-200 px-1.5 py-0.5 rounded-full">試作・山崎さんだけ</span>
      <span class="ml-auto text-xs text-gray-500">📅 年間推移表で見る：</span>
      ${years.length ? years.map((y: any) => `<a href="/proto/annual?year=${y.y}&flag=past" class="text-xs px-2 py-1 border border-violet-200 bg-violet-50 text-violet-700 rounded-lg hover:bg-violet-100 whitespace-nowrap">${y.y}年<span class="opacity-70">（${y.n}件）</span></a>`).join('') : '<a href="/proto/annual" class="text-xs px-2.5 py-1 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50">年間推移表へ</a>'}
    </div>
    ${msg ? `<div class="px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm">${esc(MSG[msg] || msg)}</div>` : ''}

    <section class="bg-white rounded-xl border border-gray-100 shadow-sm p-4 space-y-3" id="pastImport">
      <h3 class="text-sm font-bold text-gray-700">① Excel を取り込む</h3>
      <p class="text-xs text-gray-500">次の2種類の Excel を取り込めます（シートの見出しで自動で見分けます）。どちらも物件と業者契約台帳の行に自動で結びつけます。<b>同じ行は何回取り込んでも1回分だけ</b>です。金額はそのまま（税込）使います。</p>
      <ul class="text-xs text-gray-500 list-disc pl-5 space-y-0.5">
        <li><span class="text-[10px] px-1 rounded bg-violet-50 text-violet-700 border border-violet-200">勘定奉行</span> 「取引明細リスト」…当社が業者に払った分。摘要の「物件の略称　作業　業者」を分けます。年間推移表では「💴 支払い」の見方に出ます</li>
        <li><span class="text-[10px] px-1 rounded bg-teal-50 text-teal-700 border border-teal-200">FRONT INFO</span> 「支払一覧」の明細シート…組合の会計から業者に払った分。物件Noで物件を決め、支払内容の「(◯月分)」を実施月にします。年間推移表では「🧾 請求」の見方に出ます</li>
      </ul>
      <div class="flex items-center gap-3 flex-wrap text-sm">
        <input type="file" id="pastFile" accept=".xlsx,.xls" class="text-sm">
        <label class="text-xs text-gray-600">実施月：
          <select id="pastOffset" class="px-2 py-1 border border-gray-300 rounded-lg text-xs">
            <option value="-1" selected>伝票日付の前の月（おすすめ：月末に前月分を払うため）</option>
            <option value="0">伝票日付と同じ月</option>
          </select>
        </label>
      </div>
      <div id="pastSheets" class="text-sm"></div>
      <div id="pastPreview" class="text-xs text-gray-600"></div>
      <div class="flex items-center gap-2">
        <button id="pastImportBtn" disabled class="px-4 py-1.5 bg-[#396999] text-white rounded-lg text-sm disabled:opacity-40">取り込む</button>
        <span id="pastStatus" class="text-xs text-gray-500"></span>
      </div>
    </section>

    <div class="flex items-center gap-x-4 gap-y-1 flex-wrap text-xs text-gray-600 bg-white border border-gray-100 rounded-lg px-3 py-2">
      <span>取り込んだ行 <b>${yen(tot?.n)}</b></span>
      <span>合計 <b>${yen(tot?.s)}円</b></span>
      <span>期間 <b>${esc(tot?.mn || '—')} 〜 ${esc(tot?.mx || '—')}</b>（伝票日付）</span>
      <span>物件が決まった行 <b>${yen(tot?.withM)}</b></span>
      <span>台帳の行につながった行 <b class="text-emerald-700">${yen(tot?.linked)}</b></span>
      ${nomatch?.n ? `<span>物件は分かったが台帳の行が決まらない <b class="text-amber-700">${yen(nomatch.n)}</b></span>` : ''}
      <form method="POST" action="/proto/past/rematch" class="ml-auto"><button class="px-2.5 py-1 border border-gray-300 rounded-lg hover:bg-gray-50" title="台帳を直したあとなどに、自動で決めた行を当て直します（手で決めた行はそのまま）">↻ 台帳の行を当て直す</button></form>
    </div>

    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
      <div class="px-4 py-2 border-b border-gray-100 flex items-center gap-2 flex-wrap">
        <h3 class="text-sm font-bold text-gray-700 mr-2">② 物件の略称とマンション</h3>
        ${stBtn('', 'すべて ' + (aliases.results || []).length)}${stBtn('todo', '要確認 ' + (cnt('guess') + cnt('unknown')))}${stBtn('auto', '自動 ' + cnt('auto'))}${stBtn('confirmed', '確認済み ' + cnt('confirmed'))}${stBtn('none', '対象外 ' + cnt('none'))}
        <span class="ml-auto text-[11px] text-gray-400">HT＝ハイタウン、B＝ベルサイユ、SP＝ステーションプラザ、GH＝ガーデンホーム、GG＝グレイスガーデン、S＝シティオ、R＝リシェ、MH＝マリーナハウス、SV＝スカイビュー</span>
      </div>
      <table class="w-full text-xs">
        <thead class="bg-gray-50 text-gray-500"><tr>
          <th class="px-3 py-1.5 text-left">略称</th><th class="px-3 py-1.5 text-left">作業・業者</th><th class="px-3 py-1.5 text-right">件数</th><th class="px-3 py-1.5 text-right">合計</th><th class="px-3 py-1.5 text-left">実施月</th>
          <th class="px-3 py-1.5 text-left">マンション</th><th class="px-3 py-1.5 text-center">台帳</th><th class="px-3 py-1.5"></th>
        </tr></thead>
        <tbody class="divide-y divide-gray-50">
          ${al.map((a: any) => {
            const s = a.status || 'unknown'
            const ex = expandAlias(a.alias || '')
            return `<tr class="${s === 'none' ? 'text-gray-400' : ''}">
            <td class="px-3 py-1.5 whitespace-nowrap">${String(a.sources || '').includes('front') ? '<span class="text-[10px] px-1 rounded bg-teal-50 text-teal-700 border border-teal-200 mr-1">FRONT</span>' : '<span class="text-[10px] px-1 rounded bg-violet-50 text-violet-700 border border-violet-200 mr-1">奉行</span>'}<a href="/proto/past/alias?a=${encodeURIComponent(a.alias || '')}" class="font-semibold text-[#396999] hover:underline">${esc(a.alias || '（なし）')}</a>${ex.brand && !String(a.sources || '').includes('front') ? `<div class="text-[10px] text-gray-400">${esc(ex.full)}？</div>` : ''}</td>
            <td class="px-3 py-1.5 text-gray-600 max-w-[260px] truncate" title="${esc(a.works || '')}／${esc(a.vendors || '')}">${esc(a.works || '—')}<span class="text-gray-400">／${esc(a.vendors || '')}</span></td>
            <td class="px-3 py-1.5 text-right tabular-nums">${a.n}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${yen(a.s)}</td>
            <td class="px-3 py-1.5 whitespace-nowrap text-gray-500">${esc(a.mn)}〜${esc(a.mx)}</td>
            <td class="px-3 py-1.5">
              ${String(a.sources || '') === 'front' && s === 'auto' ? `<div class="flex items-center gap-1.5"><span class="text-gray-700"><span class="text-gray-400">${no3(a.mansion_number)}</span> ${esc(short(a.mansion_name))}</span>${badge('auto')}<a href="/proto/past/alias?a=${encodeURIComponent(a.alias || '')}" class="text-[11px] text-gray-400 hover:underline">変更</a></div>` : `
              <form method="POST" action="/proto/past/alias" class="flex items-center gap-1.5 flex-wrap">
                <input type="hidden" name="alias" value="${esc(a.alias || '')}"><input type="hidden" name="back" value="${esc(st)}">
                <select name="mansion_id" class="px-1.5 py-0.5 border border-gray-300 rounded text-xs max-w-[240px]">${mopts(a.mansion_id)}</select>
                <button name="act" value="set" class="px-2 py-0.5 bg-[#396999] text-white rounded">決める</button>
                <button name="act" value="none" class="px-2 py-0.5 border border-gray-300 rounded text-gray-600 hover:bg-gray-50" title="マンションではない（システム料・消耗品など）">対象外</button>
                ${badge(s)}
              </form>`}
            </td>
            <td class="px-3 py-1.5 text-center whitespace-nowrap"><b class="${a.linked >= a.n ? 'text-emerald-700' : a.linked ? 'text-amber-700' : 'text-gray-400'}">${a.linked}</b><span class="text-gray-400">/${a.n}</span></td>
            <td class="px-3 py-1.5 text-right"><a href="/proto/past/alias?a=${encodeURIComponent(a.alias || '')}" class="px-2 py-0.5 border border-gray-300 rounded text-gray-600 hover:bg-gray-50 whitespace-nowrap">作業ごと ›</a></td>
          </tr>`
          }).join('') || '<tr><td colspan="8" class="px-3 py-6 text-center text-gray-400">まだ取り込んでいません</td></tr>'}
        </tbody>
      </table>
    </section>

    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
      <h3 class="px-4 py-2 text-sm font-bold text-gray-700 border-b border-gray-100">取り込みの履歴</h3>
      <table class="w-full text-xs">
        <thead class="bg-gray-50 text-gray-500"><tr><th class="px-3 py-1.5 text-left">日時</th><th class="px-3 py-1.5 text-left">ファイル・シート</th><th class="px-3 py-1.5 text-left">実施月</th><th class="px-3 py-1.5 text-right">送った行</th><th class="px-3 py-1.5 text-right">新しく入った行</th><th class="px-3 py-1.5 text-right">合計</th><th class="px-3 py-1.5 text-left">取り込んだ人</th><th></th></tr></thead>
        <tbody class="divide-y divide-gray-50">
          ${(batches.results as any[]).map((b) => `<tr>
            <td class="px-3 py-1.5 whitespace-nowrap">${esc(jst(b.created_at, 16))}</td>
            <td class="px-3 py-1.5">${esc(b.file_name)}<span class="text-gray-400">${b.sheet_names ? '（' + esc(b.sheet_names) + '）' : ''}</span></td>
            <td class="px-3 py-1.5">${b.kind === 'front' ? '<span class="text-[10px] px-1 rounded bg-teal-50 text-teal-700 border border-teal-200">FRONT INFO</span> 支払内容の月' : '<span class="text-[10px] px-1 rounded bg-violet-50 text-violet-700 border border-violet-200">勘定奉行</span> ' + (b.month_offset === 0 ? '同じ月' : '前の月')}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${b.row_count}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${b.added_count}${b.live !== b.added_count ? `<span class="text-gray-400">（今 ${b.live}）</span>` : ''}</td>
            <td class="px-3 py-1.5 text-right tabular-nums">${yen(b.total_amount)}</td>
            <td class="px-3 py-1.5">${esc(b.user_name || '')}</td>
            <td class="px-3 py-1.5 text-right">${b.live ? `<form method="POST" action="/proto/past/batch/${b.id}/delete" onsubmit="return confirm('この取り込みで入った ${b.live} 行を消します。よろしいですか？')"><button class="px-2 py-0.5 border border-red-200 text-red-600 rounded hover:bg-red-50">取り消す</button></form>` : '<span class="text-gray-300">—</span>'}</td>
          </tr>`).join('') || '<tr><td colspan="8" class="px-3 py-4 text-center text-gray-400">ありません</td></tr>'}
        </tbody>
      </table>
    </section>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js"></script>
  <script src="/static/past-import.js?v=2"></script>`
  return c.html(layout('過去の実績（試作）', content, user, { compact: true }))
})

past.post('/import', async (c) => {
  const user = (c as any).get('user')
  let body: any
  try { body = await c.req.json() } catch { return c.json({ ok: false, error: '読み取れませんでした' }, 400) }
  const rows = Array.isArray(body?.rows) ? body.rows.slice(0, 20000) : []
  if (!rows.length) return c.json({ ok: false, error: '行がありません' }, 400)
  const r = body.kind === 'front'
    ? await importFront(c.env.DB, { file_name: String(body.file_name || ''), rows, user_id: user.real_uid || user.uid })
    : await importPast(c.env.DB, { file_name: String(body.file_name || ''), month_offset: Number(body.month_offset) === 0 ? 0 : -1, rows, user_id: user.real_uid || user.uid })
  return c.json({ ok: true, ...r })
})

past.post('/alias', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const b = await c.req.parseBody() as any
  const alias = String(b.alias || '')
  if (!alias) return c.redirect('/proto/past')
  const mid = parseInt(b.mansion_id) || null
  const none = b.act === 'none'
  if (!none && !mid) return c.redirect('/proto/past?msg=' + encodeURIComponent('マンションを選んでください'))
  await db.prepare(`INSERT INTO past_aliases (alias, mansion_id, status, updated_by, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(alias) DO UPDATE SET mansion_id = excluded.mansion_id, status = excluded.status, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .bind(alias, none ? null : mid, none ? 'none' : 'confirmed', user.real_uid || user.uid).run()
  // マンションが変わったら、手で決めた台帳の行も外す
  await db.prepare(`UPDATE past_payments SET match_mode = NULL WHERE prop_alias = ? AND COALESCE(mansion_id, 0) <> COALESCE(?, 0)`).bind(alias, none ? null : mid).run()
  await rematch(db, 'prop_alias = ?', [alias])
  if (b.from === 'detail') return c.redirect('/proto/past/alias?a=' + encodeURIComponent(alias) + '&msg=alias')
  return c.redirect('/proto/past?msg=alias' + (b.back ? '&st=' + encodeURIComponent(b.back) : ''))
})

past.post('/rematch', async (c) => {
  await rematch(c.env.DB, '1 = 1')
  return c.redirect('/proto/past?msg=rematch')
})

past.post('/batch/:id/delete', async (c) => {
  const id = parseInt(c.req.param('id')) || 0
  await c.env.DB.prepare('DELETE FROM past_payments WHERE batch_id = ?').bind(id).run()
  return c.redirect('/proto/past?msg=del')
})

// 1つの略称：作業ごと
past.get('/alias', async (c) => {
  const user = (c as any).get('user')
  const db = c.env.DB
  const alias = c.req.query('a') || ''
  const pa = await db.prepare(`SELECT pa.*, m.mansion_number, m.name FROM past_aliases pa LEFT JOIN mansions m ON m.id = pa.mansion_id WHERE pa.alias = ?`).bind(alias).first() as any
  const rows = (await db.prepare(`SELECT p.*, vc.work_name AS c_work, vc.vendor_name AS c_vendor FROM past_payments p LEFT JOIN vendor_contracts vc ON vc.id = p.contract_id
    WHERE p.prop_alias = ? ORDER BY p.work, p.voucher_date`).bind(alias).all()).results as any[]
  if (!rows.length) return c.redirect('/proto/past')
  const contracts = pa?.mansion_id ? (await db.prepare(`SELECT * FROM vendor_contracts WHERE is_active = 1 AND mansion_id = ? ORDER BY id`).bind(pa.mansion_id).all()).results as any[] : []
  const mansions = await mansionOptions(db)
  // 作業＋業者 ごと
  const groups = new Map<string, any[]>()
  for (const r of rows) { const k = (r.work || '') + '|' + (r.vendor || ''); const l = groups.get(k) || []; l.push(r); groups.set(k, l) }
  const msg = c.req.query('msg') || ''
  const MSG: Record<string, string> = { alias: 'マンションを保存しました', work: '台帳の行を保存しました' }
  const months = (l: any[]) => [...new Set(l.map((r) => parseInt(String(r.work_month).slice(5, 7))))].sort((a, b) => a - b).join(',')
  const amounts = (l: any[]) => [...new Set(l.map((r) => r.amount))].map(yen).join('／')

  const content = `
  <div class="max-w-[1300px] mx-auto space-y-3">
    <div class="flex items-center gap-2 flex-wrap">
      <a href="/proto/past" class="text-xs text-[#396999] hover:underline">‹ 過去の実績</a>
      <h2 class="text-base font-bold text-gray-800">「${esc(alias)}」</h2>
      ${badge(pa?.status || 'unknown')}
      ${pa?.mansion_id ? `<span class="text-sm text-gray-700"><span class="text-gray-400">${no3(pa.mansion_number)}</span> ${esc(short(pa.name))}</span> <a href="/proto/annual?q=${encodeURIComponent(short(pa.name))}&year=${String(rows[rows.length - 1].work_month).slice(0, 4)}" class="text-xs px-2 py-0.5 border border-gray-300 rounded hover:bg-gray-50">📅 年間推移表で見る</a>` : ''}
    </div>
    ${msg ? `<div class="px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm">${esc(MSG[msg] || msg)}</div>` : ''}
    <form method="POST" action="/proto/past/alias" class="bg-white rounded-xl border border-gray-100 shadow-sm p-3 flex items-center gap-2 flex-wrap text-sm">
      <input type="hidden" name="alias" value="${esc(alias)}"><input type="hidden" name="from" value="detail">
      <span class="text-xs text-gray-600">マンション：</span>
      <select name="mansion_id" class="px-2 py-1 border border-gray-300 rounded text-xs"><option value="">（選んでください）</option>${mansions.map((m: any) => `<option value="${m.id}" ${String(pa?.mansion_id) === String(m.id) ? 'selected' : ''}>${no3(m.mansion_number)} ${esc(short(m.name))}</option>`).join('')}</select>
      <button name="act" value="set" class="px-3 py-1 bg-[#396999] text-white rounded text-xs">決める</button>
      <button name="act" value="none" class="px-3 py-1 border border-gray-300 rounded text-xs text-gray-600">対象外</button>
    </form>

    ${[...groups.entries()].map(([k, l]) => {
      const [work, vendor] = k.split('|')
      const cid = l[0].contract_id
      const same = l.every((r) => r.contract_id === cid)
      const manual = l.some((r) => r.match_mode === 'manual')
      return `
    <section class="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
      <div class="px-4 py-2 border-b border-gray-100 flex items-center gap-2 flex-wrap">
        <b class="text-sm text-gray-800">${esc(work || '（作業の書き方なし）')}</b><span class="text-xs text-gray-500">${esc(vendor)}</span>
        <span class="text-xs text-gray-500">${l.length}件・${amounts(l)}円・実施月 ${months(l)}月</span>
        <span class="ml-auto text-xs">${cid && same ? `<span class="text-emerald-700 font-semibold">→ 台帳：${esc(l[0].c_work)}（${esc(l[0].c_vendor || '業者未定')}）</span>${manual ? ' <span class="text-gray-400">手で決めた</span>' : ' <span class="text-gray-400">自動</span>'}` : cid ? '<span class="text-amber-700">行によって違う台帳の行</span>' : manual ? '<span class="text-gray-500">台帳にない（手で決めた）</span>' : '<span class="text-amber-700">台帳の行が決まっていません</span>'}</span>
      </div>
      ${pa?.mansion_id ? `<form method="POST" action="/proto/past/work" class="px-4 py-2 flex items-center gap-2 flex-wrap text-xs bg-gray-50/60">
        <input type="hidden" name="alias" value="${esc(alias)}"><input type="hidden" name="work" value="${esc(work)}"><input type="hidden" name="vendor" value="${esc(vendor)}">
        <span class="text-gray-600">台帳の行：</span>
        <select name="contract_id" class="px-2 py-1 border border-gray-300 rounded text-xs max-w-[520px]">
          <option value="">（選んでください）</option>
          ${contracts.map((ct: any) => `<option value="${ct.id}" ${String(cid) === String(ct.id) ? 'selected' : ''}>${esc(ct.work_name)}・${esc(ct.vendor_name || '業者未定')}・業者 ${yen(ct.cost_ex != null ? Math.round(ct.cost_ex * 1.1) : null)}円・組合請求 ${yen(ct.billing_ex != null ? Math.round(ct.billing_ex * 1.1) : null)}円（税込）・${esc(ct.months || '月なし')}月</option>`).join('')}
        </select>
        <button name="act" value="set" class="px-2.5 py-1 bg-[#396999] text-white rounded">この行にする</button>
        <button name="act" value="missing" class="px-2.5 py-1 border border-gray-300 rounded text-gray-600 hover:bg-gray-50">台帳にない</button>
        <button name="act" value="auto" class="px-2.5 py-1 border border-gray-300 rounded text-gray-600 hover:bg-gray-50">自動に戻す</button>
        ${contracts.length ? `<span class="text-gray-400">この物件の台帳：${contracts.map((ct: any) => esc(ct.work_name)).join('、')}</span>` : '<span class="text-amber-700">この物件は業者契約台帳に行がありません</span>'}
      </form>` : '<div class="px-4 py-2 text-xs text-amber-700">先にマンションを決めてください</div>'}
      <table class="w-full text-xs">
        <thead class="text-gray-400"><tr><th class="px-4 py-1 text-left">伝票日付</th><th class="px-3 py-1 text-left">実施月</th><th class="px-3 py-1 text-left">伝票No.</th><th class="px-3 py-1 text-left">摘要</th><th class="px-3 py-1 text-right">金額</th><th class="px-3 py-1 text-left">台帳</th></tr></thead>
        <tbody class="divide-y divide-gray-50">${l.map((r) => `<tr>
          <td class="px-4 py-1 whitespace-nowrap">${esc(r.voucher_date)}</td><td class="px-3 py-1">${esc(r.work_month)}</td><td class="px-3 py-1 text-gray-500">${esc(r.voucher_no || '')}</td>
          <td class="px-3 py-1 text-gray-600">${esc(r.summary)}</td><td class="px-3 py-1 text-right tabular-nums">${yen(r.amount)}</td>
          <td class="px-3 py-1">${r.contract_id ? `<a href="/contracts/${r.contract_id}" class="text-emerald-700 hover:underline">${esc(r.c_work)}</a>${r.match_score != null && r.match_mode === 'auto' ? `<span class="text-gray-400 ml-1">${r.match_score}点</span>` : ''}` : `<span class="text-gray-400">—${r.match_score != null ? ' 最高' + r.match_score + '点' : ''}</span>`}</td>
        </tr>`).join('')}</tbody>
      </table>
    </section>`
    }).join('')}
  </div>`
  return c.html(layout('過去の実績（試作）', content, user, { compact: true }))
})

past.post('/work', async (c) => {
  const db = c.env.DB
  const b = await c.req.parseBody() as any
  const alias = String(b.alias || ''), work = String(b.work || ''), vendor = String(b.vendor || '')
  const where = `prop_alias = ? AND COALESCE(work, '') = ? AND COALESCE(vendor, '') = ?`
  if (b.act === 'auto') {
    await db.prepare(`UPDATE past_payments SET match_mode = NULL WHERE ${where}`).bind(alias, work, vendor).run()
    await rematch(db, where, [alias, work, vendor])
  } else if (b.act === 'missing') {
    await db.prepare(`UPDATE past_payments SET contract_id = NULL, match_mode = 'manual', match_score = NULL WHERE ${where}`).bind(alias, work, vendor).run()
  } else {
    const cid = parseInt(b.contract_id) || 0
    const ok = cid ? await db.prepare(`SELECT vc.id FROM vendor_contracts vc JOIN past_aliases pa ON pa.mansion_id = vc.mansion_id WHERE vc.id = ? AND pa.alias = ?`).bind(cid, alias).first() : null
    if (ok) await db.prepare(`UPDATE past_payments SET contract_id = ?, match_mode = 'manual', match_score = NULL WHERE ${where}`).bind(cid, alias, work, vendor).run()
  }
  return c.redirect('/proto/past/alias?a=' + encodeURIComponent(alias) + '&msg=work')
})

export default past
