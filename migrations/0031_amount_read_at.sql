-- 請求金額の読み取りを始めた時刻（同時に二重で読まないため・止まったものをやり直すため）
ALTER TABLE invoice_inbox ADD COLUMN amount_read_at TEXT;
ALTER TABLE applications ADD COLUMN amount_read_at TEXT;
