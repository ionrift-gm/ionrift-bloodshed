/**
 * SplatterController: wires Foundry VTT canvas, combat, actor, token, and rest hooks
 * to Bloodshed's splatter, wound, shake, and sensory services.
 */

import { MODULE_ID, FLAGS } from "../data/constants.mjs";
import {
    resolveBiologyKey,
    resolveVisualTokenRadius
} from "../data/SplatterProfiles.mjs";
import {
    spawnTrailSegment,
    bakeHistoryBatch,
    clearDecals,
    destroySplatter,
    shouldTokenSplatter,
    syncSplatterLayerElevation,
    syncDetachedTokenOverlay,
    syncTokenWaterLeak,
    syncTokenOverlayRotation,
    clearTokenOverlay
} from "./SplatterService.mjs";
import {
    getActorWounds,
    hasManagedActorWounds,
    cleanActorWounds,
    mopUpActorWoundsForHealing,
    advanceWorldTimeDecay,
    syncActorTokenOverlays,
    syncTokenWounds,
    syncAllSceneTokenWounds,
    resetActorWoundServiceState
} from "./ActorWoundService.mjs";
import {
    cancelTokenShake,
    clearAllTokenShakes
} from "./TokenShakeService.mjs";
import {
    isScreenImpactEnabled,
    clearPendingScreenImpacts
} from "./ScreenImpactService.mjs";
import {
    isNearDeathSensoryEnabled,
    evaluateActorSensoryTransition,
    evaluateCombatTurnSensoryPulse,
    resetAllSensoryState
} from "./NearDeathSensoryService.mjs";
import {
    _isEnabled,
    _isTokenMarksEnabled,
    _isMoreBloodEnabled,
    _isMovementTrailsEnabled,
    _isTokenShakeEnabled,
    _isAnyImpactEnabled,
    _scaleMode,
    _readTokenPosSnapshot,
    _movementPathPoints,
    _extractHitId,
    _buildHitKey,
    _seedFromHitKey,
    _deriveStrikeSeed,
    _deriveTrailSeed,
    _trailSeedNonce,
    _actorKey,
    _findTokenForActor,
    _resolveAttacker,
    _isSuppressedHpUpdate,
    _extractDamageType,
    _touchesHp,
    _readActorHp,
    _readActorMaxHp
} from "./controller/CombatStrikeResolver.mjs";
import {
    staunchBleedForActorOrToken,
    advanceCombatBleedDecay,
    advanceWorldTimeBleedDecay,
    consumeTrailBleedForMove,
    clearTokenBleed,
    resetTokenBleedTracker
} from "./controller/TokenBleedTracker.mjs";
import {
    _defeatOverlayLocks,
    _cancelPendingStrikes,
    _setTokenDeathDesaturation,
    _scheduleDefeatedNpcOverlayAssurance,
    _clearDefeatedNpcOverlayOnHeal,
    _syncTokenDeathDesaturation,
    _syncAllTokensDeathDesaturation,
    _syncAllCorpseFiltersViewport,
    _clearAllTokensDeathDesaturation
} from "./controller/TokenDeathEffectsHelper.mjs";
import {
    _resetSceneHistoryWrites,
    _appliedHistorySeeds,
    _recentTrailTokens,
    _ensureDsnObserver,
    _appendSceneHistory,
    _clearSceneSplatter,
    _syncIncrementalSceneHistory,
    clearPendingTokenImpactDeferrals
} from "./controller/SceneStrikePersistence.mjs";
import {
    clearControllerTrackingState,
    deleteTokenTrackingState,
    recordPreUpdateActorHp,
    consumePriorActorHp,
    recordKnownActorHp,
    recordPreMoveTokenSnapshot,
    consumeStartTokenSnapshot,
    recordKnownTokenSnapshot,
    snapshotTokenState,
    snapshotAllSceneTokens,
    wasRecentlyDamaged,
    claimDamageHit,
    getSmearCarry,
    setSmearCarry
} from "./controller/ControllerStateTracker.mjs";
import {
    triggerTokenStrike,
    handleRespiteResolution,
    handlePf2eTreatWoundsMessage
} from "./controller/StrikeExecutionHelper.mjs";
import { injectTokenBloodConfig } from "./controller/TokenBloodConfigInjector.mjs";

export class SplatterController {
    static hooks = {
        canvasReady() {
            _ensureDsnObserver();
            snapshotAllSceneTokens({ overwriteHp: true, overwritePos: true });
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
            clearControllerTrackingState();
            _resetSceneHistoryWrites();
            _appliedHistorySeeds.clear();
            _recentTrailTokens.clear();
            _defeatOverlayLocks.clear();
            clearPendingTokenImpactDeferrals();
            _cancelPendingStrikes();
            _clearAllTokensDeathDesaturation();
            clearAllTokenShakes();
            clearPendingScreenImpacts();
            resetAllSensoryState();
            resetActorWoundServiceState();
            resetTokenBleedTracker();
            destroySplatter();
        },

        canvasPan() {
            if (!_isEnabled()) return;
            _syncAllCorpseFiltersViewport();
        },

        drawToken(token) {
            if (!token || token.destroyed || token._destroyed) return;
            snapshotTokenState(token, { overwriteHp: true, overwritePos: true });
            _syncTokenDeathDesaturation(token);
            if (_isEnabled()) {
                syncSplatterLayerElevation();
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
            snapshotTokenState(tokenDoc, { overwriteHp: true, overwritePos: true });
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
                clearTokenOverlay(token.id);
                clearPendingTokenImpactDeferrals(token.id);
                _cancelPendingStrikes(token.id);
                cancelTokenShake(token.id);
            }
            _setTokenDeathDesaturation(token, 0);
        },

        deleteToken(tokenDoc) {
            const id = tokenDoc?.id ?? tokenDoc?._id;
            if (id) {
                clearTokenOverlay(id);
                deleteTokenTrackingState(id);
                _recentTrailTokens.delete(id);
                clearTokenBleed(id);
                clearPendingTokenImpactDeferrals(id);
                _cancelPendingStrikes(id);
                cancelTokenShake(id);
            }
            if (tokenDoc?.object) {
                _setTokenDeathDesaturation(tokenDoc.object, 0);
            }
        },

        async "dnd5e.applyDamage"(actor, damageApplied, options) {
            if (!_isAnyImpactEnabled() || _isSuppressedHpUpdate(options)) return;
            const amount = typeof damageApplied === "number" ? damageApplied : Number(damageApplied?.total ?? 1);
            if (amount < 0) {
                const targetToken = _findTokenForActor(actor);
                const maxHp = _readActorMaxHp(actor);
                const newHp = _readActorHp(actor);
                if (typeof newHp === "number") {
                    evaluateActorSensoryTransition(actor, targetToken, newHp + amount, newHp, maxHp);
                }
                if (_isEnabled()) {
                    staunchBleedForActorOrToken(actor, targetToken);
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
            if (!claimDamageHit(key, hitKey, explicitHitId, "applyDamage", options)) return;

            const damageType = _extractDamageType(options);
            if (typeof currentHp === "number" && currentHp <= 0) {
                _scheduleDefeatedNpcOverlayAssurance(actor, targetToken, options);
            }
            await triggerTokenStrike(actor, targetToken, amount, currentHp, damageType, options?.attacker, options, hitKey);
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
                staunchBleedForActorOrToken(actor, targetToken);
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
                snapshotAllSceneTokens({ excludeActorKey: key });
                recordPreUpdateActorHp(key, currentHp);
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
            snapshotAllSceneTokens({ excludeActorKey: key });

            const newHp = _readActorHp(actor);
            let prevHp = consumePriorActorHp(key, options);

            if (typeof prevHp !== "number" && typeof newHp === "number") {
                const dmgTaken = options?.damageTaken ?? options?.ionriftDamageTaken;
                if (typeof dmgTaken === "number" && Number.isFinite(dmgTaken) && dmgTaken !== 0) {
                    prevHp = newHp + dmgTaken;
                }
            }
            if (typeof newHp === "number") {
                recordKnownActorHp(key, newHp);
            }
            if (_isSuppressedHpUpdate(options)) return;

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
                    staunchBleedForActorOrToken(actor, targetToken);
                    const isFullHeal = typeof maxHp === "number" && maxHp > 0 && newHp >= maxHp;
                    mopUpActorWoundsForHealing(actor, targetToken, newHp - prevHp, maxHp, {
                        enableTokenMarks: _isTokenMarksEnabled(),
                        moreBlood: _isMoreBloodEnabled(),
                        fullHeal: isFullHeal,
                        force: isFullHeal
                    });
                    if (targetToken) syncTokenWaterLeak(targetToken);
                }
                return;
            }
            if (_touchesHp(changes) && typeof maxHp === "number" && maxHp > 0 && newHp >= maxHp && _isEnabled()) {
                staunchBleedForActorOrToken(actor, targetToken);
                const wounds = getActorWounds(actor, targetToken);
                if (wounds.some(w => !w?.dried || w?.wt === "critical" || w?.wt === "heavy")) {
                    mopUpActorWoundsForHealing(actor, targetToken, Math.max(1, maxHp), maxHp, {
                        enableTokenMarks: _isTokenMarksEnabled(),
                        moreBlood: _isMoreBloodEnabled(),
                        fullHeal: true,
                        force: true
                    });
                }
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
            if (!claimDamageHit(key, hitKey, explicitHitId, "updateActor", options)) return;

            await triggerTokenStrike(actor, targetToken, amount, newHp, null, null, options, hitKey);
        },

        preUpdateToken(tokenDoc, changes) {
            if (!tokenDoc?.id) return;
            snapshotAllSceneTokens({ excludeTokenId: tokenDoc.id });
            if (
                changes?.x === undefined
                && changes?.y === undefined
                && changes?.level === undefined
                && changes?.elevation === undefined
            ) {
                return;
            }

            const snap = _readTokenPosSnapshot(tokenDoc);
            recordPreMoveTokenSnapshot(tokenDoc.id, snap);
        },

        async updateToken(tokenDoc, changes, options) {
            if (!tokenDoc?.id) return;
            snapshotAllSceneTokens({ excludeTokenId: tokenDoc.id });

            const start = consumeStartTokenSnapshot(tokenDoc.id);
            const nextSnap = _readTokenPosSnapshot(tokenDoc, changes, start);
            recordKnownTokenSnapshot(tokenDoc.id, nextSnap);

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

            const levelChanged = Boolean(changes?.level !== undefined && start.level && changes.level !== start.level);
            if (levelChanged) return;

            const endX = nextSnap.x;
            const endY = nextSnap.y;
            // Whole-pixel path, as stored in history, so live painting and replay build identical smears
            const pathPoints = _movementPathPoints(tokenDoc, options, start, nextSnap).map(p => ({ x: Math.round(p.x), y: Math.round(p.y) }));
            let dist = 0;
            for (let i = 1; i < pathPoints.length; i++) {
                dist += Math.hypot(pathPoints[i].x - pathPoints[i - 1].x, pathPoints[i].y - pathPoints[i - 1].y);
            }
            const maxTrailDist = (canvas?.grid?.size ?? 100) * 10;
            if (dist < 12 || dist > maxTrailDist) return;

            if (!shouldTokenSplatter(tokenObj)) return;

            const actor = tokenObj.actor ?? tokenDoc.actor;
            const bioKey = resolveBiologyKey(actor, tokenObj);
            if (bioKey === "incorporeal") return;

            const bleedPlan = consumeTrailBleedForMove(
                tokenDoc.id,
                actor,
                dist,
                canvas?.grid?.size ?? 100,
                {
                    nowMs: Date.now(),
                    inCombat: Boolean(game?.combat?.started),
                    tokenObj
                }
            );
            if (!bleedPlan) {
                setSmearCarry(tokenDoc.id, null);
                return;
            }

            // Per-move nonce: retraced squares never repeat, and every client derives the same seed
            const seed = _deriveTrailSeed(tokenDoc.id, start.x, start.y, endX, endY, _trailSeedNonce(tokenDoc, options)) || 1;
            _appliedHistorySeeds.add(seed);
            _recentTrailTokens.set(tokenDoc.id, Date.now());

            const tokenRadius = Math.round(resolveVisualTokenRadius(tokenObj, actor, start.w, start.h));
            const pct = (v) => Math.round(v * 100) / 100;
            const activeLevelId = canvas?.level?.id ?? null;
            const tokenLevelId = nextSnap.level ?? null;
            const isOnViewedLevel = !activeLevelId || !tokenLevelId || tokenLevelId === activeLevelId;
            const smearCarry = getSmearCarry(tokenDoc.id);

            if (isOnViewedLevel) {
                const carryOut = spawnTrailSegment({
                    points: pathPoints,
                    token: tokenObj,
                    actor,
                    tokenW: start.w,
                    tokenH: start.h,
                    tokenRadius,
                    biology: bioKey,
                    trailState: bleedPlan.trailState,
                    bleedStart: pct(bleedPlan.bleedStart),
                    bleedEnd: pct(bleedPlan.bleedEnd),
                    baselineBleed: pct(bleedPlan.baselineBleed),
                    fadeDistPx: bleedPlan.fadeDistPx,
                    freshDeparture: bleedPlan.freshDeparture,
                    isDrag: bleedPlan.isDrag,
                    scaleMode: _scaleMode(),
                    moreBlood: _isMoreBloodEnabled(),
                    includeRestPool: bleedPlan.includeRestPool,
                    animate: options?.animate !== false,
                    elevation: nextSnap.elevation,
                    smearCarry,
                    seed
                });
                setSmearCarry(tokenDoc.id, carryOut ?? null);
            } else {
                setSmearCarry(tokenDoc.id, null);
            }

            await _appendSceneHistory({
                k: "t",
                pts: pathPoints.flatMap(p => [Math.round(p.x), Math.round(p.y)]),
                r: Math.round(tokenRadius),
                bio: bioKey,
                tr: bleedPlan.trailState,
                b0: Math.round(bleedPlan.bleedStart * 100),
                b1: Math.round(bleedPlan.bleedEnd * 100),
                bb: Math.round(bleedPlan.baselineBleed * 100),
                fdPx: bleedPlan.fadeDistPx,
                ...(bleedPlan.freshDeparture ? { fd: 1 } : {}),
                ...(bleedPlan.isDrag ? { drag: 1 } : {}),
                ...(smearCarry ? { cc: 1 } : {}),
                pool: bleedPlan.includeRestPool ? 1 : 0,
                tokId: tokenDoc.id,
                ...(tokenLevelId ? { lvl: tokenLevelId } : {}),
                seed
            });
        },

        updateScene(scene, changes) {
            if (!scene || scene.id !== canvas?.scene?.id) return;
            const isForcedDeletion = (val) => Boolean(
                val && (
                    (globalThis.foundry?.data?.operators?.ForcedDeletion
                        && val instanceof globalThis.foundry.data.operators.ForcedDeletion)
                    || val?.__$OPERATOR$__ === "ForcedDeletion"
                )
            );
            const rawFlags = changes?.flags;
            const scopeRemoved = Boolean(
                rawFlags && (`-=${MODULE_ID}` in rawFlags || isForcedDeletion(rawFlags[MODULE_ID]))
            );
            const flagChanges = rawFlags?.[MODULE_ID];
            if (!scopeRemoved && !flagChanges) return;

            const histVal = flagChanges?.[FLAGS.SCENE_HISTORY];
            const historyCleared = scopeRemoved
                || `-=${FLAGS.SCENE_HISTORY}` in (flagChanges ?? {})
                || isForcedDeletion(histVal)
                || histVal === null
                || (Array.isArray(histVal) && histVal.length === 0);

            if (historyCleared) {
                _appliedHistorySeeds.clear();
                clearDecals();
                syncAllSceneTokenWounds({
                    enableTokenMarks: _isTokenMarksEnabled(),
                    moreBlood: _isMoreBloodEnabled()
                });
                return;
            }
            const updatedHistory = histVal;
            if (_isEnabled() && Array.isArray(updatedHistory) && updatedHistory.length > 0) {
                _syncIncrementalSceneHistory(updatedHistory, wasRecentlyDamaged);
            }
        },

        updateWorldTime(worldTime, dt) {
            if (!_isEnabled()) return;
            advanceWorldTimeBleedDecay(dt);
            advanceWorldTimeDecay(worldTime, dt, {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            });
        },

        "dnd5e.restCompleted"(actor, result, config) {
            if (!actor) return;
            staunchBleedForActorOrToken(actor);
            const isLong = Boolean(result?.longRest || config?.type === "long" || result?.type === "long");
            cleanActorWounds(actor, isLong ? "long" : "short", {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            });
        },

        "dnd5e.longRest"(actor) {
            if (!actor) return;
            staunchBleedForActorOrToken(actor);
            cleanActorWounds(actor, "long", {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            });
        },

        "dnd5e.shortRest"(actor) {
            if (!actor) return;
            staunchBleedForActorOrToken(actor);
            cleanActorWounds(actor, "short", {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            });
        },

        "ionrift.respite.resolutionEntered"(eventData) {
            handleRespiteResolution(eventData);
        },

        "pf2e.restForTheNight"(actorOrActors) {
            const list = Array.isArray(actorOrActors) ? actorOrActors : [actorOrActors];
            const opts = {
                enableTokenMarks: _isTokenMarksEnabled(),
                moreBlood: _isMoreBloodEnabled()
            };
            for (const actor of list) {
                if (actor) {
                    staunchBleedForActorOrToken(actor);
                    cleanActorWounds(actor, "long", opts);
                }
            }
        },

        createChatMessage(msg) {
            handlePf2eTreatWoundsMessage(msg);
        },

        updateCombat(combat) {
            if (!combat) return;
            advanceCombatBleedDecay(combat);
            evaluateCombatTurnSensoryPulse(combat);
        },

        renderTokenConfig(app, html) {
            injectTokenBloodConfig(app, html);
        },

        renderPrototypeTokenConfig(app, html) {
            injectTokenBloodConfig(app, html);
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
