-- 請求業者名（請求書の発行元）。請求金額と一緒に請求書PDFからAIで読み取り、手で直すこともできる
--   vendor_status: NULL=まだ読んでいない / reading=読み取り中 / ok=読み取り済 / failed=読み取れなかった / manual=手で入力
ALTER TABLE invoice_inbox ADD COLUMN vendor_name TEXT;
ALTER TABLE invoice_inbox ADD COLUMN vendor_status TEXT;
ALTER TABLE invoice_inbox ADD COLUMN vendor_read_at TEXT;
ALTER TABLE applications ADD COLUMN vendor_name TEXT;
ALTER TABLE applications ADD COLUMN vendor_status TEXT;
ALTER TABLE applications ADD COLUMN vendor_read_at TEXT;
