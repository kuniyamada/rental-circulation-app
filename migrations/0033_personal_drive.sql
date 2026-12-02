-- 個人用の自動保存：決めた人が承認したら、その申請の請求書PDFを、その人の指定フォルダにも保存する
CREATE TABLE IF NOT EXISTS personal_drive_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,                 -- この人が承認したら保存する
  folder_id TEXT NOT NULL,                  -- 保存先の Google ドライブのフォルダID
  folder_url TEXT,                          -- 入力されたURL（表示用）
  enabled INTEGER NOT NULL DEFAULT 1,       -- 1=保存する / 0=止めている
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_personal_drive_rules_user ON personal_drive_rules(user_id);
-- 保存履歴：個人用の保存は、決まったフォルダの直下に入れる（再実行のときもそこへ）
ALTER TABLE drive_uploads ADD COLUMN root_folder_id TEXT;
