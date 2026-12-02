/**
 * 個人用の自動保存
 *   決めた人が承認したら、その申請の「請求書」のPDFを、その人が指定したフォルダの直下に保存する
 *   （今の自動保存＝業務管理課の承認時に共有ドライブへ全添付を保存、とは別の仕組み）
 *
 * 【対象】請求書①〜⑥ のうち PDF だけ（添付資料・見積書・画像などは保存しない）／テスト申請は保存しない
 * 【保存先】personal_drive_rules.folder_id のフォルダ直下（フォルダは分けない）
 * 【ファイル名】{物件№}-{マンション名}-{請求書①}-{承認日}-{申請番号}.pdf
 * 【記録】drive_uploads（dedupe_key = personal:r{ルールID}:{申請ID}:{種別}・root_folder_id = 保存先）
 *         失敗したものは「Drive自動保存」の画面から再実行できる
 */
import { DriveClient } from './drive-client'
import { sanitizeFileName, type SyncEnv } from './drive-sync'

const LABEL: Record<string, string> = {
  invoice1: '請求書①', invoice2: '請求書②', invoice3: '請求書③',
  invoice4: '請求書④', invoice5: '請求書⑤', invoice6: '請求書⑥',
}

export function driveConfigured(env: any): boolean {
  return !!(env && env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET && env.GOOGLE_OAUTH_REFRESH_TOKEN && env.DRIVE_ROOT_FOLDER_ID)
}

// Google ドライブのフォルダURL（またはID）からフォルダIDを取り出す
export function parseDriveFolderId(input: any): string | null {
  const s = String(input ?? '').trim()
  if (!s) return null
  const m = s.match(/folders\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/)
  if (m) return m[1]
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s
  return null
}

export function personalDriveClient(env: any, folderId: string): DriveClient {
  return new DriveClient({ ...env, DRIVE_ROOT_FOLDER_ID: folderId })
}

// D1 の日時（UTC）を日本時間の YYYY-MM-DD に
function jstDate(utc?: string | null): string {
  const d = utc ? new Date(String(utc).replace(' ', 'T') + (String(utc).includes('Z') ? '' : 'Z')) : new Date()
  const t = isNaN(d.getTime()) ? new Date() : d
  const j = new Date(t.getTime() + 9 * 60 * 60 * 1000)
  return `${j.getUTCFullYear()}-${String(j.getUTCMonth() + 1).padStart(2, '0')}-${String(j.getUTCDate()).padStart(2, '0')}`
}

function isPdf(name: any): boolean {
  return String(name ?? '').toLowerCase().endsWith('.pdf')
}

export function personalDedupePrefix(ruleId: number): string {
  return `personal:r${ruleId}:`
}

/** 1件の申請の請求書PDFを、1つのルールの保存先へ保存する */
export async function syncPersonalForApp(env: SyncEnv, rule: any, appId: number): Promise<{ success: number; failed: number; skipped: number }> {
  const db = env.DB
  const out = { success: 0, failed: 0, skipped: 0 }
  const app = await db.prepare(`
    SELECT a.id, a.application_number, a.is_test, m.name AS mansion_name, m.mansion_number,
      (SELECT MAX(acted_at) FROM circulation_steps WHERE application_id = a.id AND reviewer_id = ? AND status = 'approved') AS approved_at
    FROM applications a LEFT JOIN mansions m ON m.id = a.mansion_id WHERE a.id = ?`).bind(rule.user_id, appId).first() as any
  if (!app || app.is_test) return out
  const atts = ((await db.prepare(`SELECT id, file_type, file_name, file_key FROM attachments WHERE application_id = ? AND file_type LIKE 'invoice%' ORDER BY file_type`).bind(appId).all()).results || []) as any[]
  const pdfs = atts.filter(a => LABEL[a.file_type] && isPdf(a.file_name))
  if (!pdfs.length) return out

  const no3 = app.mansion_number != null ? String(app.mansion_number).padStart(3, '0') : 'X'
  const mname = sanitizeFileName(String(app.mansion_name || '').replace(/[\s\u3000]*管理組合(法人)?$/, '') || 'マンション')
  const date = jstDate(app.approved_at)
  const folderLabel = `個人用：${rule.user_name || ''}`
  const drive = personalDriveClient(env, rule.folder_id)

  for (const att of pdfs) {
    const dedupeKey = `${personalDedupePrefix(rule.id)}${appId}:${att.file_type}`
    const existing = await db.prepare('SELECT id, status FROM drive_uploads WHERE dedupe_key = ?').bind(dedupeKey).first() as any
    if (existing && existing.status === 'success') { out.skipped++; continue }
    const name = sanitizeFileName(`${no3}-${mname}-${LABEL[att.file_type]}-${date}-${app.application_number}.pdf`)
    if (existing) {
      await db.prepare(`UPDATE drive_uploads SET attachment_id=?, file_type=?, r2_key=?, file_name=?, folder_path=?, root_folder_id=?,
        status='pending', error_message=NULL, attempts=attempts+1, updated_at=datetime('now') WHERE id=?`)
        .bind(att.id, att.file_type, att.file_key, name, folderLabel, rule.folder_id, existing.id).run()
    } else {
      await db.prepare(`INSERT INTO drive_uploads (dedupe_key, application_id, attachment_id, file_type, r2_key, file_name, folder_path, root_folder_id, status, attempts)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1)`)
        .bind(dedupeKey, appId, att.id, att.file_type, att.file_key, name, folderLabel, rule.folder_id).run()
    }
    try {
      if (!att.file_key) throw new Error('R2キーが空です')
      const obj = await env.R2.get(att.file_key)
      if (!obj) throw new Error(`R2にファイルが存在しません: ${att.file_key}`)
      const r = await drive.saveFile({ path: [], name, mimeType: 'application/pdf', body: await obj.arrayBuffer() })
      await db.prepare(`UPDATE drive_uploads SET status='success', drive_file_id=?, drive_file_url=?, error_message=NULL, updated_at=datetime('now') WHERE dedupe_key=?`)
        .bind(r.id, r.url, dedupeKey).run()
      out.success++
    } catch (e: any) {
      const notFound = e?.status === 404 || e?.code === 'notFound'
      const msg = (notFound ? '保存先フォルダが見つからないか、共有されていません。' : '') + String(e?.message || e)
      console.error(`[personal-drive] rule=${rule.id} app=${appId} ${att.file_type}:`, msg)
      await db.prepare(`UPDATE drive_uploads SET status='failed', error_message=?, updated_at=datetime('now') WHERE dedupe_key=?`)
        .bind(msg.slice(0, 500), dedupeKey).run()
      out.failed++
    }
  }
  return out
}

/** 承認したときに呼ぶ：その人の「個人用の自動保存」があれば保存する */
export async function runPersonalOnApprove(env: SyncEnv, approverUid: number, appId: number): Promise<void> {
  if (!driveConfigured(env)) return
  const rules = ((await env.DB.prepare(`
    SELECT r.*, u.name AS user_name FROM personal_drive_rules r JOIN users u ON u.id = r.user_id
    WHERE r.user_id = ? AND r.enabled = 1`).bind(approverUid).all()).results || []) as any[]
  for (const rule of rules) {
    try {
      const r = await syncPersonalForApp(env, rule, appId)
      console.log(`[personal-drive] rule=${rule.id} app=${appId} success=${r.success} failed=${r.failed} skipped=${r.skipped}`)
    } catch (e: any) {
      console.error(`[personal-drive] rule=${rule.id} app=${appId} 全体エラー:`, e?.message || e)
    }
  }
}

/** これまでに承認した分をまとめて保存（n件ずつ。まだ記録の無い申請だけ） */
export async function backfillPersonal(env: SyncEnv, rule: any, n = 3): Promise<{ done: number; left: number; success: number; failed: number }> {
  const db = env.DB
  const cond = `cs.reviewer_id = ?1 AND cs.status = 'approved' AND COALESCE(a.is_test, 0) = 0
    AND EXISTS (SELECT 1 FROM attachments t WHERE t.application_id = a.id AND t.file_type LIKE 'invoice%' AND LOWER(t.file_name) LIKE '%.pdf')
    AND NOT EXISTS (SELECT 1 FROM drive_uploads d WHERE d.dedupe_key LIKE ?2 || a.id || ':%')`
  const prefix = personalDedupePrefix(rule.id)
  const rows = ((await db.prepare(`SELECT DISTINCT a.id FROM circulation_steps cs JOIN applications a ON a.id = cs.application_id WHERE ${cond} ORDER BY a.id LIMIT ?3`)
    .bind(rule.user_id, prefix, n).all()).results || []) as any[]
  let success = 0, failed = 0
  for (const r of rows) {
    const res = await syncPersonalForApp(env, rule, r.id)
    success += res.success; failed += res.failed
  }
  const left = await db.prepare(`SELECT COUNT(DISTINCT a.id) AS n FROM circulation_steps cs JOIN applications a ON a.id = cs.application_id WHERE ${cond}`)
    .bind(rule.user_id, prefix).first() as any
  return { done: rows.length, left: Number(left?.n || 0), success, failed }
}
