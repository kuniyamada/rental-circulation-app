# Rental Circulation App

賃貸物件管理・回覧承認システム（社内向け業務アプリ）

## プロジェクト概要

- **名称**: rental-circulation-app
- **目的**: 賃貸物件に関する申請・回覧・承認・通知フローのデジタル化
- **技術スタック**: Hono + TypeScript + Cloudflare Pages + D1 + R2 + LINE WORKS / SMTP通知

## URL

- **本番環境**: https://webapp-production-exu.pages.dev
- **管理画面（ユーザー管理例）**: https://webapp-production-exu.pages.dev/admin/users
- **バックアップ管理画面**: https://webapp-production-exu.pages.dev/admin/backup
- **自動バックアップWorker**: https://webapp-backup-worker.kunihiro72.workers.dev
- **GitHub**: https://github.com/kuniyamada/rental-circulation-app
- **Cloudflare Dashboard**: https://dash.cloudflare.com/c6906c5ad653b9d7add12b9906a5d713/pages/view/webapp-production

## データアーキテクチャ

- **データストア**: Cloudflare D1 (`webapp-production`, ID: `721e8a4d-a790-4a5d-aeb0-dfc8dd09fec8`)
- **添付ファイル**: Cloudflare R2 (`webapp-attachments`)
- **主要テーブル（15テーブル）**: `users`, `mansions`, `applications`, `attachments`, `circulation_steps`, `notification_logs`, `smtp_settings`, `sessions`, `operations_staff`, `honsha_staff`, `invoice_inbox`, `reminder_settings`, `roles`, `lineworks_config`, `d1_migrations`
- **認証**: セッションベース（`sessions` テーブル）
- **通知**: LINE WORKS Bot + SMTP メール

## デプロイ

```bash
npm run build
npx wrangler pages deploy dist --project-name webapp-production
```

ブランチ: `main`（production branch）

---

## 🗄️ バックアップ & 復元

### 自動バックアップ（運用中）

| 項目 | 設定 |
|---|---|
| **実行スケジュール** | 毎日 AM 2:00 (JST) |
| **実行担当** | `webapp-backup-worker` (Cloudflare Worker, Cron Trigger) |
| **保存先** | R2バケット `webapp-attachments/backups/` |
| **保持件数** | 最新 **30件**（古い自動バックアップは自動削除） |
| **ファイル名** | `backup_YYYY-MM-DD_HH-MM_cron_auto.sql` |
| **管理UI** | https://webapp-production-exu.pages.dev/admin/backup |

### バックアップ画面でできること

管理者ユーザーで `/admin/backup` にアクセスすると、以下が可能です：

- 📥 **今すぐバックアップ**: 手動でバックアップを作成（種別: 手動）
- 💾 **DL**: バックアップSQLファイルをローカルにダウンロード
- 🔄 **復元**: 選択したバックアップでDBを上書き復元（復元前に自動で `pre_restore` バックアップ作成）
- 🗑️ **削除**: 不要なバックアップを削除

### 補足: 旧バックアップ手順（CSV/JSON/AI Drive）

下記は補助的なバックアップ手段です。日常運用は上記の自動バックアップで完結します。

| バックアップ対象 | 頻度 | 保存先 |
|---|---|---|
| **D1データベース（SQL）** | 自動（毎日 AM 2:00 JST） | R2 (`webapp-attachments/backups/`) |
| **CSV/JSONエクスポート** | 随時 | `/admin/backup/csv` からDL |
| **プロジェクト全体（コード）** | 週1回 or 大規模変更前 | GitHub（自動push） + AI Drive |

---

### 1. D1データベースのバックアップ

#### 通常運用（推奨）

Web UIから操作してください：

1. https://webapp-production-exu.pages.dev/admin/backup にアクセス
2. 管理者ログイン
3. 「今すぐバックアップ」または自動生成された一覧から「DL」をクリック

#### CLIで取得する場合（バックアップが必要なとき）

```bash
cd /home/user/webapp

# 本番DBをSQL形式でエクスポート（--remote が必須）
npx wrangler d1 export webapp-production \
  --output="/tmp/d1_backup_$(date +%Y-%m-%d).sql" \
  --remote

# 確認
ls -lh /tmp/d1_backup_*.sql
grep -c "CREATE TABLE" /tmp/d1_backup_$(date +%Y-%m-%d).sql  # テーブル数
grep -c "^INSERT INTO" /tmp/d1_backup_$(date +%Y-%m-%d).sql  # レコード数
```

#### 復元手順

⚠️ **本番DBへの復元は破壊的操作です。必ず事前確認すること。**

```bash
# ① ローカルD1へリストア（テスト用）
npx wrangler d1 execute webapp-production --local \
  --file=/tmp/d1_backup_2026-05-27.sql

# ② 本番D1へリストア（緊急時のみ）
# 既存データが消えるため、必要に応じて事前に新DBへ流し込んで切替を検討
npx wrangler d1 execute webapp-production --remote \
  --file=/tmp/d1_backup_2026-05-27.sql
```

#### 個別テーブルだけ復元したい場合

```bash
# 該当テーブルのCREATE TABLEとINSERT行だけ抽出
grep -A 100000 "CREATE TABLE users" /tmp/d1_backup_2026-05-27.sql \
  | grep -B 100000 -m1 "CREATE TABLE " > /tmp/users_only.sql

# 個別適用
npx wrangler d1 execute webapp-production --remote --file=/tmp/users_only.sql
```

---

### 2. プロジェクト全体のバックアップ

#### 取得手順

```bash
cd /home/user

# node_modules等を除外してtar.gz化
tar --exclude='webapp/node_modules' \
    --exclude='webapp/.wrangler' \
    --exclude='webapp/dist' \
    -czf "/tmp/rental-circulation-app_$(date +%Y-%m-%d).tar.gz" \
    webapp/

ls -lh /tmp/rental-circulation-app_*.tar.gz
```

その後、AI Drive または外部ストレージへアップロードしてください。

#### 復元手順

```bash
# サンドボックスを再構築する場合
cd /home/user
tar -xzf rental-circulation-app_2026-05-27.tar.gz
cd webapp
npm install
npm run build

# もしくはGitHubから（最新コードが必要なとき）
git clone https://github.com/kuniyamada/rental-circulation-app.git webapp
cd webapp && npm install && npm run build
```

---

### 3. 最新バックアップ（2026-05-27時点）

| 種別 | ファイル名 | サイズ | 保存先 |
|---|---|---|---|
| プロジェクト | `rental-circulation-app_2026-05-27.tar.gz` | 1.2 MB | ProjectBackup（CDN） |
| D1データベース | `d1_backup_2026-05-27.sql` | 71.45 KB | FileWrapper（CDN） |

- **テーブル数**: 15
- **レコード件数（INSERT行数）**: 279

---

### 4. 緊急時の連絡先・復旧手順

1. **コードが消えた** → GitHub から `git clone` で完全復旧可能
2. **データが消えた** → `/admin/backup` 画面から最新の自動バックアップを「復元」ボタンで適用
3. **Cloudflareプロジェクトごと消えた** → `wrangler pages project create` で再作成 → `wrangler pages deploy dist` → D1再作成 → R2の `backups/` からSQLを取得して `wrangler d1 execute ... --file=` で復元 → backup-worker も再デプロイ

### 5. backup-worker の運用

別Worker として `webapp-backup-worker/` ディレクトリに配置されています。

```bash
# 再デプロイ
cd /home/user/webapp/backup-worker
npx wrangler deploy

# ログ確認
npx wrangler tail

# 手動実行（CRON_TOKEN設定済の場合）
curl "https://webapp-backup-worker.kunihiro72.workers.dev/?token=YOUR_TOKEN"

# Cron：バックアップ 17:00 UTC(2:00JST)／リマインド 23:00 UTC(8:00JST)／まとめて通知 2:00・5:00・8:00 UTC(11・14・17時JST)
# wrangler.jsonc の triggers.crons を編集して再デプロイ
```

---

## 主な機能

- ✅ ユーザー管理（ロール: admin / honsha / operations / front / front_supervisor 等）
- ✅ マンション物件管理
- ✅ 申請作成・回覧・承認フロー
- ✅ 添付ファイル管理（R2）
- ✅ LINE WORKS通知（Bot Push / Button Template）
- ✅ SMTPメール通知
- ✅ 請求書受付管理（invoice_inbox）
- ✅ PDF プレビューモーダル
- ✅ 業者支払金額・利益額・利益率の自動計算
- ✅ 添付の差し替え（申請詳細の「添付ファイル」欄、各ファイルの「🔁 差し替え」ボタン → ポップアップ）
  - 新しいファイルを選ぶとその場で中身を表示 →「🔁 差し替える」。ひとことは任意
  - 完了前（回覧中・保留中・差し戻し・否決）で、続きの申請（再申請・元請B）が無いときだけ
  - 申請者はすべての添付（受付から届いた請求書も可）。管理組合宛請求書だけは業務管理課・管理者
  - すでに承認した人がいる回覧中の申請は、回覧を最初からやり直し（承認・メモを取り消し、最初の確認者へお知らせ）
  - 元のファイルは消さずに `attachment_replacements`（migrations/0035）に記録、詳細・承認画面に履歴（元ファイルも見られる `/applications/replaced/:id/old`）
  - 請求書①なら金額・業者を読み直し／申請者以外が差し替えたら申請者へお知らせ（通知種別 `att_replaced`）
  - 再申請画面でも、受付から届いた請求書①を選び直せる（②以降の追加は不可のまま）
- ✅ 一覧の列幅をマウスで変更（見出しの区切り線を引っぱる／ダブルクリックで中身に合わせる／「↔ 列幅を元に戻す」）。対象：ダッシュボード各表・申請一覧・請求書受付一覧・見積書請求書作成管理簿・業者契約台帳（table に `data-colresize`）。幅はブラウザごとに一覧単位で保存（localStorage `colw:名前`）、画面幅1024px未満では無効。見出しの区切りに常に薄い縦線（見出しにマウスで濃く、線の上で青く太く）、一度も幅を変えていない人には「↔ 見出しの縦線を左右に引っぱると…」の案内（一度使うと消える・localStorage `colwHintSeen`）（layout.ts `COLRESIZE_SCRIPT`）
- ✅ 添付の中身（PDF表示）の「▲ たたむ／▼ 中身を表示」ボタン（申請の詳細・承認、新規申請・再申請、受付の詳細）。最初は表示、たたんでいてもファイルのタブを押すと開く（layout.ts `pdfFoldBtn` / `PdfView.toggle`）
- ✅ 請求業者が当社（東京ディフェンス株式会社／東京ディフェンス㈱／TD など）のときは、新規申請・再申請の手数料欄を隠し、手数料「なし」で保存（画面とサーバーの両方で判定）
- 🧪 試作：元請の利益一覧（`/proto/motouke`）— **山崎さん（社員番号 049）本人だけ**に表示
  - ほかの人（本橋さん・管理者を含む）はメニューに出ず、URLを開いても 404。「役割プレビュー」「この人として見る」の最中も 404（`src/lib/proto-access.ts` の `PROTO_EMPLOYEE_NUMBERS`）
  - 元請の回覧ごとに 業者の請求額（申請の請求金額）・当社の見積額（見積書をAIで読み取り）・管理組合宛の請求額（管理組合宛請求書をAIで読み取り）・差額・利益率。組合宛請求書がまだ無いときは見積額で仮計算
  - 要確認（赤字・利幅なし・見積と請求が違う・見積書なし・読み取れず）、検索、業者別・科目別の集計、CSV（`/proto/motouke.csv`）
  - 1件ずつ確かめて直せる（`/proto/motouke/:id`。直しても申請の金額は変わらない）。空にして保存するとAIで読み直す
  - 読み取りは裏で少しずつ（画面を開いたついで）。同じファイルを読んだ金額があれば写す。差し替えられたら読み直す（手で入れた金額はそのまま）
  - 承認画面などほかの画面には何も出さない（公開するときに承認画面での確認に切り替える予定）
  - 見積書・管理組合宛請求書が Excel などで読めないときは、「確かめる・直す」画面の「📎 Excel などで読み取れないとき」から PDF にしたものを付けると、そちらから読み取る（申請の添付は変わらない。R2 `proto/motouke/…`、migrations/0038 の `*_alt_key/_name/_src`。申請の添付が差し替えられたら使わない）
  - テーブル: `motouke_margins`（migrations/0037、バックアップ対象）
  - 次の段階（年間推移表）は下の項目
- 🧪 試作：回覧と業者契約台帳のつなぎ（`/proto/links`）— 同じく **山崎さん（049）本人だけ**（`/proto` の入口で判定）
  - 対象：台帳がある物件の回覧（テスト・取り下げ・再申請前の古い申請・元請Bは除く）
  - アプリが同じ物件の台帳の行に点数をつけて候補を出す（`src/lib/contract-link.ts`）：作業が合う40・業者が合う30（当社からの請求は10）・金額が合う30（1割以内は10）・実施月10。修繕・保険・防火設備など台帳の作業ではなさそうな科目は候補にしない
  - 状態：候補あり（強＝60点以上／弱＝30〜59点）・候補なし・つないだ・対象外・台帳にない
  - 一覧の「これでOK」で1回でつなぐ。「強い候補をまとめてつなぐ」（60点以上で2番目と15点以上差があるもの）。候補なしで修繕などは「対象外にする」
  - 1件の画面で候補を見比べ、複数の行にもつなげる（1枚の請求書に複数の作業）。実績の月・行ごとの金額（空なら回覧の金額、複数行なら台帳の金額×1.1）・メモ
  - テーブル: `contract_links`（migrations/0039、バックアップ対象）。これが年間推移表の「実績」になる
- 🧪 試作：年間推移表（予定→実績）（`/proto/annual?year=2026`）— 同じく **山崎さん（049）本人だけ**
  - 全物件を同じ 1月〜12月 の列に並べる（物件ごとの決算月に紫の「決」）。物件ごとに見出し行
  - 予定＝業者契約台帳の実施月（○）、実績＝回覧と台帳のつなぎ（`contract_links` の linked）の実施月・金額
  - 予定月の状態：○今月／待ち（先月分・請求はこれから）／未（予定月を過ぎて実績なし）／記録前（回覧の記録が始まった月より前は薄い○、未着にしない）
  - 実績：予定どおり（緑）／予定外の月（黄）／金額差（業者からの請求は業者の金額×1.1、当社からの請求は組合請求額×1.1 と1割以上の差）
  - 行ごとの 実績/予定・実績計、月ごとの合計（実績件／予定件）、絞り込み（気になる行・未着だけ・実績がある行・区分・検索）、年の切り替え、CSV（`/proto/annual.csv`）
  - 下に「台帳にない作業」（つなぎで「台帳にない」にした回覧）の一覧 → 台帳に足す
  - 金額の表示（Q1〜Q4 すべてA）：予定の月に予定額を薄い字で出し、実績が入ったら太字の実績額に置き換える。金額はすべて税込（台帳×1.1）。上のボタンで「💴 支払い（業者への支払い）／🧾 請求（組合への請求）／📈 利幅（当社の利幅）」を切り替え（`?view=cost|billing|margin`）。右の列は 回数・年間予定・実績・差（実績−実績のあった月の予定）。下の合計は「当社が払う分」（当社元請・委託費内・外注・区分不明）と「組合が直接払う分（参考）」に分け、月ごとに上＝実績・下＝予定。実績の請求側は、元請なら組合宛請求書（無ければ見積額で「仮」）、当社からの請求ならその請求額。金額が分からない実績は「済」、台帳に金額がない予定は「○」。CSV は今の見方で月ごとに 状態・予定・実績
  - 画面の上を詰めて表を広く（ページ見出しなし＝`layout(..., { compact: true })`、数字は1行の小さな表示、説明と凡例は「ⓘ 見方」で開く、行は1行・細め、表の高さは画面の下まで）。1366×768 で最初に見える行 5行→22行
- ✅ 請求書受付の登録時に請求金額（税込）を手で直せる（明細の一部だけを担当者に確認してもらうとき用）
  - 1件ずつ登録：請求書PDF（1つ目）を付けるとAIが合計を読み取って金額欄に入れる（`/applications/ocr-amount`）。違えば直して送信。「×1.1（税抜→税込）」「↩ 請求書の合計に戻す」ボタン、合計から変えると黄色で表示。送信前の確認に金額を表示（`public/static/inbox-amount.js`）
  - まとめて登録：行ごとの「請求金額（税込）」欄（空欄＝今までどおり自動で読み取り）。送信前の確認に金額を入れた行を表示
  - 保存：AIが読んだまま＝`ok`、手で直した＝`manual`（読み取りで上書きしない）。金額が入っていれば業者名だけ読む（inbox.ts `saveInboxAmountFromForm`）
  - 受付から申請するときは、この金額が申請画面の請求金額に入る
- ✅ 通知のタイミング（ユーザー編集の「通知のタイミング（確認のお願い）」：⚡すぐ届く／🕚まとめて届く（11時・14時・17時）／🔕送らない）
  - 対象は確認者への「確認のお願い」だけ（`review_request` 承認依頼・`reapplied` 再申請・`att_replaced` 添付の差し替え）。差し戻し・保留の回答・完了など申請者へのお知らせは常にすぐ送る
  - 「まとめて」の人宛ては送らずに `notify_digest_queue` にためる（通知履歴には「まとめて通知（11・14・17時）で送ります」と記録）
  - 11:00／14:00／17:00 JST に backup-worker（cron `0 2/0 5/0 8 * * *` UTC）が `/api/cron/digest` を呼び、その人のいま確認待ちの一覧を1通で送る（新着件数・【新】印、ダッシュボードへのボタン、通知種別 `review_digest`）
  - 確認待ちが0件なら送らない。日曜・祝日・年末年始は送らない（8:00 のリマインドと同じルール、8:00 のリマインドはそのまま）
  - `/api/cron/digest` は `X-Reminder-Token` 必須。`?dry=1` で送らずに送る予定だけ返す（`force=1` で送らない日でも実行）
  - 最初の「まとめて」：本橋さん・上長（front_supervisor）の方々（migrations/0036 で `users.notify_mode` を追加）
- ✅ 業者契約台帳（`/contracts`、業務管理課・管理者のみ）
  - 物件 × 作業 × 新業者 × 区分（当社元請／委託費内／外注・下請／組合直接）× 金額（税抜・1回）× 回数 × 実施月 × 決算月
  - 税込・利幅（1回／年間）・利益率を自動計算、利幅なし・赤字を赤で表示
  - 吉永BS（本橋TD版）・桜総合（まとめ済版）のExcelから242件を取り込み（物件212は除外）
    - 取り込みスクリプト: `scripts/import_contracts.py` → `scripts/vendor_contracts_import.sql`（何度実行しても重複しない）
    - Excelの問題点（数字が2つ、回数と印の不一致、チェック用ファイルとの差、請負区分空欄など）を `import_notes` に記録し、画面で「要確認」と表示
  - 一覧（検索・絞り込み・集計）、詳細で編集、「保存して確認済にする」で次の要確認へ進む、変更履歴、CSV出力
  - テーブル: `vendor_contracts` / `vendor_contract_logs`（migrations/0034）
  - 今後: 回覧の審査画面で台帳の予定額・業者と自動照合 → 年間計画表 → 予算照合 → 請求書の自動作成

## 開発

```bash
npm install
npm run build
pm2 start ecosystem.config.cjs
curl http://localhost:3000
```

## ライセンス

社内利用限定 / Private

### 試作：過去の実績（勘定奉行）（山崎さん 049 だけ）
- `/proto/past`：勘定奉行の「取引明細リスト」（Excel）をブラウザで読んで取り込む（SheetJS）。シートを選べる。同じ行は何回取り込んでも1回分（row_key）
  - 摘要「物件の略称　作業　業者」を分ける。略称の頭（HT＝ハイタウン、B＝ベルサイユ、SP＝ステーションプラザ、GH＝ガーデンホーム、GG＝グレイスガーデン、S＝シティオ、R＝リシェ、MH＝マリーナハウス、SV＝スカイビュー）と PF＝パークフロント でマンションを自動で当てる（自動／推定・要確認／分からない）
  - 略称ごとにマンションを決める・対象外。`/proto/past/alias?a=` で作業ごとに台帳の行を決める／台帳にない／自動に戻す
  - 金額は勘定奉行の金額そのまま（税込）。実施月＝伝票日付の前の月（取り込み時に「同じ月」も選べる）
  - 取り込みの履歴から取り消しできる
- 年間推移表：台帳の行につながった過去の支払いを「業者への支払い」の実績として紫色（奉）で表示。データの期間内なのに支払いの無い予定月は「無」。「📒 過去の実績がある行」で絞り込み。上部の「📒 過去の実績：2023（56）…」で過去の実績がある年へ移動できる。その年に勘定奉行で払っていた業者が今の台帳の業者と違うときは、左の列に「吉永ビルサービス → 八幸産業」のように紫で出す（検索・CSVの「過去の業者(勘定奉行)」列にも）
- 年間推移表：物件名の行は薄い青の帯＋左に濃い青の線。右上の「区分」ボタン（元請・委託内・外注・組直・不明）はいくつでも選べる（`?types=motouke,kumichoku`。下の合計・CSVも選んだ区分だけ）
- 年間推移表：台帳の「開始日」（この業者になった日）より前の月は予定を出さない。その年の終わりまでに始まらず実績も無い行は出さない（前の業者の支払いがある行は紫で出す）。吉永BSの代替は 2026-04-01、桜総合の代替は 2026-05-01（migrations/0041 で一括設定・変更履歴あり）。桜総合は2026年7月廃業のため、migrations/0042 で 2026-07-01 に直した
- 過去の実績に FRONT INFO（会計情報 > 債権債務 > 支払一覧の「明細」シート：組合の会計から業者に払った分）を取り込める。同じ画面でシートの見出しから自動で見分ける。物件Noでマンションを決め、支払内容の「(◯月分)」を実施月にする。支払区分「仕訳」は入れない。台帳の行とは 作業＋（金額 か 実施月）で結ぶ（金額は組合請求額・前の組合請求額・業者の金額・前の業者の金額×1.1とくらべる。増圧ポンプの点検は台帳の「給排水設備点検」にもつなぐ）。交換・修理・修繕費などはつながず「台帳にない作業」へ
- 年間推移表：「💴 支払い」の見方＝勘定奉行（紫・奉）、「🧾 請求」の見方＝FRONT INFO（緑・組）、「📈 利幅」には過去の実績を出さない。表の下に「過去の支払いで台帳にない作業」（その年）。past_payments に source / side / mansion_no / note / kamoku、past_import_batches に kind を追加（migrations/0042）（過去の実績の画面にも年ごとのリンク）
- テーブル：`past_import_batches`・`past_payments`・`past_aliases`（migrations/0040）。バックアップ対象

- 業者契約台帳の一覧：物件列は末尾の「管理組合」を外して表示（列を広く使うため）。マウスを乗せると正式名。詳細画面の選択肢・CSVは正式名のまま。「〜駐車場 組合」など管理組合で終わらない名前はそのまま
- 業者契約台帳の一覧：作業列の内訳（照明清掃・ガラス清掃 など）は表示しない。作業名にマウスを乗せると内訳が出る。詳細画面・CSVには内訳あり
- 業者契約台帳の一覧：区分列の出どころ（桜総合・吉永BS）はバッジの右に横並び（1行を低くするため）
- 年間推移表：左の列の内訳（照明清掃・ガラス清掃 など）は表示しない。行にマウスを乗せると内訳も出る。CSV・検索には内訳あり
- 年間推移表：業者が替わる前の年（台帳の開始日の年より前）は、左の列に「その年の業者」だけを出し、「→ 今の業者」は出さない（例：2025年は「吉永ビルサービス」だけ、2026年は「吉永ビルサービス → 八幸産業」）。マウスを乗せると「2026年04月から：(株)八幸産業」
### 試作：物件ごとの年間計画（山崎さん 049 だけ）
- `/proto/bukken?year=`：1物件1行の一覧。担当・区分（元請・委託内・外注・組直・不明の数）・1〜12月のマス（✓済／未／待／○予定／·記録前／無）・済/予定の回数・業者への支払額（実績／予定）・組合の支払額（実績／予定）・状態（🔴未着あり／🟡要確認／🟢予定どおり／⚪実績なし）
  - 絞り込み：状態ボタン、区分ボタン（いくつでも）、担当、物件・業者・作業の検索。並び替え：物件番号の順／気になる物件を上に。下に絞り込んだ物件の合計。`/proto/bukken.csv` で今の絞り込みのままCSV
- `/proto/bukken/:mansionId?year=`：物件の詳細。上に4つのカード（予定の回数・業者への支払額・組合の支払額・当社のもうけ）、作業ごとの1〜12月（✓を押すと回覧／取り込んだ過去データ）と3つの金額・状態、この物件のその年の請求回覧と台帳とのつながり（未処理は「つなぐ」へ）、過去の支払いで台帳にない作業
- 中身は年間推移表の build を「支払い」「請求」の両方で作って合わせたもの（ボタンで切り替えない）。予定＝業者契約台帳の金額。予算書とのくらべは今後
- 使う人の想定：1.本橋さん 2.フロント 3.上司
- 物件ごとの年間計画の一覧：担当の列はなし（担当の絞り込み・CSVの担当列は残す）。最初から物件の行（青）の下に作業の行を開いて表示し、物件の行を押すとその物件だけたたむ／開く。「すべて開く」「すべてたたむ」ボタン。物件名の横の「詳細 ›」で物件の詳細（回覧との照合など）へ
