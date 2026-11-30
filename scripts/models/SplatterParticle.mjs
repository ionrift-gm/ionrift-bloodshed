/**
 * SplatterParticle: pure v2 ballistic particle state, 0.1s growing slice spines,
 * dry shrapnel polygons, wounded movement trail generators, and closed-form landing math.
 */

import { SLICE_GROW_DURATION_MS } from "../data/constants.mjs";
import {
    PALETTES,
    WEIGHT_PROFILES,
    SCALE_PROFILES,
    pickPaletteTone
} from "../data/SplatterProfiles.mjs";
import {
    collectSceneWaterZones,
    queryWaterAt,
    computeLocalWaterDrift,
    syncWaterEffectFlow,
    createWaterPlumeSpec,
    createShoreRunoffSpec,
    createShoreSeepageSpec,
    createTokenWaterLeakSpec,
    evaluateWaterPlumeAtProgress,
    evaluateShoreSeepageAtProgress,
    evaluateShoreSeepageLinks
} from "./WaterlinePlume.mjs";
import { buildGrowingSliceSpec } from "./particle/GrowingSliceSpecBuilder.mjs";
import { buildRollingSmearSpecs } from "./particle/RollingSmearBuilder.mjs";
import {
    DRY_SHARD_SCALE,
    createSplatterBurstParticles,
    stepParticle,
    fastForwardParticle,
    enforceTokenBoundary
} from "./particle/SplatterBurstPhysics.mjs";
import {
    rollNextTrailStepDist,
    rollStepsUntilNextSmear,
    sampleFootprintLateralOffset,
    generateTrailSegmentSpecs
} from "./particle/TrailSegmentGenerator.mjs";

export {
    DRY_SHARD_SCALE,
    collectSceneWaterZones,
    queryWaterAt,
    computeLocalWaterDrift,
    syncWaterEffectFlow,
    createWaterPlumeSpec,
    createShoreRunoffSpec,
    createShoreSeepageSpec,
    createTokenWaterLeakSpec,
    evaluateWaterPlumeAtProgress,
    evaluateShoreSeepageAtProgress,
    evaluateShoreSeepageLinks,
    buildGrowingSliceSpec,
    buildRollingSmearSpecs,
    createSplatterBurstParticles,
    stepParticle,
    fastForwardParticle,
    enforceTokenBoundary,
    rollNextTrailStepDist,
    rollStepsUntilNextSmear,
    sampleFootprintLateralOffset,
    generateTrailSegmentSpecs
};

/**
 * Resolve the attack direction from attacker position to target position.
 * @param {number} attackerX
 * @param {number} attackerY
 * @param {number} targetX
 * @param {number} targetY
 * @returns {number} Angle in radians
 */
export function resolveAttackAngle(attackerX, attackerY, targetX, targetY) {
    return Math.atan2(targetY - attackerY, targetX - attackerX);
}

/**
 * Roll how skew or perpendicular a slashing blow travels relative to the attack vector:
 * - 38%: Perpendicular / horizontal cross-slash (62° to 96° off attack axis)
 * - 42%: Skew diagonal cleave (32° to 62° off attack axis)
 * - 20%: Deep through-cleave (14° to 32° off attack axis)
 * @param {() => number} [rng=Math.random]
 * @returns {number} Angle offset in radians
 */
export function rollSlashSwingTheta(rng = Math.random) {
    const r = rng();
    if (r < 0.38) {
        return 1.08 + rng() * 0.60;
    } else if (r < 0.80) {
        return 0.56 + rng() * 0.52;
    }
    return 0.24 + rng() * 0.32;
}

/**
 * Create a faceted polygon for dry shrapnel/bone fragments.
 * @param {number} radius
 * @param {string} [dryKind="construct"]
 * @param {string} [shapeKind="chunk"]
 * @param {() => number} [rng=Math.random]
 * @returns {Array<{x: number, y: number}>}
 */
export function createShrapnelPolygon(radius, dryKind = "construct", shapeKind = "chunk", rng = Math.random) {
    const verts = shapeKind === "splinter" ? (3 + Math.floor(rng() * 2)) : (4 + Math.floor(rng() * 2));
    const aspectX = shapeKind === "splinter"
        ? (1.85 + rng() * 0.95)
        : (1.05 + rng() * 0.45);
    const aspectY = shapeKind === "splinter"
        ? (0.38 + rng() * 0.25)
        : (0.68 + rng() * 0.35);

    const pts = [];
    for (let i = 0; i < verts; i++) {
        const baseA = (i / verts) * Math.PI * 2 + (rng() - 0.5) * 0.42;
        const r = radius * (0.72 + rng() * 0.48);
        pts.push({
            x: Math.cos(baseA) * r * aspectX,
            y: Math.sin(baseA) * r * aspectY
        });
    }
    return pts;
}

// ---- Wall Collision & Raycast Helpers -----------------------------------------

/**
 * Extract physical movement-blocking wall segments (excluding open doors and non-blocking window/ethereal walls)
 * within the given world-space bounding box.
 * @param {{minX: number, minY: number, maxX: number, maxY: number}} [bounds]
 * @param {Array<Object>|Iterable<Object>} [rawWalls]
 * @returns {Array<{x1: number, y1: number, x2: number, y2: number, dx: number, dy: number, len: number, ux: number, uy: number}>}
 */
export function collectBlockingWallSegments(bounds, rawWalls) {
    const source = rawWalls
        ?? globalThis.canvas?.walls?.placeables
        ?? globalThis.canvas?.scene?.walls
        ?? [];
    const list = Array.isArray(source)
        ? source
        : (source && typeof source[Symbol.iterator] === "function" ? Array.from(source) : []);
    if (!list.length) return [];

    const segments = [];
    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const doc = item?.document ?? item;
        if (!doc) continue;

        // Ignore walls that do not restrict movement (CONST.WALL_MOVEMENT_TYPES.NONE === 0)
        if (doc.move === 0) continue;

        // Ignore open doors (CONST.WALL_DOOR_TYPES.NONE === 0, CONST.WALL_DOOR_STATES.OPEN === 1)
        if ((doc.door ?? 0) > 0 && doc.ds === 1) continue;

        const c = doc.c ?? item?.c ?? item?.coords;
        if (!Array.isArray(c) || c.length < 4) continue;

        const x1 = Number(c[0]);
        const y1 = Number(c[1]);
        const x2 = Number(c[2]);
        const y2 = Number(c[3]);
        if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) continue;

        if (bounds) {
            const segMinX = Math.min(x1, x2);
            const segMaxX = Math.max(x1, x2);
            const segMinY = Math.min(y1, y2);
            const segMaxY = Math.max(y1, y2);
            if (segMaxX < bounds.minX || segMinX > bounds.maxX || segMaxY < bounds.minY || segMinY > bounds.maxY) {
                continue;
            }
        }

        const dx = x2 - x1;
        const dy = y2 - y1;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) continue;

        segments.push({
            x1, y1, x2, y2,
            dx, dy, len,
            ux: dx / len,
            uy: dy / len
        });
    }
    return segments;
}

/**
 * Find the closest intersection along segment (ax, ay) -> (bx, by) against blocking wall segments.
 * @param {number} ax
 * @param {number} ay
 * @param {number} bx
 * @param {number} by
 * @param {Array<Object>} walls
 * @returns {{t: number, x: number, y: number, normalX: number, normalY: number, tangentX: number, tangentY: number, wallAngle: number}|null}
 */
export function raycastWallSegments(ax, ay, bx, by, walls) {
    if (!Array.isArray(walls) || !walls.length) return null;
    const rx = bx - ax;
    const ry = by - ay;
    if (Math.abs(rx) < 1e-5 && Math.abs(ry) < 1e-5) return null;

    let bestT = Infinity;
    let bestWall = null;

    for (let i = 0; i < walls.length; i++) {
        const w = walls[i];
        const denom = rx * w.dy - ry * w.dx;
        if (Math.abs(denom) < 1e-6) continue;

        const qpx = w.x1 - ax;
        const qpy = w.y1 - ay;
        const t = (qpx * w.dy - qpy * w.dx) / denom;
        if (t < -1e-4 || t > 1.0 + 1e-4 || t >= bestT) continue;

        const u = (qpx * ry - qpy * rx) / denom;
        if (u < -1e-4 || u > 1.0 + 1e-4) continue;

        bestT = Math.max(0, Math.min(1, t));
        bestWall = w;
    }

    if (!bestWall) return null;

    let nx = -bestWall.uy;
    let ny = bestWall.ux;
    if (nx * rx + ny * ry > 0) {
        nx = -nx;
        ny = -ny;
    }

    const dotTan = rx * bestWall.ux + ry * bestWall.uy;
    const tanSign = dotTan >= 0 ? 1 : -1;
    const tangentX = bestWall.ux * tanSign;
    const tangentY = bestWall.uy * tanSign;

    return {
        t: bestT,
        x: ax + rx * bestT,
        y: ay + ry * bestT,
        normalX: nx,
        normalY: ny,
        normalAngle: Math.atan2(ny, nx),
        tangentX,
        tangentY,
        wallAngle: Math.atan2(tangentY, tangentX)
    };
}

/**
 * Constrain a target point (px, py) so it remains on the origin (originX, originY) side of any wall,
 * respecting a minimum clearance radius from the wall face so pools sit visibly clear of wall shadows.
 * @param {number} originX
 * @param {number} originY
 * @param {number} px
 * @param {number} py
 * @param {number} [clearance=10.0]
 * @param {Array<Object>} [walls=[]]
 * @returns {{x: number, y: number, hit: Object|null}}
 */
export function constrainPointAgainstWalls(originX, originY, px, py, clearance = 10.0, walls = []) {
    if (!Array.isArray(walls) || !walls.length) {
        return { x: px, y: py, hit: null };
    }

    let x = px;
    let y = py;
    const hit = raycastWallSegments(originX, originY, x, y, walls);
    if (hit) {
        const distToWall = Math.hypot(hit.x - originX, hit.y - originY);
        const safeClearance = Math.min(Math.max(3.0, distToWall * 0.72), clearance);
        x = hit.x + hit.normalX * safeClearance;
        y = hit.y + hit.normalY * safeClearance;
    }

    if (clearance > 2.2) {
        for (let i = 0; i < walls.length; i++) {
            const w = walls[i];
            const vx = x - w.x1;
            const vy = y - w.y1;
            const proj = Math.max(0, Math.min(w.len, vx * w.ux + vy * w.uy));
            const cx = w.x1 + w.ux * proj;
            const cy = w.y1 + w.uy * proj;
            const dist = Math.hypot(x - cx, y - cy);
            if (dist < clearance) {
                let nx = -w.uy;
                let ny = w.ux;
                if ((originX - cx) * nx + (originY - cy) * ny < 0) {
                    nx = -nx;
                    ny = -ny;
                }
                const distOriginToWall = Math.hypot(originX - cx, originY - cy);
                const safeClearance = Math.min(Math.max(3.0, distOriginToWall * 0.72), clearance);
                x = cx + nx * safeClearance;
                y = cy + ny * safeClearance;
            }
        }
    }

    return { x, y, hit };
}

/**
 * Generate weapon floor signature specifications (growing slices/jets & immediate puddles/smears)
 * for fluid creatures. Returns empty specs for dry creatures or grazes.
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {{growingSlices: Array<Object>, immediateSmears: Array<Object>, immediatePuddles: Array<Object>, waterPlumes: Array<Object>, shoreRunoffs: Array<Object>}}
 */
export function createWeaponFloorSignatureSpecs(opts, rng = Math.random) {
    const {
        x, y,
        tokenRadius = 40,
        angle = 0,
        weapon = "slashing",
        weightCfg = WEIGHT_PROFILES.heavy,
        scaleCfg = SCALE_PROFILES.visceral,
        palette = PALETTES.humanoid,
        swingParity = 1,
        swingTheta = 0.75,
        moreBlood = false,
        elevation = null
    } = opts;

    const volumeMult = moreBlood ? 2.25 : 1.0;

    const growingSlices = [];
    const immediateSmears = [];
    const immediatePuddles = [];
    const waterPlumes = [];
    const shoreRunoffs = [];
    const shoreSeepages = [];

    if (weightCfg.isGraze || palette.material === "dry") {
        return { growingSlices, immediateSmears, immediatePuddles, waterPlumes, shoreRunoffs, shoreSeepages };
    }

    const wallBoundRadius = tokenRadius + Math.round(160 * Math.max(1, scaleCfg.sliceLenMult));
    const bounds = {
        minX: x - wallBoundRadius,
        minY: y - wallBoundRadius,
        maxX: x + wallBoundRadius,
        maxY: y + wallBoundRadius
    };
    const walls = opts.walls ?? collectBlockingWallSegments(bounds);
    const waterZones = opts.waterZones ?? collectSceneWaterZones(bounds);

    if (weapon === "slashing") {
        const numSlices = Math.max(1, Math.round(weightCfg.sliceCount * (moreBlood ? 2.0 : 1.0)));
        const baseRimReach = (18 + 46 * weightCfg.speedMult) * scaleCfg.sliceLenMult;

        for (let s = 0; s < numSlices; s++) {
            const isPrimary = s === 0;
            const secAngleOffset = s === 0 ? 0 : (swingParity * (0.14 + rng() * 0.22) * (s % 2 === 1 ? 1 : -0.7));
            const slashAngle = angle + swingParity * swingTheta + secAngleOffset;
            const perp = slashAngle + Math.PI / 2;

            const lateralCordShift = (rng() - 0.5) * tokenRadius * 0.48 + swingParity * tokenRadius * (0.14 - s * 0.10);
            const rimStartDist = tokenRadius * (isPrimary ? (0.64 + rng() * 0.18) : (0.74 + rng() * 0.18));
            const reachVariance = isPrimary ? (0.85 + rng() * 0.42) : (0.54 + rng() * 0.36);
            const sliceLen = tokenRadius * 0.30 + baseRimReach * reachVariance;

            const sx = x + Math.cos(slashAngle) * rimStartDist + Math.cos(perp) * lateralCordShift;
            const sy = y + Math.sin(slashAngle) * rimStartDist + Math.sin(perp) * lateralCordShift;
            const ex = sx + Math.cos(slashAngle) * sliceLen;
            const ey = sy + Math.sin(slashAngle) * sliceLen;

            const archSign = rng() < 0.8 ? swingParity : -swingParity;
            const archFactor = isPrimary ? (0.07 + rng() * 0.14) : (0.04 + rng() * 0.10);
            const arch = archSign * sliceLen * archFactor;
            const cx = (sx + ex) * 0.5 + Math.cos(perp) * arch;
            const cy = (sy + ey) * 0.5 + Math.sin(perp) * arch;

            const maxHalfWidth = (2.0 + weightCfg.mult * (2.4 + rng() * 1.1)) * (isPrimary ? 1.0 : (0.48 + rng() * 0.16));

            growingSlices.push(buildGrowingSliceSpec({
                sx, sy, cx, cy, ex, ey,
                originX: x, originY: y,
                walls,
                waterZones,
                elevation,
                maxHalfWidth,
                palette,
                mistSide: swingParity,
                includeMist: true,
                mistDensity: weightCfg.mistDensity * volumeMult,
                delayMs: s * (22 + rng() * 18),
                durationMs: SLICE_GROW_DURATION_MS
            }, rng));
        }
    } else if (weapon === "piercing") {
        const perpBase = angle + Math.PI / 2;
        const pierceLatOffset = (rng() - 0.5) * tokenRadius * 0.52;
        const pierceAngle = angle + (rng() - 0.5) * 0.32;
        const perp = pierceAngle + Math.PI / 2;

        const rawEntryX = x - Math.cos(angle) * (tokenRadius * (0.92 + rng() * 0.10)) + Math.cos(perpBase) * (pierceLatOffset * 0.65);
        const rawEntryY = y - Math.sin(angle) * (tokenRadius * (0.92 + rng() * 0.10)) + Math.sin(perpBase) * (pierceLatOffset * 0.65);
        const entryClamped = constrainPointAgainstWalls(x, y, rawEntryX, rawEntryY, 9.5, walls);
        immediateSmears.push({
            x: entryClamped.x,
            y: entryClamped.y,
            originX: x,
            originY: y,
            headR: 1.4 + weightCfg.mult * (0.9 + rng() * 0.5),
            smearDist: 4.0 + rng() * 3.5,
            angle: entryClamped.hit ? entryClamped.hit.normalAngle : (angle + Math.PI + (rng() - 0.5) * 0.35),
            color: palette.primary,
            palette,
            alpha: 0.88,
            withBeads: false,
            delayMs: 18,
            durationMs: 220,
            seed: Math.floor(rng() * 0x7fffffff)
        });

        const exitStart = tokenRadius * (0.72 + rng() * 0.12);
        const jetLen = (32 + 58 * weightCfg.speedMult) * (0.88 + rng() * 0.34) * scaleCfg.sliceLenMult;
        const sx = x + Math.cos(angle) * exitStart + Math.cos(perpBase) * pierceLatOffset;
        const sy = y + Math.sin(angle) * exitStart + Math.sin(perpBase) * pierceLatOffset;
        const ex = sx + Math.cos(pierceAngle) * jetLen;
        const ey = sy + Math.sin(pierceAngle) * jetLen;
        const jetArch = (rng() - 0.5) * jetLen * 0.025;
        const cx = (sx + ex) * 0.5 + Math.cos(perp) * jetArch;
        const cy = (sy + ey) * 0.5 + Math.sin(perp) * jetArch;
        const maxHalfWidth = (2.1 + rng() * 0.6) + weightCfg.mult * (2.4 + rng() * 0.7);

        const extraDashes = [];
        const dashCount = Math.max(2, Math.round(weightCfg.mult * (2.6 + rng() * 1.6) * volumeMult));
        const maxTerminalTail = (14 + 20 * weightCfg.speedMult) * scaleCfg.sliceLenMult;
        for (let d = 0; d < dashCount; d++) {
            const frac = (d + 0.3 + rng() * 0.4) / dashCount;
            const dist = jetLen + 3 + frac * maxTerminalTail + rng() * 6;
            const jitter = (rng() - 0.5) * 4.5;
            const bx = sx + Math.cos(pierceAngle) * dist + Math.cos(perp) * jitter;
            const by = sy + Math.sin(pierceAngle) * dist + Math.sin(perp) * jitter;
            const br = Math.max(1.05, (2.2 - frac * 1.0) * Math.sqrt(weightCfg.mult) * (0.85 + rng() * 0.4));

            extraDashes.push({
                t: Math.min(0.98, 0.72 + frac * 0.26),
                kind: "smear",
                x: bx,
                y: by,
                headR: br,
                smearLen: br * (2.8 + rng() * 2.8),
                angle: pierceAngle + (rng() - 0.5) * 0.14,
                color: pickPaletteTone(palette, rng),
                alpha: 0.94,
                preBeads: [
                    { distOffset: 1.8 + rng() * 2.8, latOffset: (rng() - 0.5) * 1.0, r: Math.max(0.55, br * 0.34) }
                ]
            });
        }

        growingSlices.push(buildGrowingSliceSpec({
            sx, sy, cx, cy, ex, ey,
            originX: x, originY: y,
            walls,
            waterZones,
            elevation,
            maxHalfWidth,
            palette,
            mistSide: 0,
            includeMist: true,
            mistDensity: weightCfg.mistDensity * 0.42 * volumeMult,
            envelopeMode: "pierce",
            extraDashes,
            delayMs: 0,
            durationMs: SLICE_GROW_DURATION_MS
        }, rng));

        const secJetCount = (weightCfg.mult >= 0.85 ? 1 : 0) + (moreBlood ? 2 : 0);
        for (let sj = 0; sj < secJetCount; sj++) {
            const secSide = (sj % 2 === 0 ? 1 : -1) * (rng() < 0.5 ? 1 : -1);
            const secOffset = secSide * (maxHalfWidth + 2.4 + rng() * 3.0 + sj * 2.5);
            const s2x = sx + Math.cos(perp) * secOffset + Math.cos(pierceAngle) * (4 + rng() * 6);
            const s2y = sy + Math.sin(perp) * secOffset + Math.sin(pierceAngle) * (4 + rng() * 6);
            const s2Angle = pierceAngle + secSide * (0.04 + rng() * 0.10);
            const s2Len = jetLen * (0.58 + rng() * 0.24);
            const e2x = s2x + Math.cos(s2Angle) * s2Len;
            const e2y = s2y + Math.sin(s2Angle) * s2Len;

            growingSlices.push(buildGrowingSliceSpec({
                sx: s2x, sy: s2y,
                cx: (s2x + e2x) * 0.5, cy: (s2y + e2y) * 0.5,
                ex: e2x, ey: e2y,
                originX: x, originY: y,
                walls,
                waterZones,
                elevation,
                maxHalfWidth: maxHalfWidth * (0.44 + rng() * 0.14),
                palette,
                mistSide: secSide,
                includeMist: false,
                mistDensity: 0,
                envelopeMode: "pierce",
                delayMs: 24 + sj * 18,
                durationMs: SLICE_GROW_DURATION_MS
            }, rng));
        }
    } else if (weapon === "bludgeoning") {
        const puddleCenters = Math.max(2, Math.round(weightCfg.mult * 4 * volumeMult));
        for (let c = 0; c < puddleCenters; c++) {
            const isInnerFootprint = (c === 0 && puddleCenters >= 2 && rng() < 0.70) || rng() < 0.28;
            const spreadA = isInnerFootprint
                ? (rng() * Math.PI * 2)
                : (angle + (rng() - 0.5) * Math.PI * 1.35);
            const dist = isInnerFootprint
                ? (tokenRadius * (0.18 + rng() * 0.68))
                : (tokenRadius * (0.86 + rng() * 0.24) + (4 + rng() * 22 * weightCfg.speedMult * scaleCfg.sliceLenMult));
            const rawPx = x + Math.cos(spreadA) * dist;
            const rawPy = y + Math.sin(spreadA) * dist;
            const pr = (3.2 + rng() * 4.8) * Math.pow(weightCfg.mult, 0.55) * (isInnerFootprint ? 0.85 : 1.0);
            const clamped = constrainPointAgainstWalls(x, y, rawPx, rawPy, pr * 0.75 + 9.0, walls);

            immediatePuddles.push({
                x: clamped.x,
                y: clamped.y,
                originX: x + Math.cos(spreadA) * (tokenRadius * 0.25),
                originY: y + Math.sin(spreadA) * (tokenRadius * 0.25),
                r: pr,
                angle: clamped.hit ? clamped.hit.normalAngle : spreadA,
                palette,
                delayMs: c * 28 + Math.floor(rng() * 25),
                durationMs: 320 + Math.floor(rng() * 110),
                seed: Math.floor(rng() * 0x7fffffff)
            });
        }
    }

    // Add wall-impact roll-back pools from any slices/jets that collided with a wall
    for (const slice of growingSlices) {
        const pools = Array.isArray(slice.wallPool)
            ? slice.wallPool
            : (slice.wallPool ? [slice.wallPool] : []);
        const tipPt = slice.spinePts?.[slice.spinePts.length - 1];
        for (let pIdx = 0; pIdx < pools.length; pIdx++) {
            const wp = pools[pIdx];
            immediatePuddles.push({
                ...wp,
                originX: tipPt ? tipPt.x : wp.x,
                originY: tipPt ? tipPt.y : wp.y,
                delayMs: (slice.delayMs || 0) + Math.round((slice.durationMs || SLICE_GROW_DURATION_MS) * 0.65) + pIdx * 24,
                durationMs: 240,
                seed: Math.floor(rng() * 0x7fffffff)
            });
        }
    }

    // Occasional under-token drips & spatters inside the footprint so moving away never leaves a clean circular aperture
    const underDropCount = Math.max(1, Math.round((1 + rng() * 2.2) * Math.pow(weightCfg.mult, 0.5) * volumeMult));
    for (let u = 0; u < underDropCount; u++) {
        const uAngle = angle + (rng() - 0.5) * Math.PI * 1.65;
        const uDist = tokenRadius * (0.14 + Math.pow(rng(), 0.85) * 0.72);
        const rawUx = x + Math.cos(uAngle) * uDist;
        const rawUy = y + Math.sin(uAngle) * uDist;
        const headR = (1.15 + rng() * 2.1) * Math.pow(Math.max(0.4, weightCfg.mult), 0.30);
        const isDrip = rng() < 0.52;
        const smearDist = isDrip ? 0 : headR * (1.2 + rng() * 2.1) * scaleCfg.smearLenMult;
        let smearAngle = angle + (rng() - 0.5) * 0.95;
        const clampedU = constrainPointAgainstWalls(x, y, rawUx, rawUy, headR + 8.0, walls);
        if (clampedU.hit) {
            smearAngle = clampedU.hit.normalAngle + (rng() - 0.5) * 0.45;
        }

        immediateSmears.push({
            x: clampedU.x,
            y: clampedU.y,
            originX: x + Math.cos(uAngle) * (tokenRadius * 0.18),
            originY: y + Math.sin(uAngle) * (tokenRadius * 0.18),
            headR,
            smearDist,
            angle: smearAngle,
            color: pickPaletteTone(palette, rng),
            palette,
            alpha: 0.88 + rng() * 0.10,
            withBeads: !isDrip && smearDist > headR * 1.5,
            delayMs: 25 + u * 35 + Math.floor(rng() * 30),
            durationMs: 260 + Math.floor(rng() * 80),
            seed: Math.floor(rng() * 0x7fffffff)
        });
    }

    // Harvest water plumes, shoreline runoffs & persistent seepages from slices, and filter puddles/smears against waterZones
    for (let i = growingSlices.length - 1; i >= 0; i--) {
        const sl = growingSlices[i];
        if (Array.isArray(sl.waterPlumes) && sl.waterPlumes.length > 0) {
            waterPlumes.push(...sl.waterPlumes);
        }
        if (Array.isArray(sl.shoreRunoffs) && sl.shoreRunoffs.length > 0) {
            shoreRunoffs.push(...sl.shoreRunoffs);
        }
        if (Array.isArray(sl.shoreSeepages) && sl.shoreSeepages.length > 0) {
            shoreSeepages.push(...sl.shoreSeepages);
        }
        if (!Array.isArray(sl.spinePts) || sl.spinePts.length < 2) {
            growingSlices.splice(i, 1);
        }
    }

    if (waterZones.length > 0) {
        for (let i = immediatePuddles.length - 1; i >= 0; i--) {
            const pud = immediatePuddles[i];
            const wq = queryWaterAt(pud.x, pud.y, waterZones, elevation);
            if (!wq) continue;

            if (wq.inWater) {
                waterPlumes.push(createWaterPlumeSpec({
                    kind: "puddle",
                    x: pud.x,
                    y: pud.y,
                    r: pud.r,
                    angle: pud.angle,
                    waterQuery: wq,
                    palette: pud.palette || palette,
                    delayMs: pud.delayMs || 0
                }, rng));
                immediatePuddles.splice(i, 1);
            } else if (wq.inSwashZone) {
                const onWaterLip = wq.signedDist >= -6.5;
                const runSpec = createShoreRunoffSpec({
                    x: pud.x,
                    y: pud.y,
                    r: pud.r,
                    angle: pud.angle,
                    waterQuery: wq,
                    palette: pud.palette || palette,
                    delayMs: (pud.delayMs || 0) + (onWaterLip ? 0 : Math.round((pud.durationMs || 280) * 0.55)),
                    swashStain: onWaterLip
                        ? {
                            kind: "puddle",
                            x: pud.x,
                            y: pud.y,
                            r: pud.r,
                            angle: pud.angle
                        }
                        : null
                }, rng);
                if (runSpec) {
                    shoreRunoffs.push(runSpec);
                    if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                }
                if (onWaterLip) {
                    immediatePuddles.splice(i, 1);
                }
            } else if (wq.inRunoffZone) {
                const runSpec = createShoreRunoffSpec({
                    x: pud.x,
                    y: pud.y,
                    r: pud.r,
                    angle: pud.angle,
                    waterQuery: wq,
                    palette: pud.palette || palette,
                    delayMs: (pud.delayMs || 0) + Math.round((pud.durationMs || 280) * 0.55)
                }, rng);
                if (runSpec) {
                    shoreRunoffs.push(runSpec);
                    if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                }
            }
        }

        for (let i = immediateSmears.length - 1; i >= 0; i--) {
            const sm = immediateSmears[i];
            const wq = queryWaterAt(sm.x, sm.y, waterZones, elevation);
            if (!wq) continue;

            if (wq.inWater) {
                waterPlumes.push(createWaterPlumeSpec({
                    kind: "droplet",
                    x: sm.x,
                    y: sm.y,
                    r: sm.headR,
                    smearLen: sm.smearDist || 0,
                    angle: sm.angle || 0,
                    waterQuery: wq,
                    palette: sm.palette || palette,
                    color: sm.color,
                    delayMs: sm.delayMs || 0
                }, rng));
                immediateSmears.splice(i, 1);
            } else if (wq.inSwashZone) {
                const onWaterLip = wq.signedDist >= -6.5;
                const runSpec = createShoreRunoffSpec({
                    x: sm.x,
                    y: sm.y,
                    r: sm.headR,
                    angle: sm.angle || 0,
                    waterQuery: wq,
                    palette: sm.palette || palette,
                    color: sm.color,
                    delayMs: (sm.delayMs || 0) + (onWaterLip ? 0 : Math.round((sm.durationMs || 240) * 0.55)),
                    swashStain: onWaterLip
                        ? {
                            kind: "smear",
                            x: sm.x,
                            y: sm.y,
                            r: sm.headR,
                            smearDist: sm.smearDist || 0,
                            angle: sm.angle || 0
                        }
                        : null
                }, rng);
                if (runSpec) {
                    shoreRunoffs.push(runSpec);
                    if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                }
                if (onWaterLip) {
                    immediateSmears.splice(i, 1);
                }
            } else if (wq.inRunoffZone && sm.headR >= 1.2) {
                const runSpec = createShoreRunoffSpec({
                    x: sm.x,
                    y: sm.y,
                    r: sm.headR,
                    angle: sm.angle || 0,
                    waterQuery: wq,
                    palette: sm.palette || palette,
                    color: sm.color,
                    delayMs: (sm.delayMs || 0) + Math.round((sm.durationMs || 240) * 0.55)
                }, rng);
                if (runSpec) {
                    shoreRunoffs.push(runSpec);
                    if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                }
            }
        }
    }

    return { growingSlices, immediateSmears, immediatePuddles, waterPlumes, shoreRunoffs, shoreSeepages };
}
