/**
 * selection.ts — 批量选择（ADR-0023）的纯集合运算。
 *
 * 设计边界：
 *  · 选中集合只是「要批量入队的一组条目」，与详情面板的「选中条目」是**两件事**
 *    （后者决定右栏显示，前者只喂下载队列）。所以这里只有 id 字符串，不碰 NormalizedPost。
 *  · 全部是纯函数：不读 store、不碰 DOM，便于离线单测。
 */

/** 条目身份串（与 store 的 postId 同规则：`源:源内 id`） */
export const idOf = (p: { source: string; source_id: string | number }): string =>
  `${p.source}:${p.source_id}`

/** 反选：已在集合里就移除，否则加入。返回新 Set（不原地改，便于 Vue 响应式追踪） */
export function toggleSelected(set: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(set)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

/**
 * Shift + 单击的区间选择：在**当前可见顺序**里取 anchor 与 target 之间的整段。
 *
 * 依赖列表顺序（`order`）而不是集合顺序：用户看到的排列就是他预期的那一段。
 * 任一 id 不在 order 里就返回空数组（宁可什么都不选，也不要选错一片）。
 */
export function rangeIdsInOrder(order: readonly string[], anchorId: string | null, targetId: string): string[] {
  if (!anchorId || !Array.isArray(order) || !order.length) return []
  const a = order.indexOf(anchorId)
  const b = order.indexOf(targetId)
  if (a < 0 || b < 0) return []
  const [from, to] = a <= b ? [a, b] : [b, a]
  return order.slice(from, to + 1)
}

/** 是否处于「多选态」：只要有选中项就是。空集合 = 普通浏览态 */
export function isSelectMode(set: ReadonlySet<string>): boolean {
  return set.size > 0
}

/** 把区间并进已有集合（Shift 单击的常见语义：累加，不替换） */
export function addRange(set: ReadonlySet<string>, ids: readonly string[]): Set<string> {
  const next = new Set(set)
  for (const id of ids) next.add(id)
  return next
}
