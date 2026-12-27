/**
 * SplatterLayerState: shared scene RenderTexture/layer state, queue helpers for
 * water plumes/runoffs/seepages, resolution calculation, and layer initialization.
 */

import {
    MODULE_ID,
    FLAGS,
    MAX_ACTIVE_WATER_PLUMES,
    MAX_ACTIVE_SHORE_RUNOFFS,
    MAX_ACTIVE_SHORE_SEEPAGES,
    WATER_PLUME_DURATION_MS,
    SHORE_RUNOFF_DURATION_MS,
    SHORE_SEEPAGE_DURATION_MS
} from "../../data/constants.mjs";
import {
    INTANGIBLE_TYPES,
    readTokenBloodOverride,
    resolveBiologyKey,
    resolveCreatureType
} from "../../data/SplatterProfiles.mjs";
import { ensureGraphicsCompat } from "../SplatterRenderer.mjs";
import { getDecalTexelBudget, getDecalMinResolution, getSeepageMaxDurationMs } from "../PerformanceMode.mjs";

/** Floor decal texels per scene px on small and mid scenes; stains are drawn without antialiasing, so 1x shows stair-steps when zoomed in. */
export const MAX_DECAL_RESOLUTION = 2;
/** Floor for large scenes. Below this, stains read as soft smudges at normal zoom. */
export const MIN_DECAL_RESOLUTION = 0.5;
/** Texel budget per floor decal layer (two layers, 4 bytes each), so large scenes drop below 1x instead of exhausting GPU memory. */
export const DECAL_TEXEL_BUDGET = 12_000_000;
/** Token overlays are token-sized, so they always get the higher resolution. */
export const TOKEN_OVERLAY_RESOLUTION = 2;

export const splatterState = {
    /** @type {PIXI.RenderTexture|null} Accumulated scene floor decal base silhouette surface */
    renderTexture: null,
    /** @type {PIXI.RenderTexture|null} Accumulated scene floor interior pooling surface */
    poolRenderTexture: null,
    /** @type {PIXI.Sprite|null} Displays the scene RenderTexture on canvas */
    decalSprite: null,
    /** @type {PIXI.Sprite|null} Child sprite displaying interior blood pooling over the base silhouette */
    poolSprite: null,
    /** @type {PIXI.Graphics|null} Redrawn each frame while water blood plumes or shoreline runoffs are active */
    waterLayer: null,
    /** @type {PIXI.Graphics|null} Redrawn each frame only while particles/slices are active */
    flightLayer: null,
    /** @type {PIXI.Graphics|null} Child graphics layer for in-flight interior pooling */
    flightPoolLayer: null,
    /** @type {{x: number, y: number}} RenderTexture origin offset (scene top-left) */
    rtOrigin: { x: 0, y: 0 },
    /** @type {number} Running count of baked stamps in the current scene */
    stampCount: 0,
    /** @type {number} Alternating slash swing parity (+1 / -1) */
    lastSwingParity: 1,
    /** @type {boolean} Whether ticker is bound */
    tickerBound: false,
    /** @type {number} Last tick timestamp */
    lastTickTime: 0,
    /** @type {Function|null} Callback to bind the ticker */
    bindTickerFn: null
};

/** @type {Array<Object>} Active in-flight or ground-smearing particles */
export const _activeParticles = [];

/** @type {Array<Object>} Active 0.10s growing floor slices / exit jets / trail smears */
export const _activeSlices = [];

/** @type {Array<Object>} Active motion-driven movement & body-drag trails stamped as the token slides */
export const _activeMotionTrails = [];

/** @type {Array<Object>} Active settling & creeping portrait blood drips */
export const _activeTokenDrips = [];

/** @type {Array<Object>} Active drifting & diluting in-water blood plumes */
export const _activeWaterPlumes = [];

/** @type {Array<Object>} Active shoreline bank runoff rivulets & wave-lap swash erosion stains */
export const _activeShoreRunoffs = [];

/** @type {Array<Object>} Persistent shoreline blood seepage connections dispersing into water */
export const _activeShoreSeepages = [];

/** @type {Map<string, Object>} tokenId -> active in-water soak state for shedding dried battle stains */
export const _activeWaterWashoffs = new Map();

/** @type {Map<string, Object>} tokenId -> token overlay */
export const _tokenOverlays = new Map();

export function _now() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function _ensureTickerBound() {
    if (!splatterState.tickerBound && typeof splatterState.bindTickerFn === "function") {
        splatterState.bindTickerFn();
    }
}

/**
 * Floor decal RenderTexture resolution for a scene: up to `MAX_DECAL_RESOLUTION`, reduced to fit
 * the texel budget down to `MIN_DECAL_RESOLUTION`. The GPU's max texture size is a hard cap.
 * @param {number} width   Scene width in px
 * @param {number} height  Scene height in px
 * @param {number} [maxTextureSize=8192]
 * @param {number} [texelBudget=DECAL_TEXEL_BUDGET]
 * @param {number} [minResolution=MIN_DECAL_RESOLUTION]
 * @returns {number}
 */
export function resolveDecalResolution(
    width,
    height,
    maxTextureSize = 8192,
    texelBudget = DECAL_TEXEL_BUDGET,
    minResolution = MIN_DECAL_RESOLUTION
) {
    const area = Math.max(1, width * height);
    const byBudget = Math.sqrt(Math.max(1, texelBudget) / area);
    const maxPhysicalAxis = Math.min(4096, maxTextureSize || 4096);
    const bySize = maxPhysicalAxis / Math.max(1, width, height);
    return Math.min(bySize, Math.max(minResolution, Math.min(MAX_DECAL_RESOLUTION, byBudget)));
}

export function _maxTextureSize(renderer) {
    const gl = renderer?.gl;
    const size = gl?.getParameter?.(gl.MAX_TEXTURE_SIZE);
    return Number.isFinite(size) && size > 0 ? size : 8192;
}

export function _renderToTexture(renderer, displayObject, renderTexture, clear = false) {
    if (!renderer || !displayObject || !renderTexture) return;
    const pixiMajor = Number.parseInt(String(globalThis.PIXI?.VERSION ?? "7").split(".")[0], 10);
    if (pixiMajor >= 8) {
        renderer.render({ container: displayObject, target: renderTexture, clear });
    } else {
        renderer.render(displayObject, { renderTexture, clear });
    }
}

export function _enqueueWaterPlume(plume, now = _now()) {
    if (!plume) return;
    if (_activeWaterPlumes.length >= MAX_ACTIVE_WATER_PLUMES) {
        _activeWaterPlumes.shift();
    }
    const delayMs = Math.max(0, plume.delayMs || 0);
    const durationMs = Math.max(1000, plume.durationMs || WATER_PLUME_DURATION_MS);
    _activeWaterPlumes.push({
        ...plume,
        startTime: now + delayMs,
        durationMs,
        frame: -Math.round(delayMs / 16.67),
        maxFrames: Math.max(24, Math.round(durationMs / 16.67)),
        currentProgress: delayMs > 0 ? -(delayMs / durationMs) : 0
    });
}

export function _enqueueShoreSeepage(seepage, now = _now()) {
    if (!seepage || seepage._enqueued || typeof seepage.shoreX !== "number" || typeof seepage.shoreY !== "number") return;
    seepage._enqueued = true;

    if (seepage.isTokenLeak && seepage.tokenId) {
        const newX = seepage.x ?? seepage.shoreX;
        const newY = seepage.y ?? seepage.shoreY;
        for (let i = _activeShoreSeepages.length - 1; i >= 0; i--) {
            const ex = _activeShoreSeepages[i];
            if (ex.isTokenLeak && ex.tokenId === seepage.tokenId && !ex.detached) {
                const moveDist = Math.hypot(newX - (ex.x ?? ex.shoreX), newY - (ex.y ?? ex.shoreY));
                if (moveDist <= 8) {
                    ex.damageSeverity = seepage.damageSeverity ?? ex.damageSeverity ?? 0.45;
                    ex.targetRadius = seepage.radius ?? ex.radius;
                    ex.targetReachPx = seepage.reachPx ?? ex.reachPx;
                    ex.driftX = seepage.driftX ?? ex.driftX;
                    ex.driftY = seepage.driftY ?? ex.driftY;
                    ex.fadingOut = false;
                    ex.fadeMultiplier = 1.0;
                    return;
                }
                // If the token walked through the square before the stationary leak even finished its delay/initial ramp,
                // cancel it outright so a pool never pops into existence in a square the player already left
                if ((ex.frame ?? 0) < 0 || (typeof ex.elapsedMs === "number" && ex.elapsedMs < 550)) {
                    _activeShoreSeepages.splice(i, 1);
                    continue;
                }
                // Token moved to a new water position after standing long enough to form a pool: detach the old pool
                // so it stays behind at its original water coordinates and washes away with the current
                ex.detached = true;
                ex.fadingOut = true;
            }
        }
    } else {
        // Merge with any existing shoreline seepage connection within 36px without shifting its
        // primary anchor coordinates or resetting startTime/elapsedMs, while grafting the incoming
        // trickle's shoreline lobe and tendrils so nearby hits link into a wider multi-rooted wash
        const delayMs = Math.max(0, seepage.delayMs || 0);
        const incomingStart = now + delayMs;
        for (let i = 0; i < _activeShoreSeepages.length; i++) {
            const ex = _activeShoreSeepages[i];
            if (ex.isTokenLeak) continue;
            const sepDist = Math.hypot(ex.shoreX - seepage.shoreX, ex.shoreY - seepage.shoreY);
            if (sepDist <= 36) {
                const baseR = ex.targetRadius ?? ex.radius ?? 3.5;
                ex.targetRadius = Math.min(10.5, Math.max(baseR, (seepage.radius || 3.2) + 0.45));
                ex.targetReachPx = Math.min(95, Math.max(ex.targetReachPx ?? ex.reachPx ?? 32, (seepage.reachPx || 32) * 1.06));
                if (incomingStart < ex.startTime && (ex.currentProgress ?? 0) <= 0) {
                    ex.startTime = incomingStart;
                    ex.frame = Math.max(ex.frame ?? 0, -Math.round(delayMs / 16.67));
                }
                const birthOffsetMs = Math.max(0, incomingStart - ex.startTime);
                if (sepDist >= 3.0 && Array.isArray(ex.meniscusLobes) && ex.meniscusLobes.length < 9 && Array.isArray(seepage.meniscusLobes) && seepage.meniscusLobes.length > 0) {
                    const srcLobe = seepage.meniscusLobes[0];
                    ex.meniscusLobes.push({
                        ...srcLobe,
                        originX: seepage.shoreX,
                        originY: seepage.shoreY,
                        birthOffsetMs
                    });
                }
                if (sepDist >= 3.0 && Array.isArray(ex.wisps) && ex.wisps.length < 8 && Array.isArray(seepage.wisps) && seepage.wisps.length > 0) {
                    const srcWisp = seepage.wisps[0];
                    ex.wisps.push({
                        ...srcWisp,
                        originBankX: seepage.bankX ?? seepage.shoreX,
                        originBankY: seepage.bankY ?? seepage.shoreY,
                        birthOffsetMs
                    });
                }
                return;
            }
        }
    }

    if (_activeShoreSeepages.length >= MAX_ACTIVE_SHORE_SEEPAGES) {
        _activeShoreSeepages.shift();
    }
    const delayMs = Math.max(0, seepage.delayMs || 0);
    const durationMs = Math.max(5000, Math.min(getSeepageMaxDurationMs(), seepage.durationMs || SHORE_SEEPAGE_DURATION_MS));
    _activeShoreSeepages.push({
        ...seepage,
        targetRadius: seepage.radius,
        targetReachPx: seepage.reachPx,
        startTime: now + delayMs,
        durationMs,
        frame: -Math.round(delayMs / 16.67),
        maxFrames: Math.max(120, Math.round(durationMs / 16.67)),
        currentProgress: 0,
        elapsedMs: 0
    });
}

export function _enqueueShoreRunoff(runoff, now = _now()) {
    if (!runoff) return;
    if (_activeShoreRunoffs.length >= MAX_ACTIVE_SHORE_RUNOFFS) {
        _activeShoreRunoffs.shift();
    }
    const delayMs = Math.max(0, runoff.delayMs || 0);
    const durationMs = Math.max(1000, runoff.durationMs || SHORE_RUNOFF_DURATION_MS);
    _activeShoreRunoffs.push({
        ...runoff,
        dryBankBaked: false,
        startTime: now + delayMs,
        durationMs,
        frame: -Math.round(delayMs / 16.67),
        maxFrames: Math.max(24, Math.round(durationMs / 16.67)),
        currentProgress: 0
    });
    if (runoff.seepageSpec) {
        _enqueueShoreSeepage(runoff.seepageSpec, now);
    }
}

/**
 * Resolve the floor elevation of the currently viewed scene level.
 * Supports Foundry v14 multi-level scenes (`canvas.level`, `canvas.primary.background.elevation`)
 * as well as v13 single-level scenes.
 * @param {number|null} [explicitElevation=null]
 * @returns {number}
 */
export function _resolveActiveLevelElevation(explicitElevation = null) {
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
    if (splatterState.renderTexture && !splatterState.renderTexture.destroyed) {
        _attachLayersToCanvas();
    }
    const floorElev = _resolveActiveLevelElevation(explicitElevation);
    const flightElev = (typeof tokenElevation === "number" && Number.isFinite(tokenElevation))
        ? Math.max(floorElev, tokenElevation)
        : floorElev;

    let changed = false;
    if (splatterState.decalSprite && splatterState.decalSprite.elevation !== floorElev) {
        splatterState.decalSprite.elevation = floorElev;
        changed = true;
    }
    if (splatterState.waterLayer && splatterState.waterLayer.elevation !== floorElev) {
        splatterState.waterLayer.elevation = floorElev;
        changed = true;
    }
    if (splatterState.flightLayer && splatterState.flightLayer.elevation !== flightElev) {
        splatterState.flightLayer.elevation = flightElev;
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
    const ovr = readTokenBloodOverride(doc, actor);
    if (ovr.explicit) {
        return ovr.mode !== "none";
    }

    const bioKey = resolveBiologyKey(actor, tokenOrDoc);
    if (bioKey === "incorporeal") return false;

    const creatureType = resolveCreatureType(actor);
    if (creatureType && INTANGIBLE_TYPES.has(creatureType) && bioKey !== "construct") return false;

    return true;
}

function _ensureTransientDisplayObjects() {
    const baseElevation = _resolveActiveLevelElevation();

    if (!splatterState.waterLayer || splatterState.waterLayer.destroyed || ("transform" in splatterState.waterLayer && !splatterState.waterLayer.transform)) {
        splatterState.waterLayer = ensureGraphicsCompat(new PIXI.Graphics());
        splatterState.waterLayer.name = `${MODULE_ID}-water`;
        splatterState.waterLayer.eventMode = "none";
        splatterState.waterLayer.elevation = baseElevation;
        splatterState.waterLayer.sortLayer = 345;
        splatterState.waterLayer.sort = 999998;
        splatterState.waterLayer.zIndex = -1;
    }

    if (!splatterState.flightLayer || splatterState.flightLayer.destroyed || ("transform" in splatterState.flightLayer && !splatterState.flightLayer.transform)) {
        splatterState.flightLayer = ensureGraphicsCompat(new PIXI.Graphics());
        splatterState.flightLayer.name = `${MODULE_ID}-flight`;
        splatterState.flightLayer.eventMode = "none";
        splatterState.flightLayer.elevation = baseElevation;
        splatterState.flightLayer.sortLayer = 950;
        splatterState.flightLayer.sort = 999999;
        splatterState.flightLayer.zIndex = 100;

        splatterState.flightPoolLayer = ensureGraphicsCompat(new PIXI.Graphics());
        splatterState.flightPoolLayer.name = `${MODULE_ID}-flight-pool`;
        splatterState.flightPoolLayer.eventMode = "none";
        if (typeof splatterState.flightLayer.addChild === "function") {
            splatterState.flightLayer.addChild(splatterState.flightPoolLayer);
        }
        splatterState.flightLayer._poolGfx = splatterState.flightPoolLayer;
    }
}

function _ensureLayerDisplayObjects() {
    const baseElevation = _resolveActiveLevelElevation();

    if (!splatterState.decalSprite || splatterState.decalSprite.destroyed || ("transform" in splatterState.decalSprite && !splatterState.decalSprite.transform)) {
        splatterState.decalSprite = new PIXI.Sprite(splatterState.renderTexture);
        splatterState.decalSprite.name = `${MODULE_ID}-decals`;
        splatterState.decalSprite.position.set(splatterState.rtOrigin.x, splatterState.rtOrigin.y);
        splatterState.decalSprite.alpha = 0.88;
        splatterState.decalSprite.eventMode = "none";
        splatterState.decalSprite.elevation = baseElevation;
        splatterState.decalSprite.sortLayer = 350;
        splatterState.decalSprite.sort = 999999;
        splatterState.decalSprite.zIndex = 0;

        splatterState.poolSprite = new PIXI.Sprite(splatterState.poolRenderTexture);
        splatterState.poolSprite.name = `${MODULE_ID}-pool`;
        splatterState.poolSprite.eventMode = "none";
        if (typeof splatterState.decalSprite.addChild === "function") {
            splatterState.decalSprite.addChild(splatterState.poolSprite);
        }
    }

    _ensureTransientDisplayObjects();
}

/**
 * Ensure transient PIXI.Graphics layers (`waterLayer`, `flightLayer`) exist and are
 * attached to the canvas WITHOUT allocating any scene-sized RenderTexture.
 */
export function _ensureTransientLayers() {
    if (typeof PIXI === "undefined") return;
    _ensureTransientDisplayObjects();

    const parent = canvas?.primary ?? canvas?.stage;
    if (!parent || !splatterState.waterLayer || !splatterState.flightLayer) return;

    const waterAttached = splatterState.waterLayer.parent === parent
        && (!Array.isArray(parent.children) || parent.children.includes(splatterState.waterLayer));
    const flightAttached = splatterState.flightLayer.parent === parent
        && (!Array.isArray(parent.children) || parent.children.includes(splatterState.flightLayer));
    if (waterAttached && flightAttached) return;

    const baseElevation = _resolveActiveLevelElevation();
    splatterState.waterLayer.elevation = baseElevation;
    splatterState.flightLayer.elevation = baseElevation;

    const tokenLayer = canvas.tokens;
    if (tokenLayer && parent === canvas.stage && typeof parent.getChildIndex === "function") {
        const idx = parent.getChildIndex(tokenLayer);
        if (!waterAttached) parent.addChildAt(splatterState.waterLayer, Math.max(0, idx));
        if (!flightAttached) parent.addChild(splatterState.flightLayer);
    } else {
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
            if (!waterAttached) parent.addChildAt(splatterState.waterLayer, Math.min(insertIdx, parent.children.length));
        } else {
            if (!waterAttached) parent.addChild(splatterState.waterLayer);
        }
        if (!flightAttached) parent.addChild(splatterState.flightLayer);
        parent.sortDirty = true;
        if (typeof parent.sortChildren === "function") parent.sortChildren();
    }
}

function _attachLayersToCanvas() {
    if (!splatterState.renderTexture || splatterState.renderTexture.destroyed) return;
    _ensureLayerDisplayObjects();

    const parent = canvas?.primary ?? canvas?.stage;
    if (!parent || !splatterState.decalSprite || !splatterState.waterLayer || !splatterState.flightLayer) return;

    const decalAttached = splatterState.decalSprite.parent === parent
        && (!Array.isArray(parent.children) || parent.children.includes(splatterState.decalSprite));
    const waterAttached = splatterState.waterLayer.parent === parent
        && (!Array.isArray(parent.children) || parent.children.includes(splatterState.waterLayer));
    const flightAttached = splatterState.flightLayer.parent === parent
        && (!Array.isArray(parent.children) || parent.children.includes(splatterState.flightLayer));

    if (decalAttached && waterAttached && flightAttached) return;

    const baseElevation = _resolveActiveLevelElevation();
    splatterState.decalSprite.elevation = baseElevation;
    splatterState.waterLayer.elevation = baseElevation;
    splatterState.flightLayer.elevation = baseElevation;

    const tokenLayer = canvas.tokens;
    if (tokenLayer && parent === canvas.stage && typeof parent.getChildIndex === "function") {
        const idx = parent.getChildIndex(tokenLayer);
        if (!waterAttached) parent.addChildAt(splatterState.waterLayer, Math.max(0, idx));
        if (!decalAttached) parent.addChildAt(splatterState.decalSprite, Math.max(0, idx + 1));
        if (!flightAttached) parent.addChild(splatterState.flightLayer);
    } else {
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
            if (!waterAttached) parent.addChildAt(splatterState.waterLayer, Math.min(insertIdx, parent.children.length));
            if (!decalAttached) parent.addChildAt(splatterState.decalSprite, Math.min(insertIdx + 1, parent.children.length));
        } else {
            if (!waterAttached) parent.addChild(splatterState.waterLayer);
            if (!decalAttached) parent.addChild(splatterState.decalSprite);
        }
        if (!flightAttached) parent.addChild(splatterState.flightLayer);
        parent.sortDirty = true;
        if (typeof parent.sortChildren === "function") parent.sortChildren();
    }
}

export function _initLayers() {
    if (splatterState.renderTexture && !splatterState.renderTexture.destroyed) {
        _attachLayersToCanvas();
        return;
    }

    const dims = canvas?.dimensions;
    if (!dims) return;

    splatterState.rtOrigin = { x: dims.sceneX ?? 0, y: dims.sceneY ?? 0 };
    const rtW = dims.sceneWidth ?? dims.width ?? 4000;
    const rtH = dims.sceneHeight ?? dims.height ?? 3000;

    const resolution = resolveDecalResolution(
        rtW,
        rtH,
        _maxTextureSize(canvas.app?.renderer),
        getDecalTexelBudget(),
        getDecalMinResolution()
    );
    splatterState.renderTexture = PIXI.RenderTexture.create({ width: rtW, height: rtH, resolution });
    splatterState.poolRenderTexture = PIXI.RenderTexture.create({ width: rtW, height: rtH, resolution });
    splatterState.decalSprite = null;
    splatterState.poolSprite = null;
    _ensureTransientLayers();
    _attachLayersToCanvas();
}

/**
 * @returns {number} Current scene decal stamp count
 */
export function getStampCount() {
    return splatterState.stampCount;
}

/**
 * @returns {number} Active in-flight particle count
 */
export function getActiveParticleCount() {
    return _activeParticles.length;
}

/**
 * @returns {number} Active drifting in-water blood plume count
 */
export function getActiveWaterPlumeCount() {
    return _activeWaterPlumes.length;
}

/**
 * @returns {number} Active shoreline bank runoff & swash erosion count
 */
export function getActiveShoreRunoffCount() {
    return _activeShoreRunoffs.length;
}

/**
 * @returns {number} Active persistent shoreline blood seepage connection count
 */
export function getActiveShoreSeepageCount() {
    return _activeShoreSeepages.length;
}

/**
 * @returns {number} Active damaged-token in-water blood leak count
 */
export function getActiveTokenWaterLeakCount() {
    let count = 0;
    for (const sp of _activeShoreSeepages) {
        if (sp?.isTokenLeak && !sp.detached) count++;
    }
    return count;
}
