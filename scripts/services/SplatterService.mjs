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

/** @type {PIXI.RenderTexture|null} Accumulated scene floor decal base silhouette surface */
let _renderTexture = null;

/** @type {PIXI.RenderTexture|null} Accumulated scene floor interior pooling surface */
let _poolRenderTexture = null;

/** @type {PIXI.Sprite|null} Displays the scene RenderTexture on canvas */
let _decalSprite = null;

/** @type {PIXI.Sprite|null} Child sprite displaying interior blood pooling over the base silhouette */
let _poolSprite = null;

/** @type {PIXI.Graphics|null} Redrawn each frame only while particles/slices are active */
let _flightLayer = null;

/** @type {PIXI.Graphics|null} Child graphics layer for in-flight interior pooling */
let _flightPoolLayer = null;

/** @type {{x: number, y: number}} RenderTexture origin offset (scene top-left) */
let _rtOrigin = { x: 0, y: 0 };

/** @type {Array<Object>} Active in-flight or ground-smearing particles */
const _activeParticles = [];

/** @type {Array<Object>} Active 0.10s growing floor slices / exit jets / trail smears */
const _activeSlices = [];

/** @type {Array<Object>} Active settling & creeping portrait blood drips */
const _activeTokenDrips = [];

/** @type {Map<string, {rt: PIXI.RenderTexture, poolRt: PIXI.RenderTexture, sprite: PIXI.Sprite, poolSprite: PIXI.Sprite, dripGfx: PIXI.Graphics, mask: PIXI.Graphics, w: number, h: number}>} tokenId -> token overlay */
const _tokenOverlays = new Map();

/** @type {number} Running count of baked stamps in the current scene */
let _stampCount = 0;

/** @type {number} Alternating slash swing parity (+1 / -1) */
let _lastSwingParity = 1;

let _tickerBound = false;

/**
 * Resolve the floor elevation of the currently viewed scene level.
 * Supports Foundry v14 multi-level scenes (`canvas.level`, `canvas.primary.background.elevation`)
 * as well as v13 single-level scenes.
 * @param {number|null} [explicitElevation=null]
 * @returns {number}
 */
function _resolveActiveLevelElevation(explicitElevation = null) {
    if (typeof explicitElevation === "number" && Number.isFinite(explicitElevation)) {
        return explicitElevation;
    }
    const bgElev = canvas?.primary?.background?.elevation;
    if (typeof bgElev === "number" && Number.isFinite(bgElev) && bgElev !== 0) return bgElev;
    const lvlBase = canvas?.level?.elevation?.base ?? canvas?.level?.elevation?.bottom;
    if (typeof lvlBase === "number" && Number.isFinite(lvlBase)) return lvlBase;
    if (typeof bgElev === "number" && Number.isFinite(bgElev)) return bgElev;
    const staticBg = globalThis.PrimaryCanvasGroup?.BACKGROUND_ELEVATION;
    if (typeof staticBg === "number" && Number.isFinite(staticBg)) return staticBg;
    return 0;
}

/**
 * Synchronize the scene decal sprite and flight layer elevations with the active viewed level
 * (and any elevated strike target) so decals never sort beneath upper-level backgrounds (`elevation > 0`)
 * or above lower-level tokens (`elevation < 0`).
 * @param {number|null} [explicitElevation=null]
 * @param {number|null} [tokenElevation=null]
 */
export function syncSplatterLayerElevation(explicitElevation = null, tokenElevation = null) {
    const floorElev = _resolveActiveLevelElevation(explicitElevation);
    const flightElev = (typeof tokenElevation === "number" && Number.isFinite(tokenElevation))
        ? Math.max(floorElev, tokenElevation)
        : floorElev;

    let changed = false;
    if (_decalSprite && _decalSprite.elevation !== floorElev) {
        _decalSprite.elevation = floorElev;
        changed = true;
    }
    if (_flightLayer && _flightLayer.elevation !== flightElev) {
        _flightLayer.elevation = flightElev;
        changed = true;
    }
    if (changed && canvas?.primary) {
        canvas.primary.sortDirty = true;
        if (typeof canvas.primary.sortChildren === "function") {
            canvas.primary.sortChildren();
        }
    }
}

/**
 * Re-attach and re-stamp an unlinked token's wound overlay if Foundry redrew the token's children in place.
 * @param {Token} token
 */
export function syncDetachedTokenOverlay(token) {
    if (!token?.id || token.destroyed || token._destroyed) return;
    const existing = _tokenOverlays.get(token.id);
    if (!existing) return;
    const isAttached = Boolean(
        existing.sprite
        && !existing.sprite.destroyed
        && existing.sprite.parent === token
        && (!Array.isArray(token.children) || token.children.includes(existing.sprite))
    );
    if (isAttached) return;

    const savedSpecs = Array.isArray(existing.stampedSpecs) ? existing.stampedSpecs.slice() : [];
    clearTokenOverlay(token.id);
    for (const s of savedSpecs) {
        stampTokenOverlay({
            ...s,
            token,
            tokenId: token.id,
            animateDrips: false,
            rng: createSeededRng(s.seed)
        });
    }
}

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

    const tokElev = opts.elevation
        ?? opts.token?.document?.elevation
        ?? opts.token?.mesh?.elevation
        ?? null;
    syncSplatterLayerElevation(opts.levelElevation ?? null, tokElev);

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
            moreBlood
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
            scaleMode: scaleCfg,
            swingParity,
            swingTheta,
            moreBlood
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

    const tokElev = opts.elevation
        ?? opts.token?.document?.elevation
        ?? opts.token?.mesh?.elevation
        ?? null;
    syncSplatterLayerElevation(opts.levelElevation ?? null, tokElev);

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
        moreBlood: Boolean(opts.moreBlood),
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

    for (const ev of events) {
        if (!ev || _stampCount >= MAX_STAMPS_PER_SCENE) break;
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
            if (enableTokenMarks && ev.tokId && allowTokenStamp) {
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
                swingTheta,
                moreBlood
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
                moreBlood,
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
        if (_poolRenderTexture) {
            _renderToTexture(canvas.app.renderer, batchPoolGfx, _poolRenderTexture, false);
        }
    }
    batchPoolGfx.destroy();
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

    if (! (entry.stampedSeeds instanceof Set)) entry.stampedSeeds = new Set();
    if (! (entry.stampedKeys instanceof Set)) entry.stampedKeys = new Set();
    if (!Array.isArray(entry.stampedSpecs)) entry.stampedSpecs = [];

    const seed = opts.seed;
    const wtKey = opts.weightCfg?.key ?? opts.weight ?? "standard";
    if (seed !== undefined && seed !== null) {
        if (entry.stampedSeeds.has(seed)) return;
        entry.stampedSeeds.add(seed);
        entry.stampedKeys.add(`${seed}:${wtKey}`);
    }

    entry.stampedSpecs.push({
        tokenRadius: opts.tokenRadius,
        angle: opts.angle ?? 0,
        weapon: opts.weapon ?? "slashing",
        weightCfg: opts.weightCfg,
        palette: opts.palette,
        swingParity: opts.swingParity ?? 1,
        swingTheta: opts.swingTheta ?? 0.75,
        moreBlood: Boolean(opts.moreBlood),
        seed
    });

    if (!Array.isArray(entry.woundCenters)) entry.woundCenters = [];
    const visCtx = _createTokenVisibilityContext(token, entry);
    const animateDrips = Boolean(opts.animateDrips && canvas?.app?.ticker);
    const gfx = new PIXI.Graphics();
    const poolGfx = new PIXI.Graphics();
    gfx._poolGfx = poolGfx;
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
        moreBlood: Boolean(opts.moreBlood),
        isVisiblePixel: visCtx?.isVisiblePixel ?? null,
        visibleCx: visCtx?.visibleCx ?? (entry.w / 2),
        visibleCy: visCtx?.visibleCy ?? (entry.h / 2),
        hasTransparency: Boolean(visCtx?.hasTransparency),
        priorWounds: entry.woundCenters,
        animateDrips
    }, opts.rng || Math.random);

    _renderToTexture(canvas.app.renderer, gfx, entry.rt, false);
    if (entry.poolRt) {
        _renderToTexture(canvas.app.renderer, poolGfx, entry.poolRt, false);
    }
    poolGfx.destroy();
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
 * Mop up a couple of stamped wound marks on an unlinked token overlay while always
 * retaining at least 1 residual blood mark so healed combatants still show blood.
 * @param {Token} token
 * @param {number} [maxToRemove=2]
 */
export function mopUpTokenOverlayMarks(token, maxToRemove = 2) {
    if (!token?.id) return;
    const entry = _tokenOverlays.get(token.id);
    if (!entry || !Array.isArray(entry.stampedSpecs) || entry.stampedSpecs.length === 0) return;

    const specs = entry.stampedSpecs.slice();
    const removeCount = Math.min(Math.max(1, maxToRemove), Math.max(0, specs.length - 1));
    const kept = specs.slice(removeCount).map((spec, idx, arr) => {
        if (idx === arr.length - 1 && spec.weightCfg?.key) {
            const curKey = spec.weightCfg.key;
            const nextKey = curKey === "critical"
                ? "heavy"
                : (curKey === "heavy" ? "standard" : "graze");
            return {
                ...spec,
                weightCfg: resolveHitWeight({ weight: nextKey })
            };
        }
        return { ...spec };
    });

    clearTokenOverlay(token.id);
    for (const s of kept) {
        stampTokenOverlay({
            ...s,
            token,
            tokenId: token.id,
            animateDrips: false,
            rng: createSeededRng(s.seed)
        });
    }
}

/**
 * Clear the wound/scar overlay on a single token by Token or token ID.
 * @param {Token|string} tokenOrId
 */
export function clearTokenOverlay(tokenOrId) {
    const tokenId = typeof tokenOrId === "string" ? tokenOrId : tokenOrId?.id;
    if (!tokenId) return;

    for (let i = _activeTokenDrips.length - 1; i >= 0; i--) {
        if (_activeTokenDrips[i]?.tokenId === tokenId) {
            _activeTokenDrips.splice(i, 1);
        }
    }

    const entry = _tokenOverlays.get(tokenId);
    if (!entry) return;
    entry.dripGfx?.clear?.();
    entry.dripGfx?.parent?.removeChild?.(entry.dripGfx);
    entry.dripGfx?.destroy?.();
    entry.poolSprite?.parent?.removeChild?.(entry.poolSprite);
    entry.poolSprite?.destroy?.();
    entry.sprite?.parent?.removeChild?.(entry.sprite);
    entry.sprite?.destroy?.();
    entry.mask?.parent?.removeChild?.(entry.mask);
    entry.mask?.destroy?.();
    entry.poolRt?.destroy?.(true);
    entry.rt?.destroy?.(true);
    _tokenOverlays.delete(tokenId);
}

/**
 * Return the set of stamped `${seed}:${wt}` keys currently rendered on a token's overlay.
 * @param {Token|string} tokenOrId
 * @returns {Set<string>|null}
 */
export function getTokenOverlayStampKeys(tokenOrId) {
    const tokenId = typeof tokenOrId === "string" ? tokenOrId : tokenOrId?.id;
    if (!tokenId) return null;
    const entry = _tokenOverlays.get(tokenId);
    if (!entry || entry.sprite?.destroyed) return null;
    return entry.stampedKeys instanceof Set ? entry.stampedKeys : null;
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
        entry.poolSprite?.parent?.removeChild?.(entry.poolSprite);
        entry.poolSprite?.destroy?.();
        entry.sprite?.parent?.removeChild?.(entry.sprite);
        entry.sprite?.destroy?.();
        entry.mask?.parent?.removeChild?.(entry.mask);
        entry.mask?.destroy?.();
        entry.poolRt?.destroy?.(true);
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
    if (_flightPoolLayer) _flightPoolLayer.clear();
    if (_flightLayer) _flightLayer.clear();
    if (_renderTexture && canvas?.app?.renderer) {
        const empty = new PIXI.Graphics();
        _renderToTexture(canvas.app.renderer, empty, _renderTexture, true);
        if (_poolRenderTexture) {
            _renderToTexture(canvas.app.renderer, empty, _poolRenderTexture, true);
        }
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
    if (_flightPoolLayer) {
        _flightPoolLayer.clear();
        _flightPoolLayer.parent?.removeChild?.(_flightPoolLayer);
        _flightPoolLayer.destroy();
        _flightPoolLayer = null;
    }
    if (_flightLayer) {
        _flightLayer.clear();
        _flightLayer.parent?.removeChild(_flightLayer);
        _flightLayer.destroy();
        _flightLayer = null;
    }
    if (_poolSprite) {
        _poolSprite.parent?.removeChild?.(_poolSprite);
        _poolSprite.destroy();
        _poolSprite = null;
    }
    if (_decalSprite) {
        _decalSprite.parent?.removeChild(_decalSprite);
        _decalSprite.destroy();
        _decalSprite = null;
    }
    if (_poolRenderTexture) {
        _poolRenderTexture.destroy(true);
        _poolRenderTexture = null;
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

let _lastTickTime = 0;

function _now() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function _bindTicker() {
    if (_tickerBound || !canvas?.app?.ticker) return;
    _lastTickTime = _now();
    canvas.app.ticker.add(_tick);
    _tickerBound = true;
}

function _unbindTicker() {
    if (!_tickerBound) return;
    canvas?.app?.ticker?.remove(_tick);
    _tickerBound = false;
    _lastTickTime = 0;
}

function _tick() {
    if (!_activeParticles.length && !_activeSlices.length && !_activeTokenDrips.length) {
        if (_flightPoolLayer) _flightPoolLayer.clear();
        if (_flightLayer) _flightLayer.clear();
        _unbindTicker();
        return;
    }

    const now = _now();
    const elapsedMs = _lastTickTime > 0 ? (now - _lastTickTime) : 0;
    _lastTickTime = now;
    // In synchronous test loops (elapsedMs < 1.5), advance 1.0 frame per tick;
    // in live browser frames (60Hz/120Hz/144Hz), scale to a 60fps (16.67ms) baseline.
    const dtScale = elapsedMs >= 1.5 ? Math.min(2.0, Math.max(0.20, elapsedMs / 16.67)) : 1.0;

    const landedParticles = [];
    const finishedSlices = [];

    for (let i = _activeSlices.length - 1; i >= 0; i--) {
        const s = _activeSlices[i];
        s.frame = (s.frame ?? 0) + dtScale;
        const timeProgress = (now - s.startTime) / s.durationMs;
        const frameProgress = s.frame / (s.maxFrames || 12);
        const progress = elapsedMs >= 1.5 ? timeProgress : Math.max(timeProgress, frameProgress);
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
        _stampDecalBatch(landedParticles, finishedSlices);
    }

    if (_activeTokenDrips.length > 0) {
        _stepTokenDrips(now, dtScale, elapsedMs);
    }

    _renderFlightLayer();

    if (!_activeParticles.length && !_activeSlices.length && !_activeTokenDrips.length) {
        if (_flightPoolLayer) _flightPoolLayer.clear();
        if (_flightLayer) _flightLayer.clear();
        _unbindTicker();
    }
}

function _stepTokenDrips(now, dtScale = 1.0, elapsedMs = 0) {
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

        d.frame = (d.frame ?? 0) + dtScale;
        const timeProgress = (now - d.startTime) / d.durationMs;
        const frameProgress = d.frame / (d.maxFrames || 45);
        const progress = elapsedMs >= 1.5 ? timeProgress : Math.max(timeProgress, frameProgress);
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
            const poolGfx = new PIXI.Graphics();
            gfx._poolGfx = poolGfx;
            for (const d of finishedList) {
                drawTokenDripGfx(gfx, d, 1.0);
            }
            _renderToTexture(renderer, gfx, entry.rt, false);
            if (entry.poolRt) {
                _renderToTexture(renderer, poolGfx, entry.poolRt, false);
            }
            poolGfx.destroy();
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
    if (_flightPoolLayer) {
        ensureGraphicsCompat(_flightPoolLayer);
        _flightPoolLayer.clear();
        _flightLayer._poolGfx = _flightPoolLayer;
    }

    // 1. Render growing floor slices, exit jets, or animated impact puddles & smears
    for (const s of _activeSlices) {
        const prog = s.currentProgress ?? 0;
        if (prog <= 0) continue;
        const clampedP = Math.min(1, prog);

        if (s.animKind === "puddle") {
            const ox = s.originX ?? s.x;
            const oy = s.originY ?? s.y;
            if (clampedP < 0.50) {
                const tf = clampedP / 0.50;
                const gx = ox + (s.x - ox) * tf;
                const gy = oy + (s.y - oy) * tf;
                const arcZ = Math.sin(tf * Math.PI) * Math.min(28, 10 + s.r * 2.1);
                const globR = Math.max(1.8, s.r * (0.42 + 0.16 * Math.sin(tf * Math.PI)));
                _flightLayer.beginFill(0x000000, 0.24);
                _flightLayer.drawCircle(gx, gy, globR * 0.72);
                _flightLayer.endFill();
                _flightLayer.beginFill(s.palette?.primary ?? 0x7A0912, 0.95);
                _flightLayer.drawCircle(gx, gy - arcZ * 0.85, globR);
                _flightLayer.endFill();
                if (s.palette?.bright) {
                    _flightLayer.beginFill(s.palette.bright, 0.82);
                    _flightLayer.drawCircle(gx, gy - arcZ * 0.85 - globR * 0.15, globR * 0.50);
                    _flightLayer.endFill();
                }
            } else {
                const ts = (clampedP - 0.50) / 0.50;
                const ease = 1 - Math.pow(1 - ts, 2.2);
                drawBluntCraterPuddleGfx(
                    _flightLayer,
                    s.x,
                    s.y,
                    s.r * (0.30 + 0.70 * ease),
                    s.angle,
                    s.palette,
                    createSeededRng(s.seed || 101)
                );
            }
            continue;
        }

        if (s.animKind === "smear") {
            const ox = s.originX ?? s.x;
            const oy = s.originY ?? s.y;
            const smearColor = s.palette?.primary ?? s.color ?? 0x7A0912;
            if (clampedP < 0.50) {
                const tf = clampedP / 0.50;
                const gx = ox + (s.x - ox) * tf;
                const gy = oy + (s.y - oy) * tf;
                const arcZ = Math.sin(tf * Math.PI) * 14;
                const dropR = Math.max(1.3, s.headR * 1.15);
                _flightLayer.beginFill(0x000000, 0.22);
                _flightLayer.drawCircle(gx, gy, dropR * 0.70);
                _flightLayer.endFill();
                _flightLayer.beginFill(smearColor, 0.95);
                _flightLayer.drawCircle(gx, gy - arcZ * 0.85, dropR);
                _flightLayer.endFill();
            } else {
                const ts = (clampedP - 0.50) / 0.50;
                const ease = 1 - Math.pow(1 - ts, 2.0);
                drawGroundSmearGfx(
                    _flightLayer,
                    s.x,
                    s.y,
                    s.headR,
                    (s.smearDist || 0) * ease,
                    s.angle,
                    smearColor,
                    1.0,
                    false
                );
            }
            continue;
        }

        drawGrowingSliceGfx(_flightLayer, s, clampedP, 0, 0);
    }

    // 2. Render airborne droplets (with vertical arc & velocity teardrop tail), ground-skid smears, or shrapnel
    for (const p of _activeParticles) {
        if (p.life < 0) continue;

        if (p.phase === "smearing") {
            const progress = Math.min(1, p.smearStep / Math.max(1, p.smearMaxSteps));
            const easeOut = 1 - Math.pow(1 - progress, 2);
            const currDist = p.fullSmear * easeOut;
            const smearColor = p.palette?.primary ?? p.color ?? p.tint;
            drawGroundSmearGfx(_flightLayer, p.touchdownX, p.touchdownY, p.size, currDist, p.moveAngle, smearColor, 1.0, false);

            const tipX = p.touchdownX + Math.cos(p.moveAngle) * currDist;
            const tipY = p.touchdownY + Math.sin(p.moveAngle) * currDist;
            const tipR = Math.max(0.45, p.size * (1.05 - progress * 0.78));
            _flightLayer.beginFill(p.palette?.bright ?? smearColor, 0.90);
            _flightLayer.drawCircle(tipX, tipY, tipR);
            _flightLayer.endFill();
            continue;
        }

        const z = typeof p.z === "number" ? Math.max(0, p.z) : 0;
        const zScale = 1 + z * 0.038;
        const r = Math.max(1.35, p.size * 1.28 * zScale);
        const airY = p.y - z * 0.85;

        if (p.isShrapnel) {
            if (z > 0.8) {
                _flightLayer.beginFill(0x000000, 0.26);
                _flightLayer.drawCircle(p.x, p.y, Math.max(0.8, p.size * 0.78));
                _flightLayer.endFill();
            }
            drawShrapnelShardGfx(_flightLayer, p.x, airY, r, p.rot || 0, p.poly, p.color ?? p.tint, p.palette, p.alpha ?? 0.96, true);
            continue;
        }

        // Ground shadow directly beneath the airborne droplet at (p.x, p.y)
        if (z > 0.8) {
            const shadowAlpha = Math.max(0.10, Math.min(0.32, 0.30 - z * 0.004));
            _flightLayer.beginFill(0x000000, shadowAlpha);
            _flightLayer.drawCircle(p.x, p.y, Math.max(0.75, p.size * 0.75));
            _flightLayer.endFill();
        }

        // Velocity-aligned airborne teardrop tail so fast flight trajectories read clearly
        const screenVx = p.vx || 0;
        const screenVy = (p.vy || 0) - (p.vz || 0) * 0.85;
        const screenSpeed = Math.hypot(screenVx, screenVy);
        const dropColor = p.color ?? p.tint;
        const dropAlpha = p.alpha ?? 0.95;

        if (screenSpeed > 0.35) {
            const ux = screenVx / screenSpeed;
            const uy = screenVy / screenSpeed;
            const nx = -uy;
            const ny = ux;
            const tailLen = Math.min(r * 4.4, Math.max(r * 1.7, screenSpeed * 2.4));
            const tailX = p.x - ux * tailLen;
            const tailY = airY - uy * tailLen;

            _flightLayer.beginFill(dropColor, dropAlpha * 0.88);
            _flightLayer.moveTo(p.x + nx * r * 0.88, airY + ny * r * 0.88);
            _flightLayer.lineTo(tailX, tailY);
            _flightLayer.lineTo(p.x - nx * r * 0.88, airY - ny * r * 0.88);
            _flightLayer.closePath();
            _flightLayer.endFill();
        }

        _flightLayer.beginFill(dropColor, dropAlpha);
        _flightLayer.drawCircle(p.x, airY, r);
        _flightLayer.endFill();

        if (p.palette?.bright) {
            _flightLayer.beginFill(p.palette.bright, 0.85);
            _flightLayer.drawCircle(p.x, airY - r * 0.15, r * 0.52);
            _flightLayer.endFill();
        }
    }
}

function _stampDecalBatch(particles, slices = []) {
    if (!_renderTexture || !canvas?.app?.renderer) return;
    if (_stampCount >= MAX_STAMPS_PER_SCENE) return;

    const renderer = canvas.app.renderer;
    const gfx = new PIXI.Graphics();
    const poolGfx = new PIXI.Graphics();
    gfx._poolGfx = poolGfx;
    let drawn = 0;

    for (const s of slices) {
        if (_stampCount >= MAX_STAMPS_PER_SCENE) break;
        if (s.animKind === "puddle") {
            drawBluntCraterPuddleGfx(
                gfx,
                s.x - _rtOrigin.x,
                s.y - _rtOrigin.y,
                s.r,
                s.angle,
                s.palette,
                createSeededRng(s.seed || 101)
            );
        } else if (s.animKind === "smear") {
            drawGroundSmearGfx(
                gfx,
                s.x - _rtOrigin.x,
                s.y - _rtOrigin.y,
                s.headR,
                s.smearDist,
                s.angle,
                s.palette?.primary ?? s.color,
                1.0,
                s.withBeads,
                null,
                createSeededRng(s.seed || 202)
            );
        } else {
            drawGrowingSliceGfx(gfx, s, 1.0, _rtOrigin.x, _rtOrigin.y);
        }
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
        if (_poolRenderTexture) {
            _renderToTexture(renderer, poolGfx, _poolRenderTexture, false);
        }
    }
    poolGfx.destroy();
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
    const poolGfx = new PIXI.Graphics();
    gfx._poolGfx = poolGfx;
    const drawn = _drawSpecsToGfx(gfx, specs, rng);
    if (drawn > 0) {
        _renderToTexture(canvas.app.renderer, gfx, _renderTexture, false);
        if (_poolRenderTexture) {
            _renderToTexture(canvas.app.renderer, poolGfx, _poolRenderTexture, false);
        }
    }
    poolGfx.destroy();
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
                sm.palette?.primary ?? sm.color,
                1.0,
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

const ALPHA_GRID_SIZE = 64;

function _summarizeAlphaGrid(grid, gridW, gridH) {
    let sumU = 0;
    let sumV = 0;
    let solidCount = 0;
    let transparentCount = 0;

    for (let y = 0; y < gridH; y++) {
        for (let x = 0; x < gridW; x++) {
            const a = grid[y * gridW + x];
            if (a < 40) {
                transparentCount++;
            } else if (a >= 110) {
                sumU += (x + 0.5) / gridW;
                sumV += (y + 0.5) / gridH;
                solidCount++;
            }
        }
    }

    if (solidCount === 0) return null;
    const total = gridW * gridH;
    const hasTransparency = (transparentCount / total) > 0.08;
    return {
        grid,
        gridW,
        gridH,
        hasTransparency,
        centroidU: sumU / solidCount,
        centroidV: sumV / solidCount
    };
}

function _extractTokenAlphaData(token) {
    if (!token) return null;
    if (token.alphaMap instanceof Uint8Array && token.alphaMapSize > 0) {
        return _summarizeAlphaGrid(token.alphaMap, token.alphaMapSize, token.alphaMapSize);
    }

    if (typeof document === "undefined") return null;

    const tex = token.mesh?.texture ?? token.texture ?? null;
    const baseTex = tex?.baseTexture ?? null;
    const resource = baseTex?.resource ?? tex?.source?.resource ?? null;
    const srcElem = resource?.source ?? tex?._image ?? null;
    if (!srcElem) return null;

    if (typeof HTMLImageElement !== "undefined" && srcElem instanceof HTMLImageElement) {
        if (!srcElem.complete || srcElem.naturalWidth <= 0) return null;
    }

    try {
        const size = ALPHA_GRID_SIZE;
        const offCanvas = document.createElement("canvas");
        offCanvas.width = size;
        offCanvas.height = size;
        const ctx = offCanvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return null;

        const frame = tex?.frame;
        if (frame && frame.width > 0 && frame.height > 0) {
            ctx.drawImage(srcElem, frame.x, frame.y, frame.width, frame.height, 0, 0, size, size);
        } else {
            ctx.drawImage(srcElem, 0, 0, size, size);
        }

        const rgba = ctx.getImageData(0, 0, size, size).data;
        const grid = new Uint8Array(size * size);
        for (let i = 0, p = 3; i < grid.length; i++, p += 4) {
            grid[i] = rgba[p];
        }
        return _summarizeAlphaGrid(grid, size, size);
    } catch {
        return null;
    }
}

function _createTokenVisibilityContext(token, entry) {
    if (!entry.alphaData) {
        entry.alphaData = _extractTokenAlphaData(token);
    }
    const alphaData = entry.alphaData;
    if (!alphaData) return null;

    const { grid, gridW, gridH, hasTransparency, centroidU, centroidV } = alphaData;
    const w = entry.w;
    const h = entry.h;
    const cx = w / 2;
    const cy = h / 2;

    const doc = token?.document ?? token;
    const scaleX = doc?.texture?.scaleX ?? 1;
    const scaleY = doc?.texture?.scaleY ?? 1;
    const meshW = Math.max(8, Math.abs(token?.mesh?.width || (w * Math.abs(scaleX))));
    const meshH = Math.max(8, Math.abs(token?.mesh?.height || (h * Math.abs(scaleY))));
    const meshRad = typeof token?.mesh?.rotation === "number"
        ? token.mesh.rotation
        : (typeof token?.mesh?.angle === "number"
            ? ((token.mesh.angle * Math.PI) / 180)
            : (((doc?.rotation ?? 0) * Math.PI) / 180));
    const cos = Math.cos(-meshRad);
    const sin = Math.sin(-meshRad);
    const signX = scaleX < 0 ? -1 : 1;
    const signY = scaleY < 0 ? -1 : 1;

    const localRx = (centroidU - 0.5) * meshW * signX;
    const localRy = (centroidV - 0.5) * meshH * signY;
    const fwdCos = Math.cos(meshRad);
    const fwdSin = Math.sin(meshRad);
    const visibleCx = cx + (localRx * fwdCos - localRy * fwdSin);
    const visibleCy = cy + (localRx * fwdSin + localRy * fwdCos);

    const sampleAlpha = (px, py) => {
        const dx = px - cx;
        const dy = py - cy;
        const rx = (dx * cos - dy * sin) * signX;
        const ry = (dx * sin + dy * cos) * signY;
        const u = 0.5 + rx / meshW;
        const v = 0.5 + ry / meshH;
        if (u < 0.01 || u > 0.99 || v < 0.01 || v > 0.99) return 0;
        const gx = Math.min(gridW - 1, Math.max(0, Math.floor(u * gridW)));
        const gy = Math.min(gridH - 1, Math.max(0, Math.floor(v * gridH)));
        return grid[gy * gridW + gx];
    };

    const isVisiblePixel = (px, py) => {
        if (sampleAlpha(px, py) < 110) return false;
        const inset = 2.2;
        let solidNeighbors = 0;
        if (sampleAlpha(px + inset, py) >= 80) solidNeighbors++;
        if (sampleAlpha(px - inset, py) >= 80) solidNeighbors++;
        if (sampleAlpha(px, py + inset) >= 80) solidNeighbors++;
        if (sampleAlpha(px, py - inset) >= 80) solidNeighbors++;
        return solidNeighbors >= 3;
    };

    return { isVisiblePixel, visibleCx, visibleCy, hasTransparency };
}

function _ensureTokenOverlay(token, explicitRingRadius = null) {
    if (!token?.id || typeof token.addChild !== "function") return null;
    const existing = _tokenOverlays.get(token.id);
    const isAttached = Boolean(
        existing
        && !existing.sprite?.destroyed
        && existing.sprite?.parent === token
        && (!Array.isArray(token.children) || token.children.includes(existing.sprite))
    );
    if (isAttached) {
        return existing;
    }
    if (existing) {
        existing.dripGfx?.destroy?.();
        existing.poolSprite?.destroy?.();
        existing.sprite?.destroy?.();
        existing.mask?.destroy?.();
        existing.poolRt?.destroy?.(true);
        existing.rt?.destroy?.(true);
        _tokenOverlays.delete(token.id);
    }

    const gridSize = canvas?.grid?.size ?? 100;
    const doc = token.document ?? token;
    const w = Math.max(32, Math.round(token.w ?? token.bounds?.width ?? ((doc?.width ?? 1) * gridSize)));
    const h = Math.max(32, Math.round(token.h ?? token.bounds?.height ?? ((doc?.height ?? 1) * gridSize)));
    const ringRadius = explicitRingRadius ?? resolveVisualTokenRadius(token, token.actor, w, h);
    const alphaData = _extractTokenAlphaData(token);
    const maskRadius = alphaData?.hasTransparency
        ? Math.max(w, h) * 0.49
        : Math.min(Math.min(w, h) * 0.46, ringRadius * 0.96);

    const rt = PIXI.RenderTexture.create({ width: w, height: h, resolution: 1 });
    const poolRt = PIXI.RenderTexture.create({ width: w, height: h, resolution: 1 });
    const sprite = new PIXI.Sprite(rt);
    sprite.name = "ionrift-bloodshed-token-marks";
    sprite.alpha = 0.90;
    sprite.eventMode = "none";

    const poolSprite = new PIXI.Sprite(poolRt);
    poolSprite.name = "ionrift-bloodshed-token-pool";
    poolSprite.eventMode = "none";
    if (typeof sprite.addChild === "function") {
        sprite.addChild(poolSprite);
    }

    const dripGfx = ensureGraphicsCompat(new PIXI.Graphics());
    dripGfx.name = "ionrift-bloodshed-token-drips";
    dripGfx.alpha = 0.90;
    dripGfx.eventMode = "none";

    const mask = ensureGraphicsCompat(new PIXI.Graphics());
    mask.beginFill(0xFFFFFF, 1.0);
    mask.drawCircle(w / 2, h / 2, maskRadius);
    mask.endFill();
    mask.zIndex = -0.5;
    sprite.zIndex = -0.5;
    dripGfx.zIndex = -0.4;
    sprite.mask = mask;
    dripGfx.mask = mask;

    const uiAnchor = token.bars ?? token.effects ?? null;
    const anchorIdx = (uiAnchor && Array.isArray(token.children))
        ? token.children.indexOf(uiAnchor)
        : -1;
    if (anchorIdx >= 0 && typeof token.addChildAt === "function") {
        token.addChildAt(mask, anchorIdx);
        token.addChildAt(sprite, anchorIdx + 1);
        token.addChildAt(dripGfx, anchorIdx + 2);
    } else {
        token.addChild(mask);
        token.addChild(sprite);
        token.addChild(dripGfx);
    }

    const entry = { rt, poolRt, sprite, poolSprite, dripGfx, mask, w, h, ringRadius, alphaData };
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

    _poolRenderTexture = PIXI.RenderTexture.create({
        width: rtW,
        height: rtH,
        resolution: 1
    });

    _decalSprite = new PIXI.Sprite(_renderTexture);
    _decalSprite.name = "ionrift-bloodshed-decals";
    _decalSprite.position.set(_rtOrigin.x, _rtOrigin.y);
    _decalSprite.alpha = 0.88;
    _decalSprite.eventMode = "none";

    _poolSprite = new PIXI.Sprite(_poolRenderTexture);
    _poolSprite.name = "ionrift-bloodshed-pool";
    _poolSprite.eventMode = "none";
    if (typeof _decalSprite.addChild === "function") {
        _decalSprite.addChild(_poolSprite);
    }

    const baseElevation = _resolveActiveLevelElevation();

    // PrimaryCanvasGroup sorts children by elevation and sortLayer (SCENE = 0, TILES = 500, TOKENS = 700).
    // Matching the active level's floor elevation and placing decals at sortLayer 350 keeps stains
    // above map background & floor tiles and beneath token meshes across all scene levels.
    _decalSprite.elevation = baseElevation;
    _decalSprite.sortLayer = 350;
    _decalSprite.sort = 999999;
    _decalSprite.zIndex = 0;

    _flightLayer = ensureGraphicsCompat(new PIXI.Graphics());
    _flightLayer.name = "ionrift-bloodshed-flight";
    _flightLayer.eventMode = "none";
    _flightLayer.elevation = baseElevation;
    _flightLayer.sortLayer = 950;
    _flightLayer.sort = 999999;
    _flightLayer.zIndex = 100;

    _flightPoolLayer = ensureGraphicsCompat(new PIXI.Graphics());
    _flightPoolLayer.name = "ionrift-bloodshed-flight-pool";
    _flightPoolLayer.eventMode = "none";
    if (typeof _flightLayer.addChild === "function") {
        _flightLayer.addChild(_flightPoolLayer);
    }
    _flightLayer._poolGfx = _flightPoolLayer;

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
