/**
 * SplatterController: hooks damage events, wounded token movement, scene controls,
 * scene history restoration, and TokenConfig UI to SplatterService.
 */

import {
    MODULE_ID,
    SETTINGS,
    FLAGS,
    SPLATTER_INTENSITY,
    TRAIL_STATE,
    MAX_HISTORY_EVENTS,
    DEDUP_WINDOW_MS
} from "../data/constants.mjs";
import {
    resolveSplatterTint,
    resolveCreatureType,
    resolveBiologyKey,
    resolveHitWeight,
    resolveVisualTokenRadius
} from "../data/SplatterProfiles.mjs";
import {
    resolveAttackAngle,
    rollSlashSwingTheta
} from "../models/SplatterParticle.mjs";
import {
    spawnSplatter,
    spawnTrailSegment,
    bakeHistoryBatch,
    clearDecals,
    destroySplatter,
    shouldTokenSplatter,
    syncSplatterLayerElevation,
    syncDetachedTokenOverlay,
    syncTokenWaterLeak,
    resolveTokenRotationDeg,
    syncTokenOverlayRotation
} from "../services/SplatterService.mjs";
import {
    getActorWounds,
    hasManagedActorWounds,
    recordActorWound,
    cleanActorWounds,
    mopUpActorWoundsForHealing,
    advanceWorldTimeDecay,
    syncActorTokenOverlays,
    syncTokenWounds,
    syncAllSceneTokenWounds,
    clearSceneActorsWounds,
    resetActorWoundServiceState
} from "../services/ActorWoundService.mjs";
import {
    shakeToken,
    cancelTokenShake,
    clearAllTokenShakes
} from "../services/TokenShakeService.mjs";
import {
    isScreenImpactEnabled,
    queueStrikeScreenImpact,
    clearPendingScreenImpacts
} from "../services/ScreenImpactService.mjs";
import {
    isNearDeathSensoryEnabled,
    evaluateActorSensoryTransition,
    evaluateCombatTurnSensoryPulse,
    resetAllSensoryState
} from "../services/NearDeathSensoryService.mjs";
import { getSetting } from "../settings.mjs";
import { createSeededRng } from "../utils/prng.mjs";

const HIT_DEDUP_WINDOW_MS = 5000;

/** @type {Map<string, number>} actorKey -> timestamp of last splatter to prevent double-firing */
const _recentDamageEvents = new Map();

/** @type {Map<string, number>} hitKey -> timestamp of last handled hit across hooks */
const _recentHitKeys = new Map();

/** @type {Map<string, string|null>} actorKey -> explicit hitId of the most recent hit on that actor */
const _lastExplicitHitId = new Map();

/** @type {Map<string, string|null>} actorKey -> hook source ("updateActor" | "applyDamage") of the most recent hit */
const _lastDamageHookSource = new Map();

/** @type {Map<object|string, Promise<void>>} scene key -> tail promise for serialised history flag writes */
const _sceneHistoryWriteQueues = new Map();

/** @type {Map<string, number>} actorKey -> pre-update HP value for generic HP delta detection */
const _preUpdateHp = new Map();

/** @type {Map<string, number>} actorKey -> last known HP value across all clients (including remote clients where preUpdateActor does not fire) */
const _knownActorHp = new Map();

/** @type {Map<string, {x: number, y: number, w: number, h: number, elevation: number, level: string|null}>} tokenId -> pre-update token center for movement trails */
const _preMoveTokenPos = new Map();

/** @type {Map<string, {x: number, y: number, w: number, h: number, elevation: number, level: string|null}>} tokenId -> last known token center across all clients */
const _knownTokenPos = new Map();

/** @type {Set<number>} History event seeds already spawned or baked on this client */
const _appliedHistorySeeds = new Set();

/** @type {Map<string, number>} tokenId -> timestamp of last local movement trail */
const _recentTrailTokens = new Map();

/** @type {number} Alternating slash parity (+1 / -1) */
let _swingParity = 1;

/** @type {Map<string, Set<Function>>} tokenId -> cancel callbacks for deferred impact strikes */
const _pendingStrikeCancels = new Map();

/** @type {Set<string>} actorKey -> active status-effect mutation lock */
const _defeatOverlayLocks = new Set();

/** @type {Map<string, Set< ReturnType<typeof setTimeout> >>} actorKey -> pending defeat overlay check timers */
const _defeatOverlayTimers = new Map();

/** @type {number} Timestamp of the most recent diceSoNiceRollComplete event */
let _lastDiceCompleteAt = 0;
let _dsnHookBound = false;

function _ensureDsnObserver() {
    if (_dsnHookBound || typeof Hooks?.on !== "function") return;
    _dsnHookBound = true;
    Hooks.on("diceSoNiceRollComplete", () => {
        _lastDiceCompleteAt = Date.now();
    });
}

function _clearDefeatOverlayTimers(actorKey = null) {
    if (actorKey) {
        const set = _defeatOverlayTimers.get(actorKey);
        if (set) {
            for (const t of set) clearTimeout(t);
            _defeatOverlayTimers.delete(actorKey);
        }
        return;
    }
    for (const set of _defeatOverlayTimers.values()) {
        for (const t of set) clearTimeout(t);
    }
    _defeatOverlayTimers.clear();
}

function _cancelPendingStrikes(tokenId = null) {
    if (tokenId) {
        const set = _pendingStrikeCancels.get(tokenId);
        if (set) {
            for (const cancel of set) cancel();
            _pendingStrikeCancels.delete(tokenId);
        }
        _clearDefeatOverlayTimers(`token:${tokenId}`);
        return;
    }
    for (const set of _pendingStrikeCancels.values()) {
        for (const cancel of set) cancel();
    }
    _pendingStrikeCancels.clear();
    _clearDefeatOverlayTimers();
}

function _isEnabled() {
    try { return Boolean(getSetting(SETTINGS.SPLATTER_ENABLED)); }
    catch { return true; }
}

function _isTokenMarksEnabled() {
    try { return getSetting(SETTINGS.TOKEN_MARKS_ENABLED) !== false; }
    catch { return true; }
}

function _isDeathDesaturationEnabled() {
    try { return getSetting(SETTINGS.DEATH_DESATURATION_ENABLED) !== false; }
    catch { return true; }
}

function _isMoreBloodEnabled() {
    try { return Boolean(getSetting(SETTINGS.MORE_BLOOD_ENABLED)); }
    catch { return false; }
}

function _isMovementTrailsEnabled() {
    try { return getSetting(SETTINGS.MOVEMENT_TRAILS_ENABLED) !== false; }
    catch { return true; }
}

function _isTokenShakeEnabled() {
    try { return getSetting(SETTINGS.TOKEN_SHAKE_ENABLED) !== false; }
    catch { return true; }
}

function _isAnyImpactEnabled() {
    return _isEnabled() || _isTokenShakeEnabled() || isScreenImpactEnabled() || isNearDeathSensoryEnabled();
}

function _scaleMode() {
    try { return getSetting(SETTINGS.SPLATTER_INTENSITY) || SPLATTER_INTENSITY.VISCERAL; }
    catch { return SPLATTER_INTENSITY.VISCERAL; }
}

function _intensityMultiplier() {
    const level = _scaleMode();
    if (typeof level === "number" && Number.isFinite(level)) {
        return Math.max(0.25, Math.min(1.5, level * 0.7));
    }
    if (level === SPLATTER_INTENSITY.CINEMATIC || level === SPLATTER_INTENSITY.DRAMATIC) return 1.0;
    if (level === SPLATTER_INTENSITY.VISCERAL || level === SPLATTER_INTENSITY.MODERATE) return 0.7;
    return 0.4;
}

export class SplatterController {
    static hooks = {
        canvasReady() {
            _ensureDsnObserver();
            _snapshotAllSceneTokens({ overwriteHp: true, overwritePos: true });
            if (!_isEnabled()) return;
            syncSplatterLayerElevation();
            const history = canvas?.scene?.getFlag?.(MODULE_ID, FLAGS.SCENE_HISTORY);
            if (Array.isArray(history) && history.length > 0) {
                for (const ev of history) {
                    if (ev?.seed !== undefined) _appliedHistorySeeds.add(ev.seed);
                }
                bakeHistoryBatch(history, {
                    scaleMode: _scaleMode(),
                    moreBlood: _isMoreBloodEnabled(),
                    enableTokenMarks: _isTokenMarksEnabled(),
                    shouldStampToken: (tokId) => !hasManagedActorWounds(tokId)
                });
            }
            syncAllSceneTokenWounds({
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled(),
                applySceneTravelDecay: true
            });
            for (const tok of canvas?.tokens?.placeables || []) {
                syncTokenWaterLeak(tok);
            }
            _syncAllTokensDeathDesaturation();
        },

        canvasTearDown() {
            _recentDamageEvents.clear();
            _recentHitKeys.clear();
            _lastExplicitHitId.clear();
            _lastDamageHookSource.clear();
            _sceneHistoryWriteQueues.clear();
            _preUpdateHp.clear();
            _knownActorHp.clear();
            _preMoveTokenPos.clear();
            _knownTokenPos.clear();
            _appliedHistorySeeds.clear();
            _recentTrailTokens.clear();
            _defeatOverlayLocks.clear();
            _cancelPendingStrikes();
            _clearAllTokensDeathDesaturation();
            clearAllTokenShakes();
            clearPendingScreenImpacts();
            resetAllSensoryState();
            resetActorWoundServiceState();
            destroySplatter();
        },

        drawToken(token) {
            if (!token || token.destroyed || token._destroyed) return;
            _snapshotTokenState(token, { overwriteHp: true, overwritePos: true });
            _syncTokenDeathDesaturation(token);
            if (_isEnabled()) {
                if (hasManagedActorWounds(token)) {
                    syncTokenWounds(token, {
                        enableTokenMarks: _isTokenMarksEnabled(),
                        moreBlood: _isMoreBloodEnabled()
                    });
                } else {
                    syncDetachedTokenOverlay(token);
                }
                syncTokenWaterLeak(token);
            }
        },

        createToken(tokenDoc) {
            if (!tokenDoc) return;
            _snapshotTokenState(tokenDoc, { overwriteHp: true, overwritePos: true });
            if (!_isEnabled()) return;
            const token = tokenDoc.object ?? canvas?.tokens?.get?.(tokenDoc.id) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenDoc.id);
            if (token && !token.destroyed && !token._destroyed) {
                _syncTokenDeathDesaturation(token);
                syncTokenWounds(token, {
                    enableTokenMarks: _isTokenMarksEnabled(),
                    moreBlood: _isMoreBloodEnabled()
                });
                syncTokenWaterLeak(token);
            }
        },

        destroyToken(token) {
            if (token?.id) {
                _cancelPendingStrikes(token.id);
                cancelTokenShake(token.id);
            }
            _setTokenDeathDesaturation(token, 0);
        },

        deleteToken(tokenDoc) {
            const id = tokenDoc?.id ?? tokenDoc?._id;
            if (id) {
                _preMoveTokenPos.delete(id);
                _knownTokenPos.delete(id);
                _recentTrailTokens.delete(id);
                _cancelPendingStrikes(id);
                cancelTokenShake(id);
            }
            if (tokenDoc?.object) {
                _setTokenDeathDesaturation(tokenDoc.object, 0);
            }
        },

        async "dnd5e.applyDamage"(actor, damageApplied, options) {
            if (!_isAnyImpactEnabled()) return;
            const amount = typeof damageApplied === "number" ? damageApplied : Number(damageApplied?.total ?? 1);
            if (amount < 0) {
                const targetToken = _findTokenForActor(actor);
                const maxHp = _readActorMaxHp(actor);
                const newHp = _readActorHp(actor);
                if (typeof newHp === "number") {
                    evaluateActorSensoryTransition(actor, targetToken, newHp + amount, newHp, maxHp);
                }
                if (_isEnabled()) {
                    mopUpActorWoundsForHealing(actor, targetToken, Math.abs(amount), maxHp, {
                        enableTokenMarks: _isTokenMarksEnabled(),
                        moreBlood: _isMoreBloodEnabled()
                    });
                    if (targetToken) syncTokenWaterLeak(targetToken);
                }
                return;
            }
            if (amount <= 0) return;

            const targetToken = _findTokenForActor(actor);
            if (!targetToken) {
                const currentHp = _readActorHp(actor);
                if (typeof currentHp === "number") {
                    evaluateActorSensoryTransition(actor, null, currentHp + amount, currentHp, _readActorMaxHp(actor));
                }
                return;
            }
            if (!shouldTokenSplatter(targetToken) && !_isTokenShakeEnabled() && !isScreenImpactEnabled() && !isNearDeathSensoryEnabled()) return;

            const key = _actorKey(actor, targetToken);
            const currentHp = _readActorHp(actor);
            const explicitHitId = _extractHitId(options);
            const hitKey = _buildHitKey(actor, targetToken, amount, currentHp, options);
            if (!_claimDamageHit(key, hitKey, explicitHitId, "applyDamage", options)) return;

            const damageType = _extractDamageType(options);
            if (typeof currentHp === "number" && currentHp <= 0) {
                _scheduleDefeatedNpcOverlayAssurance(actor, targetToken, options);
            }
            await _triggerTokenStrike(actor, targetToken, amount, currentHp, damageType, options?.attacker, options, hitKey);
        },

        "dnd5e.healActor"(actor, healingApplied) {
            if ((!_isEnabled() && !isNearDeathSensoryEnabled()) || !actor) return;
            const amount = typeof healingApplied === "number" ? healingApplied : Number(healingApplied?.total ?? 1);
            if (amount <= 0) return;
            const targetToken = _findTokenForActor(actor);
            const maxHp = _readActorMaxHp(actor);
            const newHp = _readActorHp(actor);
            if (typeof newHp === "number") {
                evaluateActorSensoryTransition(actor, targetToken, Math.max(0, newHp - amount), newHp, maxHp);
            }
            if (_isEnabled()) {
                mopUpActorWoundsForHealing(actor, targetToken, amount, maxHp, {
                    enableTokenMarks: _isTokenMarksEnabled(),
                    moreBlood: _isMoreBloodEnabled()
                });
                if (targetToken) syncTokenWaterLeak(targetToken);
            }
        },

        preUpdateActor(actor, changes, options) {
            if (!_isAnyImpactEnabled() || !actor?.id) return;
            if (!_touchesHp(changes)) return;
            const currentHp = _readActorHp(actor);
            if (typeof currentHp === "number") {
                const targetToken = _findTokenForActor(actor);
                const key = _actorKey(actor, targetToken);
                _snapshotAllSceneTokens({ excludeActorKey: key });
                _preUpdateHp.set(key, currentHp);
                _knownActorHp.set(key, currentHp);
                if (targetToken?.effects?.children) {
                    targetToken._bloodshedPreHitEffects = new WeakSet(targetToken.effects.children);
                }
                if (options && typeof options === "object") {
                    options._bloodshedPriorHp = currentHp;
                }
            }
        },

        async updateActor(actor, changes, options) {
            if (!_isAnyImpactEnabled() || !actor?.id) return;

            const flagChanges = changes?.flags?.[MODULE_ID];
            if (flagChanges && (FLAGS.ACTOR_WOUNDS in flagChanges || `-=${FLAGS.ACTOR_WOUNDS}` in flagChanges)) {
                syncActorTokenOverlays(actor, {
                    enableTokenMarks: _isTokenMarksEnabled(),
                    moreBlood: _isMoreBloodEnabled()
                });
            }

            const targetToken = _findTokenForActor(actor);
            const key = _actorKey(actor, targetToken);
            _snapshotAllSceneTokens({ excludeActorKey: key });

            const newHp = _readActorHp(actor);
            let prevHp = (options && typeof options._bloodshedPriorHp === "number")
                ? options._bloodshedPriorHp
                : (_preUpdateHp.get(key) ?? _knownActorHp.get(key));
            _preUpdateHp.delete(key);

            if (typeof prevHp !== "number" && typeof newHp === "number") {
                const dmgTaken = options?.damageTaken ?? options?.ionriftDamageTaken;
                if (typeof dmgTaken === "number" && Number.isFinite(dmgTaken) && dmgTaken !== 0) {
                    prevHp = newHp + dmgTaken;
                }
            }
            if (typeof newHp === "number") {
                _knownActorHp.set(key, newHp);
            }

            if (targetToken && typeof newHp === "number" && newHp > 0) {
                _syncTokenDeathDesaturation(targetToken, actor);
                if (typeof prevHp === "number" && prevHp <= 0) {
                    _clearDefeatedNpcOverlayOnHeal(actor, targetToken, options);
                }
            }

            if (typeof prevHp !== "number" || typeof newHp !== "number") return;
            const maxHp = _readActorMaxHp(actor);
            if (newHp > prevHp) {
                evaluateActorSensoryTransition(actor, targetToken, prevHp, newHp, maxHp);
                if (_isEnabled()) {
                    mopUpActorWoundsForHealing(actor, targetToken, newHp - prevHp, maxHp, {
                        enableTokenMarks: _isTokenMarksEnabled(),
                        moreBlood: _isMoreBloodEnabled()
                    });
                    if (targetToken) syncTokenWaterLeak(targetToken);
                }
                return;
            }
            if (newHp === prevHp) return;

            if (newHp <= 0 && prevHp > 0) {
                _scheduleDefeatedNpcOverlayAssurance(actor, targetToken, options);
            }

            if (!targetToken) {
                evaluateActorSensoryTransition(actor, null, prevHp, newHp, maxHp);
                return;
            }
            if (!shouldTokenSplatter(targetToken) && !_isTokenShakeEnabled() && !isScreenImpactEnabled() && !isNearDeathSensoryEnabled()) return;

            const amount = prevHp - newHp;
            const explicitHitId = _extractHitId(options);
            const hitKey = _buildHitKey(actor, targetToken, amount, newHp, options);
            if (!_claimDamageHit(key, hitKey, explicitHitId, "updateActor", options)) return;

            await _triggerTokenStrike(actor, targetToken, amount, newHp, null, null, options, hitKey);
        },

        preUpdateToken(tokenDoc, changes) {
            if (!tokenDoc?.id) return;
            _snapshotAllSceneTokens({ excludeTokenId: tokenDoc.id });
            if (
                changes?.x === undefined
                && changes?.y === undefined
                && changes?.level === undefined
                && changes?.elevation === undefined
            ) {
                return;
            }

            const snap = _readTokenPosSnapshot(tokenDoc);
            _preMoveTokenPos.set(tokenDoc.id, snap);
            _knownTokenPos.set(tokenDoc.id, snap);
        },

        async updateToken(tokenDoc, changes) {
            if (!tokenDoc?.id) return;
            _snapshotAllSceneTokens({ excludeTokenId: tokenDoc.id });

            const start = _preMoveTokenPos.get(tokenDoc.id) ?? _knownTokenPos.get(tokenDoc.id);
            _preMoveTokenPos.delete(tokenDoc.id);

            const nextSnap = _readTokenPosSnapshot(tokenDoc, changes, start);
            _knownTokenPos.set(tokenDoc.id, nextSnap);

            const tokenObj = tokenDoc.object ?? canvas?.tokens?.get?.(tokenDoc.id) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenDoc.id) ?? tokenDoc;
            if (_isEnabled() && (changes?.rotation !== undefined || changes?.lockRotation !== undefined)) {
                const nextLocked = changes?.lockRotation ?? tokenDoc?.lockRotation;
                const nextRot = nextLocked
                    ? 0
                    : (typeof changes?.rotation === "number" ? changes.rotation : undefined);
                syncTokenOverlayRotation(tokenObj, nextRot);
            }
            if (_isEnabled() && (changes?.x !== undefined || changes?.y !== undefined)) {
                syncTokenWaterLeak(tokenObj);
            }

            if (!_isEnabled() || !_isMovementTrailsEnabled() || !start) return;
            if (changes?.x === undefined && changes?.y === undefined) return;

            // Suppress drag smears across level transitions or teleporter jumps
            const levelChanged = Boolean(changes?.level !== undefined && start.level && changes.level !== start.level);
            if (levelChanged) return;

            const endX = nextSnap.x;
            const endY = nextSnap.y;
            const dist = Math.hypot(endX - start.x, endY - start.y);
            const maxTrailDist = (canvas?.grid?.size ?? 100) * 10;
            if (dist < 12 || dist > maxTrailDist) return;

            if (!shouldTokenSplatter(tokenObj)) return;

            const actor = tokenObj.actor ?? tokenDoc.actor;
            const trailState = _resolveActorTrailState(actor);
            if (!trailState) return;

            const bioKey = resolveBiologyKey(actor);
            if (bioKey === "incorporeal") return;

            const seed = _deriveTrailSeed(tokenDoc.id, start.x, start.y, endX, endY);
            _appliedHistorySeeds.add(seed);
            _recentTrailTokens.set(tokenDoc.id, Date.now());

            const tokenRadius = resolveVisualTokenRadius(tokenObj, actor, start.w, start.h);
            const includeRestPool = trailState === TRAIL_STATE.NEAR_DEATH;
            const activeLevelId = canvas?.level?.id ?? null;
            const tokenLevelId = nextSnap.level ?? null;
            const isOnViewedLevel = !activeLevelId || !tokenLevelId || tokenLevelId === activeLevelId;

            if (isOnViewedLevel) {
                spawnTrailSegment({
                    points: [{ x: start.x, y: start.y }, { x: endX, y: endY }],
                    token: tokenObj,
                    actor,
                    tokenW: start.w,
                    tokenH: start.h,
                    tokenRadius,
                    biology: bioKey,
                    trailState,
                    scaleMode: _scaleMode(),
                    moreBlood: _isMoreBloodEnabled(),
                    includeRestPool,
                    elevation: nextSnap.elevation,
                    seed
                });
            }

            await _appendSceneHistory({
                k: "t",
                pts: [Math.round(start.x), Math.round(start.y), Math.round(endX), Math.round(endY)],
                r: Math.round(tokenRadius),
                bio: bioKey,
                tr: trailState,
                pool: includeRestPool ? 1 : 0,
                tokId: tokenDoc.id,
                ...(tokenLevelId ? { lvl: tokenLevelId } : {}),
                seed
            });
        },

        updateScene(scene, changes) {
            if (!scene || scene.id !== canvas?.scene?.id) return;
            const flagChanges = changes?.flags?.[MODULE_ID];
            if (!flagChanges) return;
            if (`-=${FLAGS.SCENE_HISTORY}` in flagChanges || flagChanges[FLAGS.SCENE_HISTORY] === null) {
                _appliedHistorySeeds.clear();
                clearDecals();
                syncAllSceneTokenWounds({
                    enableTokenMarks: _isTokenMarksEnabled(),
                    moreBlood: _isMoreBloodEnabled()
                });
                return;
            }
            const updatedHistory = flagChanges[FLAGS.SCENE_HISTORY];
            if (_isEnabled() && Array.isArray(updatedHistory) && updatedHistory.length > 0) {
                _syncIncrementalSceneHistory(updatedHistory);
            }
        },

        updateWorldTime(worldTime, dt) {
            if (!_isEnabled()) return;
            advanceWorldTimeDecay(worldTime, dt, {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            });
        },

        "dnd5e.restCompleted"(actor, result, config) {
            if (!actor) return;
            const isLong = Boolean(result?.longRest || config?.type === "long" || result?.type === "long");
            cleanActorWounds(actor, isLong ? "long" : "short", {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            });
        },

        "dnd5e.longRest"(actor) {
            if (!actor) return;
            cleanActorWounds(actor, "long", {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            });
        },

        "dnd5e.shortRest"(actor) {
            if (!actor) return;
            cleanActorWounds(actor, "short", {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            });
        },

        "ionrift.respite.resolutionEntered"(payload) {
            const restType = payload?.restType === "short" ? "short" : "long";
            const opts = {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            };
            const partyMembers = game?.ionrift?.library?.party?.getMembers?.() ?? [];
            const seen = new Set();
            for (const actor of partyMembers) {
                if (!actor?.id || seen.has(actor.id)) continue;
                seen.add(actor.id);
                cleanActorWounds(actor, restType, opts);
            }
            const placeables = canvas?.tokens?.placeables;
            if (Array.isArray(placeables)) {
                for (const token of placeables) {
                    const actor = token?.actor;
                    if (!actor?.id || seen.has(actor.id) || token?.document?.actorLink === false) continue;
                    seen.add(actor.id);
                    cleanActorWounds(actor, restType, opts);
                }
            }
        },

        "pf2e.restForTheNight"(actorOrActors) {
            const list = Array.isArray(actorOrActors) ? actorOrActors : [actorOrActors];
            const opts = {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            };
            for (const actor of list) {
                if (actor) cleanActorWounds(actor, "long", opts);
            }
        },

        createChatMessage(msg) {
            if (!msg) return;
            const rawOpts = msg.flags?.pf2e?.context?.options;
            const optList = Array.isArray(rawOpts)
                ? rawOpts
                : (rawOpts instanceof Set ? [...rawOpts] : []);
            const isTreatWounds = optList.some(o => String(o).includes("action:treat-wounds"))
                || /\btreat\s+wounds\b/i.test(String(msg.flavor ?? ""));
            if (!isTreatWounds) return;

            const actor = msg.actor
                ?? msg.speakerActor
                ?? (msg.speaker?.actor ? game?.actors?.get?.(msg.speaker.actor) : null);
            if (actor) {
                cleanActorWounds(actor, "short", {
                    enableTokenMarks: _isTokenMarksEnabled(),
                    moreBlood: _isMoreBloodEnabled()
                });
            }
        },

        updateCombat(combat) {
            if (!combat) return;
            evaluateCombatTurnSensoryPulse(combat);
        },

        renderTokenConfig(app, html) {
            if (!game.user?.isGM || !_isEnabled()) return;

            const tokenDoc = app.document ?? app.object;
            if (!tokenDoc) return;

            const root = _resolveHtmlRoot(html);
            if (!root || root.querySelector?.(".ionrift-bloodshed-no-splatter")) return;

            const noSplatter = Boolean(tokenDoc.getFlag(MODULE_ID, FLAGS.NO_SPLATTER));

            const fieldHtml = `
                <div class="form-group ionrift-bloodshed-no-splatter">
                    <label>Suppress Damage Splatter</label>
                    <div class="form-fields">
                        <input type="checkbox" name="flags.${MODULE_ID}.${FLAGS.NO_SPLATTER}" ${noSplatter ? "checked" : ""} />
                    </div>
                    <p class="hint">Disable fluid splatter bursts when this token takes damage.</p>
                </div>
            `;

            const appearanceTab = root.querySelector?.('.tab[data-tab="appearance"]');
            const target = appearanceTab ?? root.querySelector?.("form");
            if (target) {
                target.insertAdjacentHTML("beforeend", fieldHtml);
                app.setPosition?.({ height: "auto" });
            }
        }
    };

    static async clearSceneSplatter() {
        await _clearSceneSplatter();
    }

    static resolveAttacker(targetActor, options = {}) {
        const targetToken = _findTokenForActor(targetActor);
        return _resolveAttacker(targetActor, targetToken, options);
    }

    static buildHitKey(actor, targetToken, damageAmount, newHp, options) {
        return _buildHitKey(actor, targetToken, damageAmount, newHp, options);
    }

    static deriveStrikeSeed(actorOrHitKey, targetToken, damageAmount, newHp, options) {
        if (typeof actorOrHitKey === "string") {
            return _seedFromHitKey(actorOrHitKey);
        }
        return _deriveStrikeSeed(actorOrHitKey, targetToken, damageAmount, newHp, options);
    }

    static onSettingsPreview() {
        _syncAllTokensDeathDesaturation();
        syncAllSceneTokenWounds({
            enableTokenMarks: _isTokenMarksEnabled(),
            moreBlood: _isMoreBloodEnabled()
        });
    }
    static onSettingsClose() {}
}

const IMPACT_SETTLE_GRACE_MS = 520;
const IMPACT_DICE_TIMEOUT_MS = 8000;
const LETHAL_OVERLAY_HOLD_MS = 700;
const LETHAL_OVERLAY_FADE_MS = 450;
const DEATH_DESATURATION_AMOUNT = 0.70;

function _getTokenPortraitDisplayObject(token) {
    if (!token || token.destroyed || token._destroyed) return null;
    if (token.mesh && !token.mesh.destroyed && !token.mesh._destroyed) return token.mesh;
    if (token.icon && !token.icon.destroyed && !token.icon._destroyed) return token.icon;
    return null;
}

function _isTokenDead(token, actorOverride = null) {
    const actor = actorOverride ?? token?.actor;
    if (actor) {
        const hp = _readActorHp(actor);
        if (typeof hp === "number") return hp <= 0;
        const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
        if (actor.statuses?.has?.(defeatedId) || actor.statuses?.has?.("dead") || actor.statuses?.has?.("defeated")) {
            return true;
        }
    }
    if (token?.combatant?.defeated === true) return true;
    return false;
}

function _setTokenDeathDesaturation(token, amount) {
    const target = _getTokenPortraitDisplayObject(token);
    if (!target) return;

    const clamped = Math.max(0, Math.min(1, Number(amount) || 0));
    if (clamped <= 0.001) {
        const existingFilter = target._bloodshedDesatFilter;
        if (existingFilter) {
            if (Array.isArray(target.filters)) {
                const next = target.filters.filter(f => f !== existingFilter && !f?._bloodshedDeathDesat);
                target.filters = next.length > 0 ? next : null;
            }
            delete target._bloodshedDesatFilter;
        }
        return;
    }

    let filter = target._bloodshedDesatFilter;
    if (!filter) {
        const FilterClass = globalThis.PIXI?.ColorMatrixFilter ?? globalThis.PIXI?.filters?.ColorMatrixFilter;
        filter = FilterClass ? new FilterClass() : { matrix: new Array(20).fill(0) };
        filter._bloodshedDeathDesat = true;
        target._bloodshedDesatFilter = filter;
    }

    const currFilters = Array.isArray(target.filters)
        ? target.filters
        : (target.filters ? [target.filters] : []);
    if (!currFilters.includes(filter)) {
        target.filters = [...currFilters, filter];
    }

    // Rec.709 luminance blend at (1 - clamped) saturation (0.30 saturation when clamped = 0.70)
    const s = 1 - clamped;
    const inv = clamped;
    const lr = 0.2126 * inv;
    const lg = 0.7152 * inv;
    const lb = 0.0722 * inv;
    const m = [
        lr + s, lg,     lb,     0, 0,
        lr,     lg + s, lb,     0, 0,
        lr,     lg,     lb + s, 0, 0,
        0,      0,      0,      1, 0
    ];

    filter.desaturateAmount = clamped;
    if (filter.matrix && typeof filter.matrix.length === "number") {
        for (let i = 0; i < 20; i++) filter.matrix[i] = m[i];
    } else {
        filter.matrix = m;
    }
    if (filter.uniforms?.m && filter.uniforms.m !== filter.matrix) {
        for (let i = 0; i < 20; i++) filter.uniforms.m[i] = m[i];
    }
}

function _isAuthoritativeMutationClient() {
    const activeGM = game?.users?.activeGM;
    if (activeGM) return game?.user?.id === activeGM.id;
    return Boolean(game?.user?.isGM);
}

function _isEligibleDefeatedNpc(actor, token = null) {
    if (!actor || actor.hasPlayerOwner) return false;
    const type = String(actor.type ?? "").toLowerCase();
    if (!type || ["character", "pc", "player", "party", "group", "loot", "hazard", "vehicle", "familiar"].includes(type)) {
        return false;
    }
    if (token && !shouldTokenSplatter(token)) return false;
    if (game?.system?.id === "pf2e") {
        try {
            const deadAtZero = game.settings?.get?.("pf2e", "automation.actorsDeadAtZero");
            if (deadAtZero === "neither" || deadAtZero === "charactersOnly") return false;
        } catch {}
    }
    const maxHp = _readActorMaxHp(actor);
    if (typeof maxHp !== "number" || maxHp <= 0) return false;
    const hp = _readActorHp(actor);
    if (typeof hp !== "number" || hp > 0) return false;
    if (actor.statuses?.has?.("dying") || actor.statuses?.has?.("unconscious")) return false;
    return true;
}

function _getDefeatedStatusEffects(actor) {
    const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
    const effects = actor?.effects?.contents ?? (Array.isArray(actor?.effects) ? actor.effects : []);
    return effects.filter(e =>
        e && !e.disabled && (
            e.statuses?.has?.(defeatedId)
            || e.statuses?.has?.("dead")
            || e.statuses?.has?.("defeated")
        )
    );
}

function _hasDefeatedOverlay(actor, token = null) {
    const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
    const hasStatus = Boolean(
        actor?.statuses?.has?.(defeatedId)
        || actor?.statuses?.has?.("dead")
        || actor?.statuses?.has?.("defeated")
    );
    if (!hasStatus) return false;

    const matching = _getDefeatedStatusEffects(actor);
    if (matching.length > 0) {
        const hasOverlayFlag = matching.some(e =>
            e?.getFlag?.("core", "overlay") === true || e?.flags?.core?.overlay === true
        );
        if (!hasOverlayFlag) return false;
    }
    return true;
}

async function _ensureDefeatedNpcOverlay(actor, targetToken = null) {
    if (!_isEnabled() || !_isAuthoritativeMutationClient()) return false;
    const resolvedToken = targetToken ?? _findTokenForActor(actor);
    const resolvedActor = resolvedToken?.actor ?? actor;
    if (!_isEligibleDefeatedNpc(resolvedActor, resolvedToken)) return false;

    const key = _actorKey(resolvedActor, resolvedToken);
    if (_defeatOverlayLocks.has(key)) return false;
    _defeatOverlayLocks.add(key);

    try {
        if (!_isEligibleDefeatedNpc(resolvedActor, resolvedToken)) return false;
        const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
        let changed = false;

        if (!_hasDefeatedOverlay(resolvedActor, resolvedToken)) {
            const matching = _getDefeatedStatusEffects(resolvedActor);
            const nonOverlay = matching.find(e =>
                !(e?.getFlag?.("core", "overlay") === true || e?.flags?.core?.overlay === true)
            );
            if (nonOverlay && typeof nonOverlay.update === "function") {
                await nonOverlay.update({ "flags.core.overlay": true });
                changed = true;
            } else if (typeof resolvedActor.toggleStatusEffect === "function") {
                await resolvedActor.toggleStatusEffect(defeatedId, { overlay: true, active: true });
                changed = true;
            }
        }

        const combatant = resolvedToken?.combatant;
        if (combatant && !combatant.defeated && typeof combatant.update === "function") {
            await combatant.update({ defeated: true });
            changed = true;
        }

        if (
            resolvedToken
            && !resolvedToken.destroyed
            && !resolvedToken._destroyed
            && _hasDefeatedOverlay(resolvedActor, resolvedToken)
            && !resolvedToken.effects?.overlay
            && typeof resolvedToken.drawEffects === "function"
        ) {
            await resolvedToken.drawEffects();
        }

        return changed;
    } catch {
        return false;
    } finally {
        _defeatOverlayLocks.delete(key);
    }
}

function _scheduleDefeatedNpcOverlayAssurance(actor, targetToken = null, options = null) {
    if (!_isEnabled() || !_isAuthoritativeMutationClient()) return;
    const resolvedToken = targetToken ?? _findTokenForActor(actor);
    const resolvedActor = resolvedToken?.actor ?? actor;
    if (!_isEligibleDefeatedNpc(resolvedActor, resolvedToken)) return;

    const key = _actorKey(resolvedActor, resolvedToken);
    _clearDefeatOverlayTimers(key);

    // When PF2e ActorPF2e#applyDamage is actively processing an undefeated combatant,
    // it awaits actor.update(...) and then calls combatant.toggleDefeated(), which calls
    // actor.toggleStatusEffect("dead", { overlay: true }) WITHOUT active: true.
    // Waiting 260ms avoids racing PF2e's blind toggle while still guaranteeing the overlay
    // is applied well before Bloodshed's 700ms lethal overlay hold begins fading in.
    const pf2eWillToggle = game?.system?.id === "pf2e"
        && options?.damageTaken !== undefined
        && Boolean(resolvedToken?.combatant && !resolvedToken.combatant.isDefeated);

    const delays = pf2eWillToggle ? [260, 620] : [40, 280, 620];
    const timerSet = new Set();
    _defeatOverlayTimers.set(key, timerSet);

    for (const delayMs of delays) {
        const timer = setTimeout(() => {
            timerSet.delete(timer);
            if (timerSet.size === 0) _defeatOverlayTimers.delete(key);
            void _ensureDefeatedNpcOverlay(resolvedActor, resolvedToken);
        }, delayMs);
        timerSet.add(timer);
    }
}

function _clearDefeatedNpcOverlayOnHeal(actor, targetToken = null, options = null) {
    if (!_isEnabled() || !_isAuthoritativeMutationClient()) return;
    const resolvedToken = targetToken ?? _findTokenForActor(actor);
    const resolvedActor = resolvedToken?.actor ?? actor;
    if (!resolvedActor || resolvedActor.hasPlayerOwner) return;
    const type = String(resolvedActor.type ?? "").toLowerCase();
    if (!type || ["character", "pc", "player", "party", "group", "loot", "hazard", "vehicle", "familiar"].includes(type)) {
        return;
    }

    const key = _actorKey(resolvedActor, resolvedToken);
    _clearDefeatOverlayTimers(key);

    const pf2eWillToggle = game?.system?.id === "pf2e"
        && typeof options?.damageTaken === "number"
        && options.damageTaken < 0
        && Boolean(resolvedToken?.combatant?.isDefeated);

    const delayMs = pf2eWillToggle ? 260 : 40;
    const timerSet = new Set();
    _defeatOverlayTimers.set(key, timerSet);

    const timer = setTimeout(async () => {
        timerSet.delete(timer);
        if (timerSet.size === 0) _defeatOverlayTimers.delete(key);
        const hp = _readActorHp(resolvedActor);
        if (typeof hp !== "number" || hp <= 0) return;
        if (_defeatOverlayLocks.has(key)) return;

        const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
        const hasStatus = Boolean(
            resolvedActor.statuses?.has?.(defeatedId)
            || resolvedActor.statuses?.has?.("dead")
        );
        if (!hasStatus && !resolvedToken?.combatant?.defeated) return;

        _defeatOverlayLocks.add(key);
        try {
            if (hasStatus && typeof resolvedActor.toggleStatusEffect === "function") {
                await resolvedActor.toggleStatusEffect(defeatedId, { overlay: true, active: false });
            }
            if (resolvedToken?.combatant?.defeated && typeof resolvedToken.combatant.update === "function") {
                await resolvedToken.combatant.update({ defeated: false });
            }
        } catch {} finally {
            _defeatOverlayLocks.delete(key);
        }
    }, delayMs);
    timerSet.add(timer);
}

function _syncTokenDeathDesaturation(token, actorOverride = null) {
    if (!token || token.destroyed || token._destroyed) return;
    if (!_isEnabled() || !shouldTokenSplatter(token)) {
        _setTokenDeathDesaturation(token, 0);
        return;
    }
    const resolvedActor = actorOverride ?? token.actor;
    const dead = _isTokenDead(token, resolvedActor);
    if (!dead) {
        if (typeof token._bloodshedCancelOverlayHold === "function") {
            token._bloodshedCancelOverlayHold();
        }
        _setTokenDeathDesaturation(token, 0);
        return;
    }

    if (_isEligibleDefeatedNpc(resolvedActor, token) && !_hasDefeatedOverlay(resolvedActor, token)) {
        _scheduleDefeatedNpcOverlayAssurance(resolvedActor, token);
    }

    if (!_isDeathDesaturationEnabled()) {
        _setTokenDeathDesaturation(token, 0);
        return;
    }
    // While an active lethal strike transition is animating desaturation, let it drive the ramp
    if (typeof token._bloodshedCancelOverlayHold === "function") return;
    _setTokenDeathDesaturation(token, DEATH_DESATURATION_AMOUNT);
}

function _syncAllTokensDeathDesaturation() {
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    for (const token of placeables) {
        _syncTokenDeathDesaturation(token);
    }
}

function _clearAllTokensDeathDesaturation() {
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    for (const token of placeables) {
        _setTokenDeathDesaturation(token, 0);
    }
}

function _beginLethalOverlayHold(targetToken) {
    if (!targetToken || targetToken.destroyed || targetToken._destroyed) return null;

    if (typeof targetToken._bloodshedCancelOverlayHold === "function") {
        targetToken._bloodshedCancelOverlayHold();
    }

    const tokenId = targetToken.id;
    const preHitSet = targetToken._bloodshedPreHitEffects instanceof WeakSet
        ? targetToken._bloodshedPreHitEffects
        : null;
    targetToken._bloodshedPreHitEffects = null;

    const trackedSprites = new Set();
    let strikeStartedAt = null;
    let fadeAssuranceChecked = false;
    let cancelled = false;
    let pollTimer = null;

    const collectTargetSprites = () => {
        const effects = targetToken.effects;
        if (!effects || effects.destroyed || effects._destroyed) return;
        const { w: tokenW } = _getTokenDimensions(targetToken);

        const register = (spr) => {
            if (!spr || spr === effects.bg || spr.destroyed || spr._destroyed) return;
            if (!trackedSprites.has(spr)) {
                const rawAlpha = typeof spr.alpha === "number" && spr.alpha > 0.05 ? spr.alpha : 0.8;
                spr._bloodshedBaseAlpha = spr._bloodshedBaseAlpha ?? rawAlpha;
                trackedSprites.add(spr);
            }
        };

        if (effects.overlay) {
            register(effects.overlay);
        }
        if (Array.isArray(effects.children)) {
            for (const child of effects.children) {
                if (!child || child === effects.bg) continue;
                const isNew = preHitSet ? !preHitSet.has(child) : false;
                const isLargeOverlay = (Number(child.width) || 0) >= tokenW * 0.45;
                if (child === effects.overlay || isNew || isLargeOverlay) {
                    register(child);
                }
            }
        }
    };

    const applyAlphaFactor = (factor) => {
        collectTargetSprites();
        const clamped = Math.max(0, Math.min(1, factor));
        for (const spr of trackedSprites) {
            if (!spr || spr.destroyed || spr._destroyed) continue;
            const baseAlpha = spr._bloodshedBaseAlpha ?? 0.8;
            spr.alpha = baseAlpha * clamped;
        }
    };

    const restoreAll = () => {
        collectTargetSprites();
        for (const spr of trackedSprites) {
            if (!spr || spr.destroyed || spr._destroyed) continue;
            spr.alpha = (typeof spr._bloodshedBaseAlpha === "number" && spr._bloodshedBaseAlpha > 0.05)
                ? spr._bloodshedBaseAlpha
                : 0.8;
            delete spr._bloodshedBaseAlpha;
        }
        if (targetToken?.effects?.overlay && !targetToken.effects.overlay.destroyed) {
            targetToken.effects.overlay.alpha = 0.8;
            delete targetToken.effects.overlay._bloodshedBaseAlpha;
        }
        if (targetToken?.effects && !targetToken.effects.destroyed) {
            targetToken.effects.renderable = true;
        }
        trackedSprites.clear();
    };

    const cleanup = () => {
        if (pollTimer !== null) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        if (targetToken._bloodshedCancelOverlayHold === cancel) {
            delete targetToken._bloodshedCancelOverlayHold;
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
        if (cancelled) return;
        cancelled = true;
        cleanup();
        restoreAll();
        if (targetToken && !targetToken.destroyed && !targetToken._destroyed && _isTokenDead(targetToken) && _isEnabled() && shouldTokenSplatter(targetToken)) {
            if (_isDeathDesaturationEnabled()) {
                _setTokenDeathDesaturation(targetToken, DEATH_DESATURATION_AMOUNT);
            } else {
                _setTokenDeathDesaturation(targetToken, 0);
            }
            if (_isEligibleDefeatedNpc(targetToken.actor, targetToken) && !_hasDefeatedOverlay(targetToken.actor, targetToken)) {
                void _ensureDefeatedNpcOverlay(targetToken.actor, targetToken);
            }
        } else {
            _setTokenDeathDesaturation(targetToken, 0);
        }
    };

    targetToken._bloodshedCancelOverlayHold = cancel;
    if (tokenId) {
        let set = _pendingStrikeCancels.get(tokenId);
        if (!set) {
            set = new Set();
            _pendingStrikeCancels.set(tokenId, set);
        }
        set.add(cancel);
    }

    applyAlphaFactor(0);
    _setTokenDeathDesaturation(targetToken, 0);

    const totalTransitionMs = LETHAL_OVERLAY_HOLD_MS + LETHAL_OVERLAY_FADE_MS;

    const tick = () => {
        if (cancelled || !targetToken || targetToken.destroyed || targetToken._destroyed) {
            cancel();
            return;
        }
        if (strikeStartedAt === null) {
            applyAlphaFactor(0);
            _setTokenDeathDesaturation(targetToken, 0);
            return;
        }
        const elapsed = Date.now() - strikeStartedAt;
        if (_isDeathDesaturationEnabled()) {
            const desatProgress = Math.max(0, Math.min(1, elapsed / totalTransitionMs));
            const desatSmooth = desatProgress * desatProgress * (3 - 2 * desatProgress);
            _setTokenDeathDesaturation(targetToken, DEATH_DESATURATION_AMOUNT * desatSmooth);
        } else {
            _setTokenDeathDesaturation(targetToken, 0);
        }

        if (elapsed < LETHAL_OVERLAY_HOLD_MS) {
            applyAlphaFactor(0);
            return;
        }
        if (!fadeAssuranceChecked) {
            fadeAssuranceChecked = true;
            if (_isEligibleDefeatedNpc(targetToken.actor, targetToken) && !_hasDefeatedOverlay(targetToken.actor, targetToken)) {
                void _ensureDefeatedNpcOverlay(targetToken.actor, targetToken);
            }
        }
        const fadeElapsed = elapsed - LETHAL_OVERLAY_HOLD_MS;
        if (fadeElapsed >= LETHAL_OVERLAY_FADE_MS) {
            cancel();
            return;
        }
        const t = fadeElapsed / LETHAL_OVERLAY_FADE_MS;
        const smooth = t * t * (3 - 2 * t);
        applyAlphaFactor(smooth);
    };

    pollTimer = setInterval(tick, 30);

    return {
        notifyStrikeExecuted() {
            if (cancelled) return;
            strikeStartedAt = Date.now();
            applyAlphaFactor(0);
            _setTokenDeathDesaturation(targetToken, 0);
        },
        cancel
    };
}

function _isDiceSoNiceActive() {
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

async function _triggerTokenStrike(actor, targetToken, damageAmount, newHp, explicitDamageType, explicitAttacker, options, hitKey = null) {
    _ensureDsnObserver();
    const initialCenter = _getTokenCenter(targetToken);
    let angle;
    const attackerToken = explicitAttacker
        ? _findTokenForActor(explicitAttacker)
        : _resolveAttacker(actor, targetToken, options);

    if (attackerToken) {
        const ac = _getTokenCenter(attackerToken);
        angle = resolveAttackAngle(ac.x, ac.y, initialCenter.x, initialCenter.y);
    }

    const damageType = explicitDamageType || _extractDamageType(options, attackerToken);
    const weapon = _normalizeWeaponShape(damageType);

    const seed = _deriveStrikeSeed(actor, targetToken, damageAmount, newHp, options, hitKey);
    const rng = createSeededRng(seed);
    if (typeof angle !== "number") {
        angle = rng() * Math.PI * 2;
    }

    _swingParity = rng() < 0.5 ? 1 : -1;
    const swingParity = _swingParity;
    const swingTheta = rollSlashSwingTheta(rng);

    const creatureType = resolveCreatureType(actor);
    const bioKey = resolveBiologyKey(actor);
    const maxHp = _readActorMaxHp(actor);
    const isLethal = typeof newHp === "number" && newHp <= 0 && damageAmount > 0;
    const weightKey = isLethal
        ? "critical"
        : resolveHitWeight({ damageAmount, maxHp, intensity: _intensityMultiplier() }).key;

    const lethalOverlayHold = (isLethal && _isEnabled() && shouldTokenSplatter(targetToken))
        ? _beginLethalOverlayHold(targetToken)
        : null;

    const strikeContext = {
        actor,
        targetToken,
        attackerToken,
        damageAmount,
        newHp,
        maxHp,
        damageType,
        weapon,
        angle,
        swingParity,
        swingTheta,
        creatureType,
        bioKey,
        weightKey,
        seed,
        lethalOverlayHold,
        options
    };

    if (options?._bloodshedImmediate || !_isDiceSoNiceActive()) {
        await _executeTokenStrike(strikeContext);
        return;
    }

    await _scheduleTokenStrikeWithGrace(strikeContext);
}

function _scheduleTokenStrikeWithGrace(strikeContext) {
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
                Promise.resolve(_executeTokenStrike(strikeContext)).finally(() => resolveDone?.());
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
                Promise.resolve(_executeTokenStrike(strikeContext)).finally(() => resolveDone?.());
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

        const hadDiceInFlight = _hasActive3dDice();
        if (!hadDiceInFlight) {
            const settleMs = _hadRecentCardOrDiceActivity(4500) ? IMPACT_SETTLE_GRACE_MS : 0;
            fireAfterGrace(settleMs);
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

async function _executeTokenStrike({
    actor,
    targetToken,
    attackerToken,
    damageAmount,
    newHp,
    maxHp,
    damageType,
    weapon,
    angle,
    swingParity,
    swingTheta,
    creatureType,
    bioKey,
    weightKey,
    seed,
    lethalOverlayHold,
    options
}) {
    if (!targetToken || targetToken.destroyed || targetToken._destroyed) return;
    lethalOverlayHold?.notifyStrikeExecuted?.();
    const center = _getTokenCenter(targetToken);

    if (_isTokenShakeEnabled()) {
        shakeToken(targetToken, {
            attackerToken,
            angle: attackerToken ? angle : undefined,
            damageAmount,
            maxHp,
            weight: weightKey,
            scaleMode: _scaleMode()
        });
    }

    if (isScreenImpactEnabled()) {
        queueStrikeScreenImpact({
            actor,
            targetToken,
            damageAmount,
            newHp,
            maxHp,
            weightKey,
            scaleMode: _scaleMode(),
            options
        });
    }

    if (isNearDeathSensoryEnabled()) {
        const prevHp = (typeof newHp === "number" && typeof damageAmount === "number")
            ? newHp + damageAmount
            : null;
        evaluateActorSensoryTransition(actor, targetToken, prevHp, newHp, maxHp);
    }

    if (!_isEnabled() || !shouldTokenSplatter(targetToken)) return;

    const { w: tokenW, h: tokenH } = _getTokenDimensions(targetToken);
    const tokenRadius = resolveVisualTokenRadius(targetToken, actor, tokenW, tokenH);
    const tokenLevelId = _resolveTokenLevelId(targetToken);
    const tokenElevation = _resolveTokenElevation(targetToken);
    const activeLevelId = canvas?.level?.id ?? null;
    const isOnViewedLevel = !activeLevelId || !tokenLevelId || tokenLevelId === activeLevelId;

    const eventRecord = {
        k: "s",
        x: Math.round(center.x),
        y: Math.round(center.y),
        r: Math.round(tokenRadius),
        a: Number(angle.toFixed(3)),
        w: weapon,
        wt: weightKey,
        bio: bioKey,
        tokId: targetToken.id,
        sp: swingParity,
        st: Number(swingTheta.toFixed(3)),
        ...(tokenLevelId ? { lvl: tokenLevelId } : {}),
        seed
    };

    _appliedHistorySeeds.add(seed);

    if (isOnViewedLevel) {
        spawnSplatter({
            x: eventRecord.x,
            y: eventRecord.y,
            tokenW,
            tokenH,
            tokenRadius: eventRecord.r,
            token: targetToken,
            tokenId: targetToken.id,
            actor,
            biology: bioKey,
            angle: eventRecord.a,
            type: damageType,
            weapon,
            weight: weightKey,
            damageAmount,
            maxHp,
            scaleMode: _scaleMode(),
            moreBlood: _isMoreBloodEnabled(),
            intensity: _intensityMultiplier(),
            tint: resolveSplatterTint(damageType, creatureType),
            enableTokenMarks: _isTokenMarksEnabled(),
            swingParity,
            swingTheta: eventRecord.st,
            elevation: tokenElevation,
            seed
        });
    }

    const tokenRotRad = (resolveTokenRotationDeg(targetToken) * Math.PI) / 180;
    recordActorWound(actor, targetToken, {
        a: Number((eventRecord.a - tokenRotRad).toFixed(3)),
        w: weapon,
        wt: weightKey,
        bio: bioKey,
        sp: swingParity,
        st: eventRecord.st,
        seed
    });

    await _appendSceneHistory(eventRecord);
}

async function _clearSceneSplatter() {
    _cancelPendingStrikes();
    _appliedHistorySeeds.clear();
    clearDecals();
    clearSceneActorsWounds();
    clearAllTokenShakes();
    const targetScene = canvas?.scene;
    if (game.user?.isGM && targetScene?.unsetFlag) {
        const queueKey = _sceneQueueKey(targetScene);
        const prev = _sceneHistoryWriteQueues.get(queueKey);
        const runUnset = async () => {
            try { await targetScene.unsetFlag(MODULE_ID, FLAGS.SCENE_HISTORY); } catch {}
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

function _sceneQueueKey(scene) {
    return scene?.id ?? scene?._id ?? scene;
}

async function _writeSceneHistoryRecord(targetScene, eventRecord) {
    try {
        const existing = targetScene.getFlag(MODULE_ID, FLAGS.SCENE_HISTORY);
        const list = Array.isArray(existing) ? existing.slice() : [];
        if (eventRecord?.seed !== undefined && list.some(e => e?.seed === eventRecord.seed)) {
            return;
        }
        list.push(eventRecord);
        const trimmed = list.length > MAX_HISTORY_EVENTS
            ? list.slice(list.length - MAX_HISTORY_EVENTS)
            : list;
        await targetScene.setFlag(MODULE_ID, FLAGS.SCENE_HISTORY, trimmed);
    } catch {
        /* ignore persistence errors in headless or uninitialized scenes */
    }
}

function _appendSceneHistory(eventRecord, targetScene = canvas?.scene) {
    if (!game.user?.isGM || !targetScene?.getFlag || !targetScene?.setFlag) {
        return Promise.resolve();
    }
    const queueKey = _sceneQueueKey(targetScene);
    const prev = _sceneHistoryWriteQueues.get(queueKey);
    const next = prev
        ? prev.catch(() => {}).then(() => _writeSceneHistoryRecord(targetScene, eventRecord))
        : _writeSceneHistoryRecord(targetScene, eventRecord);
    const tracked = next.finally(() => {
        if (_sceneHistoryWriteQueues.get(queueKey) === tracked) {
            _sceneHistoryWriteQueues.delete(queueKey);
        }
    });
    _sceneHistoryWriteQueues.set(queueKey, tracked);
    return tracked;
}

function _syncIncrementalSceneHistory(historyEvents) {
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
            if (tokKey && (_wasRecentlyDamaged(tokKey) || _pendingStrikeCancels.has(ev.tokId))) {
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
            spawnTrailSegment({
                points,
                token: targetToken,
                actor: targetToken?.actor ?? null,
                tokenRadius: ev.r || 36,
                biology: ev.bio || "humanoid",
                trailState: ev.tr || TRAIL_STATE.BLOODIED,
                scaleMode: _scaleMode(),
                moreBlood: _isMoreBloodEnabled(),
                includeRestPool: Boolean(ev.pool),
                seed: ev.seed
            });
        }
    }
}

function _resolveTokenLevelId(tokenOrDoc) {
    const doc = tokenOrDoc?.document ?? tokenOrDoc;
    const lvl = doc?.level ?? canvas?.level?.id ?? null;
    return typeof lvl === "string" && lvl.length > 0 ? lvl : null;
}

function _resolveTokenElevation(tokenOrDoc) {
    const doc = tokenOrDoc?.document ?? tokenOrDoc;
    const elev = doc?.elevation ?? tokenOrDoc?.mesh?.elevation;
    return typeof elev === "number" && Number.isFinite(elev) ? elev : null;
}

function _readTokenPosSnapshot(tokenDoc, changes = null, fallback = null) {
    const tokenObj = tokenDoc?.object ?? canvas?.tokens?.get?.(tokenDoc?.id) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenDoc?.id);
    const dims = fallback ? { w: fallback.w, h: fallback.h } : _getTokenDimensions(tokenObj ?? tokenDoc);
    const rawX = changes?.x ?? tokenDoc?.x ?? tokenObj?.x ?? 0;
    const rawY = changes?.y ?? tokenDoc?.y ?? tokenObj?.y ?? 0;
    const elevation = changes?.elevation ?? tokenDoc?.elevation ?? tokenObj?.document?.elevation ?? fallback?.elevation ?? 0;
    const level = changes?.level ?? tokenDoc?.level ?? tokenObj?.document?.level ?? fallback?.level ?? null;
    return {
        x: rawX + dims.w / 2,
        y: rawY + dims.h / 2,
        w: dims.w,
        h: dims.h,
        elevation: typeof elevation === "number" && Number.isFinite(elevation) ? elevation : 0,
        level: typeof level === "string" && level.length > 0 ? level : null
    };
}

function _snapshotTokenState(tokenOrDoc, { overwriteHp = false, overwritePos = false, excludeActorKey = null, excludeTokenId = null } = {}) {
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

function _snapshotAllSceneTokens(opts = {}) {
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    for (const token of placeables) {
        if (!token || token.destroyed || token._destroyed) continue;
        _snapshotTokenState(token, opts);
    }
}

function _extractHitId(options) {
    if (!options || typeof options !== "object") return null;
    const direct = options.hitKey
        ?? options.hitId
        ?? options.messageId
        ?? options.chatMessageId
        ?? options.updateId
        ?? (typeof options.origin === "string" ? options.origin : options.origin?.id)
        ?? (typeof options.originatingMessage === "string" ? options.originatingMessage : options.originatingMessage?.id)
        ?? options.chatMessage?.id
        ?? options.workflow?.id
        ?? options.dnd5e?.messageId
        ?? options.dnd5e?.itemUuid
        ?? null;
    if (direct !== null && direct !== undefined && String(direct).trim() !== "") {
        return String(direct).trim();
    }
    return null;
}

function _findRecentChatMessageId(windowMs = HIT_DEDUP_WINDOW_MS) {
    const msgs = game?.messages?.contents;
    if (!Array.isArray(msgs) || !msgs.length) return null;
    const now = Date.now();
    for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 4); i--) {
        const m = msgs[i];
        const msgId = m?.id ?? m?._id;
        if (!msgId) continue;
        const ts = Number(m?.timestamp) || 0;
        if (!ts || (now - ts) <= windowMs) {
            return String(msgId);
        }
    }
    return null;
}

function _buildHitKey(actor, targetToken, damageAmount, newHp, options) {
    if (options && typeof options === "object" && typeof options._bloodshedHitKey === "string" && options._bloodshedHitKey) {
        return options._bloodshedHitKey;
    }
    const key = _actorKey(actor, targetToken);
    const explicitId = _extractHitId(options);
    let hitKey;
    if (explicitId) {
        hitKey = `${key}|${explicitId}`;
    } else {
        const recentMsgId = _findRecentChatMessageId();
        const dmgPart = Math.round(Number(damageAmount) || 0);
        const hpPart = typeof newHp === "number" && Number.isFinite(newHp) ? Math.round(newHp) : "x";
        const woundCount = getActorWounds(actor, targetToken).length;
        const timeBucket = Math.floor(Date.now() / 5000);
        hitKey = recentMsgId
            ? `${key}|msg:${recentMsgId}|${dmgPart}|${hpPart}|${woundCount}|${timeBucket}`
            : `${key}|${dmgPart}|${hpPart}|${woundCount}|${timeBucket}`;
    }
    if (options && typeof options === "object") {
        options._bloodshedHitKey = hitKey;
    }
    return hitKey;
}

function _seedFromHitKey(hitKey) {
    const sig = String(hitKey || "unknown");
    let hash = 2166136261;
    for (let i = 0; i < sig.length; i++) {
        hash ^= sig.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) || 1;
}

function _deriveStrikeSeed(actor, targetToken, damageAmount, newHp, options, hitKey = null) {
    if (typeof options?.seed === "number" && Number.isFinite(options.seed)) {
        return options.seed >>> 0;
    }
    const resolvedKey = hitKey || _buildHitKey(actor, targetToken, damageAmount, newHp, options);
    return _seedFromHitKey(resolvedKey);
}

function _deriveTrailSeed(tokenId, x1, y1, x2, y2) {
    const sig = `${tokenId}|${Math.round(x1)},${Math.round(y1)}->${Math.round(x2)},${Math.round(y2)}`;
    return _seedFromHitKey(sig);
}

function _actorKey(actor, targetToken = null) {
    const tokId = targetToken?.id ?? actor?.token?.id ?? actor?.token?.object?.id;
    if (tokId) return `token:${tokId}`;
    return actor?.uuid ?? actor?.id ?? "unknown";
}

function _findTokenForActor(actor) {
    if (!actor) return null;
    if (actor.token?.object) return actor.token.object;
    const tokId = actor.token?.id ?? actor.token?._id;
    if (tokId) {
        const byGet = canvas?.tokens?.get?.(tokId);
        if (byGet) return byGet;
        const byPlaceables = canvas?.tokens?.placeables?.find?.(t => t.id === tokId);
        if (byPlaceables) return byPlaceables;
    }
    if (!canvas?.tokens?.placeables) return null;
    return canvas.tokens.placeables.find(t => t.actor?.id === actor.id) ?? null;
}

function _resolveAttacker(targetActor, targetToken, options = {}) {
    if (!targetActor && !targetToken) return null;
    const targetTokenId = targetToken?.id ?? targetActor?.token?.id;
    const targetActorId = targetActor?.id ?? targetToken?.actor?.id;

    // 1. Direct message origin
    const originMessage = options?.origin ?? options?.originatingMessage;
    if (originMessage) {
        const msg = typeof originMessage === "string"
            ? game.messages?.get?.(originMessage)
            : originMessage;
        const fromSpeaker = _tokenFromSpeaker(msg?.speaker, targetTokenId, targetActorId);
        if (fromSpeaker) return fromSpeaker;
    }

    // 2. Recent attack or damage roll chat message within the last 120 seconds
    const recentMessages = game.messages?.contents?.slice?.(-8)?.reverse?.() ?? [];
    const now = Date.now();
    for (const msg of recentMessages) {
        if (msg?.timestamp && (now - msg.timestamp > 120000)) break;
        const ctxType = msg?.flags?.pf2e?.context?.type;
        if (ctxType === "damage-taken") continue;
        const isCombatRoll = msg?.flags?.dnd5e?.roll?.type === "damage"
            || msg?.flags?.dnd5e?.roll?.type === "attack"
            || ctxType === "damage-roll"
            || ctxType === "attack-roll"
            || ctxType === "spell-cast"
            || Boolean(msg?.flags?.pf2e?.origin?.uuid)
            || msg?.rolls?.some?.(r => r?.options?.type === "damage" || r?.constructor?.name?.includes?.("Damage"));
        if (isCombatRoll && msg.speaker) {
            const fromSpeaker = _tokenFromSpeaker(msg.speaker, targetTokenId, targetActorId);
            if (fromSpeaker) return fromSpeaker;
        }
    }

    // 3. Active combatant in current combat
    if (game.combat?.started && game.combat.combatant) {
        const combatant = game.combat.combatant;
        const combatantActorId = combatant.actorId ?? combatant.actor?.id;
        const activeToken = combatant.token?.object ?? canvas?.tokens?.get?.(combatant.tokenId);
        const combatantTokenId = combatant.tokenId ?? activeToken?.id;

        const isSameToken = Boolean(
            (targetTokenId && combatantTokenId === targetTokenId)
            || (targetTokenId && activeToken?.id === targetTokenId)
        );
        const isSameActor = Boolean(
            (targetActorId && combatantActorId === targetActorId)
            || (targetActorId && activeToken?.actor?.id === targetActorId)
        );

        if (activeToken && !isSameToken && !isSameActor) {
            return activeToken;
        }
    }

    // 4. Controlled token that is not the target
    if (canvas?.tokens?.controlled?.length) {
        return canvas.tokens.controlled.find(t =>
            t.id !== targetTokenId && (!targetActorId || t.actor?.id !== targetActorId)
        ) ?? null;
    }

    return null;
}

function _tokenFromSpeaker(speaker, targetTokenId, targetActorId) {
    if (!speaker) return null;
    if (speaker.token && speaker.token !== targetTokenId) {
        const tok = canvas?.tokens?.get?.(speaker.token)
            ?? canvas?.tokens?.placeables?.find?.(t => t.id === speaker.token);
        if (tok) return tok;
    }
    if (speaker.actor && speaker.actor !== targetActorId) {
        const tok = canvas?.tokens?.placeables?.find?.(t => t.actor?.id === speaker.actor);
        if (tok) return tok;
    }
    return null;
}

function _getTokenDimensions(token) {
    const gridSize = canvas?.grid?.size ?? 100;
    const doc = token?.document ?? token;
    const w = token?.w ?? token?.bounds?.width ?? ((doc?.width ?? 1) * gridSize);
    const h = token?.h ?? token?.bounds?.height ?? ((doc?.height ?? 1) * gridSize);
    return { w, h };
}

function _getTokenCenter(token) {
    if (token?.center) return token.center;
    const { w, h } = _getTokenDimensions(token);
    return {
        x: (token?.x ?? token?.document?.x ?? 0) + w / 2,
        y: (token?.y ?? token?.document?.y ?? 0) + h / 2
    };
}

const WEAPON_GROUP_DAMAGE_MAP = {
    club: "bludgeoning",
    hammer: "bludgeoning",
    flail: "bludgeoning",
    brawling: "bludgeoning",
    sling: "bludgeoning",
    shield: "bludgeoning",
    spear: "piercing",
    bow: "piercing",
    crossbow: "piercing",
    dart: "piercing",
    pick: "piercing",
    firearm: "piercing",
    knife: "piercing",
    sword: "slashing",
    axe: "slashing",
    polearm: "slashing"
};

function _normalizeWeaponShape(damageType) {
    const d = String(damageType ?? "").toLowerCase().trim();
    if (d === "bludgeoning" || d === "blunt" || d === "crushing" || d === "force" || d === "sonic" || d === "thunder") {
        return "bludgeoning";
    }
    if (d === "piercing" || d === "puncture" || d === "impale") {
        return "piercing";
    }
    return "slashing";
}

function _inferDamageTypeFromText(text) {
    if (!text) return null;
    const lower = String(text).toLowerCase();
    if (/\b(bludgeoning|blunt|crushing)\b/.test(lower)) return "bludgeoning";
    if (/\b(piercing|puncture)\b/.test(lower)) return "piercing";
    if (/\b(slashing)\b/.test(lower)) return "slashing";

    // Weapon name fallback (e.g. "Strike: Staff", "Mace", "Warhammer", "Shortbow", "Crossbow", "Rapier", "Spear")
    if (/\b(staff|bo\s+staff|quarterstaff|mace|club|greatclub|hammer|warhammer|maul|flail|morningstar|sling|fist|unarmed|gauntlet|sap|cudgel|rock|tail)\b/.test(lower)) {
        return "bludgeoning";
    }
    if (/\b(spear|longspear|trident|lance|pike|javelin|rapier|shortsword|dagger|stiletto|pick|bow|shortbow|longbow|crossbow|dart|blowgun|bite|fangs|horn|tusk|stinger|beak)\b/.test(lower)) {
        return "piercing";
    }
    if (/\b(sword|longsword|greatsword|scimitar|falchion|bastard\s+sword|axe|battleaxe|greataxe|handaxe|hatchet|glaive|halberd|guisarme|scythe|sickle|whip|kukri|claw|talon)\b/.test(lower)) {
        return "slashing";
    }
    return null;
}

function _extractItemDamageType(item) {
    if (!item) return null;
    const sys = item.system;
    if (sys) {
        // 1. PF2e Weapon damage: { damageType: "bludgeoning", dice: 1, die: "d4" }
        if (typeof sys.damage?.damageType === "string" && sys.damage.damageType.trim()) {
            return sys.damage.damageType.toLowerCase().trim();
        }

        // 2. PF2e NPC Strike damageRolls: { [key]: { damageType: "bludgeoning", ... } }
        if (sys.damageRolls && typeof sys.damageRolls === "object") {
            for (const roll of Object.values(sys.damageRolls)) {
                if (typeof roll?.damageType === "string" && roll.damageType.trim()) {
                    return roll.damageType.toLowerCase().trim();
                }
            }
        }

        // 3. D&D 5e v4+ damage.base.types (Set or Array)
        const baseTypes = sys.damage?.base?.types;
        if (baseTypes instanceof Set && baseTypes.size) {
            return String([...baseTypes][0]).toLowerCase().trim();
        }
        if (Array.isArray(baseTypes) && baseTypes.length) {
            return String(baseTypes[0]).toLowerCase().trim();
        }

        // 4. D&D 5e legacy damage.parts: [["1d6", "bludgeoning"]]
        if (Array.isArray(sys.damage?.parts) && sys.damage.parts[0]?.[1]) {
            return String(sys.damage.parts[0][1]).toLowerCase().trim();
        }

        // 5. PF2e Spell damage: { "0": { type: "bludgeoning" } }
        if (sys.damage && typeof sys.damage === "object" && !Array.isArray(sys.damage.parts)) {
            for (const part of Object.values(sys.damage)) {
                const t = part?.type ?? part?.damageType;
                if (typeof t === "string" && t.trim()) {
                    return t.toLowerCase().trim();
                }
            }
        }

        // 6. PF2e weapon group / baseItem fallback
        const group = typeof sys.group === "string" ? sys.group.toLowerCase().trim() : "";
        if (group && WEAPON_GROUP_DAMAGE_MAP[group]) {
            return WEAPON_GROUP_DAMAGE_MAP[group];
        }
        const fromBase = _inferDamageTypeFromText(sys.baseItem ?? sys.slug);
        if (fromBase) return fromBase;
    }

    return _inferDamageTypeFromText(item.name);
}

function _resolveMessageItem(msg) {
    if (!msg) return null;
    if (msg.item) return msg.item;
    if (typeof msg.getAssociatedItem === "function") {
        try {
            const assoc = msg.getAssociatedItem();
            if (assoc) return assoc;
        } catch {}
    }

    const uuids = [
        msg.flags?.pf2e?.origin?.uuid,
        msg.flags?.pf2e?.context?.origin?.uuid,
        msg.flags?.dnd5e?.item?.uuid,
        msg.flags?.dnd5e?.use?.itemUuid
    ];
    for (const uuid of uuids) {
        if (!uuid || typeof globalThis.fromUuidSync !== "function") continue;
        try {
            const doc = globalThis.fromUuidSync(uuid);
            if (doc) return doc;
        } catch {}
    }

    // PF2e strike index lookup on speaker actor
    const strike = msg.flags?.pf2e?.strike;
    if (strike) {
        const speakerActor = msg.speakerActor
            ?? globalThis.ChatMessage?.getSpeakerActor?.(msg.speaker)
            ?? (msg.speaker?.actor ? game?.actors?.get?.(msg.speaker.actor) : null);
        const action = speakerActor?.system?.actions?.[strike.index];
        if (action?.item) return action.item;
    }

    return null;
}

function _extractMessageDamageType(msg) {
    if (!msg) return null;

    // 1. Check PF2e / D&D5e roll instances directly
    if (Array.isArray(msg.rolls)) {
        for (const roll of msg.rolls) {
            if (Array.isArray(roll?.instances)) {
                for (const inst of roll.instances) {
                    if (typeof inst?.type === "string" && inst.type.trim()) {
                        return inst.type.toLowerCase().trim();
                    }
                }
            }
            const rollOptType = roll?.options?.damage?.type ?? roll?.options?.type;
            if (typeof rollOptType === "string" && rollOptType.trim() && rollOptType !== "damage") {
                return rollOptType.toLowerCase().trim();
            }
            const fromFormula = _inferDamageTypeFromText(roll?.formula);
            if (fromFormula) return fromFormula;
        }
    }

    // 2. Check the item associated with the chat message (works on both Attack Rolls and Damage Rolls!)
    const item = _resolveMessageItem(msg);
    const fromItem = _extractItemDamageType(item);
    if (fromItem) return fromItem;

    // 3. Check PF2e roll context options (e.g. "item:damage:type:bludgeoning", "item:group:club", "item:base:staff")
    const rawOptions = msg.flags?.pf2e?.context?.options;
    const optList = Array.isArray(rawOptions)
        ? rawOptions
        : (rawOptions instanceof Set ? [...rawOptions] : []);
    for (const opt of optList) {
        const s = String(opt).toLowerCase();
        const dm = /(?:item:)?damage:type:([a-z]+)/.exec(s);
        if (dm) return dm[1];
        const gm = /item:group:([a-z]+)/.exec(s);
        if (gm && WEAPON_GROUP_DAMAGE_MAP[gm[1]]) return WEAPON_GROUP_DAMAGE_MAP[gm[1]];
        const bm = /item:(?:base|slug):([a-z0-9-]+)/.exec(s);
        if (bm) {
            const inferred = _inferDamageTypeFromText(bm[1].replace(/-/g, " "));
            if (inferred) return inferred;
        }
    }

    // 4. Check flavor and content text (including weapon names in "Strike: Staff")
    return _inferDamageTypeFromText(`${msg.flavor ?? ""} ${msg.content ?? ""}`);
}

function _extractDamageType(options, attackerToken = null) {
    const types = options?.damageTypes ?? options?.type ?? options?.damageType;
    if (Array.isArray(types) && types.length) return String(types[0]).toLowerCase().trim();
    if (typeof types === "string" && types.trim()) return types.toLowerCase().trim();
    if (types instanceof Set && types.size) return String([...types][0]).toLowerCase().trim();

    if (options?.item) {
        const fromOptItem = _extractItemDamageType(options.item);
        if (fromOptItem) return fromOptItem;
    }

    // Check recent PF2e / D&D5e combat chat messages (up to 120 seconds)
    const recentMessages = game.messages?.contents?.slice?.(-8)?.reverse?.() ?? [];
    const now = Date.now();
    for (const msg of recentMessages) {
        if (msg?.timestamp && (now - msg.timestamp > 120000)) break;
        const extracted = _extractMessageDamageType(msg);
        if (extracted) return extracted;
    }

    // Fallback to attacker token's held/primary weapon when HP is adjusted manually without a roll card
    const attackerActor = attackerToken?.actor;
    if (attackerActor) {
        // PF2e actor.system.actions (Strikes)
        const actions = attackerActor.system?.actions;
        if (Array.isArray(actions) && actions.length > 0) {
            const readyAction = actions.find(a => a?.ready && a?.item) ?? actions[0];
            const fromAction = _extractItemDamageType(readyAction?.item ?? readyAction);
            if (fromAction) return fromAction;
        }
        // Equipped weapon items on actor
        const items = attackerActor.items ? Array.from(attackerActor.items) : [];
        const weapons = items.filter(i => i?.type === "weapon" || i?.type === "melee");
        const equipped = weapons.find(w => w.system?.equipped?.carryType === "held" || w.system?.equipped === true) ?? weapons[0];
        const fromWeapon = _extractItemDamageType(equipped);
        if (fromWeapon) return fromWeapon;
    }

    return "slashing";
}

function _touchesHp(changes) {
    const sys = changes?.system;
    if (!sys) return false;
    return Boolean(
        sys.attributes?.hp !== undefined
        || sys.resources?.hp !== undefined
        || sys.hp !== undefined
    );
}

function _readActorHp(actor) {
    const sys = actor?.system;
    if (!sys) return null;
    const val = sys.attributes?.hp?.value
        ?? sys.resources?.hp?.value
        ?? sys.hp?.value;
    return typeof val === "number" ? val : null;
}

function _readActorMaxHp(actor) {
    const sys = actor?.system;
    if (!sys) return null;
    const max = sys.attributes?.hp?.max
        ?? sys.resources?.hp?.max
        ?? sys.hp?.max;
    return typeof max === "number" && max > 0 ? max : null;
}

function _resolveActorTrailState(actor) {
    const hp = _readActorHp(actor);
    const maxHp = _readActorMaxHp(actor);
    if (typeof hp !== "number" || typeof maxHp !== "number" || maxHp <= 0) return null;
    if (hp <= 0) return null;
    const ratio = hp / maxHp;
    if (ratio < 0.25) return TRAIL_STATE.NEAR_DEATH;
    if (ratio <= 0.50) return TRAIL_STATE.BLOODIED;
    return null;
}

function _markActorDamaged(actorKey) {
    if (!actorKey) return;
    _recentDamageEvents.set(actorKey, Date.now());
}

function _wasRecentlyDamaged(actorKey) {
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

function _claimDamageHit(actorKey, hitKey, explicitHitId = null, hookSource = null, options = null) {
    if (_wasHitRecentlyHandled(hitKey)) return false;
    if (_wasRecentlyDamaged(actorKey)) {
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

function _resolveHtmlRoot(html) {
    if (!html) return null;
    if (typeof HTMLElement !== "undefined" && html instanceof HTMLElement) return html;
    return html[0] ?? html;
}
