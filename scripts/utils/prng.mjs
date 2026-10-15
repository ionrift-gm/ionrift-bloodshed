/**
 * Deterministic 32-bit PRNG (Mulberry32) for synchronized splatter generation
 * and instant closed-form scene restoration on client refresh.
 */

/**
 * Generate a random 32-bit unsigned integer seed.
 * @returns {number}
 */
export function generateSeed() {
    return (Math.random() * 0xFFFFFFFF) >>> 0 || 1;
}

/**
 * Create a seeded pseudo-random number generator returning values in [0, 1).
 * @param {number} [seed]
 * @returns {() => number}
 */
export function createSeededRng(seed) {
    if (typeof seed !== "number" || !Number.isFinite(seed)) {
        return Math.random;
    }
    let a = (seed >>> 0) || 1;
    return function rng() {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
