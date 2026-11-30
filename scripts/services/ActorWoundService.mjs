/**
 * ActorWoundService: persists token wound/blood marks across scenes on linked Actors,
 * applies gradual decay over scene transitions and world time advancement, and
 * cleans marks partially on a Short Rest or fully on a Long Rest.
 */

import {
    MODULE_ID,
    FLAGS,
    HIT_WEIGHT,
    MAX_ACTOR_WOUNDS,
    WORLD_TIME_DECAY_STEP_SECONDS
} from "../data/constants.mjs";
import {
    resolveBiologyKey,
    resolvePalette,
    resolveHitWeight,
    resolveVisualTokenRadius
} from "../data/SplatterProfiles.mjs";
import { rollSlashSwingTheta } from "../models/SplatterParticle.mjs";
import {
    stampTokenOverlay,
    mopUpTokenOverlayMarks,
    clearTokenOverlay,
    getTokenOverlayStampKeys,
    shouldTokenSplatter,
    syncTokenOverlayRotation
} from "./SplatterService.mjs";
import { createSeededRng } from "../utils/prng.mjs";

const REST_DEDUP_MS = 3000;
const HEAL_DEDUP_MS = 150;

/** @type {Map<string, {ts: number, restType: string}>} actorId -> recent rest clean metadata */
const _recentRestCleans = new Map();

/** @type {Map<string, number>} actorKey -> timestamp of last heal mop-up */
const _recentHealMops = new Map();

/** @type {number} Accumulated world-time seconds for sub-step time progression */
let _accumulatedWorldSeconds = 0;

/**
 * Downgrade a hit weight key by one severity step.
 * Returns null when a graze is stepped down (fully worn off).
 * @param {string} weightKey
 * @returns {string|null}
 */
export function stepDownWoundWeight(weightKey) {
    switch (weightKey) {
        case HIT_WEIGHT.CRITICAL:
            return HIT_WEIGHT.HEAVY;
        case HIT_WEIGHT.HEAVY:
            return HIT_WEIGHT.STANDARD;
        case HIT_WEIGHT.STANDARD:
            return HIT_WEIGHT.GRAZE;
        case HIT_WEIGHT.GRAZE:
        default:
            return null;
    }
}

/**
 * Apply gradual time/travel decay to an array of wound records (oldest first).
 * Light/standard wounds flake off; heavy/critical wounds step down in severity first.
 * @param {Array<Object>} wounds
 * @param {number} [steps=1]
 * @returns {Array<Object>}
 */
export function decayWoundRecords(wounds, steps = 1) {
    if (!Array.isArray(wounds) || wounds.length === 0) return [];
    const next = wounds.map(w => ({ ...w }));
    const totalSteps = Math.max(0, Math.floor(Number(steps) || 0));

    for (let s = 0; s < totalSteps && next.length > 0; s++) {
        const oldest = next[0];
        const wt = oldest?.wt || HIT_WEIGHT.STANDARD;
        if (wt === HIT_WEIGHT.CRITICAL) {
            oldest.wt = HIT_WEIGHT.HEAVY;
        } else if (wt === HIT_WEIGHT.HEAVY) {
            oldest.wt = HIT_WEIGHT.STANDARD;
        } else {
            next.shift();
        }
    }

    return next;
}

/**
 * Reduce wound records when an actor receives healing ("mop up" 1–2 blood marks),
 * while ALWAYS retaining at least 1 residual blood mark so even a fully healed
 * combatant still shows dried blood until a rest or manual clean.
 * @param {Array<Object>} wounds
 * @param {number} [healAmount=1]
 * @param {number|null} [maxHp=null]
 * @returns {Array<Object>}
 */
export function reduceWoundRecordsForHealing(wounds, healAmount = 1, maxHp = null, options = {}) {
    if (!Array.isArray(wounds) || wounds.length === 0) return [];
    const ratio = (typeof maxHp === "number" && maxHp > 0 && typeof healAmount === "number" && healAmount > 0)
        ? (healAmount / maxHp)
        : 0.25;
    const targetRemove = ratio >= 0.20 ? 2 : 1;
    const removeCount = Math.min(targetRemove, Math.max(0, wounds.length - 1));
    const remaining = wounds.slice(removeCount).map(w => ({ ...w, dried: true }));

    if (remaining.length > 0) {
        if (options?.fullHeal) {
            for (const w of remaining) {
                const curWt = w.wt || HIT_WEIGHT.STANDARD;
                if (curWt === HIT_WEIGHT.CRITICAL || curWt === HIT_WEIGHT.HEAVY) {
                    w.wt = HIT_WEIGHT.GRAZE;
                } else {
                    w.wt = stepDownWoundWeight(curWt) || HIT_WEIGHT.GRAZE;
                }
            }
        } else {
            const rank = {
                [HIT_WEIGHT.GRAZE]: 0,
                [HIT_WEIGHT.STANDARD]: 1,
                [HIT_WEIGHT.HEAVY]: 2,
                [HIT_WEIGHT.CRITICAL]: 3
            };
            let heaviestIdx = 0;
            for (let i = 1; i < remaining.length; i++) {
                if ((rank[remaining[i].wt] ?? 1) >= (rank[remaining[heaviestIdx].wt] ?? 1)) {
                    heaviestIdx = i;
                }
            }
            const curWt = remaining[heaviestIdx].wt || HIT_WEIGHT.STANDARD;
            remaining[heaviestIdx].wt = stepDownWoundWeight(curWt) || HIT_WEIGHT.GRAZE;
        }
    }

    return remaining;
}

/**
 * Clean an array of wound records for a Short Rest (partial clean) or Long Rest (full clean).
 * - Long Rest: removes 100% of wounds.
 * - Short Rest: removes the oldest half of wounds, downgrades remaining wounds by one tier,
 *   and converts them to dried battle stains (`dried: true`), retaining at least 1 dried stain
 *   until a Long Rest (camp) or water washoff.
 * @param {Array<Object>} wounds
 * @param {"short"|"long"} [restType="long"]
 * @returns {Array<Object>}
 */
export function cleanWoundRecordsForRest(wounds, restType = "long") {
    if (restType === "long") return [];
    if (!Array.isArray(wounds) || wounds.length === 0) return [];

    if (wounds.length === 1) {
        const only = { ...wounds[0], dried: true };
        if (only.wt === HIT_WEIGHT.CRITICAL) {
            only.wt = HIT_WEIGHT.STANDARD;
            return [only];
        }
        only.wt = HIT_WEIGHT.GRAZE;
        return [only];
    }

    const removeCount = Math.min(Math.ceil(wounds.length / 2), wounds.length - 1);
    const remaining = wounds.slice(removeCount).map(w => {
        const copy = { ...w, dried: true };
        const downgraded = stepDownWoundWeight(copy.wt || HIT_WEIGHT.STANDARD);
        copy.wt = downgraded || HIT_WEIGHT.GRAZE;
        return copy;
    });
    return remaining;
}

/**
 * Resolve the persistent Actor document for a token or actor.
 * Returns null for explicitly unlinked tokens (`actorLink === false`) so template
 * monsters do not share wound state across separate copies or scenes.
 * @param {Actor|null} actor
 * @param {Token|TokenDocument|null} [token=null]
 * @returns {Actor|null}
 */
export function resolvePersistentActor(actor, token = null) {
    const doc = token?.document ?? (token?.actorLink !== undefined ? token : actor?.token);
    if (doc && doc.actorLink === false) return null;

    const baseId = actor?.id ?? doc?.actorId ?? token?.actor?.id;
    if (baseId && game?.actors?.get) {
        const worldActor = game.actors.get(baseId);
        if (worldActor) return worldActor;
    }

    const candidate = actor ?? token?.actor ?? doc?.actor ?? null;
    if (!candidate) return null;
    if (candidate.isToken === true && doc?.actorLink === false) return null;
    return candidate;
}

/**
 * Read the persisted wound records array from an actor.
 * @param {Actor|null} actor
 * @param {Token|null} [token=null]
 * @returns {Array<Object>}
 */
export function getActorWounds(actor, token = null) {
    const target = resolvePersistentActor(actor, token);
    if (!target) return [];
    const raw = _readFlag(target, FLAGS.ACTOR_WOUNDS);
    return Array.isArray(raw) ? raw.slice() : [];
}

/**
 * Check whether a token on the canvas belongs to a persistent actor that has an explicit
 * `tokenWounds` flag managed (including an empty array after a rest clean).
 * @param {Token|string} tokenOrId
 * @returns {boolean}
 */
export function hasManagedActorWounds(tokenOrId) {
    const token = typeof tokenOrId === "string"
        ? (canvas?.tokens?.get?.(tokenOrId) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenOrId))
        : tokenOrId;
    if (!token) return false;
    const target = resolvePersistentActor(token.actor, token);
    if (!target) return false;
    const raw = _readFlag(target, FLAGS.ACTOR_WOUNDS);
    return Array.isArray(raw);
}

/**
 * Record a new strike wound on a persistent actor so it carries across scenes.
 * @param {Actor|null} actor
 * @param {Token|null} token
 * @param {Object} woundRecord
 * @returns {Array<Object>|null}
 */
export function recordActorWound(actor, token, woundRecord) {
    if (!woundRecord) return null;
    const target = resolvePersistentActor(actor, token);
    if (!target || !_canWriteActorFlag(target)) return null;

    const existing = getActorWounds(target);
    if (woundRecord.seed !== undefined && existing.some(w => w?.seed === woundRecord.seed)) {
        return existing;
    }

    const entry = {
        a: Number((woundRecord.a ?? 0).toFixed(3)),
        w: woundRecord.w || "slashing",
        wt: woundRecord.wt || HIT_WEIGHT.STANDARD,
        bio: woundRecord.bio || resolveBiologyKey(target, token),
        sp: woundRecord.sp ?? 1,
        st: Number((woundRecord.st ?? 0.75).toFixed(3)),
        seed: woundRecord.seed,
        sceneId: woundRecord.sceneId ?? canvas?.scene?.id ?? null,
        ts: woundRecord.ts ?? _currentWorldTime()
    };

    const updated = [...existing, entry];
    const trimmed = updated.length > MAX_ACTOR_WOUNDS
        ? updated.slice(updated.length - MAX_ACTOR_WOUNDS)
        : updated;

    _writeFlag(target, FLAGS.ACTOR_WOUNDS, trimmed);
    return trimmed;
}

/**
 * Clean an actor's persistent wounds on a Short Rest ("short") or Long Rest ("long")
 * and immediately refresh any active token overlays for that actor on the canvas.
 * @param {Actor|null} actor
 * @param {"short"|"long"} [restType="long"]
 * @param {Object} [options]
 * @returns {Array<Object>|null}
 */
export function cleanActorWounds(actor, restType = "long", options = {}) {
    const target = resolvePersistentActor(actor, options.token ?? null) ?? actor;
    if (!target) return null;

    const actorId = target.id ?? target.uuid;
    const now = Date.now();
    if (actorId && !options.force) {
        const prev = _recentRestCleans.get(actorId);
        if (prev && (now - prev.ts) < REST_DEDUP_MS) {
            if (prev.restType === "long" || prev.restType === restType) {
                return getActorWounds(target);
            }
        }
        _recentRestCleans.set(actorId, { ts: now, restType });
    }

    const current = getActorWounds(target);
    const cleaned = cleanWoundRecordsForRest(current, restType);

    if (_canWriteActorFlag(target)) {
        _writeFlag(target, FLAGS.ACTOR_WOUNDS, cleaned);
    }

    syncActorTokenOverlays(target, options);
    return cleaned;
}

/**
 * Mop up a couple of blood marks when a combatant receives healing, while always
 * retaining at least 1 residual blood mark so even a fully healed combatant still
 * carries blood stains from the fight.
 * @param {Actor|null} actor
 * @param {Token|null} token
 * @param {number} [healAmount=1]
 * @param {number|null} [maxHp=null]
 * @param {Object} [options]
 * @returns {Array<Object>|null}
 */
export function mopUpActorWoundsForHealing(actor, token = null, healAmount = 1, maxHp = null, options = {}) {
    if (typeof healAmount === "number" && healAmount <= 0) return null;

    const dedupKey = token?.id
        ? `token:${token.id}`
        : (actor?.id ?? actor?.uuid ?? null);
    const now = Date.now();
    if (dedupKey && !options.force) {
        const last = _recentHealMops.get(dedupKey);
        if (last && (now - last) < HEAL_DEDUP_MS) return null;
        _recentHealMops.set(dedupKey, now);
    }

    const ratio = (typeof maxHp === "number" && maxHp > 0 && typeof healAmount === "number" && healAmount > 0)
        ? (healAmount / maxHp)
        : 0.25;
    const maxToRemove = ratio >= 0.20 ? 2 : 1;

    const target = resolvePersistentActor(actor, token);
    if (!target) {
        if (token) {
            mopUpTokenOverlayMarks(token, maxToRemove);
        }
        return null;
    }

    const current = getActorWounds(target);
    if (!current.length) {
        if (token) {
            mopUpTokenOverlayMarks(token, maxToRemove);
        }
        return [];
    }

    const reduced = reduceWoundRecordsForHealing(current, healAmount, maxHp, options);
    if (_canWriteActorFlag(target)) {
        _writeFlag(target, FLAGS.ACTOR_WOUNDS, reduced);
    }
    syncActorTokenOverlays(target, options);
    return reduced;
}

/**
 * Advance in-game world time and apply gradual wound decay across persistent actors.
 * Every `WORLD_TIME_DECAY_STEP_SECONDS` (2 hours, or at least 1 step on >=1 hour jumps),
 * actors' oldest wounds step down or flake off.
 * @param {number} _worldTime
 * @param {number} dt - Delta seconds elapsed
 * @param {Object} [options]
 */
export function advanceWorldTimeDecay(_worldTime, dt, options = {}) {
    const deltaSeconds = Number(dt) || 0;
    if (deltaSeconds <= 0) return;

    _accumulatedWorldSeconds += deltaSeconds;
    let steps = 0;
    if (_accumulatedWorldSeconds >= WORLD_TIME_DECAY_STEP_SECONDS) {
        steps = Math.floor(_accumulatedWorldSeconds / WORLD_TIME_DECAY_STEP_SECONDS);
        _accumulatedWorldSeconds %= WORLD_TIME_DECAY_STEP_SECONDS;
    } else if (deltaSeconds >= 3600) {
        steps = 1;
        _accumulatedWorldSeconds = 0;
    }
    if (steps <= 0) return;

    const actors = _collectPersistentActorsWithWounds();
    const now = Date.now();

    for (const actor of actors) {
        const actorId = actor.id ?? actor.uuid;
        if (actorId) {
            const recentRest = _recentRestCleans.get(actorId);
            if (recentRest && (now - recentRest.ts) < REST_DEDUP_MS) continue;
        }

        const current = getActorWounds(actor);
        if (!current.length) continue;

        const decayed = decayWoundRecords(current, steps);
        if (_canWriteActorFlag(actor)) {
            _writeFlag(actor, FLAGS.ACTOR_WOUNDS, decayed);
        }
        syncActorTokenOverlays(actor, options);
    }
}

/**
 * Synchronize all active canvas tokens for a given Actor with its persisted `tokenWounds`.
 * @param {Actor} actor
 * @param {Object} [options]
 */
export function syncActorTokenOverlays(actor, options = {}) {
    if (!actor) return;
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;

    for (const token of placeables) {
        if (!token || token.destroyed || token._destroyed) continue;
        const tokActor = resolvePersistentActor(token.actor, token) ?? token.actor;
        if (tokActor === actor || (actor.id && tokActor?.id === actor.id)) {
            syncTokenWounds(token, options);
        }
    }
}

/**
 * Synchronize a single canvas Token's wound overlay with its persistent Actor's `tokenWounds`.
 * Optionally applies 1 step of travel decay when transitioning from a previous scene.
 * @param {Token} token
 * @param {Object} [options]
 * @param {boolean} [options.enableTokenMarks=true]
 * @param {boolean} [options.moreBlood=false]
 * @param {boolean} [options.applySceneTravelDecay=false]
 */
export function syncTokenWounds(token, options = {}) {
    if (!token || token.destroyed || token._destroyed) return;
    const targetActor = resolvePersistentActor(token.actor, token);
    if (!targetActor) return;

    const raw = _readFlag(targetActor, FLAGS.ACTOR_WOUNDS);
    if (!Array.isArray(raw)) return;

    let wounds = raw.map(w => ({ ...w }));
    const currentSceneId = canvas?.scene?.id ?? null;
    const isSceneActive = canvas?.scene?.active !== false;

    if (options.applySceneTravelDecay && currentSceneId && isSceneActive && wounds.length > 0) {
        const movedFromPriorScene = wounds.some(w => w.sceneId && w.sceneId !== currentSceneId);
        if (movedFromPriorScene) {
            wounds = decayWoundRecords(wounds, 1).map(w => ({
                ...w,
                sceneId: currentSceneId
            }));
            if (_canWriteActorFlag(targetActor)) {
                _writeFlag(targetActor, FLAGS.ACTOR_WOUNDS, wounds);
            }
        }
    }

    if (options.enableTokenMarks === false || !shouldTokenSplatter(token)) {
        clearTokenOverlay(token.id);
        return;
    }

    if (wounds.length === 0) {
        clearTokenOverlay(token.id);
        return;
    }

    const expectedKeys = wounds.map(w => `${w.seed}:${w.wt || HIT_WEIGHT.STANDARD}${w.dried ? ":dried" : ""}`);
    const existingKeys = getTokenOverlayStampKeys(token);
    if (existingKeys) {
        const matches = existingKeys.size === expectedKeys.length
            && expectedKeys.every(k => existingKeys.has(k));
        if (matches) {
            syncTokenOverlayRotation(token);
            return;
        }
        clearTokenOverlay(token.id);
    }

    const gridSize = canvas?.grid?.size ?? 100;
    const doc = token.document ?? token;
    const tokenW = token.w ?? token.bounds?.width ?? ((doc?.width ?? 1) * gridSize);
    const tokenH = token.h ?? token.bounds?.height ?? ((doc?.height ?? 1) * gridSize);
    const tokenRadius = resolveVisualTokenRadius(token, targetActor, tokenW, tokenH);
    const moreBlood = Boolean(options.moreBlood);

    for (const w of wounds) {
        const rng = createSeededRng(w.seed);
        const bioKey = w.bio || resolveBiologyKey(targetActor, token) || "humanoid";
        if (bioKey === "incorporeal") continue;
        const palette = resolvePalette(bioKey);
        const weightCfg = resolveHitWeight({ weight: w.wt || HIT_WEIGHT.STANDARD });
        const swingParity = w.sp ?? 1;
        const swingTheta = w.st ?? rollSlashSwingTheta(rng);

        stampTokenOverlay({
            token,
            tokenId: token.id,
            tokenRadius,
            angle: typeof w.a === "number" ? w.a : 0,
            _isRestamp: true,
            weapon: w.w || "slashing",
            weightCfg,
            palette,
            swingParity,
            swingTheta,
            moreBlood,
            dried: Boolean(w.dried),
            seed: w.seed,
            animateDrips: false,
            rng
        });
    }
}

/**
 * Synchronize all persistent actor tokens on the active scene.
 * @param {Object} [options]
 */
export function syncAllSceneTokenWounds(options = {}) {
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    for (const token of placeables) {
        syncTokenWounds(token, options);
    }
}

/**
 * Clear persistent `tokenWounds` on all actors currently represented on the active scene
 * (used when the GM clicks "Clear Splatter Decals").
 */
export function clearSceneActorsWounds() {
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    const seen = new Set();
    for (const token of placeables) {
        const actor = resolvePersistentActor(token?.actor, token);
        if (!actor) continue;
        const key = actor.id ?? actor.uuid;
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        if (_canWriteActorFlag(actor)) {
            _writeFlag(actor, FLAGS.ACTOR_WOUNDS, []);
        }
        clearTokenOverlay(token.id);
    }
}

/**
 * Reset internal debounce/accumulator state (for tests or teardown).
 */
export function resetActorWoundServiceState() {
    _recentRestCleans.clear();
    _recentHealMops.clear();
    _accumulatedWorldSeconds = 0;
}

// ---- Internal Helpers ---------------------------------------------------------

function _currentWorldTime() {
    const wt = game?.time?.worldTime;
    return typeof wt === "number" && Number.isFinite(wt) ? wt : Date.now();
}

function _canWriteActorFlag(actor) {
    if (!actor) return false;
    if (game?.user?.isGM) return true;
    const gmOnSameScene = Boolean(game?.users?.some?.(u =>
        u?.active && u?.isGM && (!u.viewedScene || !canvas?.scene?.id || u.viewedScene === canvas.scene.id)
    ));
    if (!gmOnSameScene && actor.isOwner) return true;
    // Allow in unit-test environments where `game.user` is undefined or GM
    if (!game?.user) return true;
    return false;
}

function _readFlag(actor, key) {
    if (!actor) return undefined;
    if (typeof actor.getFlag === "function") {
        try {
            const val = actor.getFlag(MODULE_ID, key);
            if (val !== undefined) return val;
        } catch {}
    }
    return actor.flags?.[MODULE_ID]?.[key];
}

function _writeFlag(actor, key, value) {
    if (!actor) return;
    actor.flags ??= {};
    actor.flags[MODULE_ID] ??= {};
    actor.flags[MODULE_ID][key] = value;
    if (typeof actor.setFlag === "function") {
        try {
            const res = actor.setFlag(MODULE_ID, key, value);
            if (res && typeof res.catch === "function") res.catch(() => {});
        } catch {}
    }
}

function _collectPersistentActorsWithWounds() {
    const result = [];
    const seen = new Set();

    const add = (actor) => {
        if (!actor) return;
        const key = actor.id ?? actor.uuid;
        if (key && seen.has(key)) return;
        const raw = _readFlag(actor, FLAGS.ACTOR_WOUNDS);
        if (!Array.isArray(raw) || raw.length === 0) return;
        if (key) seen.add(key);
        result.push(actor);
    };

    if (game?.actors) {
        const iter = typeof game.actors.values === "function"
            ? game.actors.values()
            : (Array.isArray(game.actors) ? game.actors : (game.actors.contents ?? []));
        for (const a of iter) add(a);
    }

    const placeables = canvas?.tokens?.placeables;
    if (Array.isArray(placeables)) {
        for (const t of placeables) {
            add(resolvePersistentActor(t?.actor, t));
        }
    }

    return result;
}
