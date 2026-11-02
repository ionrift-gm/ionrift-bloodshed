/**
 * SplatterService: manages single-draw-call scene RenderTexture decal baking,
 * transient in-flight particle/slice rendering, per-token wound/scar overlays,
 * wounded movement trails, and instant closed-form restoration on client refresh.
 */

import {
    MODULE_ID,
    FLAGS,
    MAX_ACTOR_WOUNDS,
    MAX_STAMPS_PER_SCENE,
    MAX_ACTIVE_PARTICLES,
    MAX_ACTIVE_WATER_PLUMES,
    MAX_ACTIVE_SHORE_RUNOFFS,
    MAX_ACTIVE_SHORE_SEEPAGES,
    WATER_PLUME_DURATION_MS,
    SHORE_RUNOFF_DURATION_MS,
    SHORE_SEEPAGE_DURATION_MS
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
    generateTrailSegmentSpecs,
    collectSceneWaterZones,
    queryWaterAt,
    syncWaterEffectFlow,
    createWaterPlumeSpec,
    createShoreRunoffSpec,
    createShoreSeepageSpec,
    createTokenWaterLeakSpec
} from "../models/SplatterParticle.mjs";
import {
    ensureGraphicsCompat,
    resolveDriedBloodTones,
    drawGroundSmearGfx,
    drawBluntCraterPuddleGfx,
    drawShrapnelShardGfx,
    drawGrowingSliceGfx,
    drawTokenOverlayMarksGfx,
    drawTokenDripGfx,
    drawWaterPlumeGfx,
    drawShoreRunoffGfx,
    drawUpperBankDryRunoffGfx,
    drawShoreSeepageGfx,
    drawShoreSeepageLinksGfx,
    evaluateShoreSeepageLinks
} from "./SplatterRenderer.mjs";
import { createSeededRng } from "../utils/prng.mjs";

/** Floor decal texels per scene px on small and mid scenes; stains are drawn without antialiasing, so 1x shows stair-steps when zoomed in. */
const MAX_DECAL_RESOLUTION = 2;
/** Texel budget per floor decal layer (two layers, 4 bytes each), so large scenes ease back toward 1x instead of exhausting GPU memory. */
const DECAL_TEXEL_BUDGET = 12_000_000;
/** Token overlays are token-sized, so they always get the higher resolution. */
const TOKEN_OVERLAY_RESOLUTION = 2;

/**
 * Floor decal RenderTexture resolution for a scene: up to `MAX_DECAL_RESOLUTION`, reduced to fit
 * the texel budget and the GPU's max texture size, never below 1.
 * @param {number} width   Scene width in px
 * @param {number} height  Scene height in px
 * @param {number} [maxTextureSize=8192]
 * @returns {number}
 */
export function resolveDecalResolution(width, height, maxTextureSize = 8192) {
    const area = Math.max(1, width * height);
    const byBudget = Math.sqrt(DECAL_TEXEL_BUDGET / area);
    const bySize = maxTextureSize / Math.max(1, width, height);
    return Math.max(1, Math.min(MAX_DECAL_RESOLUTION, byBudget, bySize));
}

function _maxTextureSize(renderer) {
    const gl = renderer?.gl;
    const size = gl?.getParameter?.(gl.MAX_TEXTURE_SIZE);
    return Number.isFinite(size) && size > 0 ? size : 8192;
}

/** @type {PIXI.RenderTexture|null} Accumulated scene floor decal base silhouette surface */
let _renderTexture = null;

/** @type {PIXI.RenderTexture|null} Accumulated scene floor interior pooling surface */
let _poolRenderTexture = null;

/** @type {PIXI.Sprite|null} Displays the scene RenderTexture on canvas */
let _decalSprite = null;

/** @type {PIXI.Sprite|null} Child sprite displaying interior blood pooling over the base silhouette */
let _poolSprite = null;

/** @type {PIXI.Graphics|null} Redrawn each frame while water blood plumes or shoreline runoffs are active */
let _waterLayer = null;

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

/** @type {Array<Object>} Active drifting & diluting in-water blood plumes */
const _activeWaterPlumes = [];

/** @type {Array<Object>} Active shoreline bank runoff rivulets & wave-lap swash erosion stains */
const _activeShoreRunoffs = [];

/** @type {Array<Object>} Persistent shoreline blood seepage connections dispersing into water */
const _activeShoreSeepages = [];

/** @type {Map<string, Object>} tokenId -> active in-water soak state for shedding dried battle stains */
const _activeWaterWashoffs = new Map();

/** Real-world soak time (ms) a token must spend in water before dried battle stains fully shed */
export const WATER_WASH_SOAK_MS = 4500;

/** @type {Map<string, {rt: PIXI.RenderTexture, poolRt: PIXI.RenderTexture, sprite: PIXI.Sprite, poolSprite: PIXI.Sprite, dripGfx: PIXI.Graphics, mask: PIXI.Graphics, w: number, h: number}>} tokenId -> token overlay */
const _tokenOverlays = new Map();

/** @type {number} Running count of baked stamps in the current scene */
let _stampCount = 0;

/** @type {number} Alternating slash swing parity (+1 / -1) */
let _lastSwingParity = 1;

let _tickerBound = false;
let _refreshTokenBound = false;

function _ensureRefreshTokenObserver() {
    if (_refreshTokenBound || typeof Hooks?.on !== "function") return;
    _refreshTokenBound = true;
    Hooks.on("refreshToken", (token) => {
        if (!token?.id || !_tokenOverlays.has(token.id)) return;
        const liveMeshAngle = typeof token.mesh?.angle === "number" && Number.isFinite(token.mesh.angle)
            ? token.mesh.angle
            : null;
        syncTokenOverlayRotation(token, liveMeshAngle);
    });
}

/**
 * Resolve the visual rotation angle (in degrees) of a Token placeable or TokenDocument.
 * Respects `lockRotation` (`0°`) and live `token.mesh.angle` during animations.
 * @param {Token|TokenDocument|null} token
 * @param {number|null} [explicitAngleDeg=null]
 * @returns {number}
 */
export function resolveTokenRotationDeg(token, explicitAngleDeg = null) {
    if (!token) return typeof explicitAngleDeg === "number" && Number.isFinite(explicitAngleDeg) ? explicitAngleDeg : 0;
    const doc = token.document ?? token;
    if (doc?.lockRotation) return 0;
    if (typeof explicitAngleDeg === "number" && Number.isFinite(explicitAngleDeg)) {
        return explicitAngleDeg;
    }
    if (typeof doc?.rotation === "number" && Number.isFinite(doc.rotation) && doc.rotation !== 0) {
        return doc.rotation;
    }
    if (typeof token.mesh?.angle === "number" && Number.isFinite(token.mesh.angle) && token.mesh.angle !== 0) {
        return token.mesh.angle;
    }
    if (typeof token.mesh?.rotation === "number" && Number.isFinite(token.mesh.rotation) && token.mesh.rotation !== 0) {
        return (token.mesh.rotation * 180) / Math.PI;
    }
    return Number(doc?.rotation) || 0;
}

/**
 * Synchronize a token's attached blood/wound overlay (`sprite`, `dripGfx`, and `mask`)
 * with the token's visual rotation around its center `(w / 2, h / 2)`.
 * @param {Token|TokenDocument|string} tokenOrId
 * @param {number|null} [explicitAngleDeg=null]
 */
export function syncTokenOverlayRotation(tokenOrId, explicitAngleDeg = null) {
    const token = typeof tokenOrId === "string"
        ? (canvas?.tokens?.get?.(tokenOrId) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenOrId) ?? null)
        : (tokenOrId?.object ?? tokenOrId);
    const tokenId = token?.id ?? token?.document?.id ?? (typeof tokenOrId === "string" ? tokenOrId : null);
    if (!tokenId) return;
    const entry = _tokenOverlays.get(tokenId);
    if (!entry || entry.sprite?.destroyed) return;

    const cx = entry.w / 2;
    const cy = entry.h / 2;
    const angleDeg = resolveTokenRotationDeg(token, explicitAngleDeg);
    const angleRad = (angleDeg * Math.PI) / 180;

    for (const obj of [entry.mask, entry.sprite, entry.dripGfx]) {
        if (!obj || obj.destroyed) continue;
        if (typeof obj.pivot?.set === "function") {
            obj.pivot.set(cx, cy);
        } else if (obj.pivot) {
            obj.pivot.x = cx;
            obj.pivot.y = cy;
        } else {
            obj.pivot = { x: cx, y: cy, set(x, y) { this.x = x; this.y = y; } };
        }
        if (typeof obj.position?.set === "function") {
            obj.position.set(cx, cy);
        } else if (obj.position) {
            obj.position.x = cx;
            obj.position.y = cy;
        } else {
            obj.position = { x: cx, y: cy, set(x, y) { this.x = x; this.y = y; } };
        }
        obj.angle = angleDeg;
        obj.rotation = angleRad;
    }
}

function _enqueueWaterPlume(plume, now = _now()) {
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

function _enqueueShoreSeepage(seepage, now = _now()) {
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
    const durationMs = Math.max(5000, seepage.durationMs || SHORE_SEEPAGE_DURATION_MS);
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

function _enqueueShoreRunoff(runoff, now = _now()) {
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
    if (_waterLayer && _waterLayer.elevation !== floorElev) {
        _waterLayer.elevation = floorElev;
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
    if (isAttached) {
        syncTokenOverlayRotation(token);
        return;
    }

    const savedSpecs = Array.isArray(existing.stampedSpecs) ? existing.stampedSpecs.slice() : [];
    clearTokenOverlay(token.id);
    for (const s of savedSpecs) {
        stampTokenOverlay({
            ...s,
            token,
            tokenId: token.id,
            animateDrips: false,
            _isRestamp: true,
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
    const remainingStampBudget = Math.max(0, MAX_STAMPS_PER_SCENE - _stampCount);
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
        && !_tickerBound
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
        includeRestPool: Boolean(opts.includeRestPool),
        elevation: tokElev,
        walls: opts.walls,
        waterZones: opts.waterZones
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

    if (Array.isArray(trailSpecs.waterPlumes)) {
        for (const pl of trailSpecs.waterPlumes) {
            _enqueueWaterPlume(pl, now);
        }
    }

    if (Array.isArray(trailSpecs.shoreRunoffs)) {
        for (const ro of trailSpecs.shoreRunoffs) {
            _enqueueShoreRunoff(ro, now);
        }
    }

    if (Array.isArray(trailSpecs.shoreSeepages)) {
        for (const sp of trailSpecs.shoreSeepages) {
            _enqueueShoreSeepage(sp, now);
        }
    }

    if (opts.token || opts.tokenId) {
        syncTokenWaterLeak(opts.token ?? opts.tokenId, opts.waterZones);
    }

    if (
        (_activeSlices.length > 0
            || _activeWaterPlumes.length > 0
            || _activeShoreRunoffs.length > 0
            || _activeShoreSeepages.length > 0)
        && !_tickerBound
    ) {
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
                    drawGrowingSliceGfx(batchGfx, slice, 1.0, _rtOrigin.x, _rtOrigin.y);
                    _stampCount++;
                    drawn++;
                }
                if (Array.isArray(floorSpecs.shoreRunoffs)) {
                    for (const ro of floorSpecs.shoreRunoffs) {
                        const dryStrokes = drawUpperBankDryRunoffGfx(batchGfx, ro, _rtOrigin.x, _rtOrigin.y);
                        if (dryStrokes > 0) {
                            _stampCount += dryStrokes;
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
                if (!p.isShrapnel && (p.landedInWater || (p.landedInSwash && (p.waterQuery?.signedDist ?? 0) >= -6.5))) continue;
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
            if (Array.isArray(trailSpecs.shoreRunoffs)) {
                for (const ro of trailSpecs.shoreRunoffs) {
                    const dryStrokes = drawUpperBankDryRunoffGfx(batchGfx, ro, _rtOrigin.x, _rtOrigin.y);
                    if (dryStrokes > 0) {
                        _stampCount += dryStrokes;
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
        _renderToTexture(canvas.app.renderer, batchGfx, _renderTexture, false);
        if (_poolRenderTexture) {
            _renderToTexture(canvas.app.renderer, batchPoolGfx, _poolRenderTexture, false);
        }
    }
    batchPoolGfx.destroy();
    batchGfx.destroy();

    if (_activeShoreSeepages.length > 0 && !_tickerBound) {
        _bindTicker();
    }
}

function _consumeTokenOverlayRng(token, opts) {
    if (!opts?.rng) return;
    const existing = token?.id ? _tokenOverlays.get(token.id) : null;
    const w = existing?.w ?? token?.w ?? token?.bounds?.width ?? 100;
    const h = existing?.h ?? token?.h ?? token?.bounds?.height ?? 100;
    const ringRadius = existing?.ringRadius ?? opts.tokenRadius ?? (Math.min(w, h) * 0.44);
    const visCtx = token ? _createTokenVisibilityContext(token, existing ?? { w, h }) : null;
    const tokenRotRad = (resolveTokenRotationDeg(token) * Math.PI) / 180;
    const localAngle = (opts._isRestamp || opts._isHealMopUp)
        ? (opts.angle ?? 0)
        : ((opts.angle ?? 0) - tokenRotRad);
    const scratchGfx = new PIXI.Graphics();
    const scratchPoolGfx = new PIXI.Graphics();
    scratchGfx._poolGfx = scratchPoolGfx;
    drawTokenOverlayMarksGfx(scratchGfx, {
        cx: w / 2,
        cy: h / 2,
        tokenRadius: opts.tokenRadius ?? ringRadius,
        angle: localAngle,
        weapon: opts.weapon ?? "slashing",
        weightCfg: opts.weightCfg,
        palette: opts.palette,
        swingParity: opts.swingParity ?? 1,
        swingTheta: opts.swingTheta ?? 0.75,
        moreBlood: Boolean(opts.moreBlood),
        dried: Boolean(opts.dried),
        isVisiblePixel: visCtx?.isVisiblePixel ?? null,
        visibleCx: visCtx?.visibleCx ?? (w / 2),
        visibleCy: visCtx?.visibleCy ?? (h / 2),
        hasTransparency: Boolean(visCtx?.hasTransparency),
        priorWounds: existing?.woundCenters ? existing.woundCenters.slice() : [],
        animateDrips: false
    }, opts.rng);
    scratchPoolGfx.destroy();
    scratchGfx.destroy();
}

/**
 * Stamp wound/fleck or battle-scar marks onto a token's local overlay RenderTexture.
 * @param {Object} opts
 */
export function stampTokenOverlay(opts) {
    if (!canvas?.app?.renderer) return;
    const token = opts.token ?? (opts.tokenId ? canvas.tokens?.placeables?.find?.(t => t.id === opts.tokenId) : null);
    if (opts.dryRun || !token || token.destroyed) {
        _consumeTokenOverlayRng(token, opts);
        return;
    }

    const entry = _ensureTokenOverlay(token, opts.tokenRadius);
    if (!entry) {
        _consumeTokenOverlayRng(token, opts);
        return;
    }

    if (! (entry.stampedSeeds instanceof Set)) entry.stampedSeeds = new Set();
    if (! (entry.stampedKeys instanceof Set)) entry.stampedKeys = new Set();
    if (!Array.isArray(entry.stampedSpecs)) entry.stampedSpecs = [];

    const seed = opts.seed;
    const wtKey = opts.weightCfg?.key ?? opts.weight ?? "standard";
    const isDried = Boolean(opts.dried);
    if (seed !== undefined && seed !== null && entry.stampedSeeds.has(seed)) {
        _consumeTokenOverlayRng(token, opts);
        return;
    }

    if (!opts._isRestamp && entry.stampedSpecs.length >= MAX_ACTOR_WOUNDS) {
        const kept = entry.stampedSpecs.slice(-(MAX_ACTOR_WOUNDS - 1));
        for (let i = _activeTokenDrips.length - 1; i >= 0; i--) {
            if (_activeTokenDrips[i]?.tokenId === token.id) {
                _activeTokenDrips.splice(i, 1);
            }
        }
        entry.dripGfx?.clear?.();
        const clearGfx = new PIXI.Graphics();
        _renderToTexture(canvas.app.renderer, clearGfx, entry.rt, true);
        if (entry.poolRt) {
            _renderToTexture(canvas.app.renderer, clearGfx, entry.poolRt, true);
        }
        clearGfx.destroy();
        entry.stampedSeeds.clear();
        entry.stampedKeys.clear();
        entry.stampedSpecs.length = 0;
        entry.woundCenters = [];

        for (const s of kept) {
            stampTokenOverlay({
                ...s,
                token,
                tokenId: token.id,
                animateDrips: false,
                _isRestamp: true,
                rng: createSeededRng(s.seed)
            });
        }
    }

    if (seed !== undefined && seed !== null) {
        entry.stampedSeeds.add(seed);
        entry.stampedKeys.add(`${seed}:${wtKey}${isDried ? ":dried" : ""}`);
    }

    const tokenRotRad = (resolveTokenRotationDeg(token) * Math.PI) / 180;
    const localAngle = (opts._isRestamp || opts._isHealMopUp)
        ? (opts.angle ?? 0)
        : ((opts.angle ?? 0) - tokenRotRad);

    entry.stampedSpecs.push({
        tokenRadius: opts.tokenRadius,
        angle: localAngle,
        weapon: opts.weapon ?? "slashing",
        weightCfg: opts.weightCfg,
        palette: opts.palette,
        swingParity: opts.swingParity ?? 1,
        swingTheta: opts.swingTheta ?? 0.75,
        moreBlood: Boolean(opts.moreBlood),
        dried: isDried,
        seed
    });

    if (!Array.isArray(entry.woundCenters)) entry.woundCenters = [];
    const visCtx = _createTokenVisibilityContext(token, entry);
    const animateDrips = Boolean(!isDried && opts.animateDrips && canvas?.app?.ticker);
    const gfx = new PIXI.Graphics();
    const poolGfx = new PIXI.Graphics();
    gfx._poolGfx = poolGfx;
    const tokenDrips = drawTokenOverlayMarksGfx(gfx, {
        cx: entry.w / 2,
        cy: entry.h / 2,
        tokenRadius: opts.tokenRadius ?? entry.ringRadius ?? (Math.min(entry.w, entry.h) * 0.44),
        angle: localAngle,
        weapon: opts.weapon ?? "slashing",
        weightCfg: opts.weightCfg,
        palette: opts.palette,
        swingParity: opts.swingParity ?? 1,
        swingTheta: opts.swingTheta ?? 0.75,
        moreBlood: Boolean(opts.moreBlood),
        dried: isDried,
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

    if (!opts._isHealMopUp && !isDried) {
        entry.healedResidual = false;
    }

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

    if (!opts._isRestamp) {
        syncTokenWaterLeak(token, opts.waterZones);
    }
}

/**
 * Mop up a couple of stamped wound marks on an unlinked token overlay while always
 * retaining at least 1 residual dried blood stain so healed combatants still show battle grime.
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
                dried: true,
                weightCfg: resolveHitWeight({ weight: nextKey })
            };
        }
        return { ...spec, dried: true };
    });

    clearTokenOverlay(token.id);
    for (const s of kept) {
        stampTokenOverlay({
            ...s,
            token,
            tokenId: token.id,
            animateDrips: false,
            _isHealMopUp: true,
            rng: createSeededRng(s.seed)
        });
    }
    const nextEntry = _tokenOverlays.get(token.id);
    if (nextEntry) nextEntry.healedResidual = true;
    syncTokenWaterLeak(token);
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
    for (let i = _activeShoreSeepages.length - 1; i >= 0; i--) {
        if (_activeShoreSeepages[i]?.isTokenLeak && _activeShoreSeepages[i]?.tokenId === tokenId) {
            _activeShoreSeepages.splice(i, 1);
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
 * Resolve how severely damaged a token currently is (`0.0` = undamaged, `1.0` = critically wounded),
 * combining Actor HP deficit and stamped token wound marks.
 * @param {Token|TokenDocument} token
 * @returns {number}
 */
export function resolveTokenDamageSeverity(token) {
    if (!token || !shouldTokenSplatter(token)) return 0;
    const actor = token.actor ?? token.document?.actor ?? null;
    const bioKey = resolveBiologyKey(actor);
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
    if (!_renderTexture || !_waterLayer || _waterLayer.destroyed) {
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
    if (_activeWaterPlumes.length > 0 && !_tickerBound) {
        _bindTicker();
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
            if (typeof worldActor.setFlag === "function") {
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
    const palette = resolvePalette(resolveBiologyKey(actor));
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
            if (!_renderTexture || !_waterLayer || _waterLayer.destroyed) {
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
            if (!_tickerBound) {
                _bindTicker();
            }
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
        if (!_renderTexture || !_waterLayer || _waterLayer.destroyed) {
            _initLayers();
        }
        leakSpec.fadingOut = false;
        _enqueueShoreSeepage(leakSpec, _now());
        if (_activeShoreSeepages.length > 0 && !_tickerBound) {
            _bindTicker();
        }
    }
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
    _activeWaterWashoffs.clear();
    for (let i = _activeShoreSeepages.length - 1; i >= 0; i--) {
        if (_activeShoreSeepages[i]?.isTokenLeak) {
            _activeShoreSeepages.splice(i, 1);
        }
    }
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
    _activeWaterPlumes.length = 0;
    _activeShoreRunoffs.length = 0;
    _activeShoreSeepages.length = 0;
    _activeWaterWashoffs.clear();
    if (_waterLayer) _waterLayer.clear();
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
    _activeWaterPlumes.length = 0;
    _activeShoreRunoffs.length = 0;
    _activeShoreSeepages.length = 0;
    _activeWaterWashoffs.clear();
    _stampCount = 0;
    clearTokenMarks();
    if (_waterLayer) {
        _waterLayer.clear();
        _waterLayer.parent?.removeChild?.(_waterLayer);
        _waterLayer.destroy();
        _waterLayer = null;
    }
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
    if (
        !_activeParticles.length
        && !_activeSlices.length
        && !_activeTokenDrips.length
        && !_activeWaterPlumes.length
        && !_activeShoreRunoffs.length
        && !_activeShoreSeepages.length
        && !_activeWaterWashoffs.size
    ) {
        if (_waterLayer) _waterLayer.clear();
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
    } else if (_waterLayer) {
        _waterLayer.clear();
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
        if (_waterLayer) _waterLayer.clear();
        if (_flightPoolLayer) _flightPoolLayer.clear();
        if (_flightLayer) _flightLayer.clear();
        _unbindTicker();
    }
}

function _stepWaterAndShoreEffects(now, dtScale = 1.0, elapsedMs = 0) {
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

    if (dryReadyRunoffs.length > 0 && _renderTexture && canvas?.app?.renderer && _stampCount < MAX_STAMPS_PER_SCENE) {
        const gfx = new PIXI.Graphics();
        const poolGfx = new PIXI.Graphics();
        gfx._poolGfx = poolGfx;
        let drawn = 0;
        for (const ro of dryReadyRunoffs) {
            const c = drawUpperBankDryRunoffGfx(gfx, ro, _rtOrigin.x, _rtOrigin.y);
            if (c > 0) {
                _stampCount += c;
                drawn += c;
            }
        }
        if (drawn > 0) {
            _renderToTexture(canvas.app.renderer, gfx, _renderTexture, false);
            if (_poolRenderTexture) {
                _renderToTexture(canvas.app.renderer, poolGfx, _poolRenderTexture, false);
            }
        }
        poolGfx.destroy();
        gfx.destroy();
    }

    _renderWaterLayer();
}

function _renderWaterLayer() {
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
        if (entry.sprite) {
            entry.dripGfx.pivot?.copyFrom?.(entry.sprite.pivot);
            entry.dripGfx.position?.copyFrom?.(entry.sprite.position);
            entry.dripGfx.scale?.copyFrom?.(entry.sprite.scale);
            if (typeof entry.sprite.angle === "number") {
                entry.dripGfx.angle = entry.sprite.angle;
            }
            if (typeof entry.sprite.rotation === "number") {
                entry.dripGfx.rotation = entry.sprite.rotation;
            }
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

function _stampDecalBatch(particles, slices = [], now = _now()) {
    if (!_renderTexture || !canvas?.app?.renderer) return;

    const dryParticles = [];

    for (const p of particles) {
        if (!p.isShrapnel && p.landedInWater && p.waterQuery) {
            enforceTokenBoundary(p);
            const plume = createWaterPlumeSpec({
                kind: "droplet",
                x: p.touchdownX ?? p.x,
                y: p.touchdownY ?? p.y,
                r: p.size,
                smearLen: p.fullSmear || 0,
                angle: p.moveAngle ?? Math.atan2(p.vy, p.vx),
                waterQuery: p.waterQuery,
                palette: p.palette,
                color: p.color ?? p.tint
            });
            _enqueueWaterPlume(plume, now);
            continue;
        }

        if (!p.isShrapnel && p.landedInSwash && p.waterQuery) {
            enforceTokenBoundary(p);
            const tx = p.touchdownX ?? p.x;
            const ty = p.touchdownY ?? p.y;
            const moveAngle = p.moveAngle ?? Math.atan2(p.vy, p.vx);
            const onWaterLip = (p.waterQuery.signedDist ?? 0) >= -6.5;
            if (onWaterLip) {
                const runSpec = createShoreRunoffSpec({
                    x: tx,
                    y: ty,
                    r: p.size,
                    angle: moveAngle,
                    waterQuery: p.waterQuery,
                    palette: p.palette,
                    color: p.color ?? p.tint,
                    delayMs: 0,
                    swashStain: {
                        kind: "smear",
                        x: tx,
                        y: ty,
                        r: p.size,
                        smearDist: p.fullSmear || 0,
                        angle: moveAngle
                    }
                });
                if (runSpec) _enqueueShoreRunoff(runSpec, now);
                continue;
            }
            if (p.size >= 1.25 && _activeShoreRunoffs.length < MAX_ACTIVE_SHORE_RUNOFFS) {
                const runSpec = createShoreRunoffSpec({
                    x: tx,
                    y: ty,
                    r: p.size,
                    angle: moveAngle,
                    waterQuery: p.waterQuery,
                    palette: p.palette,
                    color: p.color ?? p.tint,
                    delayMs: 0
                });
                if (runSpec) _enqueueShoreRunoff(runSpec, now);
            }
        }

        if (!p.isShrapnel && p.landedInRunoff && p.waterQuery && p.size >= 1.25 && _activeShoreRunoffs.length < MAX_ACTIVE_SHORE_RUNOFFS) {
            const tx = p.touchdownX ?? p.x;
            const ty = p.touchdownY ?? p.y;
            const runSpec = createShoreRunoffSpec({
                x: tx,
                y: ty,
                r: p.size,
                angle: p.moveAngle ?? Math.atan2(p.vy, p.vx),
                waterQuery: p.waterQuery,
                palette: p.palette,
                color: p.color ?? p.tint,
                delayMs: 80
            });
            if (runSpec) _enqueueShoreRunoff(runSpec, now);
        }

        dryParticles.push(p);
    }

    if (_stampCount >= MAX_STAMPS_PER_SCENE) return;
    if (!slices.length && !dryParticles.length) return;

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

    for (const p of dryParticles) {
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
            const pudRng = pud.seed ? createSeededRng(pud.seed) : rng;
            drawBluntCraterPuddleGfx(gfx, pud.x - _rtOrigin.x, pud.y - _rtOrigin.y, pud.r, pud.angle, pud.palette, pudRng);
            _stampCount++;
            drawn++;
        }
    }

    if (Array.isArray(specs.immediateSmears)) {
        for (const sm of specs.immediateSmears) {
            if (_stampCount >= MAX_STAMPS_PER_SCENE) break;
            const smRng = sm.seed ? createSeededRng(sm.seed) : rng;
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
                smRng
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
    const signX = scaleX < 0 ? -1 : 1;
    const signY = scaleY < 0 ? -1 : 1;

    // Because the token overlay sprite itself rotates around (cx, cy) with the token's visual angle,
    // its RenderTexture is in the token's unrotated local space (matching the unrotated alphaData grid).
    const localRx = (centroidU - 0.5) * meshW * signX;
    const localRy = (centroidV - 0.5) * meshH * signY;
    const visibleCx = cx + localRx;
    const visibleCy = cy + localRy;

    const sampleAlpha = (px, py) => {
        const rx = (px - cx) * signX;
        const ry = (py - cy) * signY;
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

function _ensureOrderAboveVoidMesh(token, entry) {
    if (!token || !entry?.sprite) return;
    const { mask, sprite, dripGfx } = entry;
    const uiAnchor = token.bars ?? token.effects ?? null;
    const anchorZ = typeof uiAnchor?.zIndex === "number"
        ? uiAnchor.zIndex
        : (typeof token.voidMesh?.zIndex === "number" ? token.voidMesh.zIndex : 0);

    if (mask) mask.zIndex = anchorZ;
    sprite.zIndex = anchorZ;
    if (dripGfx) dripGfx.zIndex = anchorZ;

    if (!Array.isArray(token.children) || typeof token.addChildAt !== "function") return;
    const voidIdx = token.voidMesh ? token.children.indexOf(token.voidMesh) : -1;
    const detIdx = token.detectionFilterMesh ? token.children.indexOf(token.detectionFilterMesh) : -1;
    const minIdx = Math.max(voidIdx + 1, detIdx + 1);
    const sprIdx = token.children.indexOf(sprite);

    if (minIdx > 0 && sprIdx >= 0 && sprIdx < minIdx) {
        if (mask && mask.parent === token) token.removeChild(mask);
        if (sprite.parent === token) token.removeChild(sprite);
        if (dripGfx && dripGfx.parent === token) token.removeChild(dripGfx);

        const newMinIdx = Math.max(
            token.voidMesh ? token.children.indexOf(token.voidMesh) + 1 : 0,
            token.detectionFilterMesh ? token.children.indexOf(token.detectionFilterMesh) + 1 : 0
        );
        const rawAnchorIdx = uiAnchor ? token.children.indexOf(uiAnchor) : -1;
        const insertIdx = rawAnchorIdx >= 0
            ? Math.max(newMinIdx, rawAnchorIdx)
            : Math.min(token.children.length, newMinIdx);

        if (mask) token.addChildAt(mask, insertIdx);
        token.addChildAt(sprite, mask ? insertIdx + 1 : insertIdx);
        if (dripGfx) token.addChildAt(dripGfx, mask ? insertIdx + 2 : insertIdx + 1);
        if (typeof token.sortChildren === "function") {
            token.sortChildren();
        }
    }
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
        _ensureOrderAboveVoidMesh(token, existing);
        syncTokenOverlayRotation(token);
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

    const rt = PIXI.RenderTexture.create({ width: w, height: h, resolution: TOKEN_OVERLAY_RESOLUTION });
    const poolRt = PIXI.RenderTexture.create({ width: w, height: h, resolution: TOKEN_OVERLAY_RESOLUTION });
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

    const uiAnchor = token.bars ?? token.effects ?? null;
    const anchorZ = typeof uiAnchor?.zIndex === "number"
        ? uiAnchor.zIndex
        : (typeof token.voidMesh?.zIndex === "number" ? token.voidMesh.zIndex : 0);
    mask.zIndex = anchorZ;
    sprite.zIndex = anchorZ;
    dripGfx.zIndex = anchorZ;
    sprite.mask = mask;
    dripGfx.mask = mask;

    const minIdx = Array.isArray(token.children)
        ? Math.max(
            token.voidMesh ? token.children.indexOf(token.voidMesh) + 1 : 0,
            token.detectionFilterMesh ? token.children.indexOf(token.detectionFilterMesh) + 1 : 0
        )
        : 0;
    const rawAnchorIdx = (uiAnchor && Array.isArray(token.children))
        ? token.children.indexOf(uiAnchor)
        : -1;
    const insertIdx = rawAnchorIdx >= 0
        ? Math.max(minIdx, rawAnchorIdx)
        : (minIdx > 0 ? Math.min(token.children.length, minIdx) : -1);
    if (insertIdx >= 0 && typeof token.addChildAt === "function") {
        token.addChildAt(mask, insertIdx);
        token.addChildAt(sprite, insertIdx + 1);
        token.addChildAt(dripGfx, insertIdx + 2);
    } else {
        token.addChild(mask);
        token.addChild(sprite);
        token.addChild(dripGfx);
    }
    if (typeof token.sortChildren === "function") {
        token.sortChildren();
    }

    const entry = { rt, poolRt, sprite, poolSprite, dripGfx, mask, w, h, ringRadius, alphaData };
    _tokenOverlays.set(token.id, entry);
    _ensureRefreshTokenObserver();
    syncTokenOverlayRotation(token);
    return entry;
}

function _initLayers() {
    if (_renderTexture) return;

    const dims = canvas?.dimensions;
    if (!dims) return;

    _rtOrigin = { x: dims.sceneX ?? 0, y: dims.sceneY ?? 0 };
    const rtW = dims.sceneWidth ?? dims.width ?? 4000;
    const rtH = dims.sceneHeight ?? dims.height ?? 3000;

    const resolution = resolveDecalResolution(rtW, rtH, _maxTextureSize(canvas.app?.renderer));
    _renderTexture = PIXI.RenderTexture.create({ width: rtW, height: rtH, resolution });
    _poolRenderTexture = PIXI.RenderTexture.create({ width: rtW, height: rtH, resolution });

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

    _waterLayer = ensureGraphicsCompat(new PIXI.Graphics());
    _waterLayer.name = "ionrift-bloodshed-water";
    _waterLayer.eventMode = "none";
    _waterLayer.elevation = baseElevation;
    _waterLayer.sortLayer = 345;
    _waterLayer.sort = 999998;
    _waterLayer.zIndex = -1;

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
        parent.addChildAt(_waterLayer, Math.max(0, idx));
        parent.addChildAt(_decalSprite, Math.max(0, idx + 1));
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
            parent.addChildAt(_waterLayer, Math.min(insertIdx, parent.children.length));
            parent.addChildAt(_decalSprite, Math.min(insertIdx + 1, parent.children.length));
        } else {
            parent.addChild(_waterLayer);
            parent.addChild(_decalSprite);
        }
        parent.addChild(_flightLayer);
        parent.sortDirty = true;
        if (typeof parent.sortChildren === "function") parent.sortChildren();
    }
}
