// ============================================================
// 試作：回覧と業者契約台帳をつなぐ（候補の点数づけ）
//   同じ物件の台帳の行ごとに、次の4つで点数をつける（最大100点）
//     作業が合う   +40（科目・件名・備考の言葉と台帳の作業名。はっきり違えば −20）
//     業者が合う   +30（名前の一部が一致）／当社（東京ディフェンス）から組合への請求で、台帳が当社元請・外注 → +20
//     金額が合う   +20（ほぼ同じ）／+10（1割以内）… 業者の請求は「業者の金額×1.1」、当社の請求は「組合への請求額×1.1」と比べる
//     月が合う     +10（回覧した月か前の月が、台帳の実施月に入っている）
//   60点以上＝強い候補、30〜59点＝弱い候補、それ未満＝候補なし
// ============================================================
import { jst } from './notify-log'

export type LinkApp = {
  id: number; mansion_id: number; account_item: string | null; title: string | null; remarks: string | null
  vendor_name: string | null; invoice_amount: number | null; payment_target: string | null; td_type: string | null; created_at: string
}
export type LinkContract = {
  id: number; mansion_id: number; work_name: string; work_detail: string | null; vendor_name: string | null; contract_type: string
  cost_ex: number | null; billing_ex: number | null; times_per_year: number | null; months: string | null; check_status: string | null
}
export type Cand = {
  c: LinkContract; score: number
  work: boolean | null; vendor: 'same' | 'td' | null; amount: 'exact' | 'near' | null; month: boolean
  side: 'cost' | 'billing'; expected: number | null; defMonth: string
}

// 作業の言葉（申請側の言葉 → 台帳の作業名に含まれる言葉）
const WORK_GROUPS: { app: string[]; ledger: string[] }[] = [
  { app: ['ガラス'], ledger: ['ガラス'] },
  { app: ['貯水槽', '受水槽', '高置水槽'], ledger: ['貯水槽'] },
  { app: ['連結送水'], ledger: ['連結送水'] },
  { app: ['消防'], ledger: ['消防', '連結送水'] },
  { app: ['排水管', '雑排水', '洗管', '管洗浄'], ledger: ['排水管'] },
  { app: ['増圧', 'ポンプ'], ledger: ['増圧', 'ポンプ', '給排水'] },
  { app: ['給排水', '給水設備'], ledger: ['給排水', '排水設備', '増圧'] },
  { app: ['排水設備'], ledger: ['排水設備', '給排水'] },
  { app: ['定期清掃', '日常清掃', '清掃費', '清掃'], ledger: ['定期清掃'] },
  // 「特別清掃費」は定期清掃（床の清掃）のことが多い。腰壁・ルーフなどの特別な清掃のこともある
  { app: ['特別清掃'], ledger: ['定期清掃', '腰壁', 'ルーフ', 'トップライト', '側溝', 'マット', 'ガラス', 'カーペット'] },
  { app: ['側溝'], ledger: ['側溝'] },
]

// 台帳の作業とは関係なさそうな科目（候補なしのときに「対象外」をすすめる）
export const OUT_OF_SCOPE_WORDS = ['修繕', '保険', '報酬', '税', '監視', '管理経費', '植栽', 'コンサル', '電気', '水道', '損害', '手数料', '自動ドア', '駐車場', '防火設備', '建築設備', '設計', 'エレベーター', '昇降機']

export function outOfScopeHint(app: LinkApp): string | null {
  const t = String(app.account_item || '')
  for (const w of OUT_OF_SCOPE_WORDS) if (t.includes(w)) return w
  return null
}

// 会社名をくらべやすくする（全角英数→半角、会社の種類・空白・記号を取る、大文字に）
export function normName(v: any): string {
  let s = ''
  const src = String(v ?? '')
  for (let i = 0; i < src.length; i++) {
    const code = src.charCodeAt(i)
    s += code >= 0xFF01 && code <= 0xFF5E ? String.fromCharCode(code - 0xFEE0) : src.charAt(i)
  }
  s = s.toUpperCase()
  for (const w of ['株式会社', '有限会社', '合同会社', '(株)', '（株）', '㈱', '(有)', '（有）', '㈲', '東京営業所', '営業所', '支店']) s = s.split(w).join('')
  return s.replace(/[\s\u3000・.,、。\-]/g, '')
}

export function isTdVendor(v: any): boolean {
  const n = normName(v)
  return n.startsWith('東京ディフェンス') || n === 'TD'
}

function vendorSame(a: any, b: any): boolean {
  const x = normName(a), y = normName(b)
  if (x.length < 2 || y.length < 2) return false
  return x.includes(y) || y.includes(x)
}

function monthsOf(c: LinkContract): number[] {
  return String(c.months || '').split(',').map((m) => parseInt(m)).filter((m) => m >= 1 && m <= 12)
}

// 回覧した月（日本時間）
function appYm(app: LinkApp): { y: number; m: number } {
  const d = jst(app.created_at, 10) || ''
  const y = parseInt(d.slice(0, 4)) || new Date().getFullYear()
  const m = parseInt(d.slice(5, 7)) || 1
  return { y, m }
}

// 実施月の初期値：回覧した月 → 前の月 → 前々月 の順で台帳の実施月に入っているもの。なければ回覧した月
export function defaultMonth(app: LinkApp, c: LinkContract | null): string {
  const { y, m } = appYm(app)
  const ms = c ? monthsOf(c) : []
  for (let back = 0; back <= 2; back++) {
    let mm = m - back, yy = y
    if (mm <= 0) { mm += 12; yy -= 1 }
    if (ms.includes(mm)) return `${yy}-${String(mm).padStart(2, '0')}`
  }
  return `${y}-${String(m).padStart(2, '0')}`
}

export function scoreOne(app: LinkApp, c: LinkContract): Cand {
  const text = [app.account_item, app.title, app.remarks].filter(Boolean).join(' ')
  let workKnown = false, work: boolean | null = null
  for (const g of WORK_GROUPS) {
    if (!g.app.some((k) => text.includes(k))) continue
    workKnown = true
    if (g.ledger.some((k) => c.work_name.includes(k))) { work = true; break }
  }
  if (workKnown && work !== true) work = false

  const td = isTdVendor(app.vendor_name)
  const side: 'cost' | 'billing' = td ? 'billing' : 'cost'
  let vendor: 'same' | 'td' | null = null
  if (!td && vendorSame(app.vendor_name, c.vendor_name)) vendor = 'same'
  else if (td && ['motouke', 'shitauke', 'itakunai'].includes(c.contract_type)) vendor = 'td'

  const base = side === 'billing' ? c.billing_ex : c.cost_ex
  const expected = base != null && base > 0 ? Math.round(base * 1.1) : null
  let amount: 'exact' | 'near' | null = null
  if (expected && app.invoice_amount) {
    const diff = Math.abs(Number(app.invoice_amount) - expected) / expected
    amount = diff <= 0.02 ? 'exact' : diff <= 0.1 ? 'near' : null
  }

  const { m } = appYm(app)
  const prev = m === 1 ? 12 : m - 1
  const ms = monthsOf(c)
  const month = ms.includes(m) || ms.includes(prev)

  let score = 0
  if (work === true) score += 40
  if (work === false) score -= 20
  if (vendor === 'same') score += 30
  if (vendor === 'td') score += 10
  if (amount === 'exact') score += 30
  if (amount === 'near') score += 10
  if (month) score += 10
  // 作業の言葉が無く、金額も合わないものは候補にしない（月や会社名だけで当たってしまうのを防ぐ）
  if (work === null && amount !== 'exact' && vendor !== 'same') score = Math.min(score, 20)
  // 台帳と関係なさそうな科目（修繕・保険・防火設備など）は、作業が合わない限り候補にしない
  if (outOfScopeHint(app) && work !== true) score = Math.min(score, 10)
  return { c, score: Math.max(0, Math.min(100, score)), work, vendor, amount, month, side, expected, defMonth: defaultMonth(app, c) }
}

export function scoreCandidates(app: LinkApp, contracts: LinkContract[]): Cand[] {
  return contracts.filter((c) => c.mansion_id === app.mansion_id).map((c) => scoreOne(app, c)).sort((a, b) => b.score - a.score)
}

export function candLevel(score: number | null | undefined): 'strong' | 'weak' | 'none' {
  if (score == null) return 'none'
  return score >= 60 ? 'strong' : score >= 30 ? 'weak' : 'none'
}
