-- 桜総合の代替業者（source='sakura'）で「開始日」が空の行に、2026-05-01 を入れる
--   桜総合は 2026年5月〜6月末で廃業（山崎さん）。年間推移表で、開始日より前の年・月に今の業者の予定を出さないため
--   変更履歴（vendor_contract_logs）にも残す
INSERT INTO vendor_contract_logs (contract_id, user_id, user_name, action, changes)
  SELECT id, 6, '山崎 修', 'update', '開始日: （空） → 2026-05-01（桜総合の廃業に合わせて一括設定）'
  FROM vendor_contracts WHERE source = 'sakura' AND COALESCE(start_date, '') = '';
UPDATE vendor_contracts SET start_date = '2026-05-01', updated_at = datetime('now')
  WHERE source = 'sakura' AND COALESCE(start_date, '') = '';
