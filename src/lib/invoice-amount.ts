// 請求金額（税込）の読み取り
//   外部の「請求書 金額読み取りAPI（invoice-ocr-api）」をサーバー側から呼ぶ（合言葉は画面に出さない）
//   設定（Cloudflare Pages の環境変数・シークレット）
//     OCR_API_URL … 例 https://invoice-ocr-api.xxxx.workers.dev （/extract は付けても付けなくてもよい）
//     OCR_TOKEN   … 合言葉
//   どちらかが無いときは何もしない（金額は「－」のまま）
//
//   amount_status: NULL=まだ読んでいない / reading=読み取り中 / ok=読み取り済 / failed=読み取れなかった / manual=手で入力

export function ocrConfigured(env: any): boolean {
  return !!(env && env.OCR_API_URL && env.OCR_TOKEN)
}

function ocrEndpoint(env: any): string {
  const base = String(env.OCR_API_URL || '').trim().replace(/\/+$/, '')
  return /\/extract$/.test(base) ? base : base + '/extract'
}

function mimeOf(name: string, given?: string): string {
  const ext = (String(name || '').split('.').pop() || '').toLowerCase()
  if (ext === 'pdf') return 'application/pdf'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  return given || 'application/pdf'
}

export function readableFile(name: string): boolean {
  return /\.(pdf|jpe?g|png|webp)$/i.test(String(name || ''))
}

// ファイルの中身を読み取りAPIに送って、金額（税込）を返す。読めなかったら amount=null
export type OcrResult = { amount: number | null; vendor: string | null; error?: string }

// 業者名を整える（空白をまとめる・長すぎるものは切る）
export function cleanVendor(v: any): string | null {
  const s = String(v ?? '').replace(/[\s\u3000]+/g, ' ').trim().slice(0, 100)
  return s || null
}

export async function ocrAmount(env: any, data: ArrayBuffer, name: string, type?: string): Promise<OcrResult> {
  if (!ocrConfigured(env)) return { amount: null, vendor: null, error: '読み取りの設定がありません' }
  if (!readableFile(name)) return { amount: null, vendor: null, error: 'PDF・画像以外は読み取れません' }
  try {
    const form = new FormData()
    form.append('file', new Blob([data], { type: mimeOf(name, type) }), name || 'invoice.pdf')
    const res = await fetch(ocrEndpoint(env), { method: 'POST', headers: { 'X-OCR-Token': String(env.OCR_TOKEN) }, body: form })
    const text = await res.text()
    let j: any = {}
    try { j = JSON.parse(text) } catch { /* 下で扱う */ }
    if (!res.ok) return { amount: null, vendor: null, error: String(j?.error || `読み取りAPIエラー（${res.status}）`).slice(0, 200) }
    const vendor = cleanVendor(j?.vendor)
    const n = Math.round(Number(j?.amount))
    if (!Number.isFinite(n) || n <= 0) return { amount: null, vendor, error: '金額を読み取れませんでした' }
    return { amount: n, vendor }
  } catch (e: any) {
    return { amount: null, vendor: null, error: String(e?.message || e).slice(0, 200) }
  }
}

// R2 のファイルを読み取る
export async function ocrR2(env: any, key: string, name: string): Promise<OcrResult> {
  const obj = await env.R2.get(key)
  if (!obj) return { amount: null, vendor: null, error: 'ファイルが見つかりません' }
  return ocrAmount(env, await obj.arrayBuffer(), name, obj.httpMetadata?.contentType)
}

// 読み取りの順番取り（同じものを二重に読まない。10分以上止まっている「読み取り中」はやり直す）
const CLAIM_COND = `(amount_status IS NULL OR (amount_status = 'reading' AND (amount_read_at IS NULL OR amount_read_at < datetime('now', '-10 minutes'))))`

// 請求書受付の金額を読む（1つ目のPDF＝請求書）
export async function readInboxAmount(env: any, inboxId: number): Promise<void> {
  if (!ocrConfigured(env) || !inboxId) return
  const db = env.DB as D1Database
  const claim = await db.prepare(`UPDATE invoice_inbox SET amount_status = 'reading', amount_read_at = datetime('now') WHERE id = ? AND ${CLAIM_COND}`).bind(inboxId).run()
  if (!claim.meta.changes) return
  const row = await db.prepare('SELECT attachment_key, attachment_name FROM invoice_inbox WHERE id = ?').bind(inboxId).first() as any
  const r: OcrResult = row?.attachment_key ? await ocrR2(env, row.attachment_key, row.attachment_name || 'invoice.pdf') : { amount: null, vendor: null, error: '請求書がありません' }
  if (r.error) console.error('[amount] inbox', inboxId, r.error)
  // 読んでいる間に手で直された場合は上書きしない
  await db.prepare(`UPDATE invoice_inbox SET invoice_amount = ?, amount_status = ? WHERE id = ? AND amount_status = 'reading'`)
    .bind(r.amount, r.amount != null ? 'ok' : 'failed', inboxId).run()
  await saveInboxVendor(db, inboxId, r.vendor, false)
  // この受付から作られた申請で、まだ金額が無いものにも入れる
  if (r.amount != null) {
    await db.prepare(`UPDATE applications SET invoice_amount = ?, amount_status = 'ok' WHERE id = (SELECT application_id FROM invoice_inbox WHERE id = ?) AND (amount_status IS NULL OR amount_status IN ('reading', 'failed'))`)
      .bind(r.amount, inboxId).run()
  }
}

// 業者名を保存する（手で入力した業者名は上書きしない）。onlyReading=true なら「読み取り中」のときだけ
async function saveInboxVendor(db: D1Database, inboxId: number, vendor: string | null, onlyReading: boolean): Promise<void> {
  await db.prepare(`UPDATE invoice_inbox SET vendor_name = ?, vendor_status = ? WHERE id = ? AND ${onlyReading ? "vendor_status = 'reading'" : "COALESCE(vendor_status, '') <> 'manual'"}`)
    .bind(vendor, vendor ? 'ok' : 'failed', inboxId).run()
  if (vendor) {
    await db.prepare(`UPDATE applications SET vendor_name = ?, vendor_status = 'ok' WHERE id = (SELECT application_id FROM invoice_inbox WHERE id = ?) AND (vendor_status IS NULL OR vendor_status IN ('reading', 'failed'))`)
      .bind(vendor, inboxId).run()
  }
}
async function saveAppVendor(db: D1Database, appId: number, vendor: string | null, status: string | null, onlyReading: boolean): Promise<void> {
  await db.prepare(`UPDATE applications SET vendor_name = ?, vendor_status = ? WHERE id = ? AND ${onlyReading ? "vendor_status = 'reading'" : "COALESCE(vendor_status, '') <> 'manual'"}`)
    .bind(vendor, status || (vendor ? 'ok' : 'failed'), appId).run()
}

// 業者名の読み取りの順番取り（金額とは別。金額がもう入っている受付・申請の業者名だけを読むときに使う）
const VCLAIM_COND = `(vendor_status IS NULL OR (vendor_status = 'reading' AND (vendor_read_at IS NULL OR vendor_read_at < datetime('now', '-10 minutes'))))`

// 請求書受付の業者名だけを読む（金額は、読み取れていなかったときだけ入れる）
export async function readInboxVendor(env: any, inboxId: number): Promise<void> {
  if (!ocrConfigured(env) || !inboxId) return
  const db = env.DB as D1Database
  const claim = await db.prepare(`UPDATE invoice_inbox SET vendor_status = 'reading', vendor_read_at = datetime('now') WHERE id = ? AND ${VCLAIM_COND}`).bind(inboxId).run()
  if (!claim.meta.changes) return
  const row = await db.prepare('SELECT attachment_key, attachment_name FROM invoice_inbox WHERE id = ?').bind(inboxId).first() as any
  const r: OcrResult = row?.attachment_key ? await ocrR2(env, row.attachment_key, row.attachment_name || 'invoice.pdf') : { amount: null, vendor: null, error: '請求書がありません' }
  if (r.error) console.error('[vendor] inbox', inboxId, r.error)
  await saveInboxVendor(db, inboxId, r.vendor, true)
  if (r.amount != null) {
    await db.prepare(`UPDATE invoice_inbox SET invoice_amount = ?, amount_status = 'ok' WHERE id = ? AND amount_status = 'failed'`).bind(r.amount, inboxId).run()
  }
}

// 申請の業者名だけを読む（同じ請求書ファイルをすでに読んだものがあれば、それを使う）
export async function readAppVendor(env: any, appId: number): Promise<void> {
  if (!ocrConfigured(env) || !appId) return
  const db = env.DB as D1Database
  const claim = await db.prepare(`UPDATE applications SET vendor_status = 'reading', vendor_read_at = datetime('now') WHERE id = ? AND ${VCLAIM_COND}`).bind(appId).run()
  if (!claim.meta.changes) return
  const att = await db.prepare(`SELECT file_key, file_name FROM attachments WHERE application_id = ? AND file_type = 'invoice1' ORDER BY id DESC LIMIT 1`).bind(appId).first() as any
  if (att?.file_key) {
    const same = await db.prepare(`
      SELECT vendor_name AS vn, vendor_status AS vs FROM applications a
        WHERE a.id <> ?1 AND a.vendor_name IS NOT NULL AND a.vendor_status IN ('ok', 'manual')
          AND EXISTS (SELECT 1 FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1' AND t.file_key = ?2)
      UNION ALL
      SELECT vendor_name, vendor_status FROM invoice_inbox WHERE attachment_key = ?2 AND vendor_name IS NOT NULL AND vendor_status IN ('ok', 'manual')
      LIMIT 1`).bind(appId, att.file_key).first() as any
    if (same?.vn) { await saveAppVendor(db, appId, same.vn, same.vs, true); return }
  }
  const r: OcrResult = att?.file_key ? await ocrR2(env, att.file_key, att.file_name || 'invoice.pdf') : { amount: null, vendor: null, error: '請求書①がありません' }
  if (r.error) console.error('[vendor] app', appId, r.error)
  await saveAppVendor(db, appId, r.vendor, null, true)
  if (r.amount != null) {
    await db.prepare(`UPDATE applications SET invoice_amount = ?, amount_status = 'ok' WHERE id = ? AND amount_status = 'failed'`).bind(r.amount, appId).run()
  }
}

// 申請の金額を読む（請求書①）
export async function readAppAmount(env: any, appId: number): Promise<void> {
  if (!ocrConfigured(env) || !appId) return
  const db = env.DB as D1Database
  const claim = await db.prepare(`UPDATE applications SET amount_status = 'reading', amount_read_at = datetime('now') WHERE id = ? AND ${CLAIM_COND}`).bind(appId).run()
  if (!claim.meta.changes) return
  const att = await db.prepare(`SELECT file_key, file_name FROM attachments WHERE application_id = ? AND file_type = 'invoice1' ORDER BY id DESC LIMIT 1`).bind(appId).first() as any
  // 同じ請求書ファイルをすでに読んだ申請・受付があれば、その金額を使う（読み取り料金がかからない）
  if (att?.file_key) {
    const same = await db.prepare(`
      SELECT invoice_amount AS amt, amount_status AS st FROM applications a
        WHERE a.id <> ?1 AND a.invoice_amount IS NOT NULL AND a.amount_status IN ('ok', 'manual')
          AND EXISTS (SELECT 1 FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1' AND t.file_key = ?2)
      UNION ALL
      SELECT invoice_amount, amount_status FROM invoice_inbox WHERE attachment_key = ?2 AND invoice_amount IS NOT NULL AND amount_status IN ('ok', 'manual')
      LIMIT 1`).bind(appId, att.file_key).first() as any
    if (same?.amt != null) {
      await db.prepare(`UPDATE applications SET invoice_amount = ?, amount_status = ? WHERE id = ? AND amount_status = 'reading'`).bind(same.amt, same.st, appId).run()
      // 業者名は別に用意（同じファイルの業者名があれば写す・無ければ読む）
      const cur = await db.prepare('SELECT vendor_status FROM applications WHERE id = ?').bind(appId).first() as any
      if (!cur?.vendor_status) await readAppVendor(env, appId)
      return
    }
  }
  const r: OcrResult = att?.file_key ? await ocrR2(env, att.file_key, att.file_name || 'invoice.pdf') : { amount: null, vendor: null, error: '請求書①がありません' }
  if (r.error) console.error('[amount] app', appId, r.error)
  await db.prepare(`UPDATE applications SET invoice_amount = ?, amount_status = ? WHERE id = ? AND amount_status = 'reading'`)
    .bind(r.amount, r.amount != null ? 'ok' : 'failed', appId).run()
  await saveAppVendor(db, appId, r.vendor, null, false)
}

// まだ読んでいない「今動いている分」を少しずつ読む（画面を開いたついでに裏で動かす）
//   対象：未申請の受付／回覧中・保留・差し戻しの申請（差し戻しは後続の再申請が無いものだけ）
// 差し戻し後に再申請済の申請は、再申請した新しい申請の金額を写す（読み取り料金がかからない。何代か続く場合もたどる）
export async function copyAmountsFromSuccessors(db: D1Database): Promise<number> {
  let total = 0
  for (let i = 0; i < 5; i++) {
    const r = await db.prepare(`
      UPDATE applications SET
        invoice_amount = (SELECT s.invoice_amount FROM applications s WHERE s.original_application_id = applications.id AND s.invoice_amount IS NOT NULL ORDER BY s.id DESC LIMIT 1),
        amount_status = (SELECT s.amount_status FROM applications s WHERE s.original_application_id = applications.id AND s.invoice_amount IS NOT NULL ORDER BY s.id DESC LIMIT 1)
      WHERE amount_status IS NULL AND status IN ('returned', 'rejected')
        AND EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = applications.id AND s.invoice_amount IS NOT NULL)`).run()
    const v = await db.prepare(`
      UPDATE applications SET
        vendor_name = (SELECT s.vendor_name FROM applications s WHERE s.original_application_id = applications.id AND s.vendor_name IS NOT NULL ORDER BY s.id DESC LIMIT 1),
        vendor_status = (SELECT s.vendor_status FROM applications s WHERE s.original_application_id = applications.id AND s.vendor_name IS NOT NULL ORDER BY s.id DESC LIMIT 1)
      WHERE vendor_status IS NULL AND status IN ('returned', 'rejected')
        AND EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = applications.id AND s.vendor_name IS NOT NULL)`).run()
    const n = (r.meta.changes || 0) + (v.meta.changes || 0)
    total += n
    if (!n) break
  }
  return total
}

// まだ業者名を読んでいない件数（金額は入っているもの）
export async function countUnreadVendors(db: D1Database, all: boolean): Promise<number> {
  const row = await db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM invoice_inbox WHERE status = 'pending' AND attachment_key IS NOT NULL AND amount_status IS NOT NULL AND amount_status <> 'reading' AND vendor_status IS NULL)
    + (SELECT COUNT(*) FROM applications a
        WHERE ${all ? "a.status <> 'draft' AND COALESCE(a.is_test, 0) = 0" : "a.status IN ('circulating', 'on_hold', 'returned')"}
          AND a.amount_status IS NOT NULL AND a.amount_status <> 'reading' AND a.vendor_status IS NULL
          AND NOT EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = a.id AND a.status IN ('returned', 'rejected'))
          AND EXISTS (SELECT 1 FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1')) AS n`).first() as any
  return Number(row?.n || 0)
}

// まだ読んでいない申請の件数（opts.all=true なら完了・取り下げも含む。テスト申請・再申請済の差し戻しは数えない）
export async function countUnreadApps(db: D1Database, all: boolean): Promise<number> {
  const row = await db.prepare(`
    SELECT COUNT(*) AS n FROM applications a
    WHERE ${all ? "a.status <> 'draft' AND COALESCE(a.is_test, 0) = 0" : "a.status IN ('circulating', 'on_hold', 'returned')"}
      AND a.amount_status IS NULL
      AND NOT EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = a.id AND a.status IN ('returned', 'rejected'))
      AND EXISTS (SELECT 1 FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1')`).first() as any
  return Number(row?.n || 0)
}

export async function catchUpAmounts(env: any, limit = 2, opts: { all?: boolean } = {}): Promise<number> {
  if (!ocrConfigured(env)) return 0
  const db = env.DB as D1Database
  const stuck = `(amount_status IS NULL OR (amount_status = 'reading' AND (amount_read_at IS NULL OR amount_read_at < datetime('now', '-10 minutes'))))`
  const inboxRows = ((await db.prepare(`
    SELECT id FROM invoice_inbox WHERE status = 'pending' AND attachment_key IS NOT NULL AND ${stuck}
    ORDER BY id DESC LIMIT ?`).bind(limit).all()).results || []) as any[]
  let done = inboxRows.length
  await Promise.all(inboxRows.map(r => readInboxAmount(env, r.id)))
  if (done >= limit) return done
  const appRows = ((await db.prepare(`
    SELECT a.id FROM applications a
    WHERE ${opts.all ? "a.status <> 'draft' AND COALESCE(a.is_test, 0) = 0" : "a.status IN ('circulating', 'on_hold', 'returned')"}
      AND ${stuck.replace(/amount_/g, 'a.amount_')}
      AND NOT EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = a.id AND a.status IN ('returned', 'rejected'))
      AND EXISTS (SELECT 1 FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1')
    ORDER BY a.id DESC LIMIT ?`).bind(limit - done).all()).results || []) as any[]
  await Promise.all(appRows.map(r => readAppAmount(env, r.id)))
  done += appRows.length
  if (done >= limit) return done

  // 業者名がまだの分（金額は入っているもの）
  const vstuck = `(vendor_status IS NULL OR (vendor_status = 'reading' AND (vendor_read_at IS NULL OR vendor_read_at < datetime('now', '-10 minutes'))))`
  const vInbox = ((await db.prepare(`
    SELECT id FROM invoice_inbox WHERE status = 'pending' AND attachment_key IS NOT NULL
      AND amount_status IS NOT NULL AND amount_status <> 'reading' AND ${vstuck}
    ORDER BY id DESC LIMIT ?`).bind(limit - done).all()).results || []) as any[]
  await Promise.all(vInbox.map(r => readInboxVendor(env, r.id)))
  done += vInbox.length
  if (done >= limit) return done
  const vApps = ((await db.prepare(`
    SELECT a.id, (SELECT t.file_key FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1' ORDER BY t.id DESC LIMIT 1) AS fk
    FROM applications a
    WHERE ${opts.all ? "a.status <> 'draft' AND COALESCE(a.is_test, 0) = 0" : "a.status IN ('circulating', 'on_hold', 'returned')"}
      AND a.amount_status IS NOT NULL AND a.amount_status <> 'reading'
      AND ${vstuck.replace(/vendor_/g, 'a.vendor_')}
      AND NOT EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = a.id AND a.status IN ('returned', 'rejected'))
      AND EXISTS (SELECT 1 FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1')
    ORDER BY a.id DESC LIMIT ?`).bind((limit - done) * 3).all()).results || []) as any[]
  // 同じ請求書ファイルは1回だけ読む（残りは次の回に、読んだ業者名を写す）
  const seen = new Set<string>()
  const pick = vApps.filter(r => { const k = String(r.fk || r.id); if (seen.has(k)) return false; seen.add(k); return true }).slice(0, limit - done)
  await Promise.all(pick.map(r => readAppVendor(env, r.id)))
  return done + pick.length
}

// 画面を開いたついでに裏で少しだけ読む（画面の表示は待たせない）
export function catchUpInBackground(c: any, limit = 2): void {
  if (!ocrConfigured(c.env)) return
  const p = (async () => {
    try { await catchUpAmounts(c.env, limit) } catch (e) { console.error('[amount] catch-up', e) }
    // 試作：元請の見積額・管理組合宛の請求額も少しずつ記録する（画面には出さない）
    try { const m = await import('./motouke-margin'); await m.readMotoukeMargins(c.env, 1) } catch (e) { console.error('[motouke-margin] catch-up', e) }
  })()
  try { c.executionCtx.waitUntil(p) } catch { /* ローカル等 */ }
}

function escHtml(v: any): string {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
}

// 一覧に出す業者名の表示（長い名前は途中で切り、マウスを乗せると全部見える）
// 表示用に短くする：「株式会社」→「㈱」、「有限会社」→「㈲」（前後の空白も詰める）。保存している名前はそのまま
export function shortVendor(name: any): string {
  return String(name ?? '')
    .replace(/[\s\u3000]*株式会社[\s\u3000]*/g, '㈱')
    .replace(/[\s\u3000]*有限会社[\s\u3000]*/g, '㈲')
    .trim()
}

export function vendorCell(name: any, status?: any, maxW = 'max-w-[170px]'): string {
  if (name) {
    const note = status === 'manual' ? '（手で入力）' : ''
    // 画面には短い形（㈱）で出し、マウスを乗せると正式な名前が見える
    return `<span class="inline-block ${maxW} truncate align-bottom" title="${escHtml(name)}${note}">${escHtml(shortVendor(name))}</span>`
  }
  if (status === 'reading') return '<span class="text-[11px] text-gray-400" title="請求書から業者名を読み取っています">読取中…</span>'
  if (status === 'failed') return '<span class="text-gray-300" title="請求書から業者名を読み取れませんでした">－</span>'
  return '<span class="text-gray-300">－</span>'
}

// 一覧に出す金額の表示
export function yenCell(amount: any, status?: any): string {
  if (amount != null && amount !== '' && Number.isFinite(Number(amount))) {
    const hand = status === 'manual' ? ' title="手で入力した金額"' : ' title="請求書から読み取った金額（税込）"'
    return `<span class="tabular-nums"${hand}>${Number(amount).toLocaleString()}<span class="text-[10px] text-gray-400 ml-0.5">円</span></span>`
  }
  if (status === 'reading') return '<span class="text-[11px] text-gray-400" title="請求書から金額を読み取っています">読取中…</span>'
  if (status === 'failed') return '<span class="text-gray-300" title="請求書から金額を読み取れませんでした">－</span>'
  return '<span class="text-gray-300">－</span>'
}
