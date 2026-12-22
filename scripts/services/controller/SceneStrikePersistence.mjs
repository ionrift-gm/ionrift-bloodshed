/**
 * SceneStrikePersistence: manages 3D dice (Dice So Nice) grace scheduling
 * for strike execution and serialized scene history flag persistence/sync.
 */

import {
    MODULE_ID,
    FLAGS,
    TRAIL_STATE,
    MAX_HISTORY_EVENTS,
    DEDUP_WINDOW_MS
} from "../../data/constants.mjs";
import {
    spawnSplatter,
    spawnTrailSegment,
    clearDecals
} from "../SplatterService.mjs";
import {
    hasManagedActorWounds,
    clearSceneActorsWounds
} from "../ActorWoundService.mjs";
import { clearAllTokenShakes } from "../TokenShakeService.mjs";
import {
    _isTokenMarksEnabled,
    _isMoreBloodEnabled,
    _scaleMode,
    _intensityMultiplier,
    _getTokenDimensions
} from "./CombatStrikeResolver.mjs";
import {
    _pendingStrikeCancels,
    _cancelPendingStrikes
} from "./TokenDeathEffectsHelper.mjs";
import { resetTokenBleedTracker } from "./TokenBleedTracker.mjs";
import {
    getSmearCarry,
    setSmearCarry,
    _pendingImpactDeferrals,
    deferNextTokenImpact,
    peekPendingTokenImpactDelayMs,
    consumePendingTokenImpactDelayMs,
    clearPendingTokenImpactDeferrals
} from "./ControllerStateTracker.mjs";

export {
    _pendingImpactDeferrals,
    deferNextTokenImpact,
    peekPendingTokenImpactDelayMs,
    consumePendingTokenImpactDelayMs,
    clearPendingTokenImpactDeferrals
};

const IMPACT_SETTLE_GRACE_MS = 520;
const IMPACT_DICE_TIMEOUT_MS = 8000;

/** @type {Map<object|string, Promise<void>>} scene key -> tail promise for serialised history flag writes */
export const _sceneHistoryWriteQueues = new Map();

/** @type {Set<number>} History event seeds already spawned or baked on this client */
export const _appliedHistorySeeds = new Set();

/** @type {Map<string, number>} tokenId -> timestamp of last local movement trail */
export const _recentTrailTokens = new Map();

export function _scheduleDelayedTokenStrike(strikeContext, executeStrikeFn, delayMs) {
    const { targetToken } = strikeContext;
    const tokenId = targetToken?.id;
    const waitMs = Math.max(0, Math.round(Number(delayMs) || 0));
    if (waitMs <= 0) {
        return Promise.resolve(executeStrikeFn(strikeContext));
    }

    let cancelled = false;
    let timer = null;
    let resolveDone = null;
    const donePromise = new Promise(resolve => {
        resolveDone = resolve;
    });

    const cleanup = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        if (tokenId) {
            const set = _pendingStrikeCancels.get(tokenId);
            if (set) {
                set.delete(cancel);
                if (set.size === 0) _pendingStrikeCancels.delete(tokenId);
            }
        }
    };

    const cancel = () => {
        cancelled = true;
        cleanup();
        resolveDone?.();
    };

    if (tokenId) {
        let set = _pendingStrikeCancels.get(tokenId);
        if (!set) {
            set = new Set();
            _pendingStrikeCancels.set(tokenId, set);
        }
        set.add(cancel);
    }

    timer = setTimeout(() => {
        if (cancelled) return;
        cleanup();
        if (!targetToken?.destroyed && !targetToken?._destroyed) {
            Promise.resolve(executeStrikeFn(strikeContext)).finally(() => resolveDone?.());
        } else {
            resolveDone?.();
        }
    }, waitMs);

    return donePromise;
}

/** @type {number} Timestamp of the most recent diceSoNiceRollComplete event */
let _lastDiceCompleteAt = 0;
let _dsnHookBound = false;

export function _ensureDsnObserver() {
    if (_dsnHookBound || typeof Hooks?.on !== "function") return;
    _dsnHookBound = true;
    Hooks.on("diceSoNiceRollComplete", () => {
        _lastDiceCompleteAt = Date.now();
    });
}

export function _isDiceSoNiceActive() {
    try {
        if (!game?.modules?.get?.("dice-so-nice")?.active) return false;
        const d3d = game.dice3d;
        if (!d3d) return false;
        if (typeof d3d.isEnabled === "function") return Boolean(d3d.isEnabled());
        return true;
    } catch {
        return false;
    }
}

function _hasActive3dDice() {
    const d3d = game?.dice3d;
    if (!d3d) return false;
    if (d3d.box?.rolling || d3d.box?.running || d3d.box?._preparingThrow) return true;
    if ((d3d.queue?.length ?? 0) > 0) return true;
    const recentMsgs = game?.messages?.contents?.slice?.(-6) ?? [];
    for (const m of recentMsgs) {
        if (m?._dice3danimating) return true;
        if (d3d.pendingThrows?.isPending?.(m?.id)) return true;
    }
    return false;
}

function _hadRecentCardOrDiceActivity(windowMs = 4500) {
    const now = Date.now();
    if (_lastDiceCompleteAt > 0 && now - _lastDiceCompleteAt <= windowMs) return true;
    const recentMsgs = game?.messages?.contents?.slice?.(-4) ?? [];
    for (const m of recentMsgs) {
        const ts = Number(m?.timestamp) || 0;
        if (ts > 0 && now - ts <= windowMs) return true;
    }
    return false;
}

export function _scheduleTokenStrikeWithGrace(strikeContext, executeStrikeFn) {
    const { targetToken } = strikeContext;
    const tokenId = targetToken?.id;
    let cancelled = false;
    let hookId = null;
    let pollTimer = null;
    let graceTimer = null;
    let safetyTimer = null;
    let resolveDone = null;

    const donePromise = new Promise(resolve => {
        resolveDone = resolve;
    });

    const cleanup = () => {
        if (hookId !== null && typeof Hooks?.off === "function") {
            Hooks.off("diceSoNiceRollComplete", hookId);
            hookId = null;
        }
        if (pollTimer !== null) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        if (graceTimer !== null) {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
        if (safetyTimer !== null) {
            clearTimeout(safetyTimer);
            safetyTimer = null;
        }
        if (tokenId) {
            const set = _pendingStrikeCancels.get(tokenId);
            if (set) {
                set.delete(cancel);
                if (set.size === 0) _pendingStrikeCancels.delete(tokenId);
            }
        }
    };

    const cancel = () => {
        cancelled = true;
        cleanup();
        resolveDone?.();
    };

    if (tokenId) {
        let set = _pendingStrikeCancels.get(tokenId);
        if (!set) {
            set = new Set();
            _pendingStrikeCancels.set(tokenId, set);
        }
        set.add(cancel);
    }

    const fireAfterGrace = (graceMs) => {
        if (cancelled) return;
        cleanup();
        if (graceMs <= 0) {
            if (!cancelled && !targetToken?.destroyed && !targetToken?._destroyed) {
                Promise.resolve(executeStrikeFn(strikeContext)).finally(() => resolveDone?.());
            } else {
                resolveDone?.();
            }
            return;
        }
        if (tokenId) {
            let set = _pendingStrikeCancels.get(tokenId);
            if (!set) {
                set = new Set();
                _pendingStrikeCancels.set(tokenId, set);
            }
            set.add(cancel);
        }
        graceTimer = setTimeout(() => {
            if (cancelled) return;
            cleanup();
            if (!targetToken?.destroyed && !targetToken?._destroyed) {
                Promise.resolve(executeStrikeFn(strikeContext)).finally(() => resolveDone?.());
            } else {
                resolveDone?.();
            }
        }, graceMs);
    };

    // Give same-turn ChatMessage creation (e.g., PF2e "damage-taken" receipt card after actor.update)
    // and Dice So Nice's render hook a brief window to start before checking active 3D dice.
    graceTimer = setTimeout(() => {
        if (cancelled) return;
        graceTimer = null;

        const animDelay = Math.max(0, Math.round(Number(strikeContext?.animImpactDelayMs) || 0));
        const hadDiceInFlight = _hasActive3dDice();
        if (!hadDiceInFlight) {
            const baseSettle = _hadRecentCardOrDiceActivity(4500) ? IMPACT_SETTLE_GRACE_MS : 0;
            fireAfterGrace(Math.max(baseSettle, Math.max(0, animDelay - 80)));
            return;
        }

        const onDiceSettled = () => {
            if (cancelled || _hasActive3dDice()) return;
            _lastDiceCompleteAt = Date.now();
            fireAfterGrace(IMPACT_SETTLE_GRACE_MS);
        };

        if (typeof Hooks?.on === "function") {
            hookId = Hooks.on("diceSoNiceRollComplete", () => {
                onDiceSettled();
            });
        }

        pollTimer = setInterval(onDiceSettled, 80);
        safetyTimer = setTimeout(() => {
            if (cancelled) return;
            fireAfterGrace(IMPACT_SETTLE_GRACE_MS);
        }, IMPACT_DICE_TIMEOUT_MS);
    }, 80);

    return donePromise;
}

function _sceneQueueKey(scene) {
    return scene?.id ?? scene?._id ?? scene;
}

/**
 * Trim scene history when exceeding `maxEvents` by evicting oldest subsided low-bleed
 * trail drip entries before evicting strike bursts (`k: "s"`) or fresh departure smears.
 * @param {Array<Object>} list
 * @param {number} [maxEvents=MAX_HISTORY_EVENTS]
 * @returns {Array<Object>}
 */
export function trimSceneHistoryPreservingBattleSite(list, maxEvents = MAX_HISTORY_EVENTS) {
    if (!Array.isArray(list)) return [];
    const out = list.slice();
    while (out.length > maxEvents) {
        const idx = out.findIndex(ev =>
            ev?.k === "t"
            && !ev.fd
            && !ev.drag
            && typeof ev.b0 === "number"
            && ev.b0 < 35
        );
        if (idx >= 0) {
            out.splice(idx, 1);
        } else {
            out.shift();
        }
    }
    return out;
}

async function _writeSceneHistoryRecords(targetScene, eventRecords) {
    try {
        const existing = targetScene.getFlag(MODULE_ID, FLAGS.SCENE_HISTORY);
        const list = Array.isArray(existing) ? existing.slice() : [];
        const seen = new Set(list.map(e => e?.seed).filter(seed => seed !== undefined));
        let added = 0;
        for (const record of eventRecords) {
            if (record?.seed !== undefined) {
                if (seen.has(record.seed)) continue;
                seen.add(record.seed);
            }
            list.push(record);
            added++;
        }
        if (added === 0) return;
        const trimmed = trimSceneHistoryPreservingBattleSite(list, MAX_HISTORY_EVENTS);
        await targetScene.setFlag(MODULE_ID, FLAGS.SCENE_HISTORY, trimmed);
    } catch {
        /* ignore persistence errors in headless or uninitialized scenes */
    }
}

/**
 * Each history write replaces the whole flag array and broadcasts to every client.
 * Records that arrive while a write is in flight join one follow-up write.
 * @type {Map<object|string, { records: Array<Object>, done: Promise<void> }>}
 */
const _pendingHistoryBatches = new Map();

export function _appendSceneHistory(eventRecord, targetScene = canvas?.scene) {
    if (!game.user?.isGM || !targetScene?.getFlag || !targetScene?.setFlag) {
        return Promise.resolve();
    }
    const queueKey = _sceneQueueKey(targetScene);
    const pending = _pendingHistoryBatches.get(queueKey);
    if (pending) {
        pending.records.push(eventRecord);
        return pending.done;
    }

    const batch = { records: [eventRecord], done: null };
    _pendingHistoryBatches.set(queueKey, batch);
    const runBatch = () => {
        if (_pendingHistoryBatches.get(queueKey) === batch) {
            _pendingHistoryBatches.delete(queueKey);
        }
        return _writeSceneHistoryRecords(targetScene, batch.records);
    };
    const prev = _sceneHistoryWriteQueues.get(queueKey);
    const next = prev ? prev.catch(() => {}).then(runBatch) : runBatch();
    const tracked = next.finally(() => {
        if (_sceneHistoryWriteQueues.get(queueKey) === tracked) {
            _sceneHistoryWriteQueues.delete(queueKey);
        }
    });
    batch.done = tracked;
    _sceneHistoryWriteQueues.set(queueKey, tracked);
    return tracked;
}

export function _resetSceneHistoryWrites() {
    _sceneHistoryWriteQueues.clear();
    _pendingHistoryBatches.clear();
}

export async function _clearSceneSplatter() {
    clearPendingTokenImpactDeferrals();
    _cancelPendingStrikes();
    _appliedHistorySeeds.clear();
    resetTokenBleedTracker();
    clearDecals();
    clearSceneActorsWounds();
    clearAllTokenShakes();
    const targetScene = canvas?.scene;
    if (game.user?.isGM && (targetScene?.setFlag || targetScene?.unsetFlag)) {
        const queueKey = _sceneQueueKey(targetScene);
        const prev = _sceneHistoryWriteQueues.get(queueKey);
        const runUnset = async () => {
            if (typeof targetScene.setFlag === "function") {
                try { await targetScene.setFlag(MODULE_ID, FLAGS.SCENE_HISTORY, null); } catch {}
            }
            if (typeof targetScene.unsetFlag === "function") {
                try { await targetScene.unsetFlag(MODULE_ID, FLAGS.SCENE_HISTORY); } catch {}
            }
        };
        const next = prev ? prev.catch(() => {}).then(runUnset) : runUnset();
        const tracked = next.finally(() => {
            if (_sceneHistoryWriteQueues.get(queueKey) === tracked) {
                _sceneHistoryWriteQueues.delete(queueKey);
            }
        });
        _sceneHistoryWriteQueues.set(queueKey, tracked);
        await tracked;
    }
}

export function _syncIncrementalSceneHistory(historyEvents, wasRecentlyDamagedFn) {
    if (!Array.isArray(historyEvents) || !historyEvents.length) return;
    const activeLevelId = canvas?.level?.id ?? null;
    const now = Date.now();

    for (const ev of historyEvents) {
        if (!ev || ev.seed === undefined) continue;
        if (_appliedHistorySeeds.has(ev.seed)) continue;
        _appliedHistorySeeds.add(ev.seed);

        if (activeLevelId && ev.lvl && ev.lvl !== activeLevelId) continue;

        if (ev.k === "s") {
            const tokKey = ev.tokId ? `token:${ev.tokId}` : null;
            if (tokKey && (wasRecentlyDamagedFn?.(tokKey) || _pendingStrikeCancels.has(ev.tokId))) {
                continue;
            }
            const targetToken = ev.tokId
                ? (canvas?.tokens?.get?.(ev.tokId) ?? canvas?.tokens?.placeables?.find?.(t => t.id === ev.tokId) ?? null)
                : null;
            const { w: tokenW, h: tokenH } = targetToken ? _getTokenDimensions(targetToken) : { w: (ev.r || 36) * 2, h: (ev.r || 36) * 2 };
            spawnSplatter({
                x: ev.x,
                y: ev.y,
                tokenW,
                tokenH,
                tokenRadius: ev.r || 36,
                token: targetToken,
                tokenId: ev.tokId,
                actor: targetToken?.actor ?? null,
                biology: ev.bio || "humanoid",
                angle: typeof ev.a === "number" ? ev.a : 0,
                type: ev.w || "slashing",
                weapon: ev.w || "slashing",
                weight: ev.wt || "standard",
                scaleMode: _scaleMode(),
                moreBlood: _isMoreBloodEnabled(),
                intensity: _intensityMultiplier(),
                enableTokenMarks: _isTokenMarksEnabled() && (!ev.tokId || !hasManagedActorWounds(ev.tokId)),
                swingParity: ev.sp ?? 1,
                swingTheta: ev.st,
                seed: ev.seed
            });
        } else if (ev.k === "t" && Array.isArray(ev.pts) && ev.pts.length >= 4) {
            if (ev.tokId) {
                const lastTrail = _recentTrailTokens.get(ev.tokId);
                if (lastTrail && (now - lastTrail) < DEDUP_WINDOW_MS) continue;
            }
            const points = [];
            for (let i = 0; i < ev.pts.length - 1; i += 2) {
                points.push({ x: ev.pts[i], y: ev.pts[i + 1] });
            }
            const targetToken = ev.tokId
                ? (canvas?.tokens?.get?.(ev.tokId) ?? canvas?.tokens?.placeables?.find?.(t => t.id === ev.tokId) ?? null)
                : null;
            const carryOut = spawnTrailSegment({
                points,
                token: targetToken,
                actor: targetToken?.actor ?? null,
                tokenRadius: ev.r || 36,
                biology: ev.bio || "humanoid",
                trailState: ev.tr || TRAIL_STATE.BLOODIED,
                scaleMode: _scaleMode(),
                moreBlood: _isMoreBloodEnabled(),
                includeRestPool: Boolean(ev.pool),
                bleedStart: typeof ev.b0 === "number" ? ev.b0 / 100 : undefined,
                bleedEnd: typeof ev.b1 === "number" ? ev.b1 / 100 : undefined,
                baselineBleed: typeof ev.bb === "number" ? ev.bb / 100 : undefined,
                fadeDistPx: typeof ev.fdPx === "number" ? ev.fdPx : undefined,
                freshDeparture: Boolean(ev.fd),
                isDrag: Boolean(ev.drag),
                smearCarry: ev.bs ?? (ev.cc && ev.tokId ? getSmearCarry(ev.tokId) : null),
                seed: ev.seed
            });
            if (ev.tokId) setSmearCarry(ev.tokId, carryOut ?? null);
        }
    }
}
