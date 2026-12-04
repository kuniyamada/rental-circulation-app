// ============================================================
// 試作：元請の利益一覧（データ側）
//   元請の申請（payment_target='td' AND td_type='motouke'）ごとに
//     ・業者の請求額  … applications.invoice_amount（請求書①の読み取り。試作画面で直したら motouke_margins.vendor_amount）
//     ・当社の見積額  … 見積書（attachments.file_type='estimate'）をAIが読み取る
//     ・管理組合宛の請求額 … 管理組合宛請求書（file_type='kumiai_invoice'）をAIが読み取る
//   を motouke_margins に記録する。承認画面などには何も出さない（試作のあいだは裏で記録するだけ）
//   ・同じファイルをすでに読んだものがあれば、それを写す（読み取り料金がかからない）
//   ・ファイルが差し替えられたら読み直す（手で入れた金額はそのまま）
// ============================================================
import { ocrConfigured, ocrR2 } from './invoice-amount'

type Kind = 'estimate' | 'kumiai'
const FILE_TYPE: Record<Kind, string> = { estimate: 'estimate', kumiai: 'kumiai_invoice' }

// 一覧・読み取りの対象：元請の申請のうち、テスト・取り下げ・再申請済みの古いものを除く
export const MOTOUKE_TARGET_WHERE = `
  a.payment_target = 'td' AND a.td_type = 'motouke' AND COALESCE(a.is_test, 0) = 0 AND a.status <> 'withdrawn'
  AND NOT EXISTS (SELECT 1 FROM applications s WHERE s.original_application_id = a.id AND s.td_type = 'motouke')`

type Need = { appId: number; kind: Kind; key: string; name: string }

// 読むファイル：読み取り用PDFが付いていて、申請の添付がそのときのままならそちらを読む
export function effectiveFile(attKey: any, attName: any, altKey: any, altName: any, altSrc: any): { key: string | null; name: string | null; alt: boolean } {
  if (altKey && attKey && altSrc === attKey) return { key: String(altKey), name: altName ? String(altName) : 'file.pdf', alt: true }
  return { key: attKey ? String(attKey) : null, name: attName ? String(attName) : null, alt: false }
}

// まだ読んでいない（または差し替えられた）ファイルの一覧
async function findNeeds(db: D1Database): Promise<Need[]> {
  const rows = (await db.prepare(`
    SELECT a.id,
      (SELECT t.file_key FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'estimate' ORDER BY t.id DESC LIMIT 1) AS est_key,
      (SELECT t.file_name FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'estimate' ORDER BY t.id DESC LIMIT 1) AS est_name,
      (SELECT t.file_key FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'kumiai_invoice' ORDER BY t.id DESC LIMIT 1) AS k_key,
      (SELECT t.file_name FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'kumiai_invoice' ORDER BY t.id DESC LIMIT 1) AS k_name,
      mm.estimate_key, mm.estimate_status, mm.estimate_read_at, mm.kumiai_key, mm.kumiai_status, mm.kumiai_read_at,
      mm.estimate_alt_key, mm.estimate_alt_name, mm.estimate_alt_src, mm.kumiai_alt_key, mm.kumiai_alt_name, mm.kumiai_alt_src,
      CASE WHEN mm.estimate_status = 'reading' AND mm.estimate_read_at < datetime('now', '-10 minutes') THEN 1 ELSE 0 END AS est_stuck,
      CASE WHEN mm.kumiai_status = 'reading' AND mm.kumiai_read_at < datetime('now', '-10 minutes') THEN 1 ELSE 0 END AS k_stuck
    FROM applications a
    LEFT JOIN motouke_margins mm ON mm.application_id = a.id
    WHERE ${MOTOUKE_TARGET_WHERE}
    ORDER BY a.id DESC
  `).all()).results as any[]
  const needs: Need[] = []
  for (const r of rows) {
    const est = effectiveFile(r.est_key, r.est_name, r.estimate_alt_key, r.estimate_alt_name, r.estimate_alt_src)
    const kum = effectiveFile(r.k_key, r.k_name, r.kumiai_alt_key, r.kumiai_alt_name, r.kumiai_alt_src)
    if (est.key && r.estimate_status !== 'manual' && (est.key !== r.estimate_key || r.est_stuck))
      needs.push({ appId: r.id, kind: 'estimate', key: est.key, name: est.name || 'estimate.pdf' })
    if (kum.key && r.kumiai_status !== 'manual' && (kum.key !== r.kumiai_key || r.k_stuck))
      needs.push({ appId: r.id, kind: 'kumiai', key: kum.key, name: kum.name || 'kumiai.pdf' })
  }
  return needs
}

export async function countMotoukeUnread(db: D1Database): Promise<number> {
  return (await findNeeds(db)).length
}

// 同じファイルを読んだ金額がほかにあれば返す（読み取り料金をかけない）
async function sameFileAmount(db: D1Database, n: Need): Promise<number | null> {
  const col = n.kind === 'estimate' ? 'estimate' : 'kumiai'
  const r1 = await db.prepare(`SELECT ${col}_amount AS amt FROM motouke_margins WHERE ${col}_key = ? AND application_id <> ? AND ${col}_amount IS NOT NULL AND ${col}_status IN ('ok', 'manual') LIMIT 1`)
    .bind(n.key, n.appId).first() as any
  if (r1?.amt != null) return Number(r1.amt)
  if (n.kind === 'kumiai') {
    // 管理組合宛請求書は、元請セット申請B の請求書①として引き継がれている（同じファイル）
    const r2 = await db.prepare(`
      SELECT a.invoice_amount AS amt FROM applications a
      WHERE a.invoice_amount IS NOT NULL AND a.amount_status IN ('ok', 'manual')
        AND EXISTS (SELECT 1 FROM attachments t WHERE t.application_id = a.id AND t.file_type = 'invoice1' AND t.file_key = ?)
      LIMIT 1`).bind(n.key).first() as any
    if (r2?.amt != null) return Number(r2.amt)
  }
  return null
}

// まだ読んでいない分を読む（読み取りAPIを呼ぶのは最大 limit 回）。読んだ（写した）件数を返す
export async function readMotoukeMargins(env: any, limit = 3): Promise<number> {
  return processNeeds(env, await findNeeds(env.DB as D1Database), limit)
}

// 1件の1項目だけ、今すぐ読む（読み取り用PDFを付けたとき）
export async function readMotoukeOne(env: any, appId: number, kind: Kind): Promise<number> {
  const needs = (await findNeeds(env.DB as D1Database)).filter((n) => n.appId === appId && n.kind === kind)
  return processNeeds(env, needs, 1)
}

async function processNeeds(env: any, needs: Need[], limit: number): Promise<number> {
  const db = env.DB as D1Database
  let done = 0
  let calls = 0
  for (const n of needs) {
    const col = n.kind === 'estimate' ? 'estimate' : 'kumiai'
    await db.prepare('INSERT OR IGNORE INTO motouke_margins (application_id) VALUES (?)').bind(n.appId).run()
    // 順番取り（二重に読まない）
    const claim = await db.prepare(`
      UPDATE motouke_margins SET ${col}_status = 'reading', ${col}_key = ?1, ${col}_read_at = datetime('now'), ${col}_error = NULL, updated_at = datetime('now')
      WHERE application_id = ?2 AND COALESCE(${col}_status, '') <> 'manual'
        AND (COALESCE(${col}_key, '') <> ?1 OR (${col}_status = 'reading' AND ${col}_read_at < datetime('now', '-10 minutes')))
    `).bind(n.key, n.appId).run()
    if (!claim.meta.changes) continue
    const same = await sameFileAmount(db, n)
    if (same != null) {
      await db.prepare(`UPDATE motouke_margins SET ${col}_amount = ?, ${col}_status = 'ok' WHERE application_id = ? AND ${col}_status = 'reading' AND ${col}_key = ?`)
        .bind(same, n.appId, n.key).run()
      done++
      continue
    }
    if (!ocrConfigured(env) || calls >= limit) {
      // 読めない・今回の分は終わり → 「まだ」に戻す（次回また読む）
      await db.prepare(`UPDATE motouke_margins SET ${col}_status = NULL, ${col}_key = NULL WHERE application_id = ? AND ${col}_status = 'reading' AND ${col}_key = ?`)
        .bind(n.appId, n.key).run()
      if (!ocrConfigured(env)) break
      continue
    }
    calls++
    const r = await ocrR2(env, n.key, n.name)
    await db.prepare(`UPDATE motouke_margins SET ${col}_amount = ?, ${col}_status = ?, ${col}_error = ?, updated_at = datetime('now') WHERE application_id = ? AND ${col}_status = 'reading' AND ${col}_key = ?`)
      .bind(r.amount, r.amount != null ? 'ok' : 'failed', r.amount != null ? null : (r.error === 'PDF・画像以外は読み取れません' ? 'PDF・画像以外（Excelなど）は読めません。PDFにしたものを付けてください' : (r.error || '金額を読み取れませんでした')), n.appId, n.key).run()
    done++
  }
  return done
}

// 画面から直した金額を保存する
//   value が空 → 業者請求額は「AIの読み取り」に戻す／見積額・組合請求額は消して読み直す
export async function saveMotoukeManual(db: D1Database, appId: number, uid: number, vals: {
  vendor?: number | null; estimate?: number | null; kumiai?: number | null; note?: string | null
}, changed: { vendor: boolean; estimate: boolean; kumiai: boolean; note: boolean }): Promise<void> {
  await db.prepare('INSERT OR IGNORE INTO motouke_margins (application_id) VALUES (?)').bind(appId).run()
  if (changed.vendor) {
    await db.prepare(`UPDATE motouke_margins SET vendor_amount = ?, vendor_amount_status = ? WHERE application_id = ?`)
      .bind(vals.vendor ?? null, vals.vendor != null ? 'manual' : null, appId).run()
  }
  for (const k of ['estimate', 'kumiai'] as Kind[]) {
    if (!changed[k]) continue
    const v = vals[k]
    if (v != null) {
      await db.prepare(`UPDATE motouke_margins SET ${k}_amount = ?, ${k}_status = 'manual', ${k}_error = NULL WHERE application_id = ?`).bind(v, appId).run()
    } else {
      await db.prepare(`UPDATE motouke_margins SET ${k}_amount = NULL, ${k}_status = NULL, ${k}_key = NULL, ${k}_error = NULL WHERE application_id = ?`).bind(appId).run()
    }
  }
  if (changed.note) await db.prepare('UPDATE motouke_margins SET note = ? WHERE application_id = ?').bind(vals.note || null, appId).run()
  await db.prepare(`UPDATE motouke_margins SET updated_by = ?, updated_at = datetime('now') WHERE application_id = ?`).bind(uid, appId).run()
}

// 1つの金額を読み直す（手で入れた金額も消して、AIでもう一度読む）
export async function resetMotoukeField(db: D1Database, appId: number, kind: Kind): Promise<void> {
  await db.prepare(`UPDATE motouke_margins SET ${kind}_amount = NULL, ${kind}_status = NULL, ${kind}_key = NULL, ${kind}_error = NULL, updated_at = datetime('now') WHERE application_id = ?`).bind(appId).run()
}

export { FILE_TYPE as MOTOUKE_FILE_TYPE }
