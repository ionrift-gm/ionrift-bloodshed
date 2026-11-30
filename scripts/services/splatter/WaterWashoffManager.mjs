/**
 * WaterWashoffManager: manages token damage severity evaluation, continuous in-water
 * token blood leaks, timed soak wash-off of dried battle stains, and water/shore effect stepping.
 */

import {
    MODULE_ID,
    FLAGS,
    MAX_STAMPS_PER_SCENE,
    WATER_PLUME_DURATION_MS,
    SHORE_SEEPAGE_DURATION_MS
} from "../../data/constants.mjs";
import {
    resolveBiologyKey,
    resolvePalette,
    resolveVisualTokenRadius
} from "../../data/SplatterProfiles.mjs";
import {
    collectSceneWaterZones,
    queryWaterAt,
    syncWaterEffectFlow,
    createWaterPlumeSpec,
    createTokenWaterLeakSpec
} from "../../models/SplatterParticle.mjs";
import {
    ensureGraphicsCompat,
    resolveDriedBloodTones,
    drawWaterPlumeGfx,
    drawShoreRunoffGfx,
    drawUpperBankDryRunoffGfx,
    drawShoreSeepageGfx,
    drawShoreSeepageLinksGfx,
    evaluateShoreSeepageLinks
} from "../SplatterRenderer.mjs";
import { createSeededRng } from "../../utils/prng.mjs";
import {
    splatterState,
    _activeWaterPlumes,
    _activeShoreRunoffs,
    _activeShoreSeepages,
    _activeWaterWashoffs,
    _tokenOverlays,
    _now,
    _ensureTickerBound,
    _renderToTexture,
    _enqueueWaterPlume,
    _enqueueShoreSeepage,
    shouldTokenSplatter,
    _initLayers
} from "./SplatterLayerState.mjs";
import {
    stampTokenOverlay,
    clearTokenOverlay
} from "./TokenOverlayManager.mjs";

/** Real-world soak time (ms) a token must spend in water before dried battle stains fully shed */
export const WATER_WASH_SOAK_MS = 4500;

/**
 * Resolve how severely damaged a token currently is (`0.0` = undamaged, `1.0` = critically wounded),
 * combining Actor HP deficit and stamped token wound marks.
 * @param {Token|TokenDocument} token
 * @returns {number}
 */
export function resolveTokenDamageSeverity(token) {
    if (!token || !shouldTokenSplatter(token)) return 0;
    const actor = token.actor ?? token.document?.actor ?? null;
    const bioKey = resolveBiologyKey(actor, token);
    if (bioKey === "incorporeal") return 0;
    const palette = resolvePalette(bioKey);
    if (palette?.material === "dry") return 0;

    let hpMissingRatio = 0;
    let hasValidHp = false;
    const hpObj = actor?.system?.attributes?.hp
        ?? actor?.system?.hp
        ?? actor?.system?.resources?.hp
        ?? null;
    if (hpObj && typeof hpObj.value === "number" && typeof hpObj.max === "number" && hpObj.max > 0) {
        hasValidHp = true;
        if (hpObj.value < hpObj.max) {
            hpMissingRatio = Math.max(0, Math.min(1, (hpObj.max - Math.max(0, hpObj.value)) / hpObj.max));
        }
    }

    // When the actor has a valid HP pool, active bleeding is strictly driven by missing HP:
    // at full health (e.g. 15/15), any remaining token blood mark is dried/residual and does not actively bleed
    if (hasValidHp) {
        if (hpMissingRatio <= 0) return 0;
        return hpMissingRatio;
    }

    const tokenId = token.id ?? token.document?.id ?? null;
    const entry = tokenId ? _tokenOverlays.get(tokenId) : null;
    if (entry?.healedResidual) return 0;

    let woundScore = 0;
    if (entry && Array.isArray(entry.stampedSpecs) && entry.stampedSpecs.length > 0) {
        const wtScores = { graze: 0.16, standard: 0.28, heavy: 0.46, critical: 0.68 };
        for (const spec of entry.stampedSpecs) {
            if (spec?.dried) continue;
            const k = spec.weightCfg?.key ?? "standard";
            woundScore += (wtScores[k] ?? 0.28);
        }
        woundScore = Math.min(1.0, woundScore);
    }

    return woundScore;
}

function _tokenHasDriedStains(token, tokenId, actor) {
    const doc = token?.document ?? token;
    const isLinked = doc?.actorLink !== false;
    if (isLinked && actor) {
        const worldActor = (actor.id && game?.actors?.get?.(actor.id)) || actor;
        let rawWounds;
        if (typeof worldActor.getFlag === "function") {
            try { rawWounds = worldActor.getFlag(MODULE_ID, FLAGS.ACTOR_WOUNDS); } catch {}
        }
        if (rawWounds === undefined) {
            rawWounds = worldActor.flags?.[MODULE_ID]?.[FLAGS.ACTOR_WOUNDS];
        }
        if (Array.isArray(rawWounds) && rawWounds.some(w => Boolean(w?.dried))) {
            return true;
        }
    }
    const entry = _tokenOverlays.get(tokenId);
    if (entry && (entry.healedResidual || (Array.isArray(entry.stampedSpecs) && entry.stampedSpecs.some(s => Boolean(s?.dried))))) {
        return true;
    }
    return false;
}

function _tokenHasOnlyDriedStains(tokenId) {
    const entry = _tokenOverlays.get(tokenId);
    if (!entry) return false;
    if (entry.healedResidual) return true;
    if (!Array.isArray(entry.stampedSpecs) || entry.stampedSpecs.length === 0) return false;
    return entry.stampedSpecs.every(s => Boolean(s?.dried));
}

function _spawnWashRinsePlume(tokenId, cx, cy, tokenRadius, palette, wq, stageIndex = 1, sizeMultiplier = 1.0) {
    if (!wq?.inWater || !palette || palette.material === "dry") return;
    if (!splatterState.renderTexture || !splatterState.waterLayer || splatterState.waterLayer.destroyed) {
        _initLayers();
    }
    const seedNum = Array.from(`${tokenId}:${Math.round(cx)}:${Math.round(cy)}`).reduce(
        (acc, ch) => ((acc * 37 + ch.charCodeAt(0)) % 2147483646),
        131 + stageIndex * 97
    );
    const rng = createSeededRng(seedNum);
    const { smudgeColor, crustColor } = resolveDriedBloodTones(palette, 0.84);
    const driedWashPalette = {
        ...palette,
        primary: smudgeColor,
        dark: crustColor,
        bright: smudgeColor
    };
    const now = _now();
    const offAngle = rng() * Math.PI * 2;
    const offDist = (tokenRadius || 36) * (0.12 + rng() * 0.48);
    const dropX = cx + Math.cos(offAngle) * offDist;
    const dropY = cy + Math.sin(offAngle) * offDist;
    const dropR = Math.max(0.65, (tokenRadius || 36) * (0.022 + rng() * 0.018) * sizeMultiplier);
    const dropLen = (tokenRadius || 36) * (0.06 + rng() * 0.08) * sizeMultiplier;
    const washPlume = createWaterPlumeSpec({
        kind: "droplet",
        x: dropX,
        y: dropY,
        r: dropR,
        smearLen: dropLen,
        angle: (wq.flowAngleRad ?? 0) + (rng() - 0.5) * 1.1,
        waterQuery: wq,
        isContactPlume: true,
        opacityScale: 0.36,
        dispersionScale: 0.38,
        durationMs: Math.round(WATER_PLUME_DURATION_MS * 0.42),
        palette: driedWashPalette,
        color: crustColor
    }, rng);
    if (washPlume) {
        _enqueueWaterPlume(washPlume, now);
    }
    if (_activeWaterPlumes.length > 0) {
        _ensureTickerBound();
    }
}

function _cancelTokenWaterWashoff(tokenId) {
    if (!_activeWaterWashoffs.has(tokenId)) return;
    _activeWaterWashoffs.delete(tokenId);
    const entry = _tokenOverlays.get(tokenId);
    if (entry?.sprite && !entry.sprite.destroyed) {
        entry.sprite.alpha = 1.0;
    }
}

function _washDriedTokenStainsInWater(token, tokenId, actor, palette, cx, cy, tokenRadius, wq) {
    if (!wq?.inWater || !palette || palette.material === "dry") return false;

    let washedAny = false;
    const doc = token?.document ?? token;
    const isLinked = doc?.actorLink !== false;

    if (isLinked && actor) {
        const worldActor = (actor.id && game?.actors?.get?.(actor.id)) || actor;
        let rawWounds;
        if (typeof worldActor.getFlag === "function") {
            try { rawWounds = worldActor.getFlag(MODULE_ID, FLAGS.ACTOR_WOUNDS); } catch {}
        }
        if (rawWounds === undefined) {
            rawWounds = worldActor.flags?.[MODULE_ID]?.[FLAGS.ACTOR_WOUNDS];
        }
        if (Array.isArray(rawWounds) && rawWounds.some(w => Boolean(w?.dried))) {
            const activeWounds = rawWounds.filter(w => !w?.dried);
            worldActor.flags ??= {};
            worldActor.flags[MODULE_ID] ??= {};
            worldActor.flags[MODULE_ID][FLAGS.ACTOR_WOUNDS] = activeWounds;
            if ((game?.user?.isGM || worldActor.isOwner) && typeof worldActor.setFlag === "function") {
                try {
                    const res = worldActor.setFlag(MODULE_ID, FLAGS.ACTOR_WOUNDS, activeWounds);
                    if (res && typeof res.catch === "function") res.catch(() => {});
                } catch {}
            }
            washedAny = true;
        }
    }

    const entry = _tokenOverlays.get(tokenId);
    if (entry && (entry.healedResidual || (Array.isArray(entry.stampedSpecs) && entry.stampedSpecs.some(s => Boolean(s?.dried))))) {
        const activeSpecs = Array.isArray(entry.stampedSpecs)
            ? entry.stampedSpecs.filter(s => !s?.dried)
            : [];
        clearTokenOverlay(tokenId);
        for (const s of activeSpecs) {
            stampTokenOverlay({
                ...s,
                token,
                tokenId,
                animateDrips: false,
                _isRestamp: true,
                rng: createSeededRng(s.seed)
            });
        }
        washedAny = true;
    }

    if (washedAny) {
        _spawnWashRinsePlume(tokenId, cx, cy, tokenRadius, palette, wq, 4, 1.15);
    }

    return washedAny;
}

/**
 * Synchronize a damaged token's continuous in-water blood leak (proportional to its damage severity),
 * or start/update a timed soak to wash off dried post-heal battle stains while wading in `ionrift-waterline`.
 * @param {Token|TokenDocument|string} tokenOrId
 * @param {Array<Object>|null} [explicitWaterZones=null]
 */
export function syncTokenWaterLeak(tokenOrId, explicitWaterZones = null) {
    const token = typeof tokenOrId === "string"
        ? (canvas?.tokens?.get?.(tokenOrId) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenOrId) ?? null)
        : (tokenOrId?.object ?? tokenOrId);
    const tokenId = token?.id ?? token?.document?.id ?? (typeof tokenOrId === "string" ? tokenOrId : null);
    if (!tokenId) return;

    if (!token || token.destroyed || token._destroyed) {
        _cancelTokenWaterWashoff(tokenId);
        for (let i = _activeShoreSeepages.length - 1; i >= 0; i--) {
            if (_activeShoreSeepages[i]?.isTokenLeak && _activeShoreSeepages[i]?.tokenId === tokenId) {
                _activeShoreSeepages.splice(i, 1);
            }
        }
        return;
    }

    const doc = token.document ?? token;
    const actor = token.actor ?? doc?.actor ?? null;
    const waterMgr = globalThis.game?.ionrift?.waterManager ?? globalThis.WaterManager ?? null;
    const elevation = Number(doc?.elevation ?? token?.elevation ?? 0) || 0;
    const waterlineActive = Boolean(globalThis.game?.modules?.get?.("ionrift-waterline")?.active);
    const noRipple = Boolean((waterlineActive ? doc?.getFlag?.("ionrift-waterline", "noRipple") : undefined) ?? doc?.flags?.["ionrift-waterline"]?.noRipple);
    const cannotInteractWithWater = elevation > 0
        || noRipple
        || (typeof waterMgr?.canTokenInteractWithWater === "function" && !waterMgr.canTokenInteractWithWater(doc))
        || Boolean(globalThis.game?.ionrift?.library?.isFlyingCreature?.(token));
    if (cannotInteractWithWater) {
        _cancelTokenWaterWashoff(tokenId);
        for (let i = _activeShoreSeepages.length - 1; i >= 0; i--) {
            if (_activeShoreSeepages[i]?.isTokenLeak && _activeShoreSeepages[i]?.tokenId === tokenId) {
                _activeShoreSeepages.splice(i, 1);
            }
        }
        return;
    }

    const palette = resolvePalette(resolveBiologyKey(actor, token));
    const gridSize = canvas?.grid?.size ?? 100;
    const w = token.w ?? token.bounds?.width ?? ((doc?.width ?? 1) * gridSize);
    const h = token.h ?? token.bounds?.height ?? ((doc?.height ?? 1) * gridSize);
    const rawX = typeof doc?.x === "number" ? doc.x : (typeof token.x === "number" ? token.x : null);
    const rawY = typeof doc?.y === "number" ? doc.y : (typeof token.y === "number" ? token.y : null);
    const cx = rawX !== null ? (rawX + w / 2) : (token.center?.x ?? 0);
    const cy = rawY !== null ? (rawY + h / 2) : (token.center?.y ?? 0);

    const zones = Array.isArray(explicitWaterZones) ? explicitWaterZones : collectSceneWaterZones();
    const wq = zones.length > 0 ? queryWaterAt(cx, cy, zones) : null;
    const tokenRadius = resolveVisualTokenRadius(token, actor, w, h);

    if (wq?.inWater && palette && palette.material !== "dry" && _tokenHasDriedStains(token, tokenId, actor)) {
        const existingWash = _activeWaterWashoffs.get(tokenId);
        if (existingWash) {
            existingWash.token = token;
            existingWash.actor = actor;
            existingWash.palette = palette;
            existingWash.cx = cx;
            existingWash.cy = cy;
            existingWash.tokenRadius = tokenRadius;
            existingWash.wq = wq;
        } else {
            if (!splatterState.renderTexture || !splatterState.waterLayer || splatterState.waterLayer.destroyed) {
                _initLayers();
            }
            _activeWaterWashoffs.set(tokenId, {
                tokenId,
                token,
                actor,
                palette,
                cx,
                cy,
                tokenRadius,
                wq,
                startTime: _now(),
                durationMs: WATER_WASH_SOAK_MS,
                frame: 0,
                maxFrames: Math.max(30, Math.round(WATER_WASH_SOAK_MS / 16.67)),
                shedStages: 0
            });
            _ensureTickerBound();
        }
    } else {
        _cancelTokenWaterWashoff(tokenId);
    }

    const severity = resolveTokenDamageSeverity(token);
    const inWaterOrEdge = Boolean(wq && (wq.inWater || wq.signedDist >= -tokenRadius * 0.45));

    if (!inWaterOrEdge || severity <= 0.05) {
        for (let i = _activeShoreSeepages.length - 1; i >= 0; i--) {
            const ex = _activeShoreSeepages[i];
            if (ex?.isTokenLeak && ex.tokenId === tokenId) {
                if ((ex.frame ?? 0) < 0 || (typeof ex.elapsedMs === "number" && ex.elapsedMs < 550)) {
                    _activeShoreSeepages.splice(i, 1);
                } else {
                    ex.detached = true;
                    ex.fadingOut = true;
                }
            }
        }
        return;
    }

    const liveX = typeof token.x === "number" ? (token.x + w / 2) : cx;
    const liveY = typeof token.y === "number" ? (token.y + h / 2) : cy;
    const isMoving = Math.hypot(cx - liveX, cy - liveY) > 6;

    const seedNum = Array.from(`${tokenId}:${Math.round(cx)}:${Math.round(cy)}`).reduce(
        (acc, ch) => ((acc * 31 + ch.charCodeAt(0)) % 2147483646),
        73
    );
    const leakSpec = createTokenWaterLeakSpec({
        tokenId,
        x: cx,
        y: cy,
        tokenRadius,
        damageSeverity: severity,
        palette,
        waterQuery: wq,
        delayMs: isMoving ? 280 : 0
    }, createSeededRng(seedNum));

    if (leakSpec) {
        if (!splatterState.renderTexture || !splatterState.waterLayer || splatterState.waterLayer.destroyed) {
            _initLayers();
        }
        leakSpec.fadingOut = false;
        _enqueueShoreSeepage(leakSpec, _now());
        if (_activeShoreSeepages.length > 0) {
            _ensureTickerBound();
        }
    }
}

export function _stepWaterAndShoreEffects(now, dtScale = 1.0, elapsedMs = 0) {
    const dryReadyRunoffs = [];

    for (const [tokenId, wo] of _activeWaterWashoffs) {
        const liveTok = wo.token
            ?? canvas?.tokens?.get?.(tokenId)
            ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenId)
            ?? null;
        if (!liveTok || liveTok.destroyed || liveTok._destroyed || !wo.wq?.inWater) {
            _cancelTokenWaterWashoff(tokenId);
            continue;
        }

        const doc = liveTok.document ?? liveTok;
        const gridSize = canvas?.grid?.size ?? 100;
        const w = liveTok.w ?? liveTok.bounds?.width ?? ((doc?.width ?? 1) * gridSize);
        const h = liveTok.h ?? liveTok.bounds?.height ?? ((doc?.height ?? 1) * gridSize);
        const rawX = typeof liveTok.x === "number" ? liveTok.x : (typeof doc?.x === "number" ? doc.x : null);
        const rawY = typeof liveTok.y === "number" ? liveTok.y : (typeof doc?.y === "number" ? doc.y : null);
        if (rawX !== null && rawY !== null) {
            wo.cx = rawX + w / 2;
            wo.cy = rawY + h / 2;
        }

        wo.frame = (wo.frame ?? 0) + dtScale;
        const timeProgress = (now - wo.startTime) / wo.durationMs;
        const frameProgress = wo.frame / (wo.maxFrames || 270);
        const progress = Math.max(timeProgress, frameProgress);

        // Emit progressive rinse plumes as the water loosens the dried blood during the soak
        if ((wo.shedStages ?? 0) === 0 && progress >= 0.10) {
            wo.shedStages = 1;
            _spawnWashRinsePlume(tokenId, wo.cx, wo.cy, wo.tokenRadius, wo.palette, wo.wq, 1, 0.72);
        } else if (wo.shedStages === 1 && progress >= 0.45) {
            wo.shedStages = 2;
            _spawnWashRinsePlume(tokenId, wo.cx, wo.cy, wo.tokenRadius, wo.palette, wo.wq, 2, 0.88);
        } else if (wo.shedStages === 2 && progress >= 0.78) {
            wo.shedStages = 3;
            _spawnWashRinsePlume(tokenId, wo.cx, wo.cy, wo.tokenRadius, wo.palette, wo.wq, 3, 1.0);
        }

        // Soften dried stain overlay opacity while soaking if all stamps on the token are dried
        if (_tokenHasOnlyDriedStains(tokenId)) {
            const entry = _tokenOverlays.get(tokenId);
            if (entry?.sprite && !entry.sprite.destroyed) {
                entry.sprite.alpha = Math.max(0.18, 1 - Math.max(0, Math.min(1, progress)) * 0.78);
            }
        }

        if (progress >= 1.0) {
            _activeWaterWashoffs.delete(tokenId);
            const entry = _tokenOverlays.get(tokenId);
            if (entry?.sprite && !entry.sprite.destroyed) {
                entry.sprite.alpha = 1.0;
            }
            _washDriedTokenStainsInWater(
                liveTok,
                tokenId,
                wo.actor,
                wo.palette,
                wo.cx,
                wo.cy,
                wo.tokenRadius,
                wo.wq
            );
        }
    }

    for (let i = _activeWaterPlumes.length - 1; i >= 0; i--) {
        const pl = _activeWaterPlumes[i];
        syncWaterEffectFlow(pl);
        pl.frame = (pl.frame ?? 0) + dtScale;
        const timeProgress = (now - pl.startTime) / pl.durationMs;
        const frameProgress = pl.frame / (pl.maxFrames || 2400);
        const progress = Math.max(timeProgress, frameProgress);
        pl.currentProgress = progress;

        if (progress >= 1.0) {
            _activeWaterPlumes.splice(i, 1);
        }
    }

    for (let i = _activeShoreRunoffs.length - 1; i >= 0; i--) {
        const ro = _activeShoreRunoffs[i];
        syncWaterEffectFlow(ro);
        ro.frame = (ro.frame ?? 0) + dtScale;
        const timeProgress = (now - ro.startTime) / ro.durationMs;
        const frameProgress = ro.frame / (ro.maxFrames || 2160);
        const progress = Math.max(timeProgress, frameProgress);
        ro.currentProgress = progress;

        if (!ro.dryBankBaked && progress >= 0.16) {
            ro.dryBankBaked = true;
            if (Array.isArray(ro.rivulets) && ro.rivulets.some(r => Array.isArray(r.dryPts) && r.dryPts.length >= 2)) {
                dryReadyRunoffs.push(ro);
            }
        }

        if (progress >= 1.0) {
            _activeShoreRunoffs.splice(i, 1);
        }
    }

    for (let i = _activeShoreSeepages.length - 1; i >= 0; i--) {
        const sp = _activeShoreSeepages[i];
        if (sp.isTokenLeak && sp.tokenId) {
            if (!sp.detached) {
                const liveTok = canvas?.tokens?.get?.(sp.tokenId)
                    ?? canvas?.tokens?.placeables?.find?.(t => t.id === sp.tokenId)
                    ?? null;
                if (!liveTok || liveTok.destroyed || liveTok._destroyed) {
                    sp.detached = true;
                    sp.fadingOut = true;
                } else {
                    const doc = liveTok.document ?? liveTok;
                    const gridSize = canvas?.grid?.size ?? 100;
                    const w = liveTok.w ?? liveTok.bounds?.width ?? ((doc?.width ?? 1) * gridSize);
                    const h = liveTok.h ?? liveTok.bounds?.height ?? ((doc?.height ?? 1) * gridSize);
                    const rawX = typeof liveTok.x === "number" ? liveTok.x : (typeof doc?.x === "number" ? doc.x : null);
                    const rawY = typeof liveTok.y === "number" ? liveTok.y : (typeof doc?.y === "number" ? doc.y : null);
                    const cx = rawX !== null ? (rawX + w / 2) : (liveTok.center?.x ?? 0);
                    const cy = rawY !== null ? (rawY + h / 2) : (liveTok.center?.y ?? 0);

                    // Never drag the water blood pool along with a moving token: if the token walks away
                    // from where the pool formed, detach the pool in place (or cancel if still unformed)
                    const moveDist = Math.hypot(cx - (sp.x ?? sp.shoreX), cy - (sp.y ?? sp.shoreY));
                    if (moveDist > Math.max(8, (sp.tokenRadius || 36) * 0.24)) {
                        if ((sp.frame ?? 0) < 0) {
                            _activeShoreSeepages.splice(i, 1);
                            continue;
                        }
                        sp.detached = true;
                        sp.fadingOut = true;
                    } else {
                        const liveSeverity = resolveTokenDamageSeverity(liveTok);
                        if (liveSeverity <= 0.02) {
                            sp.fadingOut = true;
                        } else {
                            sp.damageSeverity = liveSeverity;
                        }
                    }
                }
            }

            if (sp.fadingOut) {
                const driftStep = (0.16 + (sp.speed || 0.65) * 0.22) * dtScale;
                sp.x = (sp.x ?? sp.shoreX) + (sp.driftX || 0) * driftStep;
                sp.y = (sp.y ?? sp.shoreY) + (sp.driftY || 0) * driftStep;
                sp.shoreX = sp.x;
                sp.shoreY = sp.y;
                sp.bankX = sp.x;
                sp.bankY = sp.y;
                sp.fadeMultiplier = Math.max(0, (sp.fadeMultiplier ?? 1.0) - 0.018 * dtScale);
                if (sp.fadeMultiplier <= 0.01) {
                    _activeShoreSeepages.splice(i, 1);
                    continue;
                }
            } else {
                sp.fadeMultiplier = Math.min(1.0, (sp.fadeMultiplier ?? 1.0) + 0.04 * dtScale);
            }
        }
        syncWaterEffectFlow(sp);
        if (typeof sp.targetRadius === "number" && typeof sp.radius === "number") {
            sp.radius += (sp.targetRadius - sp.radius) * Math.min(1, 0.045 * dtScale);
        }
        if (typeof sp.targetReachPx === "number" && typeof sp.reachPx === "number") {
            sp.reachPx += (sp.targetReachPx - sp.reachPx) * Math.min(1, 0.045 * dtScale);
        }
        sp.frame = (sp.frame ?? 0) + dtScale;
        const timeProgress = (now - sp.startTime) / sp.durationMs;
        const frameProgress = sp.frame / (sp.maxFrames || 14400);
        const progress = Math.max(timeProgress, frameProgress);
        sp.currentProgress = progress;
        sp.elapsedMs = Math.max(0, progress * (sp.durationMs || SHORE_SEEPAGE_DURATION_MS));

        if (progress >= 1.0) {
            _activeShoreSeepages.splice(i, 1);
        }
    }

    if (dryReadyRunoffs.length > 0 && splatterState.renderTexture && canvas?.app?.renderer && splatterState.stampCount < MAX_STAMPS_PER_SCENE) {
        const gfx = new PIXI.Graphics();
        const poolGfx = new PIXI.Graphics();
        gfx._poolGfx = poolGfx;
        let drawn = 0;
        for (const ro of dryReadyRunoffs) {
            const c = drawUpperBankDryRunoffGfx(gfx, ro, splatterState.rtOrigin.x, splatterState.rtOrigin.y);
            if (c > 0) {
                splatterState.stampCount += c;
                drawn += c;
            }
        }
        if (drawn > 0) {
            _renderToTexture(canvas.app.renderer, gfx, splatterState.renderTexture, false);
            if (splatterState.poolRenderTexture) {
                _renderToTexture(canvas.app.renderer, poolGfx, splatterState.poolRenderTexture, false);
            }
        }
        poolGfx.destroy();
        gfx.destroy();
    }

    _renderWaterLayer();
}

export function _renderWaterLayer() {
    const _waterLayer = splatterState.waterLayer;
    if (!_waterLayer) return;
    ensureGraphicsCompat(_waterLayer);
    _waterLayer.clear();

    const seepageLinks = evaluateShoreSeepageLinks(_activeShoreSeepages);

    for (const sp of _activeShoreSeepages) {
        const prog = sp.currentProgress ?? 0;
        if (prog <= 0 || prog >= 1) continue;
        drawShoreSeepageGfx(_waterLayer, sp, prog, sp.elapsedMs, 0, 0);
    }

    if (seepageLinks.length > 0) {
        drawShoreSeepageLinksGfx(_waterLayer, seepageLinks, 0, 0);
    }

    for (const ro of _activeShoreRunoffs) {
        const prog = ro.currentProgress ?? 0;
        if (prog < 0 || prog >= 1) continue;
        drawShoreRunoffGfx(_waterLayer, ro, prog, 0, 0);
    }

    for (const pl of _activeWaterPlumes) {
        const prog = pl.currentProgress ?? 0;
        if (prog < 0 || prog >= 1) continue;
        drawWaterPlumeGfx(_waterLayer, pl, prog, 0, 0);
    }
}
