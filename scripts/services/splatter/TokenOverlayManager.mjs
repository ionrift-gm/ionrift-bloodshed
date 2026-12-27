/**
 * TokenOverlayManager: manages per-token wound/scar overlay RenderTextures,
 * portrait alpha visibility masking, rotation sync, mopping/healing, and animated portrait drips.
 */

import {
    MODULE_ID,
    MAX_ACTOR_WOUNDS
} from "../../data/constants.mjs";
import {
    resolveHitWeight,
    resolveVisualTokenRadius
} from "../../data/SplatterProfiles.mjs";
import {
    ensureGraphicsCompat,
    drawTokenOverlayMarksGfx,
    drawTokenDripGfx
} from "../SplatterRenderer.mjs";
import { createSeededRng } from "../../utils/prng.mjs";
import {
    TOKEN_OVERLAY_RESOLUTION,
    _activeTokenDrips,
    _activeShoreSeepages,
    _activeWaterWashoffs,
    _tokenOverlays,
    _now,
    _ensureTickerBound,
    _renderToTexture
} from "./SplatterLayerState.mjs";
import { syncTokenWaterLeak } from "./WaterWashoffManager.mjs";

const ALPHA_GRID_SIZE = 64;
export const MAX_POOLED_TOKEN_RT_PAIRS = 16;
export const MAX_ACTIVE_TOKEN_OVERLAYS = 32;
export const MAX_TOKEN_OVERLAY_AXIS_PX = 512;

/** @type {Map<string, Array<{ rt: PIXI.RenderTexture, poolRt: PIXI.RenderTexture }>>} */
const _tokenRtPool = new Map();
let _refreshTokenBound = false;

function _countPooledRtPairs() {
    let total = 0;
    for (const bucket of _tokenRtPool.values()) {
        total += bucket.length;
    }
    return total;
}

export function getPooledTokenRtPairCount() {
    return _countPooledRtPairs();
}

function _clearRtPair(rt, poolRt) {
    const renderer = canvas?.app?.renderer;
    if (!renderer || typeof PIXI === "undefined") return;
    const clearGfx = new PIXI.Graphics();
    if (rt && !rt.destroyed) _renderToTexture(renderer, clearGfx, rt, true);
    if (poolRt && !poolRt.destroyed) _renderToTexture(renderer, clearGfx, poolRt, true);
    clearGfx.destroy();
}

function _acquireTokenRtPair(w, h, resolution) {
    const pw = Math.max(1, Math.round(w * resolution));
    const ph = Math.max(1, Math.round(h * resolution));
    const poolKey = `${pw}x${ph}`;
    const bucket = _tokenRtPool.get(poolKey);
    if (bucket) {
        while (bucket.length > 0) {
            const pair = bucket.pop();
            if (pair?.rt && !pair.rt.destroyed && pair?.poolRt && !pair.poolRt.destroyed) {
                if (bucket.length === 0) _tokenRtPool.delete(poolKey);
                _clearRtPair(pair.rt, pair.poolRt);
                return { rt: pair.rt, poolRt: pair.poolRt, poolKey };
            }
            _safeDestroyObj(pair?.poolRt, true);
            _safeDestroyObj(pair?.rt, true);
        }
        if (bucket.length === 0) _tokenRtPool.delete(poolKey);
    }

    const rt = PIXI.RenderTexture.create({ width: w, height: h, resolution });
    const poolRt = PIXI.RenderTexture.create({ width: w, height: h, resolution });
    return { rt, poolRt, poolKey };
}

function _releaseTokenRtPair(entry) {
    const rt = entry?.rt;
    const poolRt = entry?.poolRt;
    if (!rt || rt.destroyed || !poolRt || poolRt.destroyed) {
        _safeDestroyObj(poolRt, true);
        _safeDestroyObj(rt, true);
        return;
    }
    if (_countPooledRtPairs() >= MAX_POOLED_TOKEN_RT_PAIRS) {
        _safeDestroyObj(poolRt, true);
        _safeDestroyObj(rt, true);
        return;
    }
    const poolKey = entry.poolKey
        ?? `${Math.max(1, Math.round((entry.w ?? 100) * (entry.resolution ?? TOKEN_OVERLAY_RESOLUTION)))}x${Math.max(1, Math.round((entry.h ?? 100) * (entry.resolution ?? TOKEN_OVERLAY_RESOLUTION)))}`;
    _clearRtPair(rt, poolRt);
    let bucket = _tokenRtPool.get(poolKey);
    if (!bucket) {
        bucket = [];
        _tokenRtPool.set(poolKey, bucket);
    }
    bucket.push({ rt, poolRt });
}

function _destroyAllPooledTokenRts() {
    for (const bucket of _tokenRtPool.values()) {
        for (const pair of bucket) {
            _safeDestroyObj(pair?.poolRt, true);
            _safeDestroyObj(pair?.rt, true);
        }
    }
    _tokenRtPool.clear();
}

function _touchTokenOverlay(tokenId, entry) {
    if (!tokenId || !entry) return;
    entry.lastUsedAt = _now();
    if (_tokenOverlays.has(tokenId)) {
        _tokenOverlays.delete(tokenId);
        _tokenOverlays.set(tokenId, entry);
    }
}

function _evictLruOverlayIfFull(excludeTokenId = null) {
    while (_tokenOverlays.size >= MAX_ACTIVE_TOKEN_OVERLAYS) {
        let evictId = null;
        // Prefer evicting non-visible or destroyed tokens first
        for (const [tid] of _tokenOverlays) {
            if (tid === excludeTokenId) continue;
            const tok = canvas?.tokens?.get?.(tid)
                ?? canvas?.tokens?.placeables?.find?.(t => t.id === tid)
                ?? null;
            if (!tok || tok.visible === false || tok.destroyed || tok._destroyed) {
                evictId = tid;
                break;
            }
        }
        if (!evictId) {
            for (const [tid] of _tokenOverlays) {
                if (tid === excludeTokenId) continue;
                evictId = tid;
                break;
            }
        }
        if (!evictId) break;
        clearTokenOverlay(evictId);
    }
}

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
    const canReuseInPlace = Boolean(
        existing.rt
        && !existing.rt.destroyed
        && existing.poolRt
        && !existing.poolRt.destroyed
        && existing.sprite
        && !existing.sprite.destroyed
        && existing.mask
        && !existing.mask.destroyed
        && existing.dripGfx
        && !existing.dripGfx.destroyed
        && typeof token.addChild === "function"
    );

    if (canReuseInPlace) {
        for (let i = _activeTokenDrips.length - 1; i >= 0; i--) {
            if (_activeTokenDrips[i]?.tokenId === token.id) {
                _activeTokenDrips.splice(i, 1);
            }
        }
        _safeClearGfx(existing.dripGfx);
        _clearRtPair(existing.rt, existing.poolRt);
        if (existing.stampedSeeds instanceof Set) existing.stampedSeeds.clear();
        else existing.stampedSeeds = new Set();
        if (existing.stampedKeys instanceof Set) existing.stampedKeys.clear();
        else existing.stampedKeys = new Set();
        existing.stampedSpecs = [];
        existing.woundCenters = [];

        token.addChild(existing.mask);
        token.addChild(existing.sprite);
        token.addChild(existing.dripGfx);
        _ensureOrderAboveVoidMesh(token, existing);
        if (typeof token.sortChildren === "function") token.sortChildren();
        syncTokenOverlayRotation(token);
        _touchTokenOverlay(token.id, existing);
    } else {
        clearTokenOverlay(token.id);
    }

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

    if (!(entry.stampedSeeds instanceof Set)) entry.stampedSeeds = new Set();
    if (!(entry.stampedKeys instanceof Set)) entry.stampedKeys = new Set();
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
        _ensureTickerBound();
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

    const canReuseInPlace = Boolean(
        entry.rt
        && !entry.rt.destroyed
        && entry.poolRt
        && !entry.poolRt.destroyed
        && entry.sprite
        && !entry.sprite.destroyed
    );

    if (canReuseInPlace) {
        for (let i = _activeTokenDrips.length - 1; i >= 0; i--) {
            if (_activeTokenDrips[i]?.tokenId === token.id) {
                _activeTokenDrips.splice(i, 1);
            }
        }
        _safeClearGfx(entry.dripGfx);
        _clearRtPair(entry.rt, entry.poolRt);
        if (entry.stampedSeeds instanceof Set) entry.stampedSeeds.clear();
        else entry.stampedSeeds = new Set();
        if (entry.stampedKeys instanceof Set) entry.stampedKeys.clear();
        else entry.stampedKeys = new Set();
        entry.stampedSpecs = [];
        entry.woundCenters = [];
        _touchTokenOverlay(token.id, entry);
    } else {
        clearTokenOverlay(token.id);
    }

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

function _safeClearGfx(gfx) {
    if (!gfx || gfx.destroyed) return;
    if ("geometry" in gfx && !gfx.geometry) return;
    try {
        gfx.clear?.();
    } catch {
        // Ignore clear on partially torn-down PIXI.Graphics
    }
}

function _safeDestroyObj(obj, destroyTex = false) {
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
    _safeClearGfx(entry.dripGfx);
    _safeDestroyObj(entry.dripGfx);
    _safeDestroyObj(entry.poolSprite);
    _safeDestroyObj(entry.sprite);
    _safeDestroyObj(entry.mask);
    _releaseTokenRtPair(entry);
    _tokenOverlays.delete(tokenId);
}

/**
 * Return the set of stamped `${seed}:${wt}` keys currently rendered on a token's overlay.
 * @param {Token|string} tokenOrId
 * @returns {Set<string>|null}
 */
export function getTokenOverlayStampKeys(tokenOrId) {
    const token = typeof tokenOrId === "string"
        ? (canvas?.tokens?.get?.(tokenOrId) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenOrId) ?? null)
        : (tokenOrId?.object ?? tokenOrId);
    const tokenId = typeof tokenOrId === "string" ? tokenOrId : tokenOrId?.id;
    if (!tokenId) return null;
    const entry = _tokenOverlays.get(tokenId);
    if (!entry || entry.sprite?.destroyed) return null;
    if (
        token
        && typeof token.addChild === "function"
        && (
            entry.sprite?.parent !== token
            || (Array.isArray(token.children) && !token.children.includes(entry.sprite))
        )
    ) {
        return null;
    }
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
        _safeClearGfx(entry.dripGfx);
        _safeDestroyObj(entry.dripGfx);
        _safeDestroyObj(entry.poolSprite);
        _safeDestroyObj(entry.sprite);
        _safeDestroyObj(entry.mask);
        _safeDestroyObj(entry.poolRt, true);
        _safeDestroyObj(entry.rt, true);
    }
    _tokenOverlays.clear();
    _destroyAllPooledTokenRts();
}

export function _stepTokenDrips(now, dtScale = 1.0, elapsedMs = 0) {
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
        _touchTokenOverlay(token.id, existing);
        return existing;
    }
    if (existing) {
        _safeClearGfx(existing.dripGfx);
        _safeDestroyObj(existing.dripGfx);
        _safeDestroyObj(existing.poolSprite);
        _safeDestroyObj(existing.sprite);
        _safeDestroyObj(existing.mask);
        _releaseTokenRtPair(existing);
        _tokenOverlays.delete(token.id);
    }

    _evictLruOverlayIfFull(token.id);

    const gridSize = canvas?.grid?.size ?? 100;
    const doc = token.document ?? token;
    const w = Math.max(32, Math.round(token.w ?? token.bounds?.width ?? ((doc?.width ?? 1) * gridSize)));
    const h = Math.max(32, Math.round(token.h ?? token.bounds?.height ?? ((doc?.height ?? 1) * gridSize)));
    const ringRadius = explicitRingRadius ?? resolveVisualTokenRadius(token, token.actor, w, h);
    const alphaData = _extractTokenAlphaData(token);
    const maskRadius = alphaData?.hasTransparency
        ? Math.max(w, h) * 0.49
        : Math.min(Math.min(w, h) * 0.46, ringRadius * 0.96);

    const resolution = Math.min(TOKEN_OVERLAY_RESOLUTION, MAX_TOKEN_OVERLAY_AXIS_PX / Math.max(1, w, h));
    const { rt, poolRt, poolKey } = _acquireTokenRtPair(w, h, resolution);
    const sprite = new PIXI.Sprite(rt);
    sprite.name = `${MODULE_ID}-token-marks`;
    sprite.alpha = 0.90;
    sprite.eventMode = "none";

    const poolSprite = new PIXI.Sprite(poolRt);
    poolSprite.name = `${MODULE_ID}-token-pool`;
    poolSprite.eventMode = "none";
    if (typeof sprite.addChild === "function") {
        sprite.addChild(poolSprite);
    }

    const dripGfx = ensureGraphicsCompat(new PIXI.Graphics());
    dripGfx.name = `${MODULE_ID}-token-drips`;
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

    const entry = {
        rt,
        poolRt,
        poolKey,
        resolution,
        sprite,
        poolSprite,
        dripGfx,
        mask,
        w,
        h,
        ringRadius,
        alphaData,
        lastUsedAt: _now()
    };
    _tokenOverlays.set(token.id, entry);
    _ensureRefreshTokenObserver();
    syncTokenOverlayRotation(token);
    return entry;
}
