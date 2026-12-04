-- 試作：回覧と業者契約台帳をつなぐ（山崎さん 049 だけが使う）
--   1回覧に複数行あってよい（1枚の請求書に清掃とガラス清掃が入っている など）
--   status: linked=台帳の行とつないだ / out=台帳の作業ではない（修繕・保険など） / missing=台帳にない定期作業（台帳に追加が必要）
--   work_month: 実施月 'YYYY-MM'（年間推移表の実績の月）
--   amount: この行の実績金額（税込）。空なら回覧の請求金額をそのまま使う
CREATE TABLE IF NOT EXISTS contract_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id INTEGER NOT NULL,
  contract_id INTEGER,
  status TEXT NOT NULL DEFAULT 'linked',
  work_month TEXT,
  amount INTEGER,
  score INTEGER,
  note TEXT,
  linked_by INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_cl_app ON contract_links(application_id);
CREATE INDEX IF NOT EXISTS idx_cl_contract ON contract_links(contract_id, work_month);
