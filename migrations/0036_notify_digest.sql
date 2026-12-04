-- 通知のタイミング（immediate=すぐ届く / digest=まとめて届く(11・14・17時) / off=送らない）
-- 対象は「確認のお願い」（承認依頼・再申請・添付の差し替え）だけ。申請者へのお知らせは今までどおりすぐ送る
ALTER TABLE users ADD COLUMN notify_mode TEXT NOT NULL DEFAULT 'immediate';

-- まとめて送る分のたまり場
CREATE TABLE IF NOT EXISTS notify_digest_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  application_id INTEGER,
  type TEXT NOT NULL,
  app_number TEXT,
  title TEXT,
  applicant_name TEXT,
  comment TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  sent_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_digest_queue_user ON notify_digest_queue(user_id, sent_at);

-- 最初は 本橋さん と 上長の方々 を「まとめて」
UPDATE users SET notify_mode = 'digest' WHERE id = 5 OR role = 'front_supervisor';
