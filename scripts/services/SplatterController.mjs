/**
 * SplatterController: hooks damage events, wounded token movement, scene controls,
 * scene history restoration, and TokenConfig UI to SplatterService.
 */

import {
    MODULE_ID,
    FLAGS,
    TRAIL_STATE,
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
} from "./SplatterService.mjs";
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
    resetActorWoundServiceState
} from "./ActorWoundService.mjs";
import {
    shakeToken,
    cancelTokenShake,
    clearAllTokenShakes
} from "./TokenShakeService.mjs";
import {
    isScreenImpactEnabled,
    queueStrikeScreenImpact,
    clearPendingScreenImpacts
} from "./ScreenImpactService.mjs";
import {
    isNearDeathSensoryEnabled,
    evaluateActorSensoryTransition,
    evaluateCombatTurnSensoryPulse,
    resetAllSensoryState
} from "./NearDeathSensoryService.mjs";
import { createSeededRng } from "../utils/prng.mjs";
import {
    HIT_DEDUP_WINDOW_MS,
    _isEnabled,
    _isTokenMarksEnabled,
    _isMoreBloodEnabled,
    _isMovementTrailsEnabled,
    _isTokenShakeEnabled,
    _isAnyImpactEnabled,
    _scaleMode,
    _intensityMultiplier,
    _resolveTokenLevelId,
    _resolveTokenElevation,
    _readTokenPosSnapshot,
    _extractHitId,
    _buildHitKey,
    _seedFromHitKey,
    _deriveStrikeSeed,
    _deriveTrailSeed,
    _actorKey,
    _findTokenForActor,
    _resolveAttacker,
    _getTokenDimensions,
    _getTokenCenter,
    _normalizeWeaponShape,
    _extractDamageType,
    _touchesHp,
    _readActorHp,
    _readActorMaxHp,
    _resolveActorTrailState,
    _resolveHtmlRoot
} from "./controller/CombatStrikeResolver.mjs";
import {
    _defeatOverlayLocks,
    _cancelPendingStrikes,
    _setTokenDeathDesaturation,
    _scheduleDefeatedNpcOverlayAssurance,
    _clearDefeatedNpcOverlayOnHeal,
    _syncTokenDeathDesaturation,
    _syncAllTokensDeathDesaturation,
    _syncAllCorpseFiltersViewport,
    _clearAllTokensDeathDesaturation,
    _beginLethalOverlayHold
} from "./controller/TokenDeathEffectsHelper.mjs";
import {
    _resetSceneHistoryWrites,
    _appliedHistorySeeds,
    _recentTrailTokens,
    _ensureDsnObserver,
    _isDiceSoNiceActive,
    _scheduleTokenStrikeWithGrace,
    _appendSceneHistory,
    _clearSceneSplatter,
    _syncIncrementalSceneHistory
} from "./controller/SceneStrikePersistence.mjs";

/** @type {Map<string, number>} actorKey -> timestamp of last splatter to prevent double-firing */
const _recentDamageEvents = new Map();

/** @type {Map<string, number>} hitKey -> timestamp of last handled hit across hooks */
const _recentHitKeys = new Map();

/** @type {Map<string, string|null>} actorKey -> explicit hitId of the most recent hit on that actor */
const _lastExplicitHitId = new Map();

/** @type {Map<string, string|null>} actorKey -> hook source ("updateActor" | "applyDamage") of the most recent hit */
const _lastDamageHookSource = new Map();

/** @type {Map<string, number>} actorKey -> pre-update HP value for generic HP delta detection */
const _preUpdateHp = new Map();

/** @type {Map<string, number>} actorKey -> last known HP value across all clients (including remote clients where preUpdateActor does not fire) */
const _knownActorHp = new Map();

/** @type {Map<string, {x: number, y: number, w: number, h: number, elevation: number, level: string|null}>} tokenId -> pre-update token center for movement trails */
const _preMoveTokenPos = new Map();

/** @type {Map<string, {x: number, y: number, w: number, h: number, elevation: number, level: string|null}>} tokenId -> last known token center across all clients */
const _knownTokenPos = new Map();

/** @type {number} Alternating slash parity (+1 / -1) */
let _swingParity = 1;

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
            _resetSceneHistoryWrites();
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

        canvasPan() {
            if (!_isEnabled()) return;
            _syncAllCorpseFiltersViewport();
        },

        drawToken(token) {
            if (!token || token.destroyed || token._destroyed) return;
            _snapshotTokenState(token, { overwriteHp: true, overwritePos: true });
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
                _syncIncrementalSceneHistory(updatedHistory, _wasRecentlyDamaged);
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
            const flavorStr = String(msg.flavor ?? "");
            const isTreatWounds = optList.some(o => String(o).includes("action:treat-wounds"))
                || /\btreat\s+wounds\b/i.test(flavorStr);
            if (!isTreatWounds) return;

            const outcome = msg.flags?.pf2e?.context?.outcome;
            if (outcome === "failure" || outcome === "criticalFailure") return;
            const dcMatch = flavorStr.match(/\bDC\s*(\d+)/i);
            const rollTotal = msg.rolls?.[0]?.total;
            if (dcMatch && typeof rollTotal === "number" && rollTotal < Number(dcMatch[1])) return;

            let actor = null;
            const targetActorUuid = msg.flags?.pf2e?.context?.target?.actor;
            if (typeof targetActorUuid === "string" && game?.actors?.get) {
                const targetId = targetActorUuid.split(".").pop();
                actor = game.actors.get(targetId) ?? null;
            }
            if (!actor && game?.actors) {
                const parenMatch = flavorStr.match(/treat\s+wounds\s*\(\s*([^,)]+)/i);
                if (parenMatch) {
                    const patientName = parenMatch[1].trim().toLowerCase();
                    actor = game.actors.find?.(a => a.name?.toLowerCase() === patientName || a.name?.toLowerCase()?.startsWith(patientName)) ?? null;
                }
            }
            if (!actor) {
                actor = msg.actor
                    ?? msg.speakerActor
                    ?? (msg.speaker?.actor ? game?.actors?.get?.(msg.speaker.actor) : null);
            }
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
            if (!root || root.querySelector?.(`.${MODULE_ID}-no-splatter`)) return;

            const noSplatter = Boolean(tokenDoc.getFlag(MODULE_ID, FLAGS.NO_SPLATTER));

            const fieldHtml = `
                <div class="form-group ${MODULE_ID}-no-splatter">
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

    await _scheduleTokenStrikeWithGrace(strikeContext, _executeTokenStrike);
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
