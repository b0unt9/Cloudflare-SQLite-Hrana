/** Deterministic pseudorandom number generator (mulberry32). */
export class Random {
  #state: number;

  /** Derives an independent generator for one case, so that any case can be replayed alone. */
  constructor(seed: number, caseIndex: number) {
    this.#state = (Math.imul(seed, 0x9e3779b1) ^ Math.imul(caseIndex + 1, 0x85ebca6b)) >>> 0;
    this.next();
  }

  /** Returns a number in the range [0, 1). */
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  }

  /** Returns an integer in the range [0, limit). */
  int(limit: number): number {
    return Math.floor(this.next() * limit);
  }

  /** Returns `true` with the given probability. */
  chance(probability: number): boolean {
    return this.next() < probability;
  }

  /** Returns a random element of a non-empty list. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error("Cannot pick from an empty list");
    return items[this.int(items.length)] as T;
  }
}
