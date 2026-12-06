// Seeded PRNG and repeatable property-test runner.
// On failure, prints the exact seed and instructions to replay via ENGINE_RULES_SEED.

export interface Rng {
  /** Uniform integer in [0, 2^32). */
  nextUint32(): number;
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number;
  /** Returns true with probability p (default 0.5). */
  bool(p?: number): boolean;
  /** Picks one element from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Returns a new array shuffled via Fisher-Yates. Does not mutate input. */
  shuffle<T>(items: readonly T[]): T[];
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  function nextUint32(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  }
  function next(): number {
    return nextUint32() / 0x1_0000_0000;
  }
  function int(min: number, max: number): number {
    if (max < min) throw new Error(`invalid range [${min}, ${max}]`);
    return min + (nextUint32() % (max - min + 1));
  }
  function bool(p = 0.5): boolean {
    return next() < p;
  }
  function pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error("cannot pick from empty array");
    return items[nextUint32() % items.length]!;
  }
  function shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = nextUint32() % (i + 1);
      const tmp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = tmp;
    }
    return copy;
  }
  return { nextUint32, next, int, bool, pick, shuffle };
}

export interface PropertyOptions {
  /** Base seed used when ENGINE_RULES_SEED is unset. */
  readonly baseSeed: number;
  /** Number of independent seeded runs. */
  readonly runs: number;
}

/**
 * Executes a seeded property test across `runs` seeds (or a single seed when ENGINE_RULES_SEED is set).
 * Any failure is re-thrown with the failing seed embedded in the error message so the run is repeatable.
 */
export function runSeededProperty(
  label: string,
  options: PropertyOptions,
  body: (rng: Rng, seed: number) => void,
): void {
  const override = process.env.ENGINE_RULES_SEED;
  const seeds: number[] =
    override !== undefined && override.trim() !== ""
      ? [Number.parseInt(override, 10) >>> 0]
      : Array.from({ length: options.runs }, (_, i) => (options.baseSeed + i * 7919) >>> 0);

  for (const seed of seeds) {
    const rng = createRng(seed);
    try {
      body(rng, seed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `[${label}] failed for seed=${seed} (replay with ENGINE_RULES_SEED=${seed}): ${detail}`,
        { cause: error },
      );
    }
  }
}
