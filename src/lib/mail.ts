// メール送信ユーティリティ
// nodemailer を使った SMTP 直接送信（nodejs_compat フラグ有効時に動作）

import nodemailer from 'nodemailer'

export interface SmtpConfig {
  host: string
  port: number
  username?: string
  password?: string
  from_email: string
  from_name: string
  use_tls: number
}

export interface MailOptions {
  to: string
  subject: string
  html: string
}

// nodemailer 経由で SMTP 送信
export async function sendMail(config: SmtpConfig, options: MailOptions): Promise<boolean> {
  const r = await sendMailDetailed(config, options)
  return r.ok
}

// 送信結果とエラー内容を返す版（送信テスト・原因調査用）
export async function sendMailDetailed(config: SmtpConfig, options: MailOptions): Promise<{ ok: boolean; error?: string }> {
  try {
    const transporter = nodemailer.createTransport({
      host: config.host || 'smtp.gmail.com',
      port: config.port || 587,
      secure: config.port === 465,   // 465 の場合は SSL、それ以外は STARTTLS
      auth: (config.username && config.password)
        ? { user: config.username, pass: config.password }
        : undefined,
      // Cloudflare Workers の nodejs_compat では tls オプション不要
    })

    const info = await transporter.sendMail({
      from: `"${config.from_name}" <${config.from_email}>`,
      to: options.to,
      subject: options.subject,
      html: options.html,
    })

    console.log(`[MAIL] ✅ 送信成功: To=${options.to}, Subject=${options.subject}, messageId=${info.messageId}`)
    return { ok: true }
  } catch (err: any) {
    const msg = String(err?.message || err)
    console.error(`[MAIL] ❌ 送信エラー: To=${options.to}, Subject=${options.subject}, Error=${msg}`)
    return { ok: false, error: msg }
  }
}

// ============================================================
// 請求書受付通知メール本文（フロント担当者宛）
// ============================================================
export function buildInboxNotificationBody(data: {
  frontName: string
  mansionName: string
  registeredBy: string
  note: string
  appUrl: string
  isReminder: boolean
  remindCount: number
}): string {
  const headerBg = data.isReminder ? '#d97706' : '#396999'
  const headerLabel = data.isReminder
    ? `⚠️ リマインド（${data.remindCount}回目）`
    : '📥 請求書受付のお知らせ'
  const intro = data.isReminder
    ? `<p style="color:#92400e;background:#fffbeb;border-left:4px solid #d97706;padding:8px 12px;border-radius:4px;">
        <strong>まだ回覧申請が完了していません。</strong><br>
        至急、建物管理部 請求回覧から申請をお願いします。
      </p>`
    : `<p>${data.frontName} さん</p>
       <p>業務管理課より、担当マンションの請求書が届きました。<br>
       下記の内容をご確認いただき、<strong>回覧申請</strong>をお願いします。</p>`

  return `
<!DOCTYPE html>
<html lang="ja">
<head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;margin:0;padding:0;background:#f5f5f5;">
  <div style="max-width:560px;margin:32px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
    <div style="background:${headerBg};padding:20px 24px;">
      <h2 style="color:#fff;margin:0;font-size:18px;">${headerLabel}</h2>
      <p style="color:#bfdbfe;margin:4px 0 0;font-size:13px;">東京ディフェンス株式会社 建物管理部 請求回覧</p>
    </div>
    <div style="padding:24px;">
      ${intro}
      <table style="border-collapse:collapse;margin:16px 0;width:100%;">
        <tr style="border-bottom:1px solid #e5e7eb;">
          <td style="padding:8px 12px 8px 0;color:#6b7280;font-size:13px;white-space:nowrap;">マンション名</td>
          <td style="padding:8px 0;font-size:13px;"><strong>${data.mansionName}</strong></td>
        </tr>
        <tr style="border-bottom:1px solid #e5e7eb;">
          <td style="padding:8px 12px 8px 0;color:#6b7280;font-size:13px;white-space:nowrap;">登録担当者</td>
          <td style="padding:8px 0;font-size:13px;">${data.registeredBy}</td>
        </tr>
        ${data.note ? `
        <tr>
          <td style="padding:8px 12px 8px 0;color:#6b7280;font-size:13px;white-space:nowrap;">備考</td>
          <td style="padding:8px 0;font-size:13px;">${data.note}</td>
        </tr>` : ''}
      </table>
      <a href="${data.appUrl}"
        style="display:inline-block;padding:12px 28px;background:${headerBg};color:#fff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;margin-top:8px;">
        回覧申請を開始する →
      </a>
    </div>
    <div style="background:#f9fafb;padding:16px 24px;border-top:1px solid #e5e7eb;">
      <p style="margin:0;font-size:11px;color:#9ca3af;">
        このメールは建物管理部 請求回覧から自動送信されています。返信しないでください。
      </p>
    </div>
  </div>
</body>
</html>`
}

export function buildMailSubject(type: string, appNumber: string, extra?: string): string {
  const subjects: Record<string, string> = {
    review_request: `【回覧依頼】${appNumber} - 請求書の確認をお願いします`,
    rejected:       `【差し戻し】${appNumber} - 請求書が差し戻されました`,
    on_hold:        `【保留・質問】${appNumber} - 請求書について質問があります`,
    answered:       `【保留回答】${appNumber} - 保留質問への回答があります`,
    completed:      `【承認完了】${appNumber} - 請求書の回覧が完了しました`,
    resubmitted:    `【再提出】${appNumber} - 請求書が再提出されました`,
    returned:       `【差し戻し】${appNumber} - ${extra || '請求書が差し戻されました。修正の上、再申請してください'}`,
    reapplied:      `【差し戻し再申請】${appNumber} - 差し戻し後の再申請が届きました`,
    recalled:       `【取消】${appNumber} - 申請者が申請を取り消しました（確認は不要になりました）`,
    motouke_next:   `【承認・回覧開始のお願い】${appNumber} - 管理組合宛の請求書ができました`,
    att_replaced:   `【添付差し替え】${appNumber} - 添付ファイルが差し替えられました`,
  }
  return subjects[type] || `【通知】${appNumber}`
}

export function buildMailBody(type: string, data: {
  appNumber: string
  title: string
  applicantName: string
  comment?: string
  returnedReason?: string
  reapplyReason?: string
  returnedFromStep?: number
  returnedByName?: string
  appUrl: string
}): string {
  const messages: Record<string, string> = {
    review_request: `<p>下記の請求書回覧の承認をお願いします。</p>`,
    rejected:       `<p>下記の請求書が差し戻されました。</p>${data.comment ? `<p style="background:#fff3f3;border-left:4px solid #e53e3e;padding:8px 12px;margin:8px 0;"><strong>差し戻し理由：</strong>${data.comment}</p>` : ''}`,
    on_hold:        `<p>下記の請求書について質問があります。</p>${data.comment ? `<p style="background:#fffbeb;border-left:4px solid #d97706;padding:8px 12px;margin:8px 0;"><strong>質問内容：</strong>${data.comment}</p>` : ''}`,
    answered:       `<p>保留質問への回答がありました。</p>${data.comment ? `<p style="background:#f0fff4;border-left:4px solid #38a169;padding:8px 12px;margin:8px 0;"><strong>回答：</strong>${data.comment}</p>` : ''}`,
    completed:      `<p>下記の請求書の回覧が<strong style="color:#38a169;">完了</strong>しました。</p>`,
    resubmitted:    `<p>差し戻された請求書が再提出されました。</p>`,
    returned: `
      <p>下記の申請が<strong style="color:#dc2626;">差し戻し</strong>されました。</p>
      <p>差し戻し理由をご確認いただき、修正の上、再申請をお願いします。</p>
      ${data.returnedByName ? `<p style="background:#fff3f3;border-left:4px solid #dc2626;padding:8px 12px;margin:8px 0;font-size:13px;">
        <strong>差し戻した担当者：</strong>ステップ${data.returnedFromStep}（${data.returnedByName}）
      </p>` : ''}
      ${data.returnedReason ? `<p style="background:#fff3f3;border-left:4px solid #dc2626;padding:8px 12px;margin:8px 0;font-size:13px;">
        <strong>差し戻し理由：</strong><br>${data.returnedReason}
      </p>` : ''}`,
    recalled: `
      <p>下記の申請は、申請者が<strong style="color:#374151;">取り消しました</strong>。</p>
      <p>この申請の確認は不要になりました。申請者が直して出し直した場合は、あらためてお知らせが届きます。</p>
      ${data.comment ? `<p style="background:#f3f4f6;border-left:4px solid #6b7280;padding:8px 12px;margin:8px 0;font-size:13px;">
        <strong>取り消した理由：</strong><br>${String(data.comment).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])}
      </p>` : ''}`,
    reapplied: `
      <p>差し戻し後の<strong style="color:#7c3aed;">再申請</strong>が届きました。内容をご確認の上、承認をお願いします。</p>
      ${data.returnedReason ? `<p style="background:#fff3f3;border-left:4px solid #dc2626;padding:8px 12px;margin:8px 0;font-size:13px;">
        <strong>差し戻し理由（参考）：</strong><br>${data.returnedReason}
      </p>` : ''}
      ${data.reapplyReason ? `<p style="background:#f5f3ff;border-left:4px solid #7c3aed;padding:8px 12px;margin:8px 0;font-size:13px;">
        <strong>再申請理由・修正内容：</strong><br>${data.reapplyReason}
      </p>` : ''}`,
    att_replaced: `
      <p>下記の申請の<strong style="color:#2563eb;">添付ファイルが差し替えられました</strong>。差し替え後のファイルでご確認ください。</p>
      ${data.comment ? `<p style="background:#eff6ff;border-left:4px solid #2563eb;padding:8px 12px;margin:8px 0;font-size:13px;">${String(data.comment).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])}</p>` : ''}`,
    motouke_next: `
      <p><strong style="color:#d97706;">📬 管理組合宛の請求書ができました</strong></p>
      <p>業務管理課が<strong>管理組合宛の請求書</strong>を作成・添付しました。</p>
      <p style="background:#fffbeb;border-left:4px solid #d97706;padding:12px;margin:12px 0;font-size:13px;">
        下のボタンから内容をご確認いただき、問題なければ<br>
        <strong>「承認・回覧開始」</strong>ボタンを押してください。<br>
        押すと、そのまま<strong>上長 → 業務管理課 → マンション会計課</strong>の順に回覧されます。
      </p>
      <p style="font-size:12px;color:#6b7280;margin-top:8px;">
        ※ 金額・回覧先はすべて自動設定済みです。追加入力は不要です。
      </p>`,
  }

  return `
<!DOCTYPE html>
<html lang="ja">
<head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;margin:0;padding:0;background:#f5f5f5;">
  <div style="max-width:560px;margin:32px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
    <!-- ヘッダー -->
    <div style="background:#396999;padding:20px 24px;">
      <h2 style="color:#fff;margin:0;font-size:18px;">📄 建物管理部 請求回覧</h2>
      <p style="color:#bfdbfe;margin:4px 0 0;font-size:13px;">東京ディフェンス株式会社</p>
    </div>
    <!-- 本文 -->
    <div style="padding:24px;">
      ${messages[type] || ''}
      <table style="border-collapse:collapse;margin:16px 0;width:100%;">
        <tr style="border-bottom:1px solid #e5e7eb;">
          <td style="padding:8px 12px 8px 0;color:#6b7280;font-size:13px;white-space:nowrap;">申請番号</td>
          <td style="padding:8px 0;font-size:13px;"><strong>${data.appNumber}</strong></td>
        </tr>
        <tr style="border-bottom:1px solid #e5e7eb;">
          <td style="padding:8px 12px 8px 0;color:#6b7280;font-size:13px;white-space:nowrap;">件名</td>
          <td style="padding:8px 0;font-size:13px;">${data.title}</td>
        </tr>
        <tr>
          <td style="padding:8px 12px 8px 0;color:#6b7280;font-size:13px;white-space:nowrap;">申請者</td>
          <td style="padding:8px 0;font-size:13px;">${data.applicantName}</td>
        </tr>
      </table>
      <a href="${data.appUrl}"
        style="display:inline-block;padding:12px 28px;background:${type === 'motouke_next' ? '#d97706' : '#396999'};color:#fff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;margin-top:8px;">
        ${type === 'motouke_next' ? '内容を確認して承認・回覧開始 →' : '詳細を確認する →'}
      </a>
    </div>
    <!-- フッター -->
    <div style="background:#f9fafb;padding:16px 24px;border-top:1px solid #e5e7eb;">
      <p style="margin:0;font-size:11px;color:#9ca3af;">
        このメールは建物管理部 請求回覧から自動送信されています。返信しないでください。<br>
        送信元：${data.appUrl.split('/applications')[0]}
      </p>
    </div>
  </div>
</body>
</html>`
}

// 請求書受付（まとめて登録）: 担当フロントごとに1通にまとめたお知らせ
export function buildInboxBulkNotificationBody(data: {
  frontName: string
  registeredBy: string
  note: string
  items: { label: string; url: string }[]
  dashboardUrl: string
}): string {
  const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[ch])
  const rows = data.items.map((it) => `
        <tr style="border-bottom:1px solid #e5e7eb;">
          <td style="padding:8px 12px 8px 0;font-size:13px;"><strong>${esc(it.label)}</strong></td>
          <td style="padding:8px 0;font-size:13px;text-align:right;white-space:nowrap;">
            <a href="${esc(it.url)}" style="color:#396999;font-weight:600;">回覧申請する →</a>
          </td>
        </tr>`).join('')
  return `
<!DOCTYPE html>
<html lang="ja">
<head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;color:#333;margin:0;padding:0;background:#f5f5f5;">
  <div style="max-width:560px;margin:32px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
    <div style="background:#396999;padding:20px 24px;">
      <h2 style="color:#fff;margin:0;font-size:18px;">📥 請求書受付のお知らせ（${data.items.length}件）</h2>
      <p style="color:#bfdbfe;margin:4px 0 0;font-size:13px;">東京ディフェンス株式会社 建物管理部 請求回覧</p>
    </div>
    <div style="padding:24px;">
      <p>${esc(data.frontName)} さん</p>
      <p>業務管理課より、担当マンションの請求書が <strong>${data.items.length}件</strong> 届きました。<br>
      それぞれ内容をご確認いただき、<strong>回覧申請</strong>をお願いします。</p>
      <table style="border-collapse:collapse;margin:16px 0;width:100%;">${rows}
      </table>
      <p style="font-size:12px;color:#6b7280;">登録担当者：${esc(data.registeredBy)}${data.note ? `<br>備考：${esc(data.note)}` : ''}</p>
      <a href="${esc(data.dashboardUrl)}"
        style="display:inline-block;padding:12px 28px;background:#396999;color:#fff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;margin-top:8px;">
        届いた請求書を一覧で見る →
      </a>
    </div>
    <div style="background:#f9fafb;padding:16px 24px;border-top:1px solid #e5e7eb;">
      <p style="margin:0;font-size:11px;color:#9ca3af;">
        このメールは建物管理部 請求回覧から自動送信されています。返信しないでください。
      </p>
    </div>
  </div>
</body>
</html>`
}
