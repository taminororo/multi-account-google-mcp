import type { WithAccount } from "./types.js";

export type PerAccountItems<T> = {
  account: string;
  items: T[];
  /** API 側にまだ続きがある(nextPageToken がある)なら true */
  hasMore?: boolean;
};

export type MergeLimits = {
  perAccount: number;
  total: number;
};

export type MergeOptions = {
  /**
   * "desc": 新しい順(既定。メール・ファイル向け)
   * "asc":  古い順(これからの予定を近い順に並べるカレンダー向け)
   * どちらでも、時刻が取れない項目は末尾に置く
   */
  order?: "desc" | "asc";
};

/**
 * アカウントごとの結果を1つにまとめる(design.md 9章「件数の制限」)。
 *
 * 1. アカウントごとの上限で切る
 * 2. 各項目に account を付ける
 * 3. 新しい順(order: "asc" なら古い順)に並べる(時刻が取れない項目は末尾)
 * 4. 全体の上限で切る
 *
 * どこかで切り捨てたか、API に続きがあれば truncated = true。
 */
export function mergeByDate<T extends object>(
  perAccount: Array<PerAccountItems<T>>,
  getTime: (item: T) => number | undefined,
  limits: MergeLimits,
  options: MergeOptions = {},
): { results: Array<WithAccount<T>>; truncated: boolean } {
  const asc = options.order === "asc";
  // 時刻が取れない項目を末尾に置くための番兵値
  const missing = asc ? Infinity : -Infinity;
  let truncated = false;
  const tagged: Array<{ item: WithAccount<T>; time: number }> = [];

  for (const { account, items, hasMore } of perAccount) {
    if (hasMore || items.length > limits.perAccount) truncated = true;
    for (const item of items.slice(0, limits.perAccount)) {
      const t = getTime(item);
      tagged.push({ item: { ...item, account }, time: t !== undefined && Number.isFinite(t) ? t : missing });
    }
  }

  // Array.prototype.sort は安定ソートなので、同時刻ならアカウント順・元の順が保たれる
  // 引き算 (b.time - a.time) にしないのは、±Infinity 同士だと NaN になり並びが壊れるため
  tagged.sort((a, b) => {
    if (a.time === b.time) return 0;
    const aFirst = asc ? a.time < b.time : a.time > b.time;
    return aFirst ? -1 : 1;
  });
  if (tagged.length > limits.total) truncated = true;

  return { results: tagged.slice(0, limits.total).map((x) => x.item), truncated };
}
