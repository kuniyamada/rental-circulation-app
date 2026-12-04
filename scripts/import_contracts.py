# -*- coding: utf-8 -*-
"""
業者契約台帳: 串岡さん作成の代替業者Excel → vendor_contracts 取り込みSQLを作る
  正とするファイル:
    吉永BS … 「元請　本橋TD請求書作成⇒各フロントへ」版（定額以外 / 定額委託内）
    桜総合 … 「まとめ済」版（スケジュール一覧）
  照合用（差があれば要確認に書くだけ）:
    吉永BS … 「請求書チェック用」版（元請 / 組直）
  金額はすべて税抜・1回あたりで持つ（税込は画面で自動計算）
  物件212は取り込まない（物件マスタに追加しない約束のため）
使い方: python3 scripts/import_contracts.py /tmp/mansions.json > /tmp/contracts.sql
"""
import glob, json, re, sys
import openpyxl

UP = '/home/user/uploaded_files/'
F_TD = glob.glob(UP + '*元請　本橋TD*.xlsx')[0]
F_CHK = glob.glob(UP + '*チェック用*.xlsx')[0]
F_SK = glob.glob(UP + '*まとめ済*.xlsx')[0]
SKIP_MANSIONS = {212}

mansions = {int(m['n']): m for m in json.load(open(sys.argv[1])) if m.get('n') is not None}

MARKS = {'〇', '○', '●', '◯'}
WORK_NORMALIZE = {'消防設備': '消防設備点検', '消防設備機器': '消防設備点検', '消防設備点検': '消防設備点検', '消防点検': '消防設備点検'}
VENDOR_NORMALIZE = {'ミツハマ': '三津浜工業', 'ニチナンメンテ': 'ニチナン', '三峰': '三峯産業(株)', 'イエノナカ': '(株)イエノナカカンパニー'}


def s(v):
    return '' if v is None else str(v).strip()


def nums_in(v):
    """セルの中の数字を全部取り出す（'70,000円\n68000' → [70000, 68000]）"""
    if v is None:
        return []
    if isinstance(v, (int, float)):
        return [round(v)]
    t = str(v).replace(',', '').replace('，', '')
    return [int(x) for x in re.findall(r'\d+', t)]


def money(v, label, notes):
    """金額セル → 整数。数字が2つあれば最後を採用して要確認"""
    if v is None or s(v) == '' or s(v) in ('-', '－'):
        return None
    if isinstance(v, (int, float)):
        if abs(v - round(v)) > 0.001:
            notes.append(f'{label}に端数あり（{v:.2f}→{round(v)}円）')
        return round(v)
    ns = nums_in(v)
    if not ns:
        notes.append(f'{label}が数字でない（「{s(v)}」）')
        return None
    if len(ns) > 1:
        notes.append(f'{label}に数字が{len(ns)}つ（{" / ".join(f"{n:,}" for n in ns)}）→ {ns[-1]:,}円で仮登録')
    return ns[-1]


def month_of(v):
    ns = nums_in(v)
    return ns[0] if ns and 1 <= ns[0] <= 12 else None


def q(v):
    if v is None:
        return 'NULL'
    if isinstance(v, int):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


rows = []


def add(**kw):
    rows.append(kw)


# ------------------------------------------------------------
# 照合用: 吉永 チェック用ファイル（物件No → 業者/原価/請求額/回数）
# ------------------------------------------------------------
chk = {}
wb = openpyxl.load_workbook(F_CHK, data_only=True)
for r in wb['元請'].iter_rows(min_row=2, values_only=True):
    if s(r[1]).isdigit() and s(r[0]).isdigit():
        chk[int(s(r[1]))] = dict(vendor=s(r[3]), cost=r[5], bill=r[6], times=r[7])
kumichoku_chk = set()
for r in wb['組直'].iter_rows(min_row=2, values_only=True):
    if s(r[0]).isdigit() and s(r[1]).isdigit():
        kumichoku_chk.add(int(s(r[1])))

# ------------------------------------------------------------
# 吉永BS（TD版）
# ------------------------------------------------------------
wb = openpyxl.load_workbook(F_TD, data_only=True)


def yoshinaga_sheet(sheet, first_row, kind):
    ws = wb[sheet]
    cur = None   # 今の物件の本行（内訳を足し込む）
    if kind == 'fixed':   # 定額委託内: 7=委託費月額 8=年額 9=回数 10-21=月 22=売上/回 23=原価/回 24=備考
        C = dict(cost=23, bill=22, times=9, m0=10, monthly=7, note=24)
    else:                 # 定額以外: 7=原価 8=組合請求額 9=回数 10-21=月 24=備考
        C = dict(cost=7, bill=8, times=9, m0=10, monthly=None, note=24)
    for i, r in enumerate(ws.iter_rows(min_row=first_row, values_only=True), start=first_row):
        r = list(r) + [None] * 30
        name = s(r[2])
        if not name and not any(s(x) for x in r[:24]):
            continue
        months = [m + 1 for m in range(12) if s(r[C['m0'] + m]) in MARKS]
        texts = [s(r[C['m0'] + m]) for m in range(12) if s(r[C['m0'] + m]) and s(r[C['m0'] + m]) not in MARKS]
        has_money = r[C['cost']] not in (None, '') or r[C['bill']] not in (None, '')
        is_main = s(r[0]).isdigit()
        if not is_main and not has_money:
            # 金額のない内訳行（照明清掃・ガラス清掃など）→ 本行の内容に足す
            if cur is not None and name:
                d = name.replace('\u3000', '').strip()
                if d and d not in cur['work_detail_list']:
                    cur['work_detail_list'].append(d)
                if months and months != cur['months']:
                    cur['extra_notes'].append(f'{d}は{"・".join(str(m) for m in months)}月')
            continue
        notes = []
        mno = int(s(r[1])) if s(r[1]).isdigit() else (cur['mansion_number'] if cur else None)
        mname = name if is_main else (cur['mansion_name_raw'] if cur else '')
        work = '定期清掃' if is_main else name.replace('\u3000', '').strip()
        if kind == 'fixed' and is_main:
            m = re.search(r'（(.+?)）', name)
            work = '定期清掃（' + m.group(1) + '）' if m else '定期清掃'
            mname = re.sub(r'（.+?）', '', name)
        vendor_raw = s(r[4]) or (cur['vendor_raw'] if cur else '')
        vendor = VENDOR_NORMALIZE.get(vendor_raw, vendor_raw)
        cost = money(r[C['cost']], '新業者の金額', notes)
        bill = money(r[C['bill']], '組合への請求額', notes)
        times_raw = s(r[C['times']])
        tn = nums_in(times_raw)
        times = tn[0] if len(tn) == 1 else None
        if len(tn) > 1:
            notes.append(f'回数欄が「{times_raw}」で読めない')
        fiscal = month_of(r[6]) or (cur['fiscal_month'] if cur else None)
        if is_main and not month_of(r[6]):
            notes.append('決算月が空欄')
        ctype = 'itakunai' if kind == 'fixed' else 'motouke'
        if '組合にて' in vendor_raw:
            ctype = 'kumichoku'
            notes.append(f'業者欄が「{vendor_raw}」（組合が直接契約？業者名を確認）')
            vendor = vendor_raw.replace('組合にて', '').replace('\u3000', '').strip() or '（未定）'
        if kind != 'fixed' and is_main and mno in kumichoku_chk:
            notes.append('チェック用ファイルでは「組直」扱いになっている（元請か組直か確認）')
        # チェック用ファイルとの突き合わせ（本行のみ）
        if kind != 'fixed' and is_main and mno is not None:
            o = chk.get(mno)
            if o is None:
                notes.append('チェック用ファイルに載っていない')
            else:
                diffs = []
                if o['vendor'] and o['vendor'] != vendor_raw:
                    diffs.append(f'業者「{o["vendor"]}」')
                ob = nums_in(o['bill'])
                if ob and bill is not None and ob[-1] != bill or (len(ob) > 1):
                    diffs.append(f'組合請求額「{s(o["bill"]).replace(chr(10), " / ")}」')
                oc = nums_in(o['cost'])
                if oc and cost is not None and oc[-1] != cost:
                    diffs.append(f'原価「{s(o["cost"])}」')
                if diffs:
                    notes.append('チェック用ファイルでは ' + '、'.join(diffs))
        rec = dict(
            source='yoshinaga', source_file='吉永BS 本橋TD版', source_sheet=sheet, source_row=i,
            mansion_number=mno, mansion_name_raw=mname.replace('\u3000', '').strip(),
            work_name=work, work_detail_list=[], vendor_name=vendor, vendor_raw=vendor_raw,
            contract_type=ctype, cost_ex=cost, billing_ex=bill, old_cost_ex=None, old_billing_ex=None,
            monthly_fee_ex=money(r[C['monthly']], '委託費月額', notes) if C['monthly'] is not None else None,
            times_per_year=times, months=months, fiscal_month=fiscal,
            front_name=s(r[5]).replace('\u3000', ' ') or (cur['front_name'] if cur else ''),
            start_date='2026-04-01', import_notes=notes, extra_notes=texts[:],
            note=s(r[C['note']]) if C['note'] is not None else '',
        )
        if months and times is not None and len(months) != times:
            notes.append(f'回数{times}回なのに実施月の印は{len(months)}か所')
        rows.append(rec)
        if is_main:
            cur = rec


yoshinaga_sheet('定額以外', 3, 'other')
yoshinaga_sheet('定額委託内', 2, 'fixed')

# ------------------------------------------------------------
# 桜総合（まとめ済版）
#   0=登録年度 1=組合コード 2=組合名 5=作業 6=請負区分
#   委託内/外下請: 7=原価税込 8=原価税抜 9=売上/回税込 10=利益/回
#   組直: 11=組合請求税込 12=組合請求税抜 13=手数料 14=原価税込 15=原価税抜
#   16=TD希望額 17=組合請求金額(新) 18=業者回答 19=差 20=見積り先 21=発注 22=計画年月 23-34=1-12月 35=担当
# ------------------------------------------------------------
wb = openpyxl.load_workbook(F_SK, data_only=True)
ws = wb['スケジュール一覧']
CT = {'組直': 'kumichoku', '委託内': 'itakunai', '外/下請': 'shitauke', '元請': 'motouke'}
seen = {}
for i, r in enumerate(ws.iter_rows(min_row=3, values_only=True), start=3):
    r = list(r) + [None] * 10
    code = s(r[1])
    if not code.isdigit():
        continue
    notes = []
    mno = int(code)
    work_raw = s(r[5])
    work = WORK_NORMALIZE.get(work_raw, work_raw) or '（作業名なし）'
    if not work_raw:
        notes.append('作業名が空欄')
    cls = s(r[6])
    ctype = CT.get(cls)
    if not ctype:
        notes.append('請負区分が空欄（元請・組直・委託内のどれか確認）' if not cls else f'請負区分が「{cls}」')
    vendor_raw = s(r[20])
    vendor = VENDOR_NORMALIZE.get(vendor_raw, vendor_raw)
    if not vendor_raw:
        notes.append('見積り先（新業者）が空欄')
    cost = money(r[18], '業者回答（新業者の金額）', notes)
    new_bill = r[17]
    bill = None
    old_bill = None
    old_cost = None
    if ctype in ('kumichoku', 'motouke') or (ctype is None and r[12] not in (None, '')):
        old_bill = money(r[12], '組合請求額（税抜）', notes)
        if s(new_bill) and s(new_bill) not in ('-', '委託内'):
            bill = money(new_bill, '組合請求金額（新）', notes)
    else:
        old_cost = money(r[8], '旧原価（税抜）', notes)
        b = money(r[9], '売上/回（税込）', notes)
        bill = round(b / 1.1) if b else None
    months = []
    days = []
    for m in range(12):
        v = s(r[23 + m])
        if not v or v in ('→', '←'):
            continue
        months.append(m + 1)
        if v.isdigit():
            days.append(f'{m + 1}/{v}')
        if v == '桜':
            notes.append(f'{m + 1}月の印が「桜」（桜総合が実施済み？）')
    if not months:
        pm = month_of(r[22])
        if pm:
            months = [pm]
            notes.append('実施月の印がない（計画年月から仮登録）')
        else:
            notes.append('実施月が分からない')
    extra = []
    if work_raw and work_raw != work:
        extra.append(f'Excelの作業名「{work_raw}」')
    if vendor_raw != vendor:
        extra.append(f'Excelの業者名「{vendor_raw}」')
    key = (mno, work, tuple(months), vendor)
    if key in seen:
        notes.append(f'同じ物件・作業・月の行がもう1つある（{seen[key]}行目）')
    else:
        seen[key] = i
    if days:
        extra.append('予定日 ' + '、'.join(days))
    if s(r[0]):
        extra.append(f'登録年度 {s(r[0])}')
    if s(r[21]):
        extra.append(s(r[21]))
    rows.append(dict(
        source='sakura', source_file='桜総合 まとめ済版', source_sheet='スケジュール一覧', source_row=i,
        mansion_number=mno, mansion_name_raw=s(r[2]), work_name=work, work_detail_list=[],
        vendor_name=vendor, vendor_raw=vendor_raw, contract_type=ctype or 'unknown',
        cost_ex=cost, billing_ex=bill, old_cost_ex=old_cost, old_billing_ex=old_bill, monthly_fee_ex=None,
        times_per_year=len(months) or None, months=months, fiscal_month=None,
        front_name=s(r[35]).replace('\u3000', ' '), start_date=None,
        import_notes=notes, extra_notes=extra, note='',
    ))

# ------------------------------------------------------------
# 共通チェック → SQL
# ------------------------------------------------------------
out = []
skipped = []
for rec in rows:
    if rec['mansion_number'] in SKIP_MANSIONS:
        skipped.append(rec)
        continue
    notes = rec['import_notes']
    m = mansions.get(rec['mansion_number'])
    if not m:
        notes.append(f'物件No{rec["mansion_number"]}が物件マスタにない')
    if rec['contract_type'] in ('motouke', 'kumichoku', 'itakunai') and rec['cost_ex'] is None:
        notes.append('新業者の金額が空欄')
    if rec['contract_type'] in ('motouke', 'itakunai', 'shitauke') and rec['cost_ex'] is not None and rec['billing_ex'] is not None and rec['billing_ex'] <= rec['cost_ex']:
        if rec['contract_type'] == 'motouke':
            notes.append(f'利幅がない（業者{rec["cost_ex"]:,}円 ≧ 組合請求{rec["billing_ex"]:,}円）')
        else:
            notes.append(f'新業者が委託費内の割当額以上（業者{rec["cost_ex"]:,}円 ≧ 割当{rec["billing_ex"]:,}円）')
    if rec['contract_type'] == 'motouke' and rec['billing_ex'] is None:
        notes.append('組合への請求額が空欄')
    detail = '・'.join(rec['work_detail_list'])
    note = ' / '.join([x for x in [rec['note']] + rec['extra_notes'] if x])
    out.append(
        'INSERT INTO vendor_contracts (source, source_file, source_sheet, source_row, mansion_id, mansion_number, mansion_name_raw, '
        'work_name, work_detail, vendor_name, contract_type, cost_ex, billing_ex, old_cost_ex, old_billing_ex, monthly_fee_ex, '
        'times_per_year, months, fiscal_month, start_date, front_name, note, import_notes) SELECT '
        + ', '.join(q(x) for x in [
            rec['source'], rec['source_file'], rec['source_sheet'], rec['source_row'],
            m['id'] if m else None, rec['mansion_number'], rec['mansion_name_raw'],
            rec['work_name'], detail or None, rec['vendor_name'] or None, rec['contract_type'],
            rec['cost_ex'], rec['billing_ex'], rec['old_cost_ex'], rec['old_billing_ex'], rec['monthly_fee_ex'],
            rec['times_per_year'], ','.join(str(x) for x in rec['months']) or None, rec['fiscal_month'],
            rec['start_date'], rec['front_name'] or None, note or None,
            '\n'.join(notes) or None,
        ]) + f" WHERE NOT EXISTS (SELECT 1 FROM vendor_contracts WHERE source = {q(rec['source'])} AND source_sheet = {q(rec['source_sheet'])} AND source_row = {rec['source_row']});"
    )

# 一度きりの取り込み。すでに取り込み済みなら何もしない（画面で直した内容を消さないため）
print("-- 取り込み済みなら何もしない（同じ物件・作業・元の行がある行は入れない）")
print('\n'.join(out))
sys.stderr.write(f'rows={len(out)} skipped(212)={len(skipped)} with_notes={sum(1 for r in rows if r["import_notes"] and r["mansion_number"] not in SKIP_MANSIONS)}\n')
json.dump([{k: v for k, v in r.items()} for r in rows], open('/tmp/contracts_preview.json', 'w'), ensure_ascii=False, indent=1, default=str)
