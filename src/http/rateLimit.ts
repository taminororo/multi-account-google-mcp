/**
 * パスワード入力の失敗回数を数える、メモリ上の小さなレート制限。
 * express-rate-limit は SDK の依存として入っているが、このパッケージの依存には書いていないので直接使わない。
 *
 * - キー(IP アドレス)ごとの失敗回数と、全体の失敗回数の両方で止める
 *   (Cloudflare Tunnel 越しで IP が正しく取れない場合でも、全体の上限で総当たりを止められる)
 * - 成功しても失敗回数はリセットしない(成功と失敗を交互にする攻撃に意味がないよう、単純にしておく)
 */
export class FailureLimiter {
  private readonly perKey = new Map<string, number[]>();
  private global: number[] = [];

  constructor(
    private readonly opts: { windowMs: number; maxPerKey: number; maxGlobal: number },
    private readonly now: () => number = Date.now,
  ) {}

  isBlocked(key: string): boolean {
    this.prune();
    return (this.perKey.get(key)?.length ?? 0) >= this.opts.maxPerKey || this.global.length >= this.opts.maxGlobal;
  }

  recordFailure(key: string): void {
    const t = this.now();
    const list = this.perKey.get(key) ?? [];
    list.push(t);
    this.perKey.set(key, list);
    this.global.push(t);
  }

  private prune(): void {
    const cutoff = this.now() - this.opts.windowMs;
    this.global = this.global.filter((t) => t > cutoff);
    for (const [k, list] of this.perKey) {
      const kept = list.filter((t) => t > cutoff);
      if (kept.length) this.perKey.set(k, kept);
      else this.perKey.delete(k);
    }
  }
}
