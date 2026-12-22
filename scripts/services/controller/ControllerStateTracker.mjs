/**
 * ControllerStateTracker: tracks per-actor HP deltas, per-token movement start positions,
 * and cross-hook damage hit deduplication claims for SplatterController.
 */

import { DEDUP_WINDOW_MS } from "../../data/constants.mjs";
import {
    HIT_DEDUP_WINDOW_MS,
    _actorKey,
    _readActorHp,
    _readTokenPosSnapshot
} from "./CombatStrikeResolver.mjs";

/** @type {Map<string, number>} actorKey -> timestamp of last strike to prevent double-firing */
const _recentDamageEvents = new Map();

/** @type {Map<string, number>} hitKey -> timestamp of last handled hit across hooks */
const _recentHitKeys = new Map();

/** @type {Map<string, string|null>} actorKey -> explicit hitId of the most recent hit on that actor */
const _lastExplicitHitId = new Map();

/** @type {Map<string, string|null>} actorKey -> hook source ("updateActor" | "applyDamage") of the most recent hit */
const _lastDamageHookSource = new Map();

/** @type {Map<string, number>} actorKey -> pre-update HP value for generic HP delta detection */
const _preUpdateHp = new Map();

/** @type {Map<string, number>} actorKey -> last known HP value across all clients */
const _knownActorHp = new Map();

/** @type {Map<string, {x: number, y: number, w: number, h: number, elevation: number, level: string|null}>} */
const _preMoveTokenPos = new Map();

/** @type {Map<string, {x: number, y: number, w: number, h: number, elevation: number, level: string|null}>} */
const _knownTokenPos = new Map();

/** @type {Map<string, {carry: Object, at: number}>} tokenId -> smear still running when the last move ended */
const _smearCarry = new Map();
const SMEAR_CARRY_TTL_MS = 120000;

/** @type {Map<string, Array<{ impactAt: number, expiresAt: number }>>} tokenId -> FIFO projectile/swing impact ETAs */
export const _pendingImpactDeferrals = new Map();

const _nowMs = () => (typeof performance?.now === "function" ? performance.now() : Date.now());

function _extractDeferralTokenId(tokenOrId) {
    if (!tokenOrId) return null;
    if (typeof tokenOrId === "string") return tokenOrId;
    return tokenOrId.id ?? tokenOrId.document?.id ?? tokenOrId._id ?? null;
}

/**
 * Register an incoming weapon swing or projectile impact ETA for a target token so
 * Bloodshed defers its blood burst, wound mark, shake, and lethal overlay until the
 * strike visually lands on the token.
 *
 * @param {Token|TokenDocument|string} tokenOrId
 * @param {number} delayMs - Milliseconds from now until visual contact
 * @param {{ ttlMs?: number }} [opts]
 * @returns {boolean}
 */
export function deferNextTokenImpact(tokenOrId, delayMs, { ttlMs = 2600 } = {}) {
    const tokenId = _extractDeferralTokenId(tokenOrId);
    const clampedDelay = Number(delayMs);
    if (!tokenId || !Number.isFinite(clampedDelay) || clampedDelay <= 0) return false;

    const now = _nowMs();
    const safeDelay = Math.min(4000, Math.max(0, Math.round(clampedDelay)));
    const safeTtl = Math.max(safeDelay + 600, Number(ttlMs) || 2600);
    const queue = (_pendingImpactDeferrals.get(tokenId) ?? []).filter(entry => entry.expiresAt > now);
    queue.push({
        impactAt: now + safeDelay,
        expiresAt: now + safeTtl
    });
    if (queue.length > 8) queue.splice(0, queue.length - 8);
    _pendingImpactDeferrals.set(tokenId, queue);
    return true;
}

/**
 * Peek at the next unexpired impact ETA for `tokenOrId` without removing it, returning
 * remaining milliseconds until visual contact (or 0 if none / already arrived).
 *
 * @param {Token|TokenDocument|string} tokenOrId
 * @returns {number}
 */
export function peekPendingTokenImpactDelayMs(tokenOrId) {
    const tokenId = _extractDeferralTokenId(tokenOrId);
    if (!tokenId) return 0;
    const queue = _pendingImpactDeferrals.get(tokenId);
    if (!queue?.length) return 0;

    const now = _nowMs();
    while (queue.length > 0 && !(queue[0] && queue[0].expiresAt > now)) {
        queue.shift();
    }
    if (queue.length === 0) {
        _pendingImpactDeferrals.delete(tokenId);
        return 0;
    }
    const remaining = Math.round(queue[0].impactAt - now);
    return remaining > 8 ? remaining : 0;
}

/**
 * Pop the next unexpired impact ETA for `tokenOrId` and return the remaining milliseconds to wait.
 *
 * @param {Token|TokenDocument|string} tokenOrId
 * @returns {number}
 */
export function consumePendingTokenImpactDelayMs(tokenOrId) {
    const tokenId = _extractDeferralTokenId(tokenOrId);
    if (!tokenId) return 0;
    const queue = _pendingImpactDeferrals.get(tokenId);
    if (!queue?.length) return 0;

    const now = _nowMs();
    while (queue.length > 0) {
        const entry = queue.shift();
        if (entry && entry.expiresAt > now) {
            if (queue.length === 0) _pendingImpactDeferrals.delete(tokenId);
            const remaining = Math.round(entry.impactAt - now);
            return remaining > 8 ? remaining : 0;
        }
    }
    _pendingImpactDeferrals.delete(tokenId);
    return 0;
}

export function clearPendingTokenImpactDeferrals(tokenOrId = null) {
    const tokenId = _extractDeferralTokenId(tokenOrId);
    if (tokenId) {
        _pendingImpactDeferrals.delete(tokenId);
        return;
    }
    _pendingImpactDeferrals.clear();
}

export function getSmearCarry(tokenId) {
    const entry = _smearCarry.get(tokenId);
    if (!entry) return null;
    if (Date.now() - entry.at > SMEAR_CARRY_TTL_MS) {
        _smearCarry.delete(tokenId);
        return null;
    }
    return entry.carry;
}

export function setSmearCarry(tokenId, carry) {
    if (!tokenId) return;
    if (carry) _smearCarry.set(tokenId, { carry, at: Date.now() });
    else _smearCarry.delete(tokenId);
}

export function clearControllerTrackingState() {
    _recentDamageEvents.clear();
    _recentHitKeys.clear();
    _lastExplicitHitId.clear();
    _lastDamageHookSource.clear();
    _preUpdateHp.clear();
    _knownActorHp.clear();
    _preMoveTokenPos.clear();
    _knownTokenPos.clear();
    _smearCarry.clear();
    _pendingImpactDeferrals.clear();
}

export function deleteTokenTrackingState(tokenId) {
    if (!tokenId) return;
    _preMoveTokenPos.delete(tokenId);
    _knownTokenPos.delete(tokenId);
    _smearCarry.delete(tokenId);
    _pendingImpactDeferrals.delete(tokenId);
}

export function recordPreUpdateActorHp(actorKey, hp) {
    if (!actorKey || typeof hp !== "number") return;
    _preUpdateHp.set(actorKey, hp);
    _knownActorHp.set(actorKey, hp);
}

export function consumePriorActorHp(actorKey, options = null) {
    const prior = (options && typeof options._bloodshedPriorHp === "number")
        ? options._bloodshedPriorHp
        : (_preUpdateHp.get(actorKey) ?? _knownActorHp.get(actorKey));
    _preUpdateHp.delete(actorKey);
    return prior;
}

export function recordKnownActorHp(actorKey, hp) {
    if (!actorKey || typeof hp !== "number") return;
    _knownActorHp.set(actorKey, hp);
}

export function recordPreMoveTokenSnapshot(tokenId, snap) {
    if (!tokenId || !snap) return;
    _preMoveTokenPos.set(tokenId, snap);
    _knownTokenPos.set(tokenId, snap);
}

export function consumeStartTokenSnapshot(tokenId) {
    const start = _preMoveTokenPos.get(tokenId) ?? _knownTokenPos.get(tokenId);
    _preMoveTokenPos.delete(tokenId);
    return start;
}

export function recordKnownTokenSnapshot(tokenId, snap) {
    if (!tokenId || !snap) return;
    _knownTokenPos.set(tokenId, snap);
}

export function snapshotTokenState(tokenOrDoc, { overwriteHp = false, overwritePos = false, excludeActorKey = null, excludeTokenId = null } = {}) {
    if (!tokenOrDoc) return;
    const tokenDoc = tokenOrDoc.document ?? tokenOrDoc;
    const tokenObj = tokenOrDoc.object ?? (tokenOrDoc.document ? tokenOrDoc : null);
    const tokenId = tokenDoc?.id ?? tokenObj?.id;

    if (tokenId && tokenId !== excludeTokenId && (overwritePos || !_knownTokenPos.has(tokenId))) {
        _knownTokenPos.set(tokenId, _readTokenPosSnapshot(tokenDoc));
    }

    const actor = tokenObj?.actor ?? tokenDoc?.actor;
    if (actor) {
        const key = _actorKey(actor, tokenObj ?? tokenDoc);
        if (key && key !== excludeActorKey && (overwriteHp || !_knownActorHp.has(key))) {
            const hp = _readActorHp(actor);
            if (typeof hp === "number") {
                _knownActorHp.set(key, hp);
            }
        }
    }
}

export function snapshotAllSceneTokens(opts = {}) {
    const placeables = globalThis.canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    for (const token of placeables) {
        if (!token || token.destroyed || token._destroyed) continue;
        snapshotTokenState(token, opts);
    }
}

function _markActorDamaged(actorKey) {
    if (!actorKey) return;
    _recentDamageEvents.set(actorKey, Date.now());
}

export function wasRecentlyDamaged(actorKey) {
    const last = _recentDamageEvents.get(actorKey);
    if (!last) return false;
    return (Date.now() - last) < DEDUP_WINDOW_MS;
}

function _wasHitRecentlyHandled(hitKey) {
    if (!hitKey) return false;
    const last = _recentHitKeys.get(hitKey);
    if (!last) return false;
    return (Date.now() - last) < HIT_DEDUP_WINDOW_MS;
}

export function claimDamageHit(actorKey, hitKey, explicitHitId = null, hookSource = null, options = null) {
    if (_wasHitRecentlyHandled(hitKey)) return false;
    if (wasRecentlyDamaged(actorKey)) {
        const prevExplicit = _lastExplicitHitId.get(actorKey) ?? null;
        const prevSource = _lastDamageHookSource.get(actorKey) ?? null;
        const isDistinctExplicitHit = Boolean(explicitHitId && prevExplicit && explicitHitId !== prevExplicit);
        const isImmediateSameHookSeq = Boolean(
            options?._bloodshedImmediate
            && hookSource === "applyDamage"
            && prevSource === "applyDamage"
        );
        if (!isDistinctExplicitHit && !isImmediateSameHookSeq) return false;
    }
    _markActorDamaged(actorKey);
    if (actorKey) {
        _lastExplicitHitId.set(actorKey, explicitHitId ?? null);
        _lastDamageHookSource.set(actorKey, hookSource ?? null);
    }
    if (hitKey) {
        _recentHitKeys.set(hitKey, Date.now());
    }
    return true;
}
