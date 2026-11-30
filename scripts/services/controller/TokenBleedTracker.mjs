/**
 * TokenBleedTracker: tracks per-token fresh wound bleeding, continuous distance and
 * round/time stemming, healing staunching, and 0 HP downed drag bleed reservoirs.
 */

import {
    HIT_WEIGHT,
    TRAIL_STATE,
    MAX_DOWNED_DRAG_SQUARES
} from "../../data/constants.mjs";
import {
    hasManagedActorWounds,
    getActorWounds
} from "../ActorWoundService.mjs";
import {
    _readActorHp,
    _readActorMaxHp
} from "./CombatStrikeResolver.mjs";

const MAX_SEEN_SEEDS = 16;
const BLEED_FLOOR = 0.04;
const OUT_OF_COMBAT_GRACE_MS = 15_000;
const OUT_OF_COMBAT_CLOT_MS = 30_000;
const DOWNED_GRACE_MS = 60_000;
const DOWNED_CLOT_MS = 180_000;

/**
 * @type {Map<string, {
 *   freshBleed: number,
 *   freshDeparture: boolean,
 *   decayPerSquare: number,
 *   downedBleed: number,
 *   lastUpdatedMs: number,
 *   seenSeeds: Set<number>
 * }>}
 */
const _tokenBleedMap = new Map();

/** @type {Map<string, number>} combatId -> last processed round */
const _lastCombatRoundById = new Map();

function _getOrCreateEntry(tokenId, nowMs) {
    let entry = _tokenBleedMap.get(tokenId);
    if (!entry) {
        entry = {
            freshBleed: 0,
            freshDeparture: false,
            decayPerSquare: 0,
            downedBleed: 0,
            lastUpdatedMs: nowMs,
            seenSeeds: new Set()
        };
        _tokenBleedMap.set(tokenId, entry);
    }
    return entry;
}

function _recordSeenSeed(entry, seed) {
    if (seed === null || seed === undefined) return true;
    if (entry.seenSeeds.has(seed)) return false;
    entry.seenSeeds.add(seed);
    if (entry.seenSeeds.size > MAX_SEEN_SEEDS) {
        const oldest = entry.seenSeeds.values().next().value;
        entry.seenSeeds.delete(oldest);
    }
    return true;
}

/**
 * Record fresh strike bleeding on a token (deduplicated by strike seed).
 * Graze hits do not ignite a fresh trail; standard, heavy, and critical hits do.
 * @param {string} tokenId
 * @param {Object} [opts]
 * @param {string} [opts.weightKey]
 * @param {number|null} [opts.newHp]
 * @param {number|null} [opts.seed]
 * @param {number} [opts.nowMs]
 * @returns {Object|null}
 */
export function recordTokenStrikeBleed(tokenId, { weightKey, newHp, seed = null, nowMs = Date.now() } = {}) {
    if (!tokenId) return null;
    const entry = _getOrCreateEntry(tokenId, nowMs);
    if (!_recordSeenSeed(entry, seed)) return entry;

    if (typeof newHp === "number" && newHp <= 0) {
        entry.downedBleed = 1.0;
        entry.freshBleed = 1.0;
        entry.decayPerSquare = 0.16;
        entry.freshDeparture = true;
        entry.lastUpdatedMs = nowMs;
        return entry;
    }

    let boost = 0;
    let rate = 0;
    switch (weightKey) {
        case HIT_WEIGHT.GRAZE:
            return entry;
        case HIT_WEIGHT.STANDARD:
            boost = 0.48;
            rate = 0.17;
            break;
        case HIT_WEIGHT.HEAVY:
            boost = 0.80;
            rate = 0.14;
            break;
        case HIT_WEIGHT.CRITICAL:
            boost = 1.00;
            rate = 0.10;
            break;
        default:
            boost = 0.48;
            rate = 0.17;
            break;
    }

    entry.freshBleed = Math.min(
        1.0,
        Math.max(entry.freshBleed, boost) + Math.min(entry.freshBleed, boost) * 0.35
    );
    entry.decayPerSquare = entry.decayPerSquare > 0 ? Math.min(entry.decayPerSquare, rate) : rate;
    entry.freshDeparture = true;
    entry.lastUpdatedMs = nowMs;
    return entry;
}

/**
 * Immediately staunch fresh and downed bleed reservoirs on healing, Treat Wounds, or rest.
 * @param {Actor|null} [actor=null]
 * @param {Token|null} [token=null]
 */
export function staunchBleedForActorOrToken(actor = null, token = null) {
    const clearEntry = (id) => {
        if (!id) return;
        const entry = _tokenBleedMap.get(id);
        if (!entry) return;
        entry.freshBleed = 0;
        entry.freshDeparture = false;
        entry.downedBleed = 0;
    };

    clearEntry(token?.id ?? token?.document?.id);

    const placeables = globalThis.canvas?.tokens?.placeables;
    if (actor && Array.isArray(placeables)) {
        for (const tok of placeables) {
            if (!tok?.id) continue;
            if (tok.actor === actor || (actor.id && tok.actor?.id === actor.id)) {
                clearEntry(tok.id);
            }
        }
    }
}

/**
 * Decay active bleed reservoirs when combat advances to a new round.
 * @param {Combat} combat
 */
export function advanceCombatBleedDecay(combat) {
    if (!combat?.started || typeof combat.round !== "number") return;
    const cid = combat.id ?? "active";
    const prev = _lastCombatRoundById.get(cid);
    _lastCombatRoundById.set(cid, combat.round);

    if (typeof prev !== "number" || combat.round <= prev) return;
    const rounds = combat.round - prev;

    for (const entry of _tokenBleedMap.values()) {
        entry.freshBleed = Math.max(0, entry.freshBleed - 0.28 * rounds);
        if (entry.freshBleed <= BLEED_FLOOR) {
            entry.freshBleed = 0;
            entry.freshDeparture = false;
        }
        entry.downedBleed = Math.max(0, entry.downedBleed - 0.15 * rounds);
        if (entry.downedBleed <= BLEED_FLOOR) {
            entry.downedBleed = 0;
        }
    }
}

/**
 * Decay active bleed reservoirs when world time advances.
 * @param {number} dtSeconds
 */
export function advanceWorldTimeBleedDecay(dtSeconds) {
    const dt = Number(dtSeconds) || 0;
    if (dt <= 0) return;

    for (const entry of _tokenBleedMap.values()) {
        entry.freshBleed = Math.max(0, entry.freshBleed - dt / 24);
        if (entry.freshBleed <= BLEED_FLOOR) {
            entry.freshBleed = 0;
        }
        entry.downedBleed = Math.max(0, entry.downedBleed - dt / 120);
        if (entry.downedBleed <= BLEED_FLOOR) {
            entry.downedBleed = 0;
        }
        if (entry.freshBleed <= BLEED_FLOOR && entry.downedBleed <= BLEED_FLOOR) {
            entry.freshDeparture = false;
        }
    }
}

/**
 * Evaluate and consume bleed budget for a single token movement segment.
 * Returns null if no trail should be emitted (uninjured/stemmed, or a 0 HP GM cross-map drag).
 * @param {string} tokenId
 * @param {Actor|null} actor
 * @param {number} distPx
 * @param {number} [gridSize=100]
 * @param {Object} [opts]
 * @returns {Object|null}
 */
export function consumeTrailBleedForMove(tokenId, actor, distPx, gridSize = 100, {
    nowMs = Date.now(),
    inCombat = false,
    tokenObj = null
} = {}) {
    if (!tokenId) return null;
    const hp = _readActorHp(actor);
    const maxHp = _readActorMaxHp(actor);
    if (typeof hp !== "number" || typeof maxHp !== "number" || maxHp <= 0) return null;

    const effGrid = Math.max(32, Number(gridSize) || 100);
    const squares = distPx / effGrid;

    // 1. 0 HP downed / unconscious / corpse drag
    if (hp <= 0) {
        if (squares > MAX_DOWNED_DRAG_SQUARES) return null;

        let entry = _tokenBleedMap.get(tokenId);
        if (!entry) {
            if (hasManagedActorWounds(tokenObj ?? tokenId) && getActorWounds(actor, tokenObj).length === 0) {
                return null;
            }
            entry = _getOrCreateEntry(tokenId, nowMs);
            entry.freshBleed = 0.85;
            entry.downedBleed = 0.85;
            entry.decayPerSquare = 0.16;
            entry.freshDeparture = true;
        }

        if (!inCombat && (nowMs - entry.lastUpdatedMs) > DOWNED_GRACE_MS) {
            const elapsed = nowMs - entry.lastUpdatedMs - DOWNED_GRACE_MS;
            entry.downedBleed = Math.max(0, entry.downedBleed - elapsed / DOWNED_CLOT_MS);
        }
        if (entry.downedBleed <= BLEED_FLOOR) {
            entry.downedBleed = 0;
            entry.freshDeparture = false;
            return null;
        }

        const rate = entry.decayPerSquare || 0.16;
        const b0 = entry.downedBleed;
        const b1 = Math.max(0, b0 - squares * rate);
        const fadeDistPx = Math.round((b0 / rate) * effGrid);
        const wasFreshDep = Boolean(entry.freshDeparture);

        entry.downedBleed = b1 <= BLEED_FLOOR ? 0 : b1;
        entry.freshBleed = entry.downedBleed;
        entry.freshDeparture = false;
        entry.lastUpdatedMs = nowMs;

        return {
            trailState: TRAIL_STATE.DOWNED,
            bleedStart: Number(b0.toFixed(3)),
            bleedEnd: Number(b1.toFixed(3)),
            baselineBleed: 0,
            fadeDistPx,
            freshDeparture: wasFreshDep,
            isDrag: true,
            includeRestPool: false
        };
    }

    // 2. Living combatant movement
    const entry = _tokenBleedMap.get(tokenId);
    if (entry && !inCombat && (nowMs - entry.lastUpdatedMs) > OUT_OF_COMBAT_GRACE_MS) {
        const elapsed = nowMs - entry.lastUpdatedMs - OUT_OF_COMBAT_GRACE_MS;
        entry.freshBleed = Math.max(0, entry.freshBleed - elapsed / OUT_OF_COMBAT_CLOT_MS);
        if (entry.freshBleed <= BLEED_FLOOR) {
            entry.freshBleed = 0;
            entry.freshDeparture = false;
        }
    }

    const ratio = hp / maxHp;
    let trailState;
    let baseline;
    if (ratio > 0.50) {
        trailState = TRAIL_STATE.FRESH;
        baseline = 0;
    } else if (ratio >= 0.25) {
        trailState = TRAIL_STATE.BLOODIED;
        baseline = 0.16;
    } else {
        trailState = TRAIL_STATE.NEAR_DEATH;
        baseline = 0.38;
    }

    const f0 = entry ? entry.freshBleed : 0;
    if (f0 <= BLEED_FLOOR && baseline <= 0) return null;

    const rate = entry?.decayPerSquare || (ratio < 0.25 ? 0.11 : 0.16);
    const f1 = Math.max(0, f0 - squares * rate);
    const b0 = Math.min(1.0, baseline + f0 * (1.0 - baseline * 0.55));
    const b1 = Math.min(1.0, baseline + f1 * (1.0 - baseline * 0.55));
    const fadeDistPx = f0 > BLEED_FLOOR ? Math.round((f0 / rate) * effGrid) : 0;
    const wasFreshDep = Boolean(entry?.freshDeparture && f0 >= 0.12);

    if (entry) {
        entry.freshBleed = f1 <= BLEED_FLOOR ? 0 : f1;
        entry.freshDeparture = false;
        entry.lastUpdatedMs = nowMs;
    }

    return {
        trailState,
        bleedStart: Number(b0.toFixed(3)),
        bleedEnd: Number(b1.toFixed(3)),
        baselineBleed: baseline,
        fadeDistPx,
        freshDeparture: wasFreshDep,
        isDrag: false,
        includeRestPool: trailState === TRAIL_STATE.NEAR_DEATH
    };
}

/**
 * Read a shallow snapshot of a token's current bleed tracker state.
 * @param {string} tokenId
 * @returns {Object|null}
 */
export function getTokenBleedState(tokenId) {
    const entry = _tokenBleedMap.get(tokenId);
    if (!entry) return null;
    return {
        freshBleed: entry.freshBleed,
        freshDeparture: entry.freshDeparture,
        decayPerSquare: entry.decayPerSquare,
        downedBleed: entry.downedBleed,
        lastUpdatedMs: entry.lastUpdatedMs
    };
}

/**
 * Remove bleed tracking for a deleted token.
 * @param {string} tokenId
 */
export function clearTokenBleed(tokenId) {
    if (tokenId) _tokenBleedMap.delete(tokenId);
}

/**
 * Clear all tracked token bleed and combat round state (teardown / scene clear).
 */
export function resetTokenBleedTracker() {
    _tokenBleedMap.clear();
    _lastCombatRoundById.clear();
}
