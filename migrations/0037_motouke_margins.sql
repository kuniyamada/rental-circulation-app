-- 試作：元請の利益一覧（山崎さん 049 だけが見られる）
--   元請の申請（td_type='motouke'）ごとに、当社の見積額・管理組合宛の請求額（AIが読み取り）と、手で直した業者請求額を持つ
--   業者請求額はふだん applications.invoice_amount（請求書①の読み取り）を使い、試作画面で直したときだけ vendor_amount に入れる
--   *_status: NULL=まだ / reading=読み取り中 / ok=読み取り済 / failed=読めなかった / manual=手で入力
--   *_key: 読み取ったファイル（差し替えられたら読み直す。手で入れた金額はそのまま）
CREATE TABLE IF NOT EXISTS motouke_margins (
  application_id INTEGER PRIMARY KEY,
  vendor_amount INTEGER,
  vendor_amount_status TEXT,
  estimate_amount INTEGER,
  estimate_status TEXT,
  estimate_key TEXT,
  estimate_read_at TEXT,
  estimate_error TEXT,
  kumiai_amount INTEGER,
  kumiai_status TEXT,
  kumiai_key TEXT,
  kumiai_read_at TEXT,
  kumiai_error TEXT,
  note TEXT,
  updated_by INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
