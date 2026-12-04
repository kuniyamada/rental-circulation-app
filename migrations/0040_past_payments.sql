-- 試作：過去の支払い（勘定奉行の取引明細）を取り込み、年間推移表の「過去の実績」にする
-- 取り込みのまとまり
CREATE TABLE IF NOT EXISTS past_import_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL DEFAULT 'kanjo',
  file_name TEXT,
  sheet_names TEXT,
  month_offset INTEGER NOT NULL DEFAULT -1,     -- 実施月＝伝票日付の月＋これ（-1＝前の月）
  row_count INTEGER NOT NULL DEFAULT 0,         -- 送られてきた行（金額のある行）
  added_count INTEGER NOT NULL DEFAULT 0,       -- 新しく入った行（同じ行は1回だけ）
  total_amount INTEGER NOT NULL DEFAULT 0,      -- 新しく入った行の合計
  created_by INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 1行＝勘定奉行の1明細
CREATE TABLE IF NOT EXISTS past_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL,
  row_key TEXT NOT NULL UNIQUE,                 -- 日付|伝票No|摘要|金額|同じ内容の何個目（重複取り込み防止）
  voucher_date TEXT NOT NULL,                   -- YYYY-MM-DD
  voucher_no TEXT,
  account_code TEXT,
  sub_code TEXT,
  dept TEXT,
  summary TEXT NOT NULL,                        -- 摘要そのまま
  prop_alias TEXT,                              -- 物件の略称（例：HT多摩川2）
  work TEXT,                                    -- 作業（例：定期清掃）
  vendor TEXT,                                  -- 業者
  amount INTEGER NOT NULL,                      -- 税込（勘定奉行の金額そのまま）
  work_month TEXT NOT NULL,                     -- 実施月 YYYY-MM
  mansion_id INTEGER,
  contract_id INTEGER,                          -- 業者契約台帳の行
  match_mode TEXT,                              -- auto / manual / none
  match_score INTEGER,
  excluded INTEGER NOT NULL DEFAULT 0,          -- 対象外（作業費ではない など）
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_past_payments_contract ON past_payments(contract_id, work_month);
CREATE INDEX IF NOT EXISTS idx_past_payments_mansion ON past_payments(mansion_id);
CREATE INDEX IF NOT EXISTS idx_past_payments_alias ON past_payments(prop_alias);
CREATE INDEX IF NOT EXISTS idx_past_payments_batch ON past_payments(batch_id);

-- 物件の略称 → マンション
CREATE TABLE IF NOT EXISTS past_aliases (
  alias TEXT PRIMARY KEY,
  mansion_id INTEGER,
  status TEXT NOT NULL DEFAULT 'auto',          -- auto（自動・名前が一致）/ guess（自動・推定）/ confirmed（確認済み）/ none（該当なし）/ unknown（不明）
  updated_by INTEGER,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
