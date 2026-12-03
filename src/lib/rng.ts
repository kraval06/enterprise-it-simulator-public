/**
 * Small deterministic PRNG (mulberry32) for ticket generation. Each generated ticket
 * gets its own generator seeded from (session seed, ticket ordinal), so a session
 * started with a known seed reproduces the same scenario/resource sequence — which is
 * what lets the test suite assert on generation without flakiness.
 */
export interface Rng {
  next(): number; // [0, 1)
  int(min: number, max: number): number; // inclusive
  pick<T>(items: readonly T[]): T;
  shuffle<T>(items: readonly T[]): T[];
}

export function createRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (items) => items[Math.floor(next() * items.length)],
    shuffle: (items) => {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
}

/** Derives the per-ticket seed for ticket number `ordinal` of a session. */
export function seedFor(sessionSeed: number, ordinal: number): number {
  return (Math.imul(sessionSeed ^ 0x9e3779b9, 31) + Math.imul(ordinal + 1, 0x85ebca6b)) >>> 0;
}

export function randomSeed(): number {
  return Math.floor(Math.random() * 2 ** 31);
}
