-- 手数料の種別を記録する（amount=円 / rate=％ / none=なし / regulation=規定の通り）
--   「規定の通り」は金額・率を持たないため、「なし」と見分けるために種別を保存する
--   既存の申請は NULL（これまでどおり budget_amount / commission_rate から判定）
ALTER TABLE applications ADD COLUMN fee_type TEXT;
