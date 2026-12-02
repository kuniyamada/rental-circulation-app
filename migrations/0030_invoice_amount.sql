-- 請求金額（税込）。請求書PDFからAIで読み取り、手で直すこともできる
--   amount_status: NULL=まだ読んでいない / ok=読み取り済 / failed=読み取れなかった / manual=手で入力
ALTER TABLE invoice_inbox ADD COLUMN invoice_amount INTEGER;
ALTER TABLE invoice_inbox ADD COLUMN amount_status TEXT;
ALTER TABLE applications ADD COLUMN invoice_amount INTEGER;
ALTER TABLE applications ADD COLUMN amount_status TEXT;
