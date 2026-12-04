-- 試作：元請の利益一覧 — 見積書・管理組合宛請求書が Excel などで読めないとき、PDFにしたものを「読み取り用」に付ける
--   *_alt_key/_name: 読み取り用PDF（R2: proto/motouke/...）。申請の添付はそのまま
--   *_alt_src: 付けたときの申請の添付ファイル。添付が差し替えられたら読み取り用PDFは使わない
ALTER TABLE motouke_margins ADD COLUMN estimate_alt_key TEXT;
ALTER TABLE motouke_margins ADD COLUMN estimate_alt_name TEXT;
ALTER TABLE motouke_margins ADD COLUMN estimate_alt_src TEXT;
ALTER TABLE motouke_margins ADD COLUMN kumiai_alt_key TEXT;
ALTER TABLE motouke_margins ADD COLUMN kumiai_alt_name TEXT;
ALTER TABLE motouke_margins ADD COLUMN kumiai_alt_src TEXT;
