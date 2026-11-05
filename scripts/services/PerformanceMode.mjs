/**
 * PerformanceMode: per-client effect budgets for Ionrift Bloodshed.
 *
 * Reduced mode trims the costs that scale with weak hardware: full-screen
 * backdrop blur, `#board` sway, shake amplitude, droplet count, floor decal
 * texture size, and how long water seepage keeps the water layer redrawing.
 */

import {
    MODULE_ID,
    SETTINGS,
    PERFORMANCE_MODE,
    MAX_ACTIVE_PARTICLES,
    SHORE_SEEPAGE_DURATION_MS
} from "../data/constants.mjs";

export const REDUCED_PARTICLE_BUDGET = 60;
export const REDUCED_SHAKE_SCALE = 0.5;
/** Texels per floor decal layer in Reduced mode (two RGBA layers, so ~48 MB total). */
export const REDUCED_DECAL_TEXEL_BUDGET = 6_000_000;
/** Reduced mode accepts softer stains on very large scenes to keep GPU memory down. */
export const REDUCED_DECAL_MIN_RESOLUTION = 0.35;
export const REDUCED_SEEPAGE_DURATION_MS = 120000;

/**
 * @returns {string} PERFORMANCE_MODE value for this client
 */
export function getPerformanceMode() {
    try {
        const val = game.settings.get(MODULE_ID, SETTINGS.PERFORMANCE_MODE);
        return val === PERFORMANCE_MODE.REDUCED ? PERFORMANCE_MODE.REDUCED : PERFORMANCE_MODE.FULL;
    } catch {
        return PERFORMANCE_MODE.FULL;
    }
}

/** @returns {boolean} */
export function isReducedEffects() {
    return getPerformanceMode() === PERFORMANCE_MODE.REDUCED;
}

/** @returns {number} Maximum simultaneous in-flight droplets on this client */
export function getParticleBudget() {
    return isReducedEffects() ? REDUCED_PARTICLE_BUDGET : MAX_ACTIVE_PARTICLES;
}

/** @returns {number} Multiplier applied to camera shake strength and rotation */
export function getShakeScale() {
    return isReducedEffects() ? REDUCED_SHAKE_SCALE : 1.0;
}

/** @returns {number|undefined} Texel budget override for floor decal layers, or undefined for the default */
export function getDecalTexelBudget() {
    return isReducedEffects() ? REDUCED_DECAL_TEXEL_BUDGET : undefined;
}

/** @returns {number|undefined} Floor decal resolution floor override, or undefined for the default */
export function getDecalMinResolution() {
    return isReducedEffects() ? REDUCED_DECAL_MIN_RESOLUTION : undefined;
}

/** @returns {number} Upper bound on a shoreline seepage lifetime in ms */
export function getSeepageMaxDurationMs() {
    return isReducedEffects() ? REDUCED_SEEPAGE_DURATION_MS : SHORE_SEEPAGE_DURATION_MS;
}
