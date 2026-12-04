// ============================================================
// まとめて通知（11:00・14:00・17:00 日本時間）
//   通知のタイミングが「まとめて」の人に、いま確認待ちの申請を1通にまとめて送る
//   ・確認待ちが0件なら送らない
//   ・日曜・祝日・年末年始は送らない（8:00 のリマインドと同じルール）
//   ・前回からの新着（notify_digest_queue の未送信分）の件数も添える
// ============================================================
import { notifyUser } from './notify-user'
import { jstDate, noSendReason } from './business-day'

export type DigestRunResult = {
  ran_at: string
  today: string
  skipped_reason?: string
  dry_run?: boolean
  users: { name: string; pending: number; new_count: number; status: 'sent' | 'failed' | 'none' | 'would_send' }[]
}

const STEP_LABEL: Record<number, string> = { 1: '上長', 2: '業務管理課', 3: '最終承認者' }
const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])

// 日本時間の「HH:MM」
function jstHm(d: Date = new Date()): string {
  const j = new Date(d.getTime() + 9 * 3600 * 1000)
  return `${String(j.getUTCHours()).padStart(2, '0')}:${String(j.getUTCMinutes()).padStart(2, '0')}`
}

export async function runDigest(db: D1Database, origin: string, opts: { dryRun?: boolean; force?: boolean } = {}): Promise<DigestRunResult> {
  const today = jstDate() || ''
  const result: DigestRunResult = { ran_at: new Date().toISOString(), today, users: [] }
  if (opts.dryRun) result.dry_run = true
  const reason = noSendReason(today)
  if (reason && !opts.force) { result.skipped_reason = reason; return result }

  const users = (await db.prepare("SELECT id, name FROM users WHERE notify_mode = 'digest' AND is_active = 1 ORDER BY id").all()).results as any[]
  const dashUrl = `${origin}/`
  const hm = jstHm()

  for (const u of users) {
    // いま確認待ち（自分の番）の申請。テスト申請は除く
    const pending = (await db.prepare(`
      SELECT cs.step_number, cs.status AS step_status, a.id AS app_id, a.application_number, a.title,
             m.name AS mansion_name, ap.name AS applicant_name
      FROM circulation_steps cs
      JOIN applications a ON a.id = cs.application_id
      LEFT JOIN mansions m ON m.id = a.mansion_id
      LEFT JOIN users ap ON ap.id = a.applicant_id
      WHERE cs.reviewer_id = ? AND cs.status = 'pending' AND a.status = 'circulating'
        AND a.current_step = cs.step_number AND COALESCE(a.is_test, 0) = 0
      ORDER BY a.id
    `).bind(u.id).all()).results as any[]
    const queued = (await db.prepare('SELECT id, application_id FROM notify_digest_queue WHERE user_id = ? AND sent_at IS NULL').bind(u.id).all()).results as any[]
    const newIds = new Set(queued.map(q => Number(q.application_id)))
    const newCount = pending.filter(p => newIds.has(Number(p.app_id))).length

    if (!pending.length) {
      // 確認待ちが無ければ送らない（たまっていた分は片付け済みとして閉じる）
      if (!opts.dryRun && queued.length) await db.prepare("UPDATE notify_digest_queue SET sent_at = datetime('now') WHERE user_id = ? AND sent_at IS NULL").bind(u.id).run()
      result.users.push({ name: u.name, pending: 0, new_count: 0, status: 'none' })
      continue
    }
    if (opts.dryRun) { result.users.push({ name: u.name, pending: pending.length, new_count: newCount, status: 'would_send' }); continue }

    const subject = `【確認待ち ${pending.length}件】請求書回覧のまとめ（${hm}）` + (newCount ? ` 新着${newCount}件` : '')
    const rowsHtml = pending.map(p => `
        <tr style="border-bottom:1px solid #e5e7eb;">
          <td style="padding:6px 8px 6px 0;font-size:13px;white-space:nowrap;">${newIds.has(Number(p.app_id)) ? '<span style="color:#dc2626;font-weight:bold;">新</span> ' : ''}<a href="${esc(origin)}/applications/${p.app_id}" style="color:#396999;">${esc(p.application_number)}</a></td>
          <td style="padding:6px 8px;font-size:13px;">${esc(p.mansion_name || p.title)}</td>
          <td style="padding:6px 0;font-size:13px;white-space:nowrap;color:#6b7280;">${esc(p.applicant_name)}／${STEP_LABEL[p.step_number] || '確認'}</td>
        </tr>`).join('')
    const html = `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;margin:0;padding:0;background:#f5f5f5;">
  <div style="max-width:600px;margin:32px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
    <div style="background:#396999;padding:20px 24px;">
      <h2 style="color:#fff;margin:0;font-size:18px;">📋 確認待ちのまとめ（${hm}）</h2>
      <p style="color:#dbeafe;margin:4px 0 0;font-size:13px;">東京ディフェンス株式会社 建物管理部 請求回覧</p>
    </div>
    <div style="padding:24px;">
      <p><strong>${esc(u.name)} さん</strong><br>いま確認待ちの請求書回覧は <strong>${pending.length}件</strong> です${newCount ? `（前回のお知らせから新しく <strong>${newCount}件</strong>）` : ''}。</p>
      <table style="border-collapse:collapse;margin:12px 0;width:100%;">${rowsHtml}</table>
      <a href="${esc(dashUrl)}" style="display:inline-block;padding:12px 28px;background:#396999;color:#fff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">確認待ちの一覧を開く →</a>
    </div>
    <div style="background:#f9fafb;padding:16px 24px;border-top:1px solid #e5e7eb;">
      <p style="margin:0;font-size:11px;color:#9ca3af;">このお知らせは 11時・14時・17時 にまとめて送っています（日曜・祝日・年末年始はお休み）。</p>
    </div>
  </div>
</body></html>`
    const listLines = pending.slice(0, 8).map(p => `${newIds.has(Number(p.app_id)) ? '【新】' : '・'}${p.application_number} ${p.mansion_name || p.title || ''}`)
    if (pending.length > 8) listLines.push(`ほか ${pending.length - 8}件`)
    const lwText = `📋 確認待ちのまとめ（${hm}）\n確認待ち ${pending.length}件${newCount ? `（新着 ${newCount}件）` : ''}\n` + listLines.join('\n')

    const r = await notifyUser(db, u.id, { type: 'review_digest', subject, html, lwText, lwButton: { label: '確認待ちの一覧を開く', url: dashUrl } })
    if (r.ok) await db.prepare("UPDATE notify_digest_queue SET sent_at = datetime('now') WHERE user_id = ? AND sent_at IS NULL").bind(u.id).run()
    result.users.push({ name: u.name, pending: pending.length, new_count: newCount, status: r.ok ? 'sent' : 'failed' })
  }
  return result
}

export function describeDigest(r: DigestRunResult): string {
  if (r.skipped_reason) return `まとめて通知：今日は${r.skipped_reason}のため送りません`
  if (!r.users.length) return 'まとめて通知：対象の人がいません'
  return 'まとめて通知：' + r.users.map(u => `${u.name}（${u.status === 'none' ? '確認待ちなし' : `${u.pending}件・新着${u.new_count}件・${u.status === 'sent' ? '送信' : u.status === 'failed' ? '失敗' : '送る予定'}`}）`).join('、')
}
