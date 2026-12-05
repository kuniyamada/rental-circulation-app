-- 試作：過去の実績に FRONT INFO（組合の会計 → 業者への支払い）を足す
--   source: kanjo（勘定奉行・当社が業者に払った分） / front（FRONT INFO・組合の会計から業者に払った分）
--   side:   cost（業者への支払いとして見る） / billing（組合への請求として見る）
ALTER TABLE past_payments ADD COLUMN source TEXT NOT NULL DEFAULT 'kanjo';
ALTER TABLE past_payments ADD COLUMN side TEXT NOT NULL DEFAULT 'cost';
ALTER TABLE past_payments ADD COLUMN mansion_no TEXT;
ALTER TABLE past_payments ADD COLUMN note TEXT;
ALTER TABLE past_payments ADD COLUMN kamoku TEXT;                -- FRONT INFO の科目（特別清掃費・消防設備保守点検料 など）
ALTER TABLE past_import_batches ADD COLUMN kind TEXT NOT NULL DEFAULT 'kanjo';
CREATE INDEX IF NOT EXISTS idx_past_payments_source ON past_payments(source);

-- 桜総合は 2026年7月廃業（山崎さん：②A）。代替業者の開始日を 2026-05-01 → 2026-07-01 に
INSERT INTO vendor_contract_logs (contract_id, user_id, user_name, action, changes)
  SELECT id, 6, '山崎 修', 'update', '開始日: 2026-05-01 → 2026-07-01（桜総合は2026年7月廃業のため一括で直す）'
  FROM vendor_contracts WHERE source = 'sakura' AND start_date = '2026-05-01';
UPDATE vendor_contracts SET start_date = '2026-07-01', updated_at = datetime('now')
  WHERE source = 'sakura' AND start_date = '2026-05-01';
