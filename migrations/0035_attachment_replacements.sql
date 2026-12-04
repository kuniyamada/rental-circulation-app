-- 添付ファイルの差し替え履歴
--   差し替えても元のファイル（R2）は消さずに残し、ここから見られるようにする
CREATE TABLE IF NOT EXISTS attachment_replacements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id INTEGER NOT NULL,
  attachment_id INTEGER NOT NULL,
  file_type TEXT NOT NULL,
  old_file_name TEXT,
  old_file_key TEXT,
  new_file_name TEXT,
  new_file_key TEXT,
  reason TEXT,
  replaced_by INTEGER,
  replaced_by_name TEXT,
  app_status TEXT,                 -- 差し替えたときの申請の状態
  restarted INTEGER NOT NULL DEFAULT 0,   -- 1 = 承認済みの人がいたため回覧を最初からやり直した
  cleared_approvals TEXT,          -- 取り消した承認（「段階:名前」をカンマ区切り）
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_att_repl_app ON attachment_replacements(application_id);
