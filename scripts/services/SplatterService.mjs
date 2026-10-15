/**
 * SplatterService: manages single-draw-call scene RenderTexture decal baking,
 * transient in-flight particle/slice rendering, per-token wound/scar overlays,
 * wounded movement trails, and instant closed-form restoration on client refresh.
 */

import {
    MODULE_ID,
    FLAGS,
    MAX_STAMPS_PER_SCENE,
    MAX_ACTIVE_PARTICLES
} from "../data/constants.mjs";
import {
    INTANGIBLE_TYPES,
    resolveBiologyKey,
    resolveCreatureType,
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
    enforceTokenBoundary,
    generateTrailSegmentSpecs
} from "../models/SplatterParticle.mjs";
import {
    ensureGraphicsCompat,
    drawGroundSmearGfx,
    drawBluntCraterPuddleGfx,
    drawShrapnelShardGfx,
    drawGrowingSliceGfx,
    drawTokenOverlayMarksGfx,
    drawTokenDripGfx
} from "./SplatterRenderer.mjs";
import { createSeededRng } from "../utils/prng.mjs";

/** @type {PIXI.RenderTexture|null} Accumulated scene floor decal surface (1 draw call) */
let _renderTexture = null;

/** @type {PIXI.Sprite|null} Displays the scene RenderTexture on canvas */
let _decalSprite = null;

/** @type {PIXI.Graphics|null} Redrawn each frame only while particles/slices are active */
let _flightLayer = null;

/** @type {{x: number, y: number}} RenderTexture origin offset (scene top-left) */
let _rtOrigin = { x: 0, y: 0 };

/** @type {Array<Object>} Active in-flight or ground-smearing particles */
const _activeParticles = [];

/** @type {Array<Object>} Active 0.10s growing floor slices / exit jets / trail smears */
const _activeSlices = [];

/** @type {Array<Object>} Active settling & creeping portrait blood drips */
const _activeTokenDrips = [];

/** @type {Map<string, {rt: PIXI.RenderTexture, sprite: PIXI.Sprite, dripGfx: PIXI.Graphics, mask: PIXI.Graphics, w: number, h: number}>} tokenId -> token overlay */
const _tokenOverlays = new Map();

/** @type {number} Running count of baked stamps in the current scene */
let _stampCount = 0;

/** @type {number} Alternating slash swing parity (+1 / -1) */
let _lastSwingParity = 1;

let _tickerBound = false;

/**
 * Check whether a token is eligible to produce splatter decals or dry shrapnel/scars.
 * Respects per-token suppression flags and intangible/incorporeal creature types.
 * @param {Token|TokenDocument} tokenOrDoc
 * @returns {boolean}
 */
export function shouldTokenSplatter(tokenOrDoc) {
    const doc = tokenOrDoc?.document ?? tokenOrDoc;
    if (!doc) return false;
    if (doc.getFlag?.(MODULE_ID, FLAGS.NO_SPLATTER)) return false;

    const actor = tokenOrDoc?.actor ?? doc?.actor;
    const creatureType = resolveCreatureType(actor);
    if (creatureType && INTANGIBLE_TYPES.has(creatureType)) return false;

    const bioKey = resolveBiologyKey(actor);
    if (bioKey === "incorporeal") return false;

    return true;
}

/**
 * Spawn a v2 splatter strike (0.10s floor slices/jets, 2-stage droplets or dry bouncing shrapnel,
 * and token wound/scar overlay marks) at the given position.
 * @param {Object} opts
 */
export function spawnSplatter(opts) {
    if (!opts || typeof opts.x !== "number" || typeof opts.y !== "number") return;
    if (_stampCount >= MAX_STAMPS_PER_SCENE) return;

    if (!_renderTexture || _decalSprite?.destroyed || !_decalSprite?.parent) {
        destroySplatter();
        _initLayers();
    }
    if (!_renderTexture) return;

    const rng = createSeededRng(opts.seed);
    const bioKey = opts.biology || (opts.actor ? resolveBiologyKey(opts.actor) : "humanoid");
    if (bioKey === "incorporeal") return;

    const palette = opts.palette || resolvePalette(bioKey);
    const weightCfg = resolveHitWeight(opts);
    const scaleCfg = resolveScaleProfile(opts.scaleMode);
    const weapon = opts.weapon || (["slashing", "piercing", "bludgeoning"].includes(opts.type) ? opts.type : "slashing");
    const tokenW = opts.tokenW ?? 100;
    const tokenH = opts.tokenH ?? 100;
    const tokenRadius = opts.tokenRadius ?? resolveVisualTokenRadius(opts.token, opts.actor, tokenW, tokenH);
    const angle = typeof opts.angle === "number" ? opts.angle : (rng() * Math.PI * 2);

    _lastSwingParity = opts.swingParity ?? (rng() < 0.25 ? _lastSwingParity : (_lastSwingParity * -1));
    const swingParity = _lastSwingParity;
    const swingTheta = opts.swingTheta ?? rollSlashSwingTheta(rng);

    // 1. Token Wound / Battle Scar Overlay (when token or tokenId is provided and enabled)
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
            swingTheta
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
    }

    // 3. Ballistic Droplet Spray (Fluid) or Bouncing Shrapnel Debris (Construct / Skeleton)
    const remainingParticleBudget = Math.max(0, MAX_ACTIVE_PARTICLES - _activeParticles.length);
    const remainingStampBudget = Math.max(0, MAX_STAMPS_PER_SCENE - _stampCount);
    const maxCount = Math.min(remainingParticleBudget, remainingStampBudget);
    if (maxCount > 0) {
        const burst = createSplatterBurstParticles({
            ...opts,
            weapon,
            tokenRadius,
            angle,
            palette,
            weight: weightCfg.key,
            scaleMode: scaleCfg.key,
            swingParity,
            swingTheta
        }, maxCount, rng);

        if (burst.length > 0) {
            _activeParticles.push(...burst);
        }
    }

    if ((_activeParticles.length > 0 || _activeSlices.length > 0 || _activeTokenDrips.length > 0) && !_tickerBound) {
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
    if (_stampCount >= MAX_STAMPS_PER_SCENE) return;

    if (!_renderTexture || _decalSprite?.destroyed || !_decalSprite?.parent) {
        destroySplatter();
        _initLayers();
    }
    if (!_renderTexture) return;

    const rng = createSeededRng(opts.seed);
    const bioKey = opts.biology || (opts.actor ? resolveBiologyKey(opts.actor) : "humanoid");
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
        includeRestPool: Boolean(opts.includeRestPool)
    }, rng);

    _bakeImmediateSpecs(trailSpecs, rng);

    const now = _now();
    for (const slice of trailSpecs.growingSlices) {
        _activeSlices.push({
            ...slice,
            startTime: now + (slice.delayMs || 0),
            frame: -Math.round((slice.delayMs || 0) / 16),
            maxFrames: Math.max(2, Math.round((slice.durationMs || 80) / 16))
        });
    }

    if (_activeSlices.length > 0 && !_tickerBound) {
        _bindTicker();
    }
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
    if (!_renderTexture || _decalSprite?.destroyed || !_decalSprite?.parent) {
        destroySplatter();
        _initLayers();
    }
    if (!_renderTexture || !canvas?.app?.renderer) return;

    const scaleMode = options.scaleMode || "visceral";
    const enableTokenMarks = options.enableTokenMarks !== false;
    const scaleCfg = resolveScaleProfile(scaleMode);
    const batchGfx = new PIXI.Graphics();
    let drawn = 0;

    for (const ev of events) {
        if (!ev || _stampCount >= MAX_STAMPS_PER_SCENE) break;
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
                    swingTheta
                }, rng);

                drawn += _drawSpecsToGfx(batchGfx, floorSpecs, rng);
                for (const slice of floorSpecs.growingSlices) {
                    drawGrowingSliceGfx(batchGfx, slice, 1.0, _rtOrigin.x, _rtOrigin.y);
                    _stampCount++;
                    drawn++;
                }
            }

            const remaining = Math.max(0, MAX_STAMPS_PER_SCENE - _stampCount);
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
                swingTheta
            }, Math.min(MAX_ACTIVE_PARTICLES, remaining), rng);

            for (const p of burst) {
                fastForwardParticle(p, rng);
                _drawLandedParticleToGfx(batchGfx, p, rng);
                _stampCount++;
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
                includeRestPool: Boolean(ev.pool)
            }, rng);

            drawn += _drawSpecsToGfx(batchGfx, trailSpecs, rng);
            for (const slice of trailSpecs.growingSlices) {
                drawGrowingSliceGfx(batchGfx, slice, 1.0, _rtOrigin.x, _rtOrigin.y);
                _stampCount++;
                drawn++;
            }
        }
    }

    if (drawn > 0) {
        _renderToTexture(canvas.app.renderer, batchGfx, _renderTexture, false);
    }
    batchGfx.destroy();
}

/**
 * Stamp wound/fleck or battle-scar marks onto a token's local overlay RenderTexture.
 * @param {Object} opts
 */
export function stampTokenOverlay(opts) {
    if (!canvas?.app?.renderer) return;
    const token = opts.token ?? (opts.tokenId ? canvas.tokens?.placeables?.find?.(t => t.id === opts.tokenId) : null);
    if (!token || token.destroyed) return;

    const entry = _ensureTokenOverlay(token, opts.tokenRadius);
    if (!entry) return;

    const animateDrips = Boolean(opts.animateDrips && canvas?.app?.ticker);
    const gfx = new PIXI.Graphics();
    const tokenDrips = drawTokenOverlayMarksGfx(gfx, {
        cx: entry.w / 2,
        cy: entry.h / 2,
        tokenRadius: opts.tokenRadius ?? entry.ringRadius ?? (Math.min(entry.w, entry.h) * 0.44),
        angle: opts.angle ?? 0,
        weapon: opts.weapon ?? "slashing",
        weightCfg: opts.weightCfg,
        palette: opts.palette,
        swingParity: opts.swingParity ?? 1,
        swingTheta: opts.swingTheta ?? 0.75,
        animateDrips
    }, opts.rng || Math.random);

    _renderToTexture(canvas.app.renderer, gfx, entry.rt, false);
    gfx.destroy();

    if (animateDrips && tokenDrips?.length) {
        const now = _now();
        for (const drip of tokenDrips) {
            const settleFrames = Math.max(0, Math.round((drip.delayMs || 0) / 16.67));
            const crawlFrames = Math.max(12, Math.round((drip.durationMs || 900) / 16.67));
            _activeTokenDrips.push({
                ...drip,
                tokenId: token.id,
                startTime: now + (drip.delayMs || 0),
                durationMs: Math.max(400, drip.durationMs || 900),
                frame: -settleFrames,
                maxFrames: crawlFrames,
                currentProgress: 0
            });
        }
        _bindTicker();
    }
}

/**
 * Clear all token wound/scar overlays across the scene.
 */
export function clearTokenMarks() {
    _activeTokenDrips.length = 0;
    for (const [, entry] of _tokenOverlays) {
        entry.dripGfx?.clear?.();
        entry.dripGfx?.parent?.removeChild?.(entry.dripGfx);
        entry.dripGfx?.destroy?.();
        entry.sprite?.parent?.removeChild?.(entry.sprite);
        entry.sprite?.destroy?.();
        entry.mask?.parent?.removeChild?.(entry.mask);
        entry.mask?.destroy?.();
        entry.rt?.destroy?.(true);
    }
    _tokenOverlays.clear();
}

/**
 * Clear all floor decals and token marks by wiping the scene RenderTexture and token overlays.
 */
export function clearDecals() {
    _activeParticles.length = 0;
    _activeSlices.length = 0;
    _activeTokenDrips.length = 0;
    if (_flightLayer) _flightLayer.clear();
    if (_renderTexture && canvas?.app?.renderer) {
        const empty = new PIXI.Graphics();
        _renderToTexture(canvas.app.renderer, empty, _renderTexture, true);
        empty.destroy();
    }
    clearTokenMarks();
    _stampCount = 0;
}

/**
 * Full teardown: particles + growing slices + decals + token overlays + layers.
 */
export function destroySplatter() {
    _activeParticles.length = 0;
    _activeSlices.length = 0;
    _activeTokenDrips.length = 0;
    _stampCount = 0;
    clearTokenMarks();
    if (_flightLayer) {
        _flightLayer.clear();
        _flightLayer.parent?.removeChild(_flightLayer);
        _flightLayer.destroy();
        _flightLayer = null;
    }
    if (_decalSprite) {
        _decalSprite.parent?.removeChild(_decalSprite);
        _decalSprite.destroy();
        _decalSprite = null;
    }
    if (_renderTexture) {
        _renderTexture.destroy(true);
        _renderTexture = null;
    }
    _unbindTicker();
}

/**
 * @returns {number} Current scene decal stamp count
 */
export function getStampCount() {
    return _stampCount;
}

/**
 * @returns {number} Active in-flight particle count
 */
export function getActiveParticleCount() {
    return _activeParticles.length;
}

// ---- Internal Ticker & Single-Draw-Call Baking --------------------------------

function _now() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function _bindTicker() {
    if (_tickerBound || !canvas?.app?.ticker) return;
    canvas.app.ticker.add(_tick);
    _tickerBound = true;
}

function _unbindTicker() {
    if (!_tickerBound) return;
    canvas?.app?.ticker?.remove(_tick);
    _tickerBound = false;
}

function _tick() {
    if (!_activeParticles.length && !_activeSlices.length && !_activeTokenDrips.length) {
        if (_flightLayer) _flightLayer.clear();
        _unbindTicker();
        return;
    }

    const now = _now();
    const landedParticles = [];
    const finishedSlices = [];

    for (let i = _activeSlices.length - 1; i >= 0; i--) {
        const s = _activeSlices[i];
        s.frame = (s.frame ?? 0) + 1;
        const timeProgress = (now - s.startTime) / s.durationMs;
        const frameProgress = s.frame / (s.maxFrames || 6);
        const progress = Math.max(timeProgress, frameProgress);
        s.currentProgress = progress;

        if (progress >= 1.0) {
            finishedSlices.push(s);
            _activeSlices.splice(i, 1);
        }
    }

    for (let i = _activeParticles.length - 1; i >= 0; i--) {
        const p = _activeParticles[i];
        if (stepParticle(p)) {
            landedParticles.push(p);
            _activeParticles.splice(i, 1);
        }
    }

    if (landedParticles.length > 0 || finishedSlices.length > 0) {
        _stampDecalBatch(landedParticles, finishedSlices);
    }

    if (_activeTokenDrips.length > 0) {
        _stepTokenDrips(now);
    }

    _renderFlightLayer();

    if (!_activeParticles.length && !_activeSlices.length && !_activeTokenDrips.length) {
        if (_flightLayer) _flightLayer.clear();
        _unbindTicker();
    }
}

function _stepTokenDrips(now) {
    const renderer = canvas?.app?.renderer;
    const finishedByToken = new Map();
    const activeByToken = new Map();

    for (let i = _activeTokenDrips.length - 1; i >= 0; i--) {
        const d = _activeTokenDrips[i];
        const entry = _tokenOverlays.get(d.tokenId);
        if (!entry || entry.sprite?.destroyed) {
            _activeTokenDrips.splice(i, 1);
            continue;
        }

        d.frame = (d.frame ?? 0) + 1;
        const timeProgress = (now - d.startTime) / d.durationMs;
        const frameProgress = d.frame / (d.maxFrames || 45);
        const progress = Math.max(timeProgress, frameProgress);
        d.currentProgress = progress;

        if (progress >= 1.0) {
            let list = finishedByToken.get(d.tokenId);
            if (!list) {
                list = [];
                finishedByToken.set(d.tokenId, list);
            }
            list.push(d);
            _activeTokenDrips.splice(i, 1);
        } else if (progress > 0) {
            let list = activeByToken.get(d.tokenId);
            if (!list) {
                list = [];
                activeByToken.set(d.tokenId, list);
            }
            list.push(d);
        }
    }

    if (renderer) {
        for (const [tokenId, finishedList] of finishedByToken) {
            const entry = _tokenOverlays.get(tokenId);
            if (!entry?.rt) continue;
            const gfx = new PIXI.Graphics();
            for (const d of finishedList) {
                drawTokenDripGfx(gfx, d, 1.0);
            }
            _renderToTexture(renderer, gfx, entry.rt, false);
            gfx.destroy();
        }
    }

    for (const [tokenId, entry] of _tokenOverlays) {
        if (!entry.dripGfx || entry.dripGfx.destroyed) continue;
        entry.dripGfx.clear();
        if (entry.sprite?.pivot && entry.dripGfx?.pivot) {
            entry.dripGfx.pivot.copyFrom(entry.sprite.pivot);
        }
        const activeList = activeByToken.get(tokenId);
        if (activeList?.length) {
            for (const d of activeList) {
                drawTokenDripGfx(entry.dripGfx, d, d.currentProgress);
            }
        }
    }
}

function _renderToTexture(renderer, displayObject, renderTexture, clear = false) {
    if (!renderer || !displayObject || !renderTexture) return;
    const pixiMajor = Number.parseInt(String(globalThis.PIXI?.VERSION ?? "7").split(".")[0], 10);
    if (pixiMajor >= 8) {
        renderer.render({ container: displayObject, target: renderTexture, clear });
    } else {
        renderer.render(displayObject, { renderTexture, clear });
    }
}

function _renderFlightLayer() {
    if (!_flightLayer) return;
    ensureGraphicsCompat(_flightLayer);
    _flightLayer.clear();

    // 1. Render in-progress 0.10s growing floor slices / exit jets / trail smears
    for (const s of _activeSlices) {
        if ((s.currentProgress ?? 0) <= 0) continue;
        drawGrowingSliceGfx(_flightLayer, s, Math.min(1, s.currentProgress), 0, 0);
    }

    // 2. Render airborne circles, active ground-skid smears, or tumbling shrapnel shards
    for (const p of _activeParticles) {
        if (p.life < 0) continue;

        if (p.phase === "smearing") {
            const progress = p.smearStep / Math.max(1, p.smearMaxSteps);
            const easeOut = 1 - Math.pow(1 - progress, 2);
            const currDist = p.fullSmear * easeOut;
            drawGroundSmearGfx(_flightLayer, p.touchdownX, p.touchdownY, p.size, currDist, p.moveAngle, p.color ?? p.tint, p.alpha ?? 0.9, false);

            const tipX = p.touchdownX + Math.cos(p.moveAngle) * currDist;
            const tipY = p.touchdownY + Math.sin(p.moveAngle) * currDist;
            const tipR = Math.max(0.35, p.size * (1 - progress * 0.85));
            _flightLayer.beginFill(p.palette?.bright ?? p.color ?? p.tint, 0.88);
            _flightLayer.drawCircle(tipX, tipY, tipR);
            _flightLayer.endFill();
            continue;
        }

        const zScale = typeof p.z === "number" ? (1 + Math.max(0, p.z) * 0.025) : 1;
        const r = Math.max(0.7, p.size * zScale);

        if (p.isShrapnel) {
            drawShrapnelShardGfx(_flightLayer, p.x, p.y, r, p.rot || 0, p.poly, p.color ?? p.tint, p.palette, p.alpha ?? 0.96, true);
            continue;
        }

        // Clean circular airborne droplet with subtle ground shadow
        if (typeof p.z === "number" && p.z > 1) {
            _flightLayer.beginFill(0x000000, 0.22);
            _flightLayer.drawCircle(p.x, p.y + Math.min(14, p.z * 0.55), r * 0.72);
            _flightLayer.endFill();
        }

        _flightLayer.beginFill(p.color ?? p.tint, p.alpha ?? 0.9);
        _flightLayer.drawCircle(p.x, p.y, r);
        _flightLayer.endFill();
    }
}

function _stampDecalBatch(particles, slices = []) {
    if (!_renderTexture || !canvas?.app?.renderer) return;
    if (_stampCount >= MAX_STAMPS_PER_SCENE) return;

    const renderer = canvas.app.renderer;
    const gfx = new PIXI.Graphics();
    let drawn = 0;

    for (const s of slices) {
        if (_stampCount >= MAX_STAMPS_PER_SCENE) break;
        drawGrowingSliceGfx(gfx, s, 1.0, _rtOrigin.x, _rtOrigin.y);
        _stampCount++;
        drawn++;
    }

    for (const p of particles) {
        if (_stampCount >= MAX_STAMPS_PER_SCENE) break;
        _drawLandedParticleToGfx(gfx, p);
        _stampCount++;
        drawn++;
    }

    if (drawn > 0) {
        _renderToTexture(renderer, gfx, _renderTexture, false);
    }
    gfx.destroy();
}

function _drawLandedParticleToGfx(gfx, p, rng = Math.random) {
    enforceTokenBoundary(p, rng);

    if (p.isShrapnel) {
        const rx = p.x - _rtOrigin.x;
        const ry = p.y - _rtOrigin.y;
        drawShrapnelShardGfx(gfx, rx, ry, p.size, p.rot || 0, p.poly, p.color ?? p.tint, p.palette, p.alpha ?? 0.96, false, rng);
        return;
    }

    const tx = (p.touchdownX ?? p.x) - _rtOrigin.x;
    const ty = (p.touchdownY ?? p.y) - _rtOrigin.y;
    const moveAngle = p.moveAngle ?? Math.atan2(p.vy, p.vx);
    const fullSmear = p.fullSmear ?? 0;
    const smearColor = p.palette?.primary ?? p.color ?? p.tint;

    drawGroundSmearGfx(gfx, tx, ty, p.size, fullSmear, moveAngle, smearColor, 1.0, fullSmear > p.size * 1.4, null, rng);
}

function _bakeImmediateSpecs(specs, rng = Math.random) {
    if (!_renderTexture || !canvas?.app?.renderer) return;
    const gfx = new PIXI.Graphics();
    const drawn = _drawSpecsToGfx(gfx, specs, rng);
    if (drawn > 0) {
        _renderToTexture(canvas.app.renderer, gfx, _renderTexture, false);
    }
    gfx.destroy();
}

function _drawSpecsToGfx(gfx, specs, rng = Math.random) {
    let drawn = 0;

    if (Array.isArray(specs.immediatePuddles)) {
        for (const pud of specs.immediatePuddles) {
            if (_stampCount >= MAX_STAMPS_PER_SCENE) break;
            drawBluntCraterPuddleGfx(gfx, pud.x - _rtOrigin.x, pud.y - _rtOrigin.y, pud.r, pud.angle, pud.palette, rng);
            _stampCount++;
            drawn++;
        }
    }

    if (Array.isArray(specs.immediateSmears)) {
        for (const sm of specs.immediateSmears) {
            if (_stampCount >= MAX_STAMPS_PER_SCENE) break;
            drawGroundSmearGfx(
                gfx,
                sm.x - _rtOrigin.x,
                sm.y - _rtOrigin.y,
                sm.headR,
                sm.smearDist,
                sm.angle,
                sm.color,
                sm.alpha,
                sm.withBeads,
                null,
                rng
            );
            _stampCount++;
            drawn++;
        }
    }

    if (Array.isArray(specs.immediateShards)) {
        for (const sh of specs.immediateShards) {
            if (_stampCount >= MAX_STAMPS_PER_SCENE) break;
            drawShrapnelShardGfx(
                gfx,
                sh.x - _rtOrigin.x,
                sh.y - _rtOrigin.y,
                sh.radius,
                sh.rot,
                sh.poly,
                sh.color,
                sh.palette,
                sh.alpha,
                false,
                rng
            );
            _stampCount++;
            drawn++;
        }
    }

    return drawn;
}

function _ensureTokenOverlay(token, explicitRingRadius = null) {
    if (!token?.id || typeof token.addChild !== "function") return null;
    const existing = _tokenOverlays.get(token.id);
    if (existing && !existing.sprite?.destroyed && existing.sprite?.parent === token) {
        return existing;
    }
    if (existing) {
        existing.dripGfx?.destroy?.();
        existing.sprite?.destroy?.();
        existing.mask?.destroy?.();
        existing.rt?.destroy?.(true);
        _tokenOverlays.delete(token.id);
    }

    const gridSize = canvas?.grid?.size ?? 100;
    const doc = token.document ?? token;
    const w = Math.max(32, Math.round(token.w ?? token.bounds?.width ?? ((doc?.width ?? 1) * gridSize)));
    const h = Math.max(32, Math.round(token.h ?? token.bounds?.height ?? ((doc?.height ?? 1) * gridSize)));
    const ringRadius = explicitRingRadius ?? resolveVisualTokenRadius(token, token.actor, w, h);
    const maskRadius = Math.min(Math.min(w, h) * 0.46, ringRadius * 0.96);

    const rt = PIXI.RenderTexture.create({ width: w, height: h, resolution: 1 });
    const sprite = new PIXI.Sprite(rt);
    sprite.name = "ionrift-bloodshed-token-marks";
    sprite.alpha = 0.90;
    sprite.eventMode = "none";

    const dripGfx = ensureGraphicsCompat(new PIXI.Graphics());
    dripGfx.name = "ionrift-bloodshed-token-drips";
    dripGfx.alpha = 0.90;
    dripGfx.eventMode = "none";

    const mask = ensureGraphicsCompat(new PIXI.Graphics());
    mask.beginFill(0xFFFFFF, 1.0);
    mask.drawCircle(w / 2, h / 2, maskRadius);
    mask.endFill();
    sprite.mask = mask;
    dripGfx.mask = mask;

    token.addChild(mask);
    token.addChild(sprite);
    token.addChild(dripGfx);

    const entry = { rt, sprite, dripGfx, mask, w, h, ringRadius };
    _tokenOverlays.set(token.id, entry);
    return entry;
}

function _initLayers() {
    if (_renderTexture) return;

    const dims = canvas?.dimensions;
    if (!dims) return;

    _rtOrigin = { x: dims.sceneX ?? 0, y: dims.sceneY ?? 0 };
    const rtW = dims.sceneWidth ?? dims.width ?? 4000;
    const rtH = dims.sceneHeight ?? dims.height ?? 3000;

    _renderTexture = PIXI.RenderTexture.create({
        width: rtW,
        height: rtH,
        resolution: 1
    });

    _decalSprite = new PIXI.Sprite(_renderTexture);
    _decalSprite.name = "ionrift-bloodshed-decals";
    _decalSprite.position.set(_rtOrigin.x, _rtOrigin.y);
    _decalSprite.alpha = 0.88;
    _decalSprite.eventMode = "none";

    // PrimaryCanvasGroup sorts children by elevation and sortLayer (TILES = 300, TOKENS = 500/700).
    // Placing decals at sortLayer 350 keeps stains above map background & floor tiles and beneath token meshes.
    _decalSprite.elevation = 0;
    _decalSprite.sortLayer = 350;
    _decalSprite.sort = 999999;
    _decalSprite.zIndex = 0;

    _flightLayer = ensureGraphicsCompat(new PIXI.Graphics());
    _flightLayer.name = "ionrift-bloodshed-flight";
    _flightLayer.eventMode = "none";
    _flightLayer.elevation = 0;
    _flightLayer.sortLayer = 700;
    _flightLayer.sort = 999999;
    _flightLayer.zIndex = 100;

    const parent = canvas.primary ?? canvas.stage;
    if (!parent) return;

    const tokenLayer = canvas.tokens;
    if (tokenLayer && parent === canvas.stage && typeof parent.getChildIndex === "function") {
        const idx = parent.getChildIndex(tokenLayer);
        parent.addChildAt(_decalSprite, Math.max(0, idx));
        parent.addChild(_flightLayer);
    } else {
        // Insert above canvas.primary.background (and floor tiles) and below token meshes / foreground
        let insertIdx = Array.isArray(parent.children) ? parent.children.length : 0;
        if (Array.isArray(parent.children) && parent.children.length > 0) {
            const firstAboveIdx = parent.children.findIndex(
                c => (c?.sortLayer ?? 0) >= 500 || (canvas.primary?.foreground && c === canvas.primary.foreground)
            );
            if (firstAboveIdx >= 0) {
                insertIdx = firstAboveIdx;
            } else if (canvas.primary?.background) {
                const bgIdx = parent.children.indexOf(canvas.primary.background);
                if (bgIdx >= 0) insertIdx = bgIdx + 1;
            }
        }
        if (typeof parent.addChildAt === "function" && Array.isArray(parent.children)) {
            parent.addChildAt(_decalSprite, Math.min(insertIdx, parent.children.length));
        } else {
            parent.addChild(_decalSprite);
        }
        parent.addChild(_flightLayer);
        parent.sortDirty = true;
        if (typeof parent.sortChildren === "function") parent.sortChildren();
    }
}
