-- 受付リマインドの前に「すでに申請が出ているかもしれない受付」を見つけるための記録
--   dup_status: NULL=未確認 / 'suspect'=申請済みかも（業務管理課の確認待ち・フロントへのリマインドは止める）
--               'different'=業務管理課が「別の請求書」と確認（リマインド再開・以後この確認はしない）
--   dup_app_id: 見つかった申請の id
ALTER TABLE invoice_inbox ADD COLUMN dup_status TEXT;
ALTER TABLE invoice_inbox ADD COLUMN dup_app_id INTEGER;
