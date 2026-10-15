/**
 * SplatterProfiles: damage-type ballistics, elemental tints, and creature biology profiles.
 */

export const BLOODLESS_TYPES = new Set([
    "construct",
    "elemental",
    "undead",
    "inanimate"
]);

export const CREATURE_TINTS = {
    ooze: 0x32CD32,
    plant: 0x228B22,
    aberration: 0x6A0DAD,
    fiend: 0x5C0000,
    celestial: 0xFFD700
};

export const ELEMENTAL_TINTS = {
    fire: 0xFF4500,
    acid: 0x32CD32,
    poison: 0x228B22,
    necrotic: 0x2F0040,
    radiant: 0xFFD700,
    cold: 0x87CEEB,
    lightning: 0x00BFFF,
    thunder: 0x708090,
    psychic: 0xDA70D6,
    force: 0x9370DB
};

export const DEFAULT_BLOOD_TINT = 0x8B0000;

/**
 * Compute droplet count for a damage type and intensity multiplier.
 * @param {string} type
 * @param {number} intensity
 * @returns {number}
 */
export function getDropletCount(type, intensity) {
    const base = {
        slashing: 22,
        piercing: 14,
        bludgeoning: 30
    };
    return Math.round((base[type] ?? 18) * intensity * (0.8 + Math.random() * 0.4));
}

/**
 * Resolve ballistic spread parameters for a damage type.
 * @param {string} type
 * @returns {{arc: number, baseSpeed: number, speedVariance: number}}
 */
export function getSpreadPattern(type) {
    switch (type) {
        case "slashing":
            return { arc: Math.PI * 0.9, baseSpeed: 2.5, speedVariance: 2.0 };
        case "piercing":
            return { arc: Math.PI * 0.25, baseSpeed: 3.5, speedVariance: 2.0 };
        case "bludgeoning":
            return { arc: Math.PI * 1.4, baseSpeed: 1.5, speedVariance: 2.5 };
        default:
            return { arc: Math.PI * 0.6, baseSpeed: 2.0, speedVariance: 2.0 };
    }
}

/**
 * Resolve particle tint colour from damage type and creature biology.
 * @param {string} damageType
 * @param {string|null} creatureType
 * @returns {number}
 */
export function resolveSplatterTint(damageType, creatureType) {
    if (ELEMENTAL_TINTS[damageType]) return ELEMENTAL_TINTS[damageType];
    if (creatureType && CREATURE_TINTS[creatureType]) return CREATURE_TINTS[creatureType];
    return DEFAULT_BLOOD_TINT;
}

/**
 * Extract normalized creature type from an Actor document across systems.
 * @param {Actor|null} actor
 * @returns {string|null}
 */
export function resolveCreatureType(actor) {
    if (!actor) return null;
    const raw = actor.system?.details?.type?.value
        ?? actor.system?.details?.creatureType
        ?? actor.system?.traits?.traits?.value?.find?.(t => BLOODLESS_TYPES.has(t) || t in CREATURE_TINTS)
        ?? null;
    return typeof raw === "string" ? raw.toLowerCase().trim() : null;
}
