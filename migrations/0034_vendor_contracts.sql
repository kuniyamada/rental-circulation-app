-- 業者契約台帳（吉永BS・桜総合の代替業者分から開始）
--   1行 = 物件 × 作業 × 業者 の契約。金額はすべて「税抜・1回あたり」（税込は画面で自動計算）
--   contract_type: motouke(当社元請) / kumichoku(組合直接) / itakunai(管理委託費の中) / shitauke(外注・下請) / unknown(要確認)
--   check_status: todo(要確認) / ok(確認済)
CREATE TABLE IF NOT EXISTS vendor_contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT,                     -- yoshinaga / sakura / manual
  source_file TEXT,
  source_sheet TEXT,
  source_row INTEGER,
  mansion_id INTEGER,
  mansion_number INTEGER,
  mansion_name_raw TEXT,           -- Excel上の物件名
  work_name TEXT NOT NULL,         -- 作業名（定期清掃 / 消防設備点検 / 排水管清掃 …）
  work_detail TEXT,                -- 内訳（照明清掃・ガラス清掃 など）
  vendor_name TEXT,                -- 新業者
  contract_type TEXT NOT NULL DEFAULT 'unknown',
  cost_ex INTEGER,                 -- 新業者の金額（税抜・1回）
  billing_ex INTEGER,              -- 管理組合への請求額（税抜・1回）
  old_cost_ex INTEGER,             -- 旧業者の金額（参考）
  old_billing_ex INTEGER,          -- 旧・組合請求額（参考）
  monthly_fee_ex INTEGER,          -- 委託費月額（定額委託内の参考）
  times_per_year INTEGER,
  months TEXT,                     -- 実施月 "1,4,7,10"
  fiscal_month INTEGER,            -- 決算月
  start_date TEXT,                 -- この業者になった日
  end_date TEXT,
  front_name TEXT,                 -- Excel上の担当者名
  note TEXT,
  import_notes TEXT,               -- 取り込み時に見つかったおかしな点（改行区切り）
  check_status TEXT NOT NULL DEFAULT 'todo',
  checked_by INTEGER,
  checked_at DATETIME,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER,
  updated_by INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_vc_mansion ON vendor_contracts(mansion_id);
CREATE INDEX IF NOT EXISTS idx_vc_source ON vendor_contracts(source);
CREATE INDEX IF NOT EXISTS idx_vc_status ON vendor_contracts(check_status);

-- 変更履歴（誰がいつ何を直したか）
CREATE TABLE IF NOT EXISTS vendor_contract_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL,
  user_id INTEGER,
  user_name TEXT,
  action TEXT NOT NULL,            -- create / update / check / uncheck / delete
  changes TEXT,                    -- 「項目: 前 → 後」改行区切り
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_vcl_contract ON vendor_contract_logs(contract_id);
