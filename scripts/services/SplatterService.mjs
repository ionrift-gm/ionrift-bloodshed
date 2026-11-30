/**
 * SplatterService: manages single-draw-call scene RenderTexture decal baking,
 * transient in-flight particle/slice rendering, per-token wound/scar overlays,
 * wounded movement trails, and instant closed-form restoration on client refresh.
 */

import {
    MAX_STAMPS_PER_SCENE,
    MAX_ACTIVE_PARTICLES
} from "../data/constants.mjs";
import {
    resolveBiologyKey,
    resolvePalette,
    resolveHitWeight,
    resolveScaleProfile,
    resolveVisualTokenRadius
} from "../data/SplatterProfiles.mjs";
import {
    rollSlashSwingTheta,
    createWeaponFloorSignatureSpecs,
    createSplatterBurstParticles,
    stepParticle,
    fastForwardParticle,
    generateTrailSegmentSpecs
} from "../models/SplatterParticle.mjs";
import {
    drawGrowingSliceGfx,
    drawRollingSmearGfx,
    drawUpperBankDryRunoffGfx
} from "./SplatterRenderer.mjs";
import { createSeededRng } from "../utils/prng.mjs";
import { resolveReplaySmearCarry, storeReplaySmearCarry } from "../models/particle/SmearCarryChain.mjs";
import { getParticleBudget } from "./PerformanceMode.mjs";
import {
    splatterState,
    _activeParticles,
    _activeSlices,
    _activeMotionTrails,
    _activeTokenDrips,
    _activeWaterPlumes,
    _activeShoreRunoffs,
    _activeShoreSeepages,
    _activeWaterWashoffs,
    _now,
    resolveDecalResolution,
    _renderToTexture,
    _enqueueWaterPlume,
    _enqueueShoreSeepage,
    _enqueueShoreRunoff,
    syncSplatterLayerElevation,
    shouldTokenSplatter,
    _initLayers,
    getStampCount,
    getActiveParticleCount,
    getActiveWaterPlumeCount,
    getActiveShoreRunoffCount,
    getActiveShoreSeepageCount,
    getActiveTokenWaterLeakCount
} from "./splatter/SplatterLayerState.mjs";
import {
    enqueueMotionTrail,
    stepActiveMotionTrails
} from "./splatter/MotionTrailDrawer.mjs";
import {
    resolveTokenRotationDeg,
    syncTokenOverlayRotation,
    syncDetachedTokenOverlay,
    stampTokenOverlay,
    mopUpTokenOverlayMarks,
    clearTokenOverlay,
    getTokenOverlayStampKeys,
    clearTokenMarks,
    _stepTokenDrips
} from "./splatter/TokenOverlayManager.mjs";
import {
    WATER_WASH_SOAK_MS,
    resolveTokenDamageSeverity,
    syncTokenWaterLeak,
    _stepWaterAndShoreEffects
} from "./splatter/WaterWashoffManager.mjs";
import {
    _renderFlightLayer,
    _stampDecalBatch,
    _drawLandedParticleToGfx,
    _bakeImmediateSpecs,
    _drawSpecsToGfx
} from "./splatter/FlightAndDecalBaker.mjs";

export {
    WATER_WASH_SOAK_MS,
    resolveDecalResolution,
    resolveTokenRotationDeg,
    syncTokenOverlayRotation,
    syncSplatterLayerElevation,
    syncDetachedTokenOverlay,
    shouldTokenSplatter,
    stampTokenOverlay,
    mopUpTokenOverlayMarks,
    clearTokenOverlay,
    resolveTokenDamageSeverity,
    syncTokenWaterLeak,
    getTokenOverlayStampKeys,
    clearTokenMarks,
    getStampCount,
    getActiveParticleCount,
    getActiveWaterPlumeCount,
    getActiveShoreRunoffCount,
    getActiveShoreSeepageCount,
    getActiveTokenWaterLeakCount
};

splatterState.bindTickerFn = _bindTicker;

/**
 * Spawn a v2 splatter strike (0.10s floor slices/jets, 2-stage droplets or dry bouncing shrapnel,
 * and token wound/scar overlay marks) at the given position.
 * @param {Object} opts
 */
export function spawnSplatter(opts) {
    if (!opts || typeof opts.x !== "number" || typeof opts.y !== "number") return;
    if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) return;

    if (!splatterState.renderTexture || splatterState.renderTexture.destroyed) {
        destroySplatter();
    }
    _initLayers();
    if (!splatterState.renderTexture) return;

    const tokElev = opts.elevation
        ?? opts.token?.document?.elevation
        ?? opts.token?.mesh?.elevation
        ?? null;
    syncSplatterLayerElevation(opts.levelElevation ?? null, tokElev);

    const rng = createSeededRng(opts.seed);
    const bioKey = opts.biology || (opts.actor || opts.token ? resolveBiologyKey(opts.actor ?? null, opts.token ?? null) : "humanoid");
    if (bioKey === "incorporeal") return;

    const palette = opts.palette || resolvePalette(bioKey);
    const weightCfg = resolveHitWeight(opts);
    const scaleCfg = resolveScaleProfile(opts.scaleMode);
    const weapon = opts.weapon || (["slashing", "piercing", "bludgeoning"].includes(opts.type) ? opts.type : "slashing");
    const tokenW = opts.tokenW ?? 100;
    const tokenH = opts.tokenH ?? 100;
    const tokenRadius = opts.tokenRadius ?? resolveVisualTokenRadius(opts.token, opts.actor, tokenW, tokenH);
    const angle = typeof opts.angle === "number" ? opts.angle : (rng() * Math.PI * 2);

    splatterState.lastSwingParity = opts.swingParity ?? (rng() < 0.25 ? splatterState.lastSwingParity : (splatterState.lastSwingParity * -1));
    const swingParity = splatterState.lastSwingParity;
    const swingTheta = opts.swingTheta ?? rollSlashSwingTheta(rng);

    // 1. Token Wound / Battle Scar Overlay (when token or tokenId is provided and enabled)
    const moreBlood = Boolean(opts.moreBlood);
    if (opts.enableTokenMarks !== false && (opts.token || opts.tokenId)) {
        stampTokenOverlay({
            token: opts.token,
            tokenId: opts.tokenId,
            tokenRadius,
            angle,
            weapon,
            weightCfg,
            palette,
            swingParity,
            swingTheta,
            moreBlood,
            seed: opts.seed,
            animateDrips: true,
            rng
        });
    }

    // 2. Weapon Floor Signature (0.10s growing slices, piercing exit jets, or blunt crater puddles)
    if (palette.material !== "dry" && !weightCfg.isGraze) {
        const floorSpecs = createWeaponFloorSignatureSpecs({
            x: opts.x,
            y: opts.y,
            tokenRadius,
            angle,
            weapon,
            weightCfg,
            scaleCfg,
            palette,
            swingParity,
            swingTheta,
            moreBlood,
            elevation: tokElev,
            walls: opts.walls,
            waterZones: opts.waterZones
        }, rng);

        const now = _now();
        for (const slice of floorSpecs.growingSlices) {
            const delayMs = slice.delayMs || 0;
            const durationMs = slice.durationMs || 220;
            _activeSlices.push({
                ...slice,
                animKind: "slice",
                startTime: now + delayMs,
                frame: -Math.round(delayMs / 16.67),
                maxFrames: Math.max(4, Math.round(durationMs / 16.67))
            });
        }

        for (const pud of floorSpecs.immediatePuddles) {
            const delayMs = pud.delayMs || 0;
            const durationMs = pud.durationMs || 320;
            _activeSlices.push({
                ...pud,
                animKind: "puddle",
                startTime: now + delayMs,
                frame: -Math.round(delayMs / 16.67),
                maxFrames: Math.max(8, Math.round(durationMs / 16.67))
            });
        }

        for (const sm of floorSpecs.immediateSmears) {
            const delayMs = sm.delayMs || 0;
            const durationMs = sm.durationMs || 240;
            _activeSlices.push({
                ...sm,
                animKind: "smear",
                startTime: now + delayMs,
                frame: -Math.round(delayMs / 16.67),
                maxFrames: Math.max(6, Math.round(durationMs / 16.67))
            });
        }

        if (Array.isArray(floorSpecs.waterPlumes)) {
            for (const pl of floorSpecs.waterPlumes) {
                _enqueueWaterPlume(pl, now);
            }
        }

        if (Array.isArray(floorSpecs.shoreRunoffs)) {
            for (const ro of floorSpecs.shoreRunoffs) {
                _enqueueShoreRunoff(ro, now);
            }
        }

        if (Array.isArray(floorSpecs.shoreSeepages)) {
            for (const sp of floorSpecs.shoreSeepages) {
                _enqueueShoreSeepage(sp, now);
            }
        }
    }

    // 3. Ballistic Droplet Spray (Fluid) or Bouncing Shrapnel Debris (Construct / Skeleton)
    const remainingParticleBudget = Math.max(0, MAX_ACTIVE_PARTICLES - _activeParticles.length);
    const remainingStampBudget = Math.max(0, MAX_STAMPS_PER_SCENE - splatterState.stampCount);
    const maxCount = Math.min(remainingParticleBudget, remainingStampBudget);
    if (maxCount > 0) {
        const burst = createSplatterBurstParticles({
            ...opts,
            elevation: tokElev,
            weapon,
            tokenRadius,
            angle,
            palette,
            weight: weightCfg.key,
            scaleMode: scaleCfg,
            swingParity,
            swingTheta,
            moreBlood
        }, maxCount, rng);

        if (burst.length > 0) {
            const liveSlots = Math.max(0, getParticleBudget() - _activeParticles.length);
            if (burst.length > liveSlots) {
                _bakeParticlesWithoutFlight(burst.splice(liveSlots), rng);
            }
            _activeParticles.push(...burst);
        }
    }

    if (opts.token || opts.tokenId) {
        syncTokenWaterLeak(opts.token ?? opts.tokenId, opts.waterZones);
    }

    if (
        (_activeParticles.length > 0
            || _activeSlices.length > 0
            || _activeTokenDrips.length > 0
            || _activeWaterPlumes.length > 0
            || _activeShoreRunoffs.length > 0
            || _activeShoreSeepages.length > 0)
        && !splatterState.tickerBound
    ) {
        _bindTicker();
    }
}

/**
 * Spawn a wounded movement trail segment (irregular drops, dry shrapnel chips,
 * and occasional ragged/skip/multi-streak drag smears) along a token movement path.
 * @param {Object} opts
 */
export function spawnTrailSegment(opts) {
    if (!opts || !Array.isArray(opts.points) || opts.points.length < 2) return;
    if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) return;

    if (!splatterState.renderTexture || splatterState.renderTexture.destroyed) {
        destroySplatter();
    }
    _initLayers();
    if (!splatterState.renderTexture) return;

    const tokElev = opts.elevation
        ?? opts.token?.document?.elevation
        ?? opts.token?.mesh?.elevation
        ?? null;
    syncSplatterLayerElevation(opts.levelElevation ?? null, tokElev);

    const rng = createSeededRng(opts.seed);
    const bioKey = opts.biology || (opts.actor || opts.token ? resolveBiologyKey(opts.actor ?? null, opts.token ?? null) : "humanoid");
    if (bioKey === "incorporeal") return;

    const palette = opts.palette || resolvePalette(bioKey);
    const scaleCfg = resolveScaleProfile(opts.scaleMode);
    const tokenRadius = opts.tokenRadius ?? resolveVisualTokenRadius(opts.token, opts.actor, opts.tokenW ?? 72, opts.tokenH ?? 72);

    const trailSpecs = generateTrailSegmentSpecs({
        points: opts.points,
        tokenRadius,
        trailState: opts.trailState || "bloodied",
        palette,
        scaleCfg,
        moreBlood: Boolean(opts.moreBlood),
        includeRestPool: Boolean(opts.includeRestPool),
        elevation: tokElev,
        walls: opts.walls,
        waterZones: opts.waterZones,
        bleedStart: opts.bleedStart,
        bleedEnd: opts.bleedEnd,
        baselineBleed: opts.baselineBleed,
        fadeDistPx: opts.fadeDistPx,
        freshDeparture: Boolean(opts.freshDeparture),
        isDrag: Boolean(opts.isDrag),
        smearCarry: opts.smearCarry ?? null
    }, rng);

    enqueueMotionTrail({
        points: opts.points,
        token: opts.token ?? null,
        animate: opts.animate !== false,
        trailSpecs,
        seed: opts.seed
    });

    if (opts.token || opts.tokenId) {
        syncTokenWaterLeak(opts.token ?? opts.tokenId, opts.waterZones);
    }

    if (
        (_activeMotionTrails.length > 0
            || _activeSlices.length > 0
            || _activeWaterPlumes.length > 0
            || _activeShoreRunoffs.length > 0
            || _activeShoreSeepages.length > 0)
        && !splatterState.tickerBound
    ) {
        _bindTicker();
    }
    return trailSpecs.smearCarryOut ?? null;
}

/**
 * Instant static restoration of persisted scene history events (strikes & movement trails)
 * in a SINGLE synchronous GPU render pass on canvasReady / client refresh (zero physics loop replay).
 * @param {Array<Object>} events
 * @param {Object} [options]
 * @param {string} [options.scaleMode="visceral"]
 * @param {boolean} [options.enableTokenMarks=true]
 */
export function bakeHistoryBatch(events, options = {}) {
    if (!Array.isArray(events) || !events.length) return;
    if (!splatterState.renderTexture || splatterState.renderTexture.destroyed) {
        destroySplatter();
    }
    _initLayers();
    if (!splatterState.renderTexture || !canvas?.app?.renderer) return;

    syncSplatterLayerElevation(options.levelElevation ?? null, null);
    const activeLevelId = options.levelId !== undefined
        ? options.levelId
        : (canvas?.level?.id ?? null);

    const scaleMode = options.scaleMode || "visceral";
    const moreBlood = Boolean(options.moreBlood);
    const enableTokenMarks = options.enableTokenMarks !== false;
    const scaleCfg = resolveScaleProfile(scaleMode);
    const batchGfx = new PIXI.Graphics();
    const batchPoolGfx = new PIXI.Graphics();
    batchGfx._poolGfx = batchPoolGfx;
    let drawn = 0;
    const ox = splatterState.rtOrigin.x;
    const oy = splatterState.rtOrigin.y;
    const replayCarry = new Map();

    for (const ev of events) {
        if (!ev || splatterState.stampCount >= MAX_STAMPS_PER_SCENE) break;
        if (activeLevelId && ev.lvl && ev.lvl !== activeLevelId) continue;
        const rng = createSeededRng(ev.seed);
        const bioKey = ev.bio || "humanoid";
        if (bioKey === "incorporeal") continue;
        const palette = resolvePalette(bioKey);

        if (ev.k === "s") {
            const weightCfg = resolveHitWeight({ weight: ev.wt });
            const weapon = ev.w || "slashing";
            const tokenRadius = ev.r || 36;
            const angle = typeof ev.a === "number" ? ev.a : 0;
            const swingParity = ev.sp ?? 1;
            const swingTheta = ev.st ?? rollSlashSwingTheta(rng);

            const allowTokenStamp = typeof options.shouldStampToken === "function"
                ? options.shouldStampToken(ev.tokId, ev)
                : true;
            if (enableTokenMarks && ev.tokId) {
                stampTokenOverlay({
                    tokenId: ev.tokId,
                    tokenRadius,
                    angle,
                    weapon,
                    weightCfg,
                    palette,
                    swingParity,
                    swingTheta,
                    moreBlood,
                    seed: ev.seed,
                    dryRun: !allowTokenStamp,
                    rng
                });
            }

            if (palette.material !== "dry" && !weightCfg.isGraze) {
                const floorSpecs = createWeaponFloorSignatureSpecs({
                    x: ev.x,
                    y: ev.y,
                    tokenRadius,
                    angle,
                    weapon,
                    weightCfg,
                    scaleCfg,
                    palette,
                    swingParity,
                    swingTheta,
                    moreBlood
                }, rng);

                drawn += _drawSpecsToGfx(batchGfx, floorSpecs, rng);
                for (const slice of floorSpecs.growingSlices) {
                    drawGrowingSliceGfx(batchGfx, slice, 1.0, ox, oy);
                    splatterState.stampCount++;
                    drawn++;
                }
                if (Array.isArray(floorSpecs.shoreRunoffs)) {
                    for (const ro of floorSpecs.shoreRunoffs) {
                        const dryStrokes = drawUpperBankDryRunoffGfx(batchGfx, ro, ox, oy);
                        if (dryStrokes > 0) {
                            splatterState.stampCount += dryStrokes;
                            drawn += dryStrokes;
                        }
                    }
                }
                if (Array.isArray(floorSpecs.shoreSeepages)) {
                    const now = _now();
                    for (const sp of floorSpecs.shoreSeepages) {
                        _enqueueShoreSeepage({ ...sp, delayMs: 0 }, now);
                    }
                }
            }

            const remaining = Math.max(0, MAX_STAMPS_PER_SCENE - splatterState.stampCount);
            const burst = createSplatterBurstParticles({
                x: ev.x,
                y: ev.y,
                tokenRadius,
                angle,
                weapon,
                weight: weightCfg.key,
                palette,
                scaleMode,
                swingParity,
                swingTheta,
                moreBlood
            }, Math.min(MAX_ACTIVE_PARTICLES, remaining), rng);

            for (const p of burst) {
                fastForwardParticle(p, rng);
                if (!p.isShrapnel && (p.landedInWater || (p.landedInSwash && (p.waterQuery?.signedDist ?? 0) >= -6.5))) continue;
                _drawLandedParticleToGfx(batchGfx, p, rng);
                splatterState.stampCount++;
                drawn++;
            }
        } else if (ev.k === "t" && Array.isArray(ev.pts) && ev.pts.length >= 4) {
            const points = [];
            for (let i = 0; i < ev.pts.length - 1; i += 2) {
                points.push({ x: ev.pts[i], y: ev.pts[i + 1] });
            }
            const trailSpecs = generateTrailSegmentSpecs({
                points,
                tokenRadius: ev.r || 36,
                trailState: ev.tr || "bloodied",
                palette,
                scaleCfg,
                moreBlood,
                includeRestPool: Boolean(ev.pool),
                bleedStart: typeof ev.b0 === "number" ? ev.b0 / 100 : undefined,
                bleedEnd: typeof ev.b1 === "number" ? ev.b1 / 100 : undefined,
                baselineBleed: typeof ev.bb === "number" ? ev.bb / 100 : undefined,
                fadeDistPx: typeof ev.fdPx === "number" ? ev.fdPx : undefined,
                freshDeparture: Boolean(ev.fd),
                isDrag: Boolean(ev.drag),
                smearCarry: resolveReplaySmearCarry(ev, replayCarry)
            }, rng);
            storeReplaySmearCarry(ev, replayCarry, trailSpecs.smearCarryOut ?? null);

            drawn += _drawSpecsToGfx(batchGfx, trailSpecs, rng);
            for (const slice of trailSpecs.growingSlices) {
                drawGrowingSliceGfx(batchGfx, slice, 1.0, ox, oy);
                splatterState.stampCount++;
                drawn++;
            }
            if (Array.isArray(trailSpecs.rollingSmears)) {
                for (const smearSpec of trailSpecs.rollingSmears) {
                    if (drawRollingSmearGfx(batchGfx, smearSpec, ox, oy) > 0) {
                        splatterState.stampCount++;
                        drawn++;
                    }
                }
            }
            if (Array.isArray(trailSpecs.shoreRunoffs)) {
                for (const ro of trailSpecs.shoreRunoffs) {
                    const dryStrokes = drawUpperBankDryRunoffGfx(batchGfx, ro, ox, oy);
                    if (dryStrokes > 0) {
                        splatterState.stampCount += dryStrokes;
                        drawn += dryStrokes;
                    }
                }
            }
            if (Array.isArray(trailSpecs.shoreSeepages)) {
                const now = _now();
                for (const sp of trailSpecs.shoreSeepages) {
                    _enqueueShoreSeepage({ ...sp, delayMs: 0 }, now);
                }
            }
        }
    }

    if (drawn > 0) {
        _renderToTexture(canvas.app.renderer, batchGfx, splatterState.renderTexture, false);
        if (splatterState.poolRenderTexture) {
            _renderToTexture(canvas.app.renderer, batchPoolGfx, splatterState.poolRenderTexture, false);
        }
    }
    batchPoolGfx.destroy();
    batchGfx.destroy();

    if (_activeShoreSeepages.length > 0 && !splatterState.tickerBound) {
        _bindTicker();
    }
}

function _safeClearLayerGfx(gfx) {
    if (!gfx || gfx.destroyed) return;
    if ("geometry" in gfx && !gfx.geometry) return;
    try {
        gfx.clear?.();
    } catch {
        // Ignore clear on destroyed PIXI.Graphics
    }
}

function _safeDestroyLayerObj(obj, destroyTex = false) {
    if (!obj) return;
    try {
        obj.parent?.removeChild?.(obj);
    } catch {
        // Ignore parent removal errors
    }
    if (obj.destroyed) return;
    try {
        if (destroyTex) obj.destroy?.(true);
        else obj.destroy?.();
    } catch {
        // Ignore double-destroy errors
    }
}

/**
 * Clear all floor decals and token marks by wiping the scene RenderTexture and token overlays.
 */
export function clearDecals() {
    _activeParticles.length = 0;
    _activeSlices.length = 0;
    _activeMotionTrails.length = 0;
    _activeTokenDrips.length = 0;
    _activeWaterPlumes.length = 0;
    _activeShoreRunoffs.length = 0;
    _activeShoreSeepages.length = 0;
    _activeWaterWashoffs.clear();
    _safeClearLayerGfx(splatterState.waterLayer);
    _safeClearLayerGfx(splatterState.flightPoolLayer);
    _safeClearLayerGfx(splatterState.flightLayer);
    if (splatterState.renderTexture && !splatterState.renderTexture.destroyed && canvas?.app?.renderer) {
        const empty = new PIXI.Graphics();
        _renderToTexture(canvas.app.renderer, empty, splatterState.renderTexture, true);
        if (splatterState.poolRenderTexture && !splatterState.poolRenderTexture.destroyed) {
            _renderToTexture(canvas.app.renderer, empty, splatterState.poolRenderTexture, true);
        }
        empty.destroy();
    }
    clearTokenMarks();
    splatterState.stampCount = 0;
}

/**
 * Full teardown: particles + growing slices + decals + token overlays + layers.
 */
export function destroySplatter() {
    _activeParticles.length = 0;
    _activeSlices.length = 0;
    _activeMotionTrails.length = 0;
    _activeTokenDrips.length = 0;
    _activeWaterPlumes.length = 0;
    _activeShoreRunoffs.length = 0;
    _activeShoreSeepages.length = 0;
    _activeWaterWashoffs.clear();
    splatterState.stampCount = 0;
    clearTokenMarks();
    if (splatterState.waterLayer) {
        _safeClearLayerGfx(splatterState.waterLayer);
        _safeDestroyLayerObj(splatterState.waterLayer);
        splatterState.waterLayer = null;
    }
    if (splatterState.flightPoolLayer) {
        _safeClearLayerGfx(splatterState.flightPoolLayer);
        _safeDestroyLayerObj(splatterState.flightPoolLayer);
        splatterState.flightPoolLayer = null;
    }
    if (splatterState.flightLayer) {
        _safeClearLayerGfx(splatterState.flightLayer);
        _safeDestroyLayerObj(splatterState.flightLayer);
        splatterState.flightLayer = null;
    }
    if (splatterState.poolSprite) {
        _safeDestroyLayerObj(splatterState.poolSprite);
        splatterState.poolSprite = null;
    }
    if (splatterState.decalSprite) {
        _safeDestroyLayerObj(splatterState.decalSprite);
        splatterState.decalSprite = null;
    }
    if (splatterState.poolRenderTexture) {
        _safeDestroyLayerObj(splatterState.poolRenderTexture, true);
        splatterState.poolRenderTexture = null;
    }
    if (splatterState.renderTexture) {
        _safeDestroyLayerObj(splatterState.renderTexture, true);
        splatterState.renderTexture = null;
    }
    _unbindTicker();
}

/**
 * Land droplets at their resting spot and stamp them in one render pass,
 * so the floor matches a full-flight client without per-frame animation.
 * @param {Array<Object>} particles
 * @param {() => number} rng
 */
function _bakeParticlesWithoutFlight(particles, rng) {
    if (!particles.length || !splatterState.renderTexture || !canvas?.app?.renderer) return;
    const gfx = new PIXI.Graphics();
    const poolGfx = new PIXI.Graphics();
    gfx._poolGfx = poolGfx;
    let drawn = 0;
    for (const p of particles) {
        if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) break;
        fastForwardParticle(p, rng);
        if (!p.isShrapnel && (p.landedInWater || (p.landedInSwash && (p.waterQuery?.signedDist ?? 0) >= -6.5))) continue;
        _drawLandedParticleToGfx(gfx, p, rng);
        splatterState.stampCount++;
        drawn++;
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

function _bindTicker() {
    if (splatterState.tickerBound || !canvas?.app?.ticker) return;
    splatterState.lastTickTime = _now();
    canvas.app.ticker.add(_tick);
    splatterState.tickerBound = true;
}

function _unbindTicker() {
    if (!splatterState.tickerBound) return;
    canvas?.app?.ticker?.remove(_tick);
    splatterState.tickerBound = false;
    splatterState.lastTickTime = 0;
}

function _tick() {
    if (
        !_activeParticles.length
        && !_activeSlices.length
        && !_activeMotionTrails.length
        && !_activeTokenDrips.length
        && !_activeWaterPlumes.length
        && !_activeShoreRunoffs.length
        && !_activeShoreSeepages.length
        && !_activeWaterWashoffs.size
    ) {
        _safeClearLayerGfx(splatterState.waterLayer);
        _safeClearLayerGfx(splatterState.flightPoolLayer);
        _safeClearLayerGfx(splatterState.flightLayer);
        _unbindTicker();
        return;
    }

    const now = _now();
    const elapsedMs = splatterState.lastTickTime > 0 ? (now - splatterState.lastTickTime) : 0;
    splatterState.lastTickTime = now;
    // In synchronous test loops (elapsedMs < 1.5), advance 1.0 frame per tick;
    // in live browser frames (60Hz/120Hz/144Hz), scale to a 60fps (16.67ms) baseline.
    const dtScale = elapsedMs >= 1.5 ? Math.min(2.0, Math.max(0.20, elapsedMs / 16.67)) : 1.0;

    if (_activeMotionTrails.length > 0) {
        stepActiveMotionTrails(now, dtScale, elapsedMs);
    }

    const landedParticles = [];
    const finishedSlices = [];

    for (let i = _activeSlices.length - 1; i >= 0; i--) {
        const s = _activeSlices[i];
        s.frame = (s.frame ?? 0) + dtScale;
        const timeProgress = (now - s.startTime) / s.durationMs;
        const frameProgress = s.frame / (s.maxFrames || 12);
        const progress = Math.max(timeProgress, frameProgress);
        s.currentProgress = progress;

        if (progress >= 1.0) {
            finishedSlices.push(s);
            _activeSlices.splice(i, 1);
        }
    }

    for (let i = _activeParticles.length - 1; i >= 0; i--) {
        const p = _activeParticles[i];
        if (stepParticle(p, Math.random, dtScale)) {
            landedParticles.push(p);
            _activeParticles.splice(i, 1);
        }
    }

    if (landedParticles.length > 0 || finishedSlices.length > 0) {
        _stampDecalBatch(landedParticles, finishedSlices, now);
    }

    if (_activeTokenDrips.length > 0) {
        _stepTokenDrips(now, dtScale, elapsedMs);
    }

    if (
        _activeWaterPlumes.length > 0
        || _activeShoreRunoffs.length > 0
        || _activeShoreSeepages.length > 0
        || _activeWaterWashoffs.size > 0
    ) {
        _stepWaterAndShoreEffects(now, dtScale, elapsedMs);
    } else {
        _safeClearLayerGfx(splatterState.waterLayer);
    }

    _renderFlightLayer();

    if (
        !_activeParticles.length
        && !_activeSlices.length
        && !_activeTokenDrips.length
        && !_activeWaterPlumes.length
        && !_activeShoreRunoffs.length
        && !_activeShoreSeepages.length
        && !_activeWaterWashoffs.size
    ) {
        _safeClearLayerGfx(splatterState.waterLayer);
        _safeClearLayerGfx(splatterState.flightPoolLayer);
        _safeClearLayerGfx(splatterState.flightLayer);
        _unbindTicker();
    }
}
