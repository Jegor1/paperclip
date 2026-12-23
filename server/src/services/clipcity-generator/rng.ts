// Vendored from Jegor1/clipcity packages/generator/src/rng.ts @ 7f2e67e. Do not edit here: change it in clipcity and copy it again.
/** Deterministic PRNG: the seed string is hashed (FNV-1a) into a mulberry32 state. */
export function hashSeed(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function mulberry32(state: number): () => number {
  let a = state >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const rngFor = (seed: string, stream: string) => mulberry32(hashSeed(`${seed}/${stream}`));
