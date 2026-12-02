/**
 * MotionTrailDrawer: paints queued movement trails up to the token's rendered position.
 * During animation Foundry steps `token.document.x/y` each frame, so it is the live position.
 */

import { MAX_STAMPS_PER_SCENE } from "../../data/constants.mjs";
import { drawRollingSmearSliceGfx } from "../SplatterRenderer.mjs";
import { createSeededRng } from "../../utils/prng.mjs";
import {
    splatterState,
    _activeSlices,
    _activeMotionTrails,
    _now,
    _renderToTexture,
    _enqueueWaterPlume,
    _enqueueShoreRunoff,
    _enqueueShoreSeepage
} from "./SplatterLayerState.mjs";
import { _drawSpecsToGfx } from "./FlightAndDecalBaker.mjs";

const ARRIVAL_EPS_PX = 5;
const STALL_TIMEOUT_MS = 600;
const MAX_TRAIL_LIFETIME_MS = 8000;
// Smear station spacing; smaller advances cannot add a segment
export const MIN_FLUSH_STEP_PX = 3;
// Station `s` is stored to 2 decimals, so the last station can sit just past an irrational path length
const PATH_END_EPS = 0.01;

// Paints once the token has advanced a full station, or as soon as it reaches the end of the path
function _shouldFlush(trail, s) {
    if (s <= trail.drawnS) return false;
    return s >= trail.drawnS + MIN_FLUSH_STEP_PX || s >= trail.totalPathDist - 0.5;
}

function _resolvePlaceable(token) {
    if (!token || token.destroyed || token._destroyed) return null;
    if (token.document && typeof token.x === "number") return token;
    const obj = token.object ?? null;
    return (obj && !obj.destroyed && !obj._destroyed) ? obj : null;
}

function _sizeOf(placeable) {
    const w = placeable.w ?? placeable.width ?? 0;
    const h = placeable.h ?? placeable.height ?? 0;
    return { w, h };
}

/**
 * Candidate centers for where the token is drawn right now: the animated document position
 * and the placeable display position (which can lag the document by one refresh).
 * @param {Object|null} token
 * @returns {Array<{x: number, y: number}>}
 */
export function readRenderedTokenCenters(token) {
    const placeable = _resolvePlaceable(token);
    if (!placeable) return [];
    const { w, h } = _sizeOf(placeable);
    const out = [];
    const doc = placeable.document;
    if (doc && typeof doc.x === "number" && typeof doc.y === "number") {
        out.push({ x: doc.x + w * 0.5, y: doc.y + h * 0.5 });
    }
    if (typeof placeable.x === "number" && typeof placeable.y === "number") {
        out.push({ x: placeable.x + w * 0.5, y: placeable.y + h * 0.5 });
    }
    return out;
}

function _isTokenAnimating(token) {
    const placeable = _resolvePlaceable(token);
    if (!placeable) return false;
    const ctx = placeable.animationContexts;
    if (ctx && typeof ctx.size === "number" && ctx.size > 0) return true;
    return Boolean(placeable._animation);
}

function buildSegments(points) {
    const segs = [];
    let total = 0;
    for (let i = 0; i < points.length - 1; i++) {
        const dx = points[i + 1].x - points[i].x;
        const dy = points[i + 1].y - points[i].y;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) continue;
        segs.push({ x0: points[i].x, y0: points[i].y, ux: dx / len, uy: dy / len, len, startS: total });
        total += len;
    }
    return { segs, total };
}

function projectAlong(x, y, segs, total) {
    let bestS = 0;
    let bestD = Infinity;
    for (const seg of segs) {
        const proj = Math.max(0, Math.min(seg.len, (x - seg.x0) * seg.ux + (y - seg.y0) * seg.uy));
        const px = seg.x0 + seg.ux * proj;
        const py = seg.y0 + seg.uy * proj;
        const d = (x - px) ** 2 + (y - py) ** 2;
        if (d < bestD) {
            bestD = d;
            bestS = seg.startS + proj;
        }
    }
    return Math.max(0, Math.min(total, bestS));
}

/**
 * Distance covered along the move: the lagging candidate centre, searched forward from the
 * current segment so path corners cannot make it jump.
 */
function _liveAlong(trail) {
    const centers = readRenderedTokenCenters(trail.token);
    if (!centers.length) return null;
    let s = Infinity;
    let distToEnd = Infinity;
    let segIdx = trail.segIdx;
    for (const c of centers) {
        const res = projectForward(c.x, c.y, trail);
        if (res.s < s) {
            s = res.s;
            segIdx = res.segIdx;
            distToEnd = Math.hypot(c.x - trail.endPt.x, c.y - trail.endPt.y);
        }
    }
    trail.segIdx = segIdx;
    return { s, distToEnd, centers };
}

function projectForward(x, y, trail) {
    let bestS = trail.drawnS < 0 ? 0 : trail.drawnS;
    let bestIdx = trail.segIdx;
    let bestD = Infinity;
    const last = Math.min(trail.segs.length - 1, trail.segIdx + 3);
    for (let i = trail.segIdx; i <= last; i++) {
        const seg = trail.segs[i];
        const proj = Math.max(0, Math.min(seg.len, (x - seg.x0) * seg.ux + (y - seg.y0) * seg.uy));
        const px = seg.x0 + seg.ux * proj;
        const py = seg.y0 + seg.uy * proj;
        const d = (x - px) ** 2 + (y - py) ** 2;
        if (d < bestD - 0.01) {
            bestD = d;
            bestS = seg.startS + proj;
            bestIdx = i;
        }
    }
    return { s: Math.max(0, Math.min(trail.totalPathDist, bestS)), segIdx: bestIdx };
}

function tagByPathDistance(items, getXY, segs, total) {
    if (!Array.isArray(items) || !items.length) return [];
    return items.map(item => {
        const s = (typeof item.s === "number" && Number.isFinite(item.s))
            ? item.s
            : projectAlong(getXY(item).x, getXY(item).y, segs, total);
        return { item, s, emitted: false };
    });
}

function _flushTrailRange(trail, toS, now) {
    if (!splatterState.renderTexture || !canvas?.app?.renderer) return;
    const clampedToS = Math.min(trail.totalPathDist, toS);
    if (clampedToS <= trail.drawnS) return;
    const paintToS = clampedToS >= trail.totalPathDist ? clampedToS + PATH_END_EPS : clampedToS;

    const ox = splatterState.rtOrigin.x;
    const oy = splatterState.rtOrigin.y;
    const batch = { immediatePuddles: [], immediateSmears: [], immediateShards: [] };
    for (const key of ["immediatePuddles", "immediateSmears", "immediateShards"]) {
        for (const entry of trail[key]) {
            if (!entry.emitted && entry.s <= paintToS) {
                entry.emitted = true;
                batch[key].push(entry.item);
            }
        }
    }

    const gfx = new PIXI.Graphics();
    const poolGfx = new PIXI.Graphics();
    gfx._poolGfx = poolGfx;
    let drawn = _drawSpecsToGfx(gfx, batch, trail.rng);

    for (const entry of trail.rollingSmears) {
        if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE && !entry.counted) continue;
        const n = drawRollingSmearSliceGfx(gfx, entry.spec, trail.drawnS, paintToS, ox, oy);
        if (n > 0) {
            drawn += n;
            if (!entry.counted) {
                entry.counted = true;
                splatterState.stampCount++;
            }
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

    for (const entry of trail.growingSlices) {
        if (!entry.emitted && entry.s <= paintToS) {
            entry.emitted = true;
            const slice = entry.item;
            _activeSlices.push({
                ...slice,
                startTime: now,
                frame: 0,
                maxFrames: Math.max(2, Math.round((slice.durationMs || 80) / 16))
            });
        }
    }
    for (const [key, enqueue] of [
        ["waterPlumes", _enqueueWaterPlume],
        ["shoreRunoffs", _enqueueShoreRunoff],
        ["shoreSeepages", _enqueueShoreSeepage]
    ]) {
        for (const entry of trail[key]) {
            if (!entry.emitted && entry.s <= paintToS) {
                entry.emitted = true;
                enqueue({ ...entry.item, delayMs: 0 }, now);
            }
        }
    }

    trail.drawnS = clampedToS;
}

/**
 * Queue a movement trail. With a live animating token the trail is painted as the token moves;
 * without one (history replay, teleports, `animate: false`) it is painted at once.
 * @returns {boolean}
 */
export function enqueueMotionTrail({ points, token = null, animate = true, trailSpecs, seed = 1 }) {
    const { segs, total } = buildSegments(points);
    if (!segs.length || total < 1) return false;

    const now = _now();
    const trail = {
        token,
        segs,
        totalPathDist: total,
        endPt: points[points.length - 1],
        drawnS: -1,
        startTime: now,
        lastProgressTime: now,
        lastS: 0,
        hasMoved: false,
        syncTicks: 0,
        rng: createSeededRng((Number(seed) || 1) ^ 0x5f3759df),
        rollingSmears: (trailSpecs.rollingSmears ?? []).map(spec => ({ spec, counted: false })),
        growingSlices: tagByPathDistance(trailSpecs.growingSlices, sl => ({ x: sl.spinePts?.[0]?.x ?? 0, y: sl.spinePts?.[0]?.y ?? 0 }), segs, total),
        immediateSmears: tagByPathDistance(trailSpecs.immediateSmears, sm => sm, segs, total),
        immediatePuddles: tagByPathDistance(trailSpecs.immediatePuddles, p => p, segs, total),
        immediateShards: tagByPathDistance(trailSpecs.immediateShards, sh => sh, segs, total),
        waterPlumes: tagByPathDistance(trailSpecs.waterPlumes, pl => pl, segs, total),
        shoreRunoffs: tagByPathDistance(trailSpecs.shoreRunoffs, ro => ro, segs, total),
        shoreSeepages: tagByPathDistance(trailSpecs.shoreSeepages, sp => sp, segs, total)
    };

    if (!animate || !_resolvePlaceable(token)) {
        _flushTrailRange(trail, total, now);
        return true;
    }

    trail.tokenId = _resolvePlaceable(token)?.id ?? null;
    trail.segIdx = 0;
    _ensureRefreshHook();
    _activeMotionTrails.push(trail);
    return true;
}

let _refreshHookBound = false;

/**
 * Paints on `refreshToken` to stay frame-synced with the sprite (deliberate �42 exception,
 * throttled by MIN_FLUSH_STEP_PX). The ticker is the fallback and finisher.
 */
function _ensureRefreshHook() {
    if (_refreshHookBound || typeof Hooks?.on !== "function") return;
    _refreshHookBound = true;
    Hooks.on("refreshToken", (token) => {
        if (!_activeMotionTrails.length || !token?.id) return;
        const now = _now();
        for (const trail of _activeMotionTrails) {
            if (trail.tokenId !== token.id) continue;
            const live = _liveAlong(trail);
            if (!live) continue;
            if (live.s > trail.lastS + 0.5) {
                trail.lastS = live.s;
                trail.lastProgressTime = now;
                trail.hasMoved = true;
            }
            if (_shouldFlush(trail, live.s)) _flushTrailRange(trail, live.s, now);
        }
    });
}

/**
 * Advance every queued trail to where its token is currently drawn.
 * @param {number} now
 * @param {number} [dtScale=1]
 * @param {number} [elapsedMs=16.67]
 */
export function stepActiveMotionTrails(now, dtScale = 1.0, elapsedMs = 16.67) {
    if (!_activeMotionTrails.length) return;
    const syncTick = elapsedMs < 1.8;

    for (let i = _activeMotionTrails.length - 1; i >= 0; i--) {
        const trail = _activeMotionTrails[i];
        const live = _liveAlong(trail);
        let finished = false;
        let targetS = trail.drawnS;

        if (!live) {
            targetS = trail.totalPathDist;
            finished = true;
        } else {
            if (live.s > trail.lastS + 0.5) {
                trail.lastS = live.s;
                trail.lastProgressTime = now;
                trail.hasMoved = true;
            }
            targetS = Math.max(trail.drawnS, live.s);

            const animating = _isTokenAnimating(trail.token);
            const arrived = live.distToEnd <= ARRIVAL_EPS_PX || live.s >= trail.totalPathDist - 1;
            if (arrived && !animating) {
                targetS = trail.totalPathDist;
                finished = true;
            } else if (!animating && (now - trail.lastProgressTime) > STALL_TIMEOUT_MS) {
                // Movement stopped short (blocked or cancelled): the trail ends where the token is
                finished = true;
            } else if ((now - trail.startTime) > MAX_TRAIL_LIFETIME_MS) {
                finished = true;
            }

            // Headless test runs have no canvas animation; finish over a couple of ticks
            if (syncTick && !animating) {
                trail.syncTicks += dtScale;
                if (!trail.hasMoved && trail.syncTicks >= 3) {
                    targetS = trail.totalPathDist;
                    finished = true;
                }
            }
        }

        if (finished ? targetS > trail.drawnS : _shouldFlush(trail, targetS)) {
            _flushTrailRange(trail, targetS, now);
        }
        if (finished) {
            _activeMotionTrails.splice(i, 1);
        }
    }
}
