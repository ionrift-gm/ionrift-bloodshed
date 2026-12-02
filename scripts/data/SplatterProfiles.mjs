/**
 * SplatterProfiles: creature biology palettes (fluid blood/ichor & dry shrapnel),
 * non-linear hit severity weights, 3-tier scale profiles, and ionrift-library creature classification.
 */

import {
    MODULE_ID,
    SETTINGS,
    FLAGS,
    HIT_WEIGHT,
    SPLATTER_INTENSITY
} from "./constants.mjs";

export const BLOODLESS_TYPES = new Set([
    "construct",
    "elemental",
    "undead",
    "inanimate"
]);

export const INTANGIBLE_TYPES = new Set([
    "elemental",
    "inanimate",
    "incorporeal",
    "spirit",
    "ghost",
    "wraith",
    "specter",
    "shadow"
]);

export const CREATURE_TINTS = {
    ooze: 0x32CD32,
    plant: 0x228B22,
    aberration: 0x6A0DAD,
    fiend: 0x5C0000,
    celestial: 0xB91C1C,
    construct: 0x181C24,
    skeleton: 0xD6D3D1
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
 * Multi-tone PIXI palettes for fluid creatures and dry shrapnel creatures.
 */
export const PALETTES = {
    humanoid: {
        key: "humanoid",
        material: "fluid",
        dark: 0x7A0E18,
        primary: 0x9E1322,
        mid: 0xAC1726,
        bright: 0xC41E30
    },
    fiend: {
        key: "fiend",
        material: "fluid",
        dark: 0x140404,
        primary: 0x4C0509,
        mid: 0x991B1B,
        bright: 0xF97316
    },
    celestial: {
        key: "celestial",
        material: "fluid",
        dark: 0x450A0A,
        primary: 0x991B1B,
        mid: 0xD97706,
        bright: 0xFDE047
    },
    ooze: {
        key: "ooze",
        material: "fluid",
        dark: 0x062C12,
        primary: 0x15803D,
        mid: 0x22C55E,
        bright: 0xA3E635
    },
    aberration: {
        key: "aberration",
        material: "fluid",
        dark: 0x1E0836,
        primary: 0x581C87,
        mid: 0x9333EA,
        bright: 0xE879F9
    },
    plant: {
        key: "plant",
        material: "fluid",
        dark: 0x14280B,
        primary: 0x365314,
        mid: 0x65A30D,
        bright: 0xBEF264
    },
    construct: {
        key: "construct",
        material: "dry",
        dryKind: "construct",
        dark: 0x07090D,
        primary: 0x181C24,
        mid: 0x2D3545,
        bright: 0x94A3B8,
        glint: 0xCBD5E1
    },
    skeleton: {
        key: "skeleton",
        material: "dry",
        dryKind: "skeleton",
        dark: 0x090807,
        primary: 0x1C1917,
        mid: 0x57534E,
        bright: 0xD6D3D1,
        glint: 0xF5F5F4
    }
};

/**
 * Non-linear hit severity profiles calibrated in the Bloodshed workbench.
 */
export const WEIGHT_PROFILES = {
    [HIT_WEIGHT.GRAZE]: {
        key: HIT_WEIGHT.GRAZE,
        mult: 0.14,
        sliceCount: 0,
        fleckCount: 2,
        speedMult: 0.30,
        mistDensity: 0.0,
        isGraze: true
    },
    [HIT_WEIGHT.STANDARD]: {
        key: HIT_WEIGHT.STANDARD,
        mult: 0.36,
        sliceCount: 1,
        fleckCount: 5,
        speedMult: 0.48,
        mistDensity: 0.22,
        isGraze: false
    },
    [HIT_WEIGHT.HEAVY]: {
        key: HIT_WEIGHT.HEAVY,
        mult: 1.00,
        sliceCount: 2,
        fleckCount: 14,
        speedMult: 0.76,
        mistDensity: 0.60,
        isGraze: false
    },
    [HIT_WEIGHT.CRITICAL]: {
        key: HIT_WEIGHT.CRITICAL,
        mult: 2.00,
        sliceCount: 3,
        fleckCount: 28,
        speedMult: 1.00,
        mistDensity: 1.00,
        isGraze: false
    }
};

/**
 * 3-Tier Splatter Scale presets (Grounded / Visceral / Cinematic).
 */
export const SCALE_PROFILES = {
    [SPLATTER_INTENSITY.GROUNDED]: {
        key: SPLATTER_INTENSITY.GROUNDED,
        sliceLenMult: 1.75,
        velocityMult: 1.55,
        smearLenMult: 1.25,
        dropletMult: 1.10
    },
    [SPLATTER_INTENSITY.VISCERAL]: {
        key: SPLATTER_INTENSITY.VISCERAL,
        sliceLenMult: 2.50,
        velocityMult: 2.30,
        smearLenMult: 1.60,
        dropletMult: 1.28
    },
    [SPLATTER_INTENSITY.CINEMATIC]: {
        key: SPLATTER_INTENSITY.CINEMATIC,
        sliceLenMult: 3.45,
        velocityMult: 3.25,
        smearLenMult: 2.00,
        dropletMult: 1.50
    }
};

/**
 * Resolve scale profile from slider numeric value (`0.5`–`2.5`) or preset string (including legacy aliases).
 * - `0.5` matches Grounded
 * - `1.0` matches Visceral (default)
 * - `2.0` matches Cinematic (and scales smoothly up to `2.5`)
 * @param {number|string|Object} [val]
 * @returns {{key: string, scale: number, sliceLenMult: number, velocityMult: number, smearLenMult: number, dropletMult: number}}
 */
export function resolveScaleProfile(val) {
    if (val && typeof val === "object" && typeof val.sliceLenMult === "number") {
        return val;
    }
    if (val === SPLATTER_INTENSITY.GROUNDED || val === SPLATTER_INTENSITY.SUBTLE) {
        return { ...SCALE_PROFILES[SPLATTER_INTENSITY.GROUNDED], scale: 0.5 };
    }
    if (val === SPLATTER_INTENSITY.CINEMATIC || val === SPLATTER_INTENSITY.DRAMATIC) {
        return { ...SCALE_PROFILES[SPLATTER_INTENSITY.CINEMATIC], scale: 2.0 };
    }
    if (val === SPLATTER_INTENSITY.VISCERAL || val === SPLATTER_INTENSITY.MODERATE) {
        return { ...SCALE_PROFILES[SPLATTER_INTENSITY.VISCERAL], scale: 1.0 };
    }

    const num = typeof val === "number" ? val : Number.parseFloat(val);
    if (Number.isFinite(num)) {
        const s = Math.max(0.25, Math.min(3.0, num));
        const g = SCALE_PROFILES[SPLATTER_INTENSITY.GROUNDED];
        const v = SCALE_PROFILES[SPLATTER_INTENSITY.VISCERAL];
        const c = SCALE_PROFILES[SPLATTER_INTENSITY.CINEMATIC];

        if (s <= 1.0) {
            const t = (s - 0.5) / 0.5;
            return {
                key: s <= 0.65 ? SPLATTER_INTENSITY.GROUNDED : SPLATTER_INTENSITY.VISCERAL,
                scale: s,
                sliceLenMult: g.sliceLenMult + (v.sliceLenMult - g.sliceLenMult) * t,
                velocityMult: g.velocityMult + (v.velocityMult - g.velocityMult) * t,
                smearLenMult: g.smearLenMult + (v.smearLenMult - g.smearLenMult) * t,
                dropletMult: g.dropletMult + (v.dropletMult - g.dropletMult) * t
            };
        }

        const t = (s - 1.0) / 1.0;
        return {
            key: s >= 1.5 ? SPLATTER_INTENSITY.CINEMATIC : SPLATTER_INTENSITY.VISCERAL,
            scale: s,
            sliceLenMult: v.sliceLenMult + (c.sliceLenMult - v.sliceLenMult) * t,
            velocityMult: v.velocityMult + (c.velocityMult - v.velocityMult) * t,
            smearLenMult: v.smearLenMult + (c.smearLenMult - v.smearLenMult) * t,
            dropletMult: v.dropletMult + (c.dropletMult - v.dropletMult) * t
        };
    }

    return { ...SCALE_PROFILES[SPLATTER_INTENSITY.VISCERAL], scale: 1.0 };
}

/**
 * Resolve non-linear hit weight tier from explicit weight, critical flag, or HP loss ratio.
 * @param {Object} opts
 * @param {string} [opts.weight]
 * @param {boolean} [opts.isCritical]
 * @param {number} [opts.damageAmount]
 * @param {number} [opts.maxHp]
 * @param {number} [opts.intensity]
 * @returns {{key: string, mult: number, sliceCount: number, fleckCount: number, speedMult: number, mistDensity: number, isGraze: boolean}}
 */
export function resolveHitWeight(opts = {}) {
    if (opts.weight && WEIGHT_PROFILES[opts.weight]) {
        return WEIGHT_PROFILES[opts.weight];
    }
    if (opts.isCritical) {
        return WEIGHT_PROFILES[HIT_WEIGHT.CRITICAL];
    }
    if (typeof opts.damageAmount === "number" && typeof opts.maxHp === "number" && opts.maxHp > 0) {
        const ratio = opts.damageAmount / opts.maxHp;
        if (ratio < 0.08) return WEIGHT_PROFILES[HIT_WEIGHT.GRAZE];
        if (ratio < 0.22) return WEIGHT_PROFILES[HIT_WEIGHT.STANDARD];
        if (ratio < 0.45) return WEIGHT_PROFILES[HIT_WEIGHT.HEAVY];
        return WEIGHT_PROFILES[HIT_WEIGHT.CRITICAL];
    }
    if (typeof opts.intensity === "number") {
        if (opts.intensity <= 0.25) return WEIGHT_PROFILES[HIT_WEIGHT.GRAZE];
        if (opts.intensity <= 0.55) return WEIGHT_PROFILES[HIT_WEIGHT.STANDARD];
        if (opts.intensity >= 1.35) return WEIGHT_PROFILES[HIT_WEIGHT.CRITICAL];
    }
    return WEIGHT_PROFILES[HIT_WEIGHT.HEAVY];
}

/**
 * Pick a weighted color tone from a creature palette using the provided PRNG.
 * @param {Object} palette
 * @param {() => number} [rng=Math.random]
 * @returns {number}
 */
export function pickPaletteTone(palette, rng = Math.random) {
    const roll = rng();
    if (palette.material === "dry") {
        if (palette.dryKind === "skeleton") {
            if (roll < 0.38) return palette.dark;
            if (roll < 0.68) return palette.primary;
            if (roll < 0.86) return palette.mid;
            return palette.bright;
        }
        if (roll < 0.45) return palette.dark;
        if (roll < 0.80) return palette.primary;
        if (roll < 0.94) return palette.mid;
        return palette.bright;
    }
    if (palette.key === "fiend") {
        if (roll < 0.76) return palette.primary;
        return palette.mid;
    }
    if (roll < 0.80) return palette.primary;
    return palette.mid;
}

/**
 * Default configurable creature blood & debris archetypes (no new archetypes beyond the 8 core ones).
 */
export const CREATURE_BLOOD_ARCHETYPES = [
    {
        key: "humanoid",
        label: "Humanoid & Beast",
        subtitle: "Humans, ancestry folk, beasts, giants, dragons, and monstrosities.",
        material: "fluid",
        defaultHex: "#9e1322"
    },
    {
        key: "fiend",
        label: "Fiend & Fleshy Undead",
        subtitle: "Demons, devils, vampires, zombies, ghouls, and wights.",
        material: "fluid",
        defaultHex: "#4c0509"
    },
    {
        key: "celestial",
        label: "Celestial",
        subtitle: "Angels, archons, devas, solars, and pegasi.",
        material: "fluid",
        defaultHex: "#991b1b"
    },
    {
        key: "ooze",
        label: "Ooze & Slime",
        subtitle: "Slimes, jellies, puddings, and gelatinous cubes.",
        material: "fluid",
        defaultHex: "#15803d"
    },
    {
        key: "aberration",
        label: "Aberration",
        subtitle: "Beholders, mind flayers, aboleths, and star spawn.",
        material: "fluid",
        defaultHex: "#581c87"
    },
    {
        key: "plant",
        label: "Plant & Fungus",
        subtitle: "Blights, treants, myconids, and shambling mounds.",
        material: "fluid",
        defaultHex: "#365314"
    },
    {
        key: "construct",
        label: "Construct & Stone",
        subtitle: "Golems, automatons, animated armor, and gargoyles.",
        material: "dry",
        dryKind: "construct",
        defaultHex: "#181c24"
    },
    {
        key: "skeleton",
        label: "Skeleton & Bone",
        subtitle: "Skeletons, liches, demiliches, and mummies.",
        material: "dry",
        dryKind: "skeleton",
        defaultHex: "#d6d3d1"
    }
];

const _synthPaletteCache = new Map();
const MAX_SYNTH_CACHE = 64;

/**
 * Normalize a CSS `#rrggbb` or 24-bit integer color to `#rrggbb`.
 * @param {string|number|null|undefined} val
 * @param {string} [fallback="#9e1322"]
 * @returns {string}
 */
export function normalizeHexColor(val, fallback = "#9e1322") {
    if (typeof val === "number" && Number.isFinite(val)) {
        const clamped = Math.max(0, Math.min(0xFFFFFF, Math.round(val)));
        return `#${clamped.toString(16).padStart(6, "0")}`;
    }
    if (typeof val === "string") {
        const trimmed = val.trim().toLowerCase();
        if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
        if (/^#[0-9a-f]{3}$/.test(trimmed)) {
            return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
        }
    }
    return fallback;
}

function _rgbToInt(r, g, b) {
    const cr = Math.max(0, Math.min(255, Math.round(r)));
    const cg = Math.max(0, Math.min(255, Math.round(g)));
    const cb = Math.max(0, Math.min(255, Math.round(b)));
    return (cr << 16) | (cg << 8) | cb;
}

/**
 * Synthesize a 4-tone blood or dry shrapnel palette from a single `#rrggbb` color.
 * @param {string|number} hexInput
 * @param {"fluid"|"dry"} [material="fluid"]
 * @param {string} [key="custom"]
 * @param {string} [dryKind="construct"]
 * @returns {Object}
 */
export function synthesizePaletteFromHex(hexInput, material = "fluid", key = "custom", dryKind = "construct") {
    const hex = normalizeHexColor(hexInput, material === "dry" ? "#94a3b8" : "#9e1322");
    const cacheKey = `${material}:${dryKind}:${key}:${hex}`;
    const cached = _synthPaletteCache.get(cacheKey);
    if (cached) return cached;

    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    const primary = _rgbToInt(r, g, b);

    let result;
    if (material === "dry") {
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        if (luma > 180) {
            result = {
                key,
                material: "dry",
                dryKind,
                dark: _rgbToInt(r * 0.12, g * 0.12, b * 0.12),
                primary: _rgbToInt(r * 0.25, g * 0.25, b * 0.25),
                mid: _rgbToInt(r * 0.55, g * 0.55, b * 0.55),
                bright: primary,
                glint: _rgbToInt(r * 1.15 + 24, g * 1.15 + 24, b * 1.15 + 24)
            };
        } else {
            result = {
                key,
                material: "dry",
                dryKind,
                dark: _rgbToInt(r * 0.38, g * 0.38, b * 0.38),
                primary,
                mid: _rgbToInt(r * 1.18 + 16, g * 1.18 + 16, b * 1.18 + 16),
                bright: _rgbToInt(r * 1.45 + 38, g * 1.45 + 38, b * 1.45 + 38),
                glint: _rgbToInt(r * 1.65 + 58, g * 1.65 + 58, b * 1.65 + 58)
            };
        }
    } else {
        result = {
            key,
            material: "fluid",
            dark: _rgbToInt(r * 0.52, g * 0.52, b * 0.52),
            primary,
            mid: _rgbToInt(r * 1.16 + 10, g * 1.16 + 10, b * 1.16 + 10),
            bright: _rgbToInt(r * 1.38 + 28, g * 1.38 + 28, b * 1.38 + 28)
        };
    }

    if (_synthPaletteCache.size >= MAX_SYNTH_CACHE) {
        const firstKey = _synthPaletteCache.keys().next().value;
        _synthPaletteCache.delete(firstKey);
    }
    _synthPaletteCache.set(cacheKey, result);
    return result;
}

/**
 * Safely read world-level creature blood palette overrides from Foundry settings.
 * @returns {Record<string, {color?: string, muted?: boolean}>}
 */
export function getWorldPaletteOverrides() {
    try {
        const val = globalThis.game?.settings?.get?.(MODULE_ID, SETTINGS.BLOOD_PALETTE_OVERRIDES);
        if (val && typeof val === "object" && !Array.isArray(val)) return val;
    } catch {}
    return {};
}

function _readBloodshedFlag(doc, flagKey) {
    if (!doc) return undefined;
    if (typeof doc.getFlag === "function") {
        try {
            const val = doc.getFlag(MODULE_ID, flagKey);
            if (val !== undefined) return val;
        } catch {}
    }
    return doc.flags?.[MODULE_ID]?.[flagKey];
}

function _extractDocBloodOverride(doc) {
    if (!doc) return null;
    const rawMode = _readBloodshedFlag(doc, FLAGS.BLOOD_OVERRIDE);
    const mode = typeof rawMode === "string" ? rawMode.trim() : "";
    if (mode && mode !== "auto") {
        if (mode === "none") {
            return { mode: "none", color: null, explicit: true };
        }
        if (mode === "customFluid") {
            return {
                mode: "customFluid",
                color: normalizeHexColor(_readBloodshedFlag(doc, FLAGS.BLOOD_COLOR), "#9e1322"),
                explicit: true
            };
        }
        if (mode === "customDry") {
            return {
                mode: "customDry",
                color: normalizeHexColor(_readBloodshedFlag(doc, FLAGS.BLOOD_COLOR), "#94a3b8"),
                explicit: true
            };
        }
        if (mode in PALETTES) {
            return { mode, color: null, explicit: true };
        }
    }
    if (_readBloodshedFlag(doc, FLAGS.NO_SPLATTER)) {
        return { mode: "none", color: null, explicit: true };
    }
    return null;
}

/**
 * Read a token or prototype token's explicit blood override configuration.
 * Checks the placed token first, then optionally falls back to `actor.prototypeToken`.
 * @param {Token|TokenDocument|null} tokenOrDoc
 * @param {Actor|null} [actor=null]
 * @param {{fallbackToPrototype?: boolean}} [opts]
 * @returns {{mode: string, color: string|null, explicit: boolean}}
 */
export function readTokenBloodOverride(tokenOrDoc, actor = null, { fallbackToPrototype = true } = {}) {
    const doc = tokenOrDoc?.document ?? tokenOrDoc ?? actor?.token ?? null;
    const direct = _extractDocBloodOverride(doc);
    if (direct) return direct;

    if (fallbackToPrototype) {
        const proto = actor?.prototypeToken ?? doc?.actor?.prototypeToken ?? null;
        if (proto && proto !== doc) {
            const protoOvr = _extractDocBloodOverride(proto);
            if (protoOvr) return protoOvr;
        }
    }

    return { mode: "", color: null, explicit: false };
}

/**
 * Resolve palette object by biology key, supporting custom `fluid:#hex` / `dry:#hex`
 * keys as well as world-level creature archetype color overrides.
 * @param {string} [bioKey]
 * @returns {Object}
 */
export function resolvePalette(bioKey) {
    if (typeof bioKey === "string") {
        if (bioKey.startsWith("fluid:")) {
            return synthesizePaletteFromHex(bioKey.slice(6), "fluid", bioKey);
        }
        if (bioKey.startsWith("dry:")) {
            return synthesizePaletteFromHex(bioKey.slice(4), "dry", bioKey, "construct");
        }
        const worldOvr = getWorldPaletteOverrides()?.[bioKey];
        if (worldOvr?.color) {
            const base = PALETTES[bioKey] || PALETTES.humanoid;
            return synthesizePaletteFromHex(worldOvr.color, base.material, bioKey, base.dryKind || "construct");
        }
    }
    return PALETTES[bioKey] || PALETTES.humanoid;
}

/**
 * Mark proportions by creature bulk: Large and up get about half as many fluid marks at 1.5x size,
 * so a big token reads as heavy wounds rather than fine spray. Medium and smaller are unchanged.
 * Derived from the ring radius so live strikes and history replay agree.
 * @param {number} tokenRadius  Visual ring radius in canvas px
 * @param {number} [gridSize]   Grid size in canvas px; without one nothing is scaled
 * @returns {{countMult: number, sizeMult: number}}
 */
export function resolveBulkProfile(tokenRadius, gridSize = globalThis.canvas?.grid?.size) {
    if (!(gridSize > 0) || !(tokenRadius > 0)) return { countMult: 1, sizeMult: 1 };
    const squares = tokenRadius / (gridSize * 0.46);
    const t = Math.max(0, Math.min(1, squares - 1));
    return { countMult: 1 - 0.5 * t, sizeMult: 1 + 0.5 * t };
}

/**
 * Fluid drop sizes are tuned in canvas px on a 100px grid. On high-resolution grids they read as
 * fine mist next to the token, so grow them gently with grid size: 128px ~1.07x, 256px ~1.30x.
 * @param {number} [gridSize]  Grid size in canvas px; without one nothing is scaled
 * @returns {number}
 */
export function resolveGridDropScale(gridSize = globalThis.canvas?.grid?.size) {
    if (!(gridSize > 0)) return 1;
    return Math.max(0.85, Math.min(1.45, Math.pow(gridSize / 100, 0.28)));
}

/**
 * Compute droplet count for a damage type and intensity multiplier.
 * @param {string} type
 * @param {number} intensity
 * @param {() => number} [rng=Math.random]
 * @returns {number}
 */
export function getDropletCount(type, intensity, rng = Math.random) {
    const base = {
        slashing: 22,
        piercing: 16,
        bludgeoning: 26
    };
    return Math.max(1, Math.round((base[type] ?? 18) * intensity * (0.8 + rng() * 0.4)));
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
        ?? actor.system?.traits?.value?.find?.(t => BLOODLESS_TYPES.has(t) || t in CREATURE_TINTS)
        ?? null;
    return typeof raw === "string" ? raw.toLowerCase().trim() : null;
}

/**
 * Classify an Actor (and optional Token override) into a Bloodshed biology profile key,
 * respecting per-token/prototype overrides first, then world-level archetype suppression,
 * then ionrift-library's classifyCreature index and local fallback traits.
 *
 * Returns one of: "humanoid" | "fiend" | "celestial" | "ooze" | "aberration" |
 * "plant" | "construct" | "skeleton" | "incorporeal" | "fluid:#rrggbb" | "dry:#rrggbb"
 *
 * @param {Actor|null} actor
 * @param {Token|TokenDocument|null} [token=null]
 * @returns {string}
 */
export function resolveBiologyKey(actor, token = null) {
    const tokenOvr = readTokenBloodOverride(token, actor);
    if (tokenOvr.explicit) {
        if (tokenOvr.mode === "none") return "incorporeal";
        if (tokenOvr.mode === "customFluid") return `fluid:${tokenOvr.color}`;
        if (tokenOvr.mode === "customDry") return `dry:${tokenOvr.color}`;
        return tokenOvr.mode;
    }

    if (!actor) return "humanoid";

    const tokens = new Set();
    const sysType = resolveCreatureType(actor);
    if (sysType) tokens.add(sysType);

    const subtype = actor.system?.details?.type?.subtype;
    if (typeof subtype === "string" && subtype.trim()) {
        tokens.add(subtype.toLowerCase().trim());
    }

    const nameLower = String(actor.name ?? "").toLowerCase();
    for (const word of nameLower.split(/[^a-z0-9]+/)) {
        if (word) tokens.add(word);
    }

    // Query ionrift-library monster index if available
    try {
        const classifyFn = globalThis.game?.ionrift?.library?.classifyCreature;
        if (typeof classifyFn === "function") {
            const info = classifyFn(actor);
            if (info) {
                if (typeof info.id === "string") {
                    for (const part of info.id.toLowerCase().split(/[^a-z0-9]+/)) {
                        if (part) tokens.add(part);
                    }
                }
                if (typeof info.sound === "string") {
                    for (const part of info.sound.toLowerCase().split(/[^a-z0-9]+/)) {
                        if (part) tokens.add(part);
                    }
                }
                if (info.tags && typeof info.tags[Symbol.iterator] === "function") {
                    for (const t of info.tags) tokens.add(String(t).toLowerCase());
                }
                if (Array.isArray(info.cascade)) {
                    for (const c of info.cascade) tokens.add(String(c).toLowerCase());
                }
            }
        }
    } catch {
        // Fallback to local traits if library classifier is unavailable
    }

    const hasAny = list => list.some(k => tokens.has(k));

    let autoKey = "humanoid";
    // 1. Constructs, animated armor, golems, and solid metal/earth/stone elementals -> Dry obsidian/slag shrapnel & metallic scratches
    if (hasAny(["construct", "golem", "automaton", "clockwork", "warforged", "modron", "animated", "statue", "gargoyle", "metal", "ferrous", "iron", "steel", "earth", "stone", "rock", "crystal", "mineral"])) {
        autoKey = "construct";
    } else if (hasAny(["ghost", "wraith", "specter", "spectre", "banshee", "poltergeist", "shadow", "spirit", "incorporeal", "ethereal", "elemental", "inanimate"])) {
        // 2. Intangible / incorporeal spirits & fluid/gaseous/energy elementals produce neither blood nor solid shrapnel
        autoKey = "incorporeal";
    } else if (hasAny(["skeleton", "skeletal", "skull", "lich", "demilich", "bone", "boneless", "mummy"])) {
        // 3. Skeletal / Bone Undead -> Dry bone/charred shrapnel & fracture cracks
        autoKey = "skeleton";
    } else if (tokens.has("undead") && !hasAny(["zombie", "vampire", "ghoul", "ghast", "wight", "spawn", "flesh", "blood"])) {
        autoKey = "skeleton";
    } else if (hasAny(["ooze", "slime", "jelly", "pudding", "cube"])) {
        // 4. Distinct fluid biologies
        autoKey = "ooze";
    } else if (hasAny(["aberration", "beholder", "illithid", "mindflayer", "aboleth", "chuul", "starspawn", "eldritch"])) {
        autoKey = "aberration";
    } else if (hasAny(["celestial", "angel", "archon", "deva", "planetar", "solar", "pegasus", "unicorn", "couatl"])) {
        autoKey = "celestial";
    } else if (hasAny(["fiend", "demon", "devil", "daemon", "yugoloth", "hellhound", "imp", "balor", "pitfiend", "succubus", "incubus", "zombie", "vampire", "ghoul", "ghast", "wight"])) {
        autoKey = "fiend";
    } else if (hasAny(["plant", "blight", "treant", "myconid", "shambling", "fungus", "mushroom", "vine"])) {
        autoKey = "plant";
    }

    const worldOvr = getWorldPaletteOverrides()?.[autoKey];
    if (worldOvr?.muted === true) return "incorporeal";

    return autoKey;
}

/**
 * Extract normalized creature size code ("tiny" | "sm" | "med" | "lg" | "huge" | "grg")
 * from an Actor across PF2e, D&D 5e, and generic systems.
 * @param {Actor|null} actor
 * @returns {string}
 */
export function resolveCreatureSize(actor) {
    if (!actor) return "med";
    const raw = actor.system?.traits?.size?.value
        ?? actor.system?.traits?.size
        ?? actor.system?.size
        ?? actor.size
        ?? "med";
    if (typeof raw !== "string") return "med";
    const s = raw.toLowerCase().trim();
    if (s === "tiny" || s === "fine" || s === "diminutive") return "tiny";
    if (s === "sm" || s === "small") return "sm";
    if (s === "lg" || s === "large") return "lg";
    if (s === "huge") return "huge";
    if (s === "grg" || s === "gargantuan" || s === "colossal") return "grg";
    return "med";
}

/**
 * Compute the visual token ring radius in canvas pixels, accounting for Small/Tiny
 * creatures rendered inside a 1x1 grid square (e.g. PF2e Kobolds with 0.8 texture scale)
 * as well as explicit token texture scale and circular token frame padding.
 * @param {Object|null} token
 * @param {Actor|null} [actor=null]
 * @param {number} [fallbackW=100]
 * @param {number} [fallbackH=100]
 * @returns {number}
 */
export function resolveVisualTokenRadius(token, actor = null, fallbackW = 100, fallbackH = 100) {
    const doc = token?.document ?? token;
    const resolvedActor = actor ?? token?.actor ?? doc?.actor ?? null;
    const w = token?.w ?? token?.bounds?.width ?? fallbackW;
    const h = token?.h ?? token?.bounds?.height ?? fallbackH;
    const boxRadius = Math.max(w, h, 64) / 2;

    const gridW = Number(doc?.width ?? 1) || 1;
    const size = resolveCreatureSize(resolvedActor);

    // Visual circular ring ratio relative to the square grid cell half-width
    let sizeRingRatio = 0.92;
    if (size === "tiny") {
        sizeRingRatio = gridW >= 1 ? 0.58 : 0.86;
    } else if (size === "sm") {
        sizeRingRatio = gridW >= 1 ? 0.78 : 0.88;
    } else if (size === "lg" || size === "huge" || size === "grg") {
        sizeRingRatio = 0.94;
    }

    const scaleX = Math.abs(Number(doc?.texture?.scaleX ?? 1)) || 1;
    const scaleY = Math.abs(Number(doc?.texture?.scaleY ?? 1)) || 1;
    const texScale = Math.min(scaleX, scaleY);
    const texRingRatio = texScale < 1.0 ? (texScale * 0.96) : 1.0;

    const effectiveRatio = Math.max(0.45, Math.min(sizeRingRatio, texRingRatio));
    return boxRadius * effectiveRatio;
}

