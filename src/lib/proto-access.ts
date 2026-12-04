// ============================================================
// 試作画面を見られる人
//   今は 山崎 修さん（社員番号 049）本人だけ。本橋さんを含め、ほかの人には
//   メニューも出さず、URLを直接開いても「見つかりません」にする
//   「役割プレビュー」「この人として見る」の最中も出さない（他の人にどう見えるか確かめられるように）
// ============================================================
export const PROTO_EMPLOYEE_NUMBERS = ['049']

export function isProtoUser(user: any): boolean {
  if (!user) return false
  if (user.preview_user || user.preview_role) return false
  const no = String(user.real_employee_number ?? user.employee_number ?? '')
  return PROTO_EMPLOYEE_NUMBERS.includes(no)
}
