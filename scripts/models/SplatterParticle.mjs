/**
 * SplatterParticle: pure v2 ballistic particle state, 0.1s growing slice spines,
 * dry shrapnel polygons, wounded movement trail generators, and closed-form landing math.
 */

import { SLICE_GROW_DURATION_MS } from "../data/constants.mjs";
import {
    PALETTES,
    WEIGHT_PROFILES,
    SCALE_PROFILES,
    pickPaletteTone,
    resolvePalette,
    resolveHitWeight,
    resolveScaleProfile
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

/** Strike shrapnel size by dry kind. Bone chips are pale-edged but mostly dark, so they need extra size to read on a floor. */
export const DRY_SHARD_SCALE = { skeleton: 1.5, construct: 1 };

export {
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
 * Build spine geometry and progressive satellites for a 0.10s growing floor slice,
 * piercing exit jet, or ragged trail drag smear. When hitting a wall, pools and rolls
 * blood back away from the wall edge so it remains visible outside the wall shadow.
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {Object}
 */
export function buildGrowingSliceSpec(opts, rng = Math.random) {
    const {
        sx: rawSx, sy: rawSy,
        cx: rawCx, cy: rawCy,
        ex: rawEx, ey: rawEy,
        originX, originY,
        walls = [],
        waterZones = [],
        elevation = null,
        maxHalfWidth = 2.5,
        palette = PALETTES.humanoid,
        mistSide = 1,
        includeMist = true,
        mistDensity = 0.6,
        envelopeMode = "slash",
        extraDashes = [],
        delayMs = 0,
        durationMs = SLICE_GROW_DURATION_MS
    } = opts;

    let sx = rawSx;
    let sy = rawSy;
    let cx = rawCx;
    let cy = rawCy;
    let ex = rawEx;
    let ey = rawEy;
    let wallPool = null;

    if (walls.length > 0 && typeof originX === "number" && typeof originY === "number") {
        const startHit = raycastWallSegments(originX, originY, sx, sy, walls);
        if (startHit) {
            const distToOrigin = Math.hypot(startHit.x - originX, startHit.y - originY);
            const inset = Math.min(Math.max(3.0, distToOrigin * 0.65), 10.0);
            sx = startHit.x + startHit.normalX * inset;
            sy = startHit.y + startHit.normalY * inset;
            const rollBackLen = Math.min(22, Math.max(8, distToOrigin * 0.55));
            const rollAngle = startHit.normalAngle + (rng() - 0.5) * 0.45;
            ex = sx + Math.cos(rollAngle) * rollBackLen;
            ey = sy + Math.sin(rollAngle) * rollBackLen;
            cx = (sx + ex) * 0.5;
            cy = (sy + ey) * 0.5;
        }
    }

    const steps = 28;
    const spinePts = [];
    const satellites = [];

    const freq1 = 2.5 + rng() * 2.2;
    const freq2 = 6.0 + rng() * 3.5;
    const phase = rng() * Math.PI * 2;
    const smearPeakShift = 0.25 + rng() * 0.45;

    let prevX = sx;
    let prevY = sy;

    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const inv = 1 - t;
        let px = inv * inv * sx + 2 * inv * t * cx + t * t * ex;
        let py = inv * inv * sy + 2 * inv * t * cy + t * t * ey;

        const tx = 2 * inv * (cx - sx) + 2 * t * (ex - cx);
        const ty = 2 * inv * (cy - sy) + 2 * t * (ey - cy);
        const len = Math.hypot(tx, ty) || 1;
        const nx = -ty / len;
        const ny = tx / len;
        const tangentAngle = Math.atan2(ty, tx);

        let w;
        if (envelopeMode === "smear") {
            const bell = Math.sin(Math.pow(t, smearPeakShift / 0.5) * Math.PI);
            const frictionRagged = Math.max(0.18, 0.68 + 0.38 * Math.sin(t * Math.PI * freq1 + phase) + 0.24 * Math.cos(t * Math.PI * freq2 - phase));
            w = Math.max(0.2, maxHalfWidth * bell * frictionRagged);
        } else if (envelopeMode === "pierce") {
            const rampIn = Math.min(1.0, (t + 0.12) * 3.8);
            const tipTaper = t < 0.72 ? (1.0 - t * 0.22) : Math.max(0.08, (1.0 - t) / 0.28);
            const undulation = 0.88 + 0.12 * Math.sin(t * Math.PI * freq1 + phase);
            w = Math.max(0.35, maxHalfWidth * rampIn * tipTaper * undulation);
        } else if (envelopeMode === "tokenSlash") {
            const crescent = Math.pow(Math.sin(t * Math.PI), 0.50);
            const asymBias = 1.0 - 0.18 * (t - 0.35);
            const undulation = 0.86 + 0.18 * Math.sin(t * Math.PI * freq1 + phase) + 0.10 * Math.cos(t * Math.PI * freq2);
            w = Math.max(0.55, maxHalfWidth * crescent * asymBias * undulation);
        } else if (envelopeMode === "bluntArm") {
            // Wide fused base -> pinched liquid neck -> swollen bulbous club droplet head at the tip
            const baseFlare = Math.max(0, 1 - t * 2.2) * 0.65;
            const neckWaist = 0.38;
            const bulbSwell = Math.exp(-Math.pow((t - 0.76) / 0.22, 2)) * 0.62;
            const tipCap = t > 0.84 ? Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.84) / 0.16, 2))) : 1.0;
            const undulation = 0.90 + 0.12 * Math.sin(t * Math.PI * freq1 + phase);
            w = Math.max(0.35, maxHalfWidth * (neckWaist + baseFlare + bulbSwell) * tipCap * undulation);
        } else {
            const envelope = Math.sin(Math.pow(t, 0.45) * Math.PI) * Math.pow(1 - t * 0.58, 1.15);
            const undulation = 0.75 + 0.25 * Math.sin(t * Math.PI * freq1 + phase) + 0.12 * Math.cos(t * Math.PI * freq2);
            w = Math.max(0.35, maxHalfWidth * envelope * undulation);
        }

        if (walls.length > 0 && i > 0) {
            const wallHit = raycastWallSegments(prevX, prevY, px, py, walls);
            if (wallHit) {
                const refX = typeof originX === "number" ? originX : sx;
                const refY = typeof originY === "number" ? originY : sy;
                const distToOrigin = Math.hypot(wallHit.x - refX, wallHit.y - refY);
                const maxSafeOut = Math.max(6.0, distToOrigin * 0.66);

                // Flare out any already-pushed spine points near the wall so the stream widens into the impact
                for (let k = Math.max(1, spinePts.length - 3); k < spinePts.length; k++) {
                    const flare = 1.35 + 0.45 * (k - (spinePts.length - 4));
                    spinePts[k].w *= flare;
                    spinePts[k].lx = spinePts[k].x + spinePts[k].nx * spinePts[k].w;
                    spinePts[k].ly = spinePts[k].y + spinePts[k].ny * spinePts[k].w;
                    spinePts[k].rx = spinePts[k].x - spinePts[k].nx * spinePts[k].w;
                    spinePts[k].ry = spinePts[k].y - spinePts[k].ny * spinePts[k].w;
                }

                const tipInset = Math.min(maxSafeOut, 8.0);
                px = wallHit.x + wallHit.normalX * tipInset;
                py = wallHit.y + wallHit.normalY * tipInset;
                const tipW = Math.max(2.4, maxHalfWidth * 1.95);
                spinePts.push({
                    x: px, y: py, nx, ny, w: tipW, t: 1.0, tangentAngle,
                    lx: px + nx * tipW,
                    ly: py + ny * tipW,
                    rx: px - nx * tipW,
                    ry: py - ny * tipW
                });

                const anchorOutX = wallHit.x + wallHit.normalX * Math.min(maxSafeOut, 15.0);
                const anchorOutY = wallHit.y + wallHit.normalY * Math.min(maxSafeOut, 15.0);

                // 1. Wide 3-lobe wall-base pool band sitting 15-24px out (clear of Foundry's ~16-18px fog-of-war skirt)
                wallPool = [];
                const poolSpecs = [
                    { side: 0, lat: (rng() - 0.5) * 6.0, out: 15.5 + rng() * 4.5, rMult: 1.85 + rng() * 0.45, minR: 5.2 },
                    { side: -1, lat: -(11.0 + rng() * 11.0), out: 16.5 + rng() * 5.5, rMult: 1.48 + rng() * 0.40, minR: 4.3 },
                    { side: 1, lat: 11.0 + rng() * 11.0, out: 16.5 + rng() * 5.5, rMult: 1.48 + rng() * 0.40, minR: 4.3 }
                ];
                for (const ps of poolSpecs) {
                    const outDist = Math.min(maxSafeOut, ps.out);
                    const rawPx = wallHit.x + wallHit.normalX * outDist + wallHit.tangentX * ps.lat;
                    const rawPy = wallHit.y + wallHit.normalY * outDist + wallHit.tangentY * ps.lat;
                    const clampedP = constrainPointAgainstWalls(anchorOutX, anchorOutY, rawPx, rawPy, 9.0, walls);
                    const dirX = ps.side === 0 ? wallHit.normalX : (wallHit.tangentX * ps.side * 0.72 + wallHit.normalX * 0.28);
                    const dirY = ps.side === 0 ? wallHit.normalY : (wallHit.tangentY * ps.side * 0.72 + wallHit.normalY * 0.28);
                    wallPool.push({
                        x: clampedP.x,
                        y: clampedP.y,
                        r: Math.max(ps.minR, maxHalfWidth * ps.rMult),
                        angle: Math.atan2(dirY, dirX),
                        palette
                    });
                }

                // 2. Thick lateral baseboard pool lobes spanning -24px..+24px along the wall & 13..24px out from wall
                for (let pIdx = 0; pIdx < 7; pIdx++) {
                    const frac = (pIdx / 6) * 2 - 1; // -1 to +1 across the impact
                    const latShift = frac * (16.0 + rng() * 9.0) + (rng() - 0.5) * 4.0;
                    const outDist = Math.min(maxSafeOut, 13.5 + (1 - Math.abs(frac) * 0.35) * (5.5 + rng() * 5.5));
                    const rawLx = wallHit.x + wallHit.normalX * outDist + wallHit.tangentX * latShift;
                    const rawLy = wallHit.y + wallHit.normalY * outDist + wallHit.tangentY * latShift;
                    const clampedL = constrainPointAgainstWalls(anchorOutX, anchorOutY, rawLx, rawLy, 8.5, walls);
                    const lobeR = Math.max(2.4, maxHalfWidth * ((1.45 - Math.abs(frac) * 0.42) + rng() * 0.35));
                    satellites.push({
                        t: Math.min(1, t + Math.abs(frac) * 0.05),
                        kind: "dot",
                        x: clampedL.x,
                        y: clampedL.y,
                        r: lobeR,
                        color: pIdx % 3 === 0 ? palette.dark : pickPaletteTone(palette, rng),
                        alpha: 0.94
                    });
                }

                // 3. Bold sideways wall-deflection smears shooting LEFT and RIGHT along the fog-of-war border
                for (const sideSign of [-1, 1]) {
                    for (let sIdx = 0; sIdx < 2; sIdx++) {
                        const outDist = Math.min(maxSafeOut, 15.0 + sIdx * 3.5 + rng() * 4.0);
                        const latStart = sideSign * (4.0 + sIdx * 7.5 + rng() * 4.5);
                        const rawSx = wallHit.x + wallHit.normalX * outDist + wallHit.tangentX * latStart;
                        const rawSy = wallHit.y + wallHit.normalY * outDist + wallHit.tangentY * latStart;
                        const clampedS = constrainPointAgainstWalls(anchorOutX, anchorOutY, rawSx, rawSy, 8.5, walls);

                        // Angle runs sideways along the wall (±tangent) tilted 18-34% outward into the visible room
                        const outMix = 0.18 + sIdx * 0.08 + rng() * 0.10;
                        const dirX = wallHit.tangentX * sideSign * (1 - outMix) + wallHit.normalX * outMix;
                        const dirY = wallHit.tangentY * sideSign * (1 - outMix) + wallHit.normalY * outMix;
                        const sideAngle = Math.atan2(dirY, dirX);

                        const headR = Math.max(2.3, maxHalfWidth * (1.15 - sIdx * 0.22 + rng() * 0.32));
                        const smearLen = headR * (4.2 + rng() * 3.2);
                        satellites.push({
                            t: Math.min(1, t + 0.03 + sIdx * 0.03),
                            kind: "smear",
                            x: clampedS.x,
                            y: clampedS.y,
                            headR,
                            smearLen,
                            angle: sideAngle,
                            color: sIdx === 0 ? palette.primary : pickPaletteTone(palette, rng),
                            alpha: 0.94,
                            preBeads: [
                                { distOffset: 2.0 + rng() * 3.2, latOffset: (rng() - 0.5) * 1.6, r: Math.max(0.75, headR * 0.42) }
                            ]
                        });
                    }
                }

                // 4. Outward roll-back tongues oozing from the wide lateral pool toward the room
                for (const sideSign of [-1, 1]) {
                    const outDist = Math.min(maxSafeOut, 17.5 + rng() * 4.5);
                    const latShift = sideSign * (7.0 + rng() * 10.0);
                    const rawRx = wallHit.x + wallHit.normalX * outDist + wallHit.tangentX * latShift;
                    const rawRy = wallHit.y + wallHit.normalY * outDist + wallHit.tangentY * latShift;
                    const clampedR = constrainPointAgainstWalls(anchorOutX, anchorOutY, rawRx, rawRy, 8.5, walls);
                    const rivR = Math.max(1.8, maxHalfWidth * (0.82 + rng() * 0.32));
                    const rollDirX = wallHit.normalX * 0.72 + wallHit.tangentX * sideSign * 0.28;
                    const rollDirY = wallHit.normalY * 0.72 + wallHit.tangentY * sideSign * 0.28;
                    satellites.push({
                        t: Math.min(1, t + 0.05),
                        kind: "smear",
                        x: clampedR.x,
                        y: clampedR.y,
                        headR: rivR,
                        smearLen: rivR * (2.8 + rng() * 2.4),
                        angle: Math.atan2(rollDirY, rollDirX),
                        color: pickPaletteTone(palette, rng),
                        alpha: 0.92,
                        preBeads: [
                            { distOffset: 1.8 + rng() * 2.6, latOffset: (rng() - 0.5) * 1.2, r: Math.max(0.65, rivR * 0.40) }
                        ]
                    });
                }
                break;
            }
        }

        prevX = px;
        prevY = py;

        spinePts.push({
            x: px, y: py, nx, ny, w, t, tangentAngle,
            lx: px + nx * w,
            ly: py + ny * w,
            rx: px - nx * w,
            ry: py - ny * w
        });

        if (includeMist && mistDensity > 0 && i >= 3 && i <= steps - 2) {
            const side = mistSide !== 0 ? mistSide : (rng() < 0.5 ? 1 : -1);
            if (rng() < 0.42 * mistDensity) {
                const dist = w + 1.8 + rng() * (11 * (1 - t * 0.45));
                let bx = px + nx * side * dist;
                let by = py + ny * side * dist;
                const headR = (1.1 + rng() * 1.9) * (1 - t * 0.35) * (0.75 + 0.25 * mistDensity);
                const smearLen = headR * (2.2 + rng() * 2.1);
                let peelAngle = tangentAngle + side * (0.12 + rng() * 0.22);

                if (walls.length > 0) {
                    const mHit = raycastWallSegments(px, py, bx, by, walls);
                    if (mHit) {
                        const rollDist = 9.0 + rng() * 10.0;
                        bx = mHit.x + mHit.normalX * rollDist;
                        by = mHit.y + mHit.normalY * rollDist;
                        peelAngle = mHit.normalAngle + (rng() - 0.5) * 0.50;
                    } else {
                        const tailHit = raycastWallSegments(bx, by, bx + Math.cos(peelAngle) * smearLen, by + Math.sin(peelAngle) * smearLen, walls);
                        if (tailHit) {
                            peelAngle = tailHit.normalAngle + (rng() - 0.5) * 0.50;
                        }
                    }
                }

                satellites.push({
                    t,
                    kind: "smear",
                    x: bx,
                    y: by,
                    headR,
                    smearLen,
                    angle: peelAngle,
                    color: pickPaletteTone(palette, rng),
                    alpha: 0.90,
                    preBeads: [
                        { distOffset: 1.8 + rng() * 3.2, latOffset: (rng() - 0.5) * 1.1, r: Math.max(0.55, headR * 0.36) }
                    ]
                });
            }

            if (rng() < Math.min(0.75, mistDensity * 0.65)) {
                const mistDots = Math.max(1, Math.round((1 + Math.floor(rng() * 2)) * mistDensity * 0.65));
                for (let m = 0; m < mistDots; m++) {
                    const mSide = rng() < 0.78 ? side : -side;
                    const mDist = w + 1.2 + Math.pow(rng(), 1.4) * (4.5 + 4.0 * mistDensity);
                    let mx = px + nx * mSide * mDist + (rng() - 0.5) * 2.5;
                    let my = py + ny * mSide * mDist + (rng() - 0.5) * 2.5;
                    const mr = 0.65 + rng() * 1.25;

                    if (walls.length > 0) {
                        const dHit = raycastWallSegments(px, py, mx, my, walls);
                        if (dHit) {
                            const rollDist = 8.0 + rng() * 10.0;
                            mx = dHit.x + dHit.normalX * rollDist + dHit.tangentX * ((rng() - 0.5) * 5.0);
                            my = dHit.y + dHit.normalY * rollDist + dHit.tangentY * ((rng() - 0.5) * 5.0);
                        }
                    }

                    satellites.push({
                        t: Math.min(1, t + 0.04 + rng() * 0.10),
                        kind: "dot",
                        x: mx,
                        y: my,
                        r: mr,
                        color: pickPaletteTone(palette, rng),
                        alpha: 0.70 + rng() * 0.28
                    });
                }
            }
        }
    }

    // Re-normalize spine point `t` values in case the slice was clipped early by a wall
    if (spinePts.length >= 2 && spinePts.length <= steps) {
        const lastIdx = spinePts.length - 1;
        for (let i = 0; i <= lastIdx; i++) {
            spinePts[i].t = i / lastIdx;
        }
    }

    const anchorX = spinePts.length > 0 ? spinePts[0].x : sx;
    const anchorY = spinePts.length > 0 ? spinePts[0].y : sy;
    for (const dash of extraDashes) {
        if (walls.length > 0) {
            const dHit = raycastWallSegments(anchorX, anchorY, dash.x, dash.y, walls);
            if (dHit) {
                const refX = typeof originX === "number" ? originX : anchorX;
                const refY = typeof originY === "number" ? originY : anchorY;
                const distToOrigin = Math.hypot(dHit.x - refX, dHit.y - refY);
                const maxSafeOut = Math.max(6.0, distToOrigin * 0.66);
                const outDist = Math.min(maxSafeOut, 15.0 + rng() * 9.0);
                const sideSign = rng() < 0.5 ? -1 : 1;
                const latSpread = sideSign * (5.0 + rng() * 15.0);
                const anchorOutX = dHit.x + dHit.normalX * Math.min(maxSafeOut, 15.0);
                const anchorOutY = dHit.y + dHit.normalY * Math.min(maxSafeOut, 15.0);
                const clampedD = constrainPointAgainstWalls(
                    anchorOutX,
                    anchorOutY,
                    dHit.x + dHit.normalX * outDist + dHit.tangentX * latSpread,
                    dHit.y + dHit.normalY * outDist + dHit.tangentY * latSpread,
                    8.5,
                    walls
                );
                const dirX = dHit.tangentX * sideSign * 0.76 + dHit.normalX * 0.24;
                const dirY = dHit.tangentY * sideSign * 0.76 + dHit.normalY * 0.24;
                satellites.push({
                    ...dash,
                    x: clampedD.x,
                    y: clampedD.y,
                    headR: (dash.headR || 1.6) * 1.45,
                    smearLen: (dash.headR || 1.6) * (3.4 + rng() * 2.8),
                    angle: Math.atan2(dirY, dirX),
                    preBeads: []
                });
                continue;
            }
        }
        satellites.push(dash);
    }

    const waterPlumes = [];
    const shoreRunoffs = [];
    const shoreSeepages = [];
    const shoreMenisci = [];
    let finalSpinePts = spinePts;
    let finalSatellites = satellites;
    let waterClipped = false;

    if (Array.isArray(waterZones) && waterZones.length > 0 && envelopeMode !== "tokenSlash") {
        const ptQueries = spinePts.map(pt => queryWaterAt(pt.x, pt.y, waterZones, elevation));
        const hasWaterPt = ptQueries.some(q => q?.inWater);
        const hasBankPt = ptQueries.some(q => q && !q.inWater && (q.inRunoffZone || q.inSwashZone));
        let createdCrossingRunoff = false;

        if (hasWaterPt) {
            waterClipped = true;
            const dryPts = [];
            let currentWaterRun = [];
            let currentWaterQuery = null;

            const interpolateCrossPt = (pA, qA, pB, qB) => {
                const dA = Math.abs(qA?.signedDist ?? 1);
                const dB = Math.abs(qB?.signedDist ?? 1);
                const frac = dA / Math.max(1e-4, dA + dB);
                const ix = pA.x + (pB.x - pA.x) * frac;
                const iy = pA.y + (pB.y - pA.y) * frac;
                const iw = pA.w + (pB.w - pA.w) * frac;
                const it = pA.t + (pB.t - pA.t) * frac;
                const inx = pA.nx;
                const iny = pA.ny;
                return {
                    x: ix,
                    y: iy,
                    nx: inx,
                    ny: iny,
                    w: iw,
                    t: it,
                    tangentAngle: pA.tangentAngle,
                    lx: ix + inx * iw,
                    ly: iy + iny * iw,
                    rx: ix - inx * iw,
                    ry: iy - iny * iw
                };
            };

            for (let i = 0; i < spinePts.length; i++) {
                const pt = spinePts[i];
                const wq = ptQueries[i];
                const inWater = Boolean(wq?.inWater);

                if (i > 0) {
                    const prevPt = spinePts[i - 1];
                    const prevWq = ptQueries[i - 1];
                    const prevInWater = Boolean(prevWq?.inWater);

                    if (!prevInWater && inWater) {
                        const crossPt = interpolateCrossPt(prevPt, prevWq, pt, wq);
                        dryPts.push(crossPt);
                        currentWaterRun.push(crossPt);
                        currentWaterQuery = wq;

                        const contactWq = wq || prevWq;
                        if (contactWq) {
                            shoreMenisci.push({
                                x: crossPt.x,
                                y: crossPt.y,
                                r: Math.max(2.2, prevPt.w * 1.15),
                                nx: contactWq.shoreNormalX,
                                ny: contactWq.shoreNormalY,
                                tx: contactWq.downBankTangX,
                                ty: contactWq.downBankTangY
                            });
                            const seepSpec = createShoreSeepageSpec({
                                shoreX: crossPt.x,
                                shoreY: crossPt.y,
                                radius: Math.max(2.8, prevPt.w * 1.18),
                                palette,
                                waterQuery: contactWq,
                                delayMs: delayMs + Math.round(crossPt.t * durationMs) + 550
                            }, rng);
                            if (seepSpec) shoreSeepages.push(seepSpec);
                        }

                        if (prevWq && shoreRunoffs.length < 2) {
                            const runSpec = createShoreRunoffSpec({
                                x: prevPt.x,
                                y: prevPt.y,
                                r: Math.max(1.6, prevPt.w * 0.95),
                                angle: prevPt.tangentAngle,
                                waterQuery: prevWq,
                                palette,
                                delayMs: delayMs + Math.round(prevPt.t * durationMs)
                            }, rng);
                            if (runSpec) {
                                createdCrossingRunoff = true;
                                shoreRunoffs.push(runSpec);
                                if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                            }
                        }
                    } else if (prevInWater && !inWater) {
                        const crossPt = interpolateCrossPt(prevPt, prevWq, pt, wq);
                        currentWaterRun.push(crossPt);
                        if (currentWaterRun.length >= 2 && currentWaterQuery) {
                            waterPlumes.push(createWaterPlumeSpec({
                                kind: "slice",
                                spinePts: currentWaterRun,
                                r: maxHalfWidth,
                                angle: currentWaterRun[0].tangentAngle || 0,
                                waterQuery: currentWaterQuery,
                                palette,
                                delayMs: delayMs + Math.round((currentWaterRun[0].t || 0) * durationMs)
                            }, rng));
                        }
                        currentWaterRun = [];
                        currentWaterQuery = null;
                        dryPts.push(crossPt);
                    }
                }

                if (inWater) {
                    currentWaterRun.push(pt);
                    if (!currentWaterQuery || wq.signedDist > currentWaterQuery.signedDist) {
                        currentWaterQuery = wq;
                    }
                } else {
                    dryPts.push(pt);
                }
            }

            if (currentWaterRun.length >= 2 && currentWaterQuery) {
                waterPlumes.push(createWaterPlumeSpec({
                    kind: "slice",
                    spinePts: currentWaterRun,
                    r: maxHalfWidth,
                    angle: currentWaterRun[0].tangentAngle || 0,
                    waterQuery: currentWaterQuery,
                    palette,
                    delayMs: delayMs + Math.round((currentWaterRun[0].t || 0) * durationMs)
                }, rng));
            } else if (currentWaterRun.length === 1 && currentWaterQuery) {
                const onlyPt = currentWaterRun[0];
                waterPlumes.push(createWaterPlumeSpec({
                    kind: "droplet",
                    x: onlyPt.x,
                    y: onlyPt.y,
                    r: Math.max(1.8, onlyPt.w),
                    smearLen: maxHalfWidth * 3.0,
                    angle: onlyPt.tangentAngle || 0,
                    waterQuery: currentWaterQuery,
                    palette,
                    delayMs
                }, rng));
            }

            const hasDryBankPt = dryPts.some(dp => {
                const dq = queryWaterAt(dp.x, dp.y, waterZones, elevation);
                return !dq || (!dq.inWater && !dq.inSwashZone);
            });
            if (dryPts.length >= 2 && hasDryBankPt) {
                const lastIdx = dryPts.length - 1;
                // Smoothly taper the final shoreline-approaching spine points so the baked slice
                // feathers into the water's edge rather than forming a blunt geometric chop
                const taperStart = Math.max(1, lastIdx - 3);
                for (let i = 0; i <= lastIdx; i++) {
                    const pt = dryPts[i];
                    let w = pt.w;
                    if (i >= taperStart) {
                        const tf = (i - taperStart + 1) / (lastIdx - taperStart + 1);
                        w = Math.max(0.45, pt.w * (1.0 - tf * 0.58));
                    }
                    dryPts[i] = {
                        ...pt,
                        w,
                        t: i / lastIdx,
                        lx: pt.x + pt.nx * w,
                        ly: pt.y + pt.ny * w,
                        rx: pt.x - pt.nx * w,
                        ry: pt.y - pt.ny * w
                    };
                }
                finalSpinePts = dryPts;
            } else {
                finalSpinePts = [];
            }
        }

        if (hasBankPt && !createdCrossingRunoff && shoreRunoffs.length < 2) {
            let bestIdx = -1;
            let bestAbsDist = Infinity;
            for (let i = 0; i < spinePts.length; i++) {
                const wq = ptQueries[i];
                if (wq && !wq.inWater && (wq.inRunoffZone || wq.inSwashZone)) {
                    const ad = Math.abs(wq.signedDist);
                    if (ad < bestAbsDist) {
                        bestAbsDist = ad;
                        bestIdx = i;
                    }
                }
            }
            if (bestIdx >= 0) {
                const bPt = spinePts[bestIdx];
                const bWq = ptQueries[bestIdx];
                const runSpec = createShoreRunoffSpec({
                    x: bPt.x,
                    y: bPt.y,
                    r: Math.max(1.6, bPt.w * 0.92),
                    angle: bPt.tangentAngle,
                    waterQuery: bWq,
                    palette,
                    delayMs: delayMs + Math.round((bPt.t || 0.4) * durationMs),
                    swashStain: (bWq.inSwashZone && bWq.signedDist >= -6.5)
                        ? { kind: "smear", x: bPt.x, y: bPt.y, r: Math.max(1.6, bPt.w), smearDist: bPt.w * 2.2, angle: bPt.tangentAngle }
                        : null
                }, rng);
                if (runSpec) {
                    shoreRunoffs.push(runSpec);
                    if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                }
            }
        }

        const keptSatellites = [];
        let satRunoffs = 0;
        for (const sat of satellites) {
            const satWq = queryWaterAt(sat.x, sat.y, waterZones, elevation);
            if (satWq?.inWater) {
                waterPlumes.push(createWaterPlumeSpec({
                    kind: "droplet",
                    x: sat.x,
                    y: sat.y,
                    r: sat.headR || sat.r || 1.4,
                    smearLen: sat.smearLen || 0,
                    angle: sat.angle || 0,
                    waterQuery: satWq,
                    palette,
                    color: sat.color,
                    delayMs: delayMs + Math.round((sat.t || 0) * durationMs)
                }, rng));
                continue;
            }
            if (satWq?.inSwashZone && satWq.signedDist >= -6.5) {
                if (satRunoffs < 3) {
                    const runSpec = createShoreRunoffSpec({
                        x: sat.x,
                        y: sat.y,
                        r: sat.headR || sat.r || 1.4,
                        angle: sat.angle || 0,
                        waterQuery: satWq,
                        palette,
                        color: sat.color,
                        delayMs: delayMs + Math.round((sat.t || 0) * durationMs),
                        swashStain: {
                            kind: sat.kind || "smear",
                            x: sat.x,
                            y: sat.y,
                            r: sat.headR || sat.r || 1.4,
                            smearDist: sat.smearLen || 0,
                            angle: sat.angle || 0
                        }
                    }, rng);
                    if (runSpec) {
                        shoreRunoffs.push(runSpec);
                        if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                        satRunoffs++;
                    }
                }
                continue;
            }
            if ((satWq?.inSwashZone || satWq?.inRunoffZone) && satRunoffs < 2 && (sat.headR || sat.r || 0) >= 1.3) {
                const runSpec = createShoreRunoffSpec({
                    x: sat.x,
                    y: sat.y,
                    r: sat.headR || sat.r || 1.4,
                    angle: sat.angle || 0,
                    waterQuery: satWq,
                    palette,
                    color: sat.color,
                    delayMs: delayMs + Math.round((sat.t || 0) * durationMs) + 40
                }, rng);
                if (runSpec) {
                    shoreRunoffs.push(runSpec);
                    if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                    satRunoffs++;
                }
            }
            keptSatellites.push(sat);
        }
        finalSatellites = keptSatellites;
    }

    return {
        spinePts: finalSpinePts,
        satellites: finalSatellites,
        wallPool,
        wallClipped: Boolean(wallPool) || waterClipped,
        waterClipped,
        shoreMenisci,
        waterPlumes,
        shoreRunoffs,
        shoreSeepages,
        palette,
        delayMs,
        durationMs: Math.max(20, durationMs)
    };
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

/**
 * Create a burst of v2 ballistic splatter particles (fluid circles -> ground smears,
 * or rigid bouncing shrapnel fragments for Construct and Skeleton).
 * @param {Object} opts
 * @param {number} [maxCount=150]
 * @param {() => number} [rng=Math.random]
 * @returns {Array<Object>}
 */
export function createSplatterBurstParticles(opts, maxCount = 150, rng = Math.random) {
    const {
        x, y,
        tokenW = 0, tokenH = 0,
        tokenRadius: explicitRadius,
        angle = rng() * Math.PI * 2,
        type = "slashing",
        weapon: explicitWeapon,
        intensity,
        weight,
        isCritical = false,
        damageAmount,
        maxHp,
        biology = "humanoid",
        palette: explicitPalette,
        scaleMode = "visceral",
        swingParity = 1,
        swingTheta = 0.75,
        moreBlood = false,
        tint
    } = opts;

    const volumeMult = moreBlood ? 2.25 : 1.0;
    const weapon = explicitWeapon || (["slashing", "piercing", "bludgeoning"].includes(type) ? type : "slashing");
    const tokenRadius = explicitRadius ?? (Math.max(tokenW, tokenH, 64) / 2);
    const sizeScale = Math.max(0.75, Math.min(2.2, Math.max(tokenW, tokenH, 100) / 100));

    const palette = explicitPalette || resolvePalette(biology);
    const weightCfg = resolveHitWeight({ weight, isCritical, damageAmount, maxHp, intensity });
    const scaleCfg = resolveScaleProfile(scaleMode);

    const wallBoundRadius = tokenRadius + Math.round(180 * Math.max(1, scaleCfg.velocityMult));
    const bounds = {
        minX: x - wallBoundRadius,
        minY: y - wallBoundRadius,
        maxX: x + wallBoundRadius,
        maxY: y + wallBoundRadius
    };
    const walls = opts.walls ?? collectBlockingWallSegments(bounds);
    const waterZones = opts.waterZones ?? collectSceneWaterZones(bounds);
    const elevation = opts.elevation ?? null;

    // DRY SHRAPNEL & BONE DEBRIS (Construct & Skeleton — discrete solid chips that bounce once, ZERO liquid lines!)
    if (palette.material === "dry") {
        const baseFragments = { slashing: 7, piercing: 6, bludgeoning: 10 };
        const fragCount = weightCfg.isGraze
            ? Math.round((1 + Math.floor(rng() * 2)) * volumeMult)
            : Math.max(2, Math.round((baseFragments[weapon] || 7) * Math.pow(weightCfg.mult, 0.65) * scaleCfg.dropletMult * volumeMult));
        const gritCount = weightCfg.isGraze ? Math.round(volumeMult) : Math.round(fragCount * 1.1);
        const total = Math.min(maxCount, fragCount + gritCount);
        const strikeYawShift = (rng() - 0.5) * 0.32;
        const particles = [];

        for (let i = 0; i < total; i++) {
            const isGrit = i >= fragCount;
            const frac = isGrit ? ((i - fragCount) / Math.max(1, gritCount)) : (i / Math.max(1, fragCount));

            let shapeKind = "chunk";
            if (isGrit) {
                shapeKind = "grit";
            } else if (weapon === "slashing" || (weapon === "piercing" && rng() < 0.65)) {
                shapeKind = rng() < 0.65 ? "splinter" : "chunk";
            } else {
                shapeKind = rng() < 0.35 ? "splinter" : "chunk";
            }

            let dir, spawnAngle, speed, zVel, shardRadius;
            if (weapon === "slashing") {
                const baseSlashDir = angle + swingParity * swingTheta;
                const fanSpread = (frac - 0.5) * 0.85 + (rng() - 0.5) * 0.32;
                spawnAngle = baseSlashDir + fanSpread * 0.65;
                dir = baseSlashDir + fanSpread;
                speed = (isGrit ? (0.85 + rng() * 1.7) : (1.1 + rng() * 2.1)) * weightCfg.speedMult * scaleCfg.velocityMult;
            } else if (weapon === "piercing") {
                const isEntrySpall = i % 2 === 0 || weightCfg.isGraze;
                if (isEntrySpall) {
                    const spread = strikeYawShift + (frac - 0.5) * 1.15 + (rng() - 0.5) * 0.38;
                    spawnAngle = angle + Math.PI + spread * 0.55;
                    dir = angle + Math.PI + spread;
                    speed = (0.8 + rng() * 1.45) * weightCfg.speedMult * scaleCfg.velocityMult;
                } else {
                    const spread = strikeYawShift + (frac - 0.5) * 0.90 + (rng() - 0.5) * 0.32;
                    spawnAngle = angle + spread * 0.50;
                    dir = angle + spread;
                    speed = (1.15 + rng() * 2.0) * weightCfg.speedMult * scaleCfg.velocityMult;
                }
            } else {
                const radialSpread = strikeYawShift + (frac - 0.5) * Math.PI * 1.65 + (rng() - 0.5) * 0.42;
                spawnAngle = angle + radialSpread * 0.82;
                dir = angle + radialSpread;
                speed = (isGrit ? (0.75 + rng() * 1.55) : (1.0 + rng() * 2.0)) * weightCfg.speedMult * scaleCfg.velocityMult;
            }

            const shardScale = DRY_SHARD_SCALE[palette.dryKind] ?? 1;
            if (isGrit) {
                shardRadius = (0.85 + rng() * 0.75) * shardScale;
                zVel = 1.2 + rng() * 1.3;
            } else {
                shardRadius = (1.6 + rng() * 1.9) * Math.pow(Math.max(0.4, weightCfg.mult), 0.22) * shardScale;
                zVel = 1.7 + rng() * 1.8;
            }

            let allowUnderToken = !weightCfg.isGraze && (i % 4 === 1 || rng() < 0.16);
            const z0 = 9 + rng() * 8;
            const vz0 = zVel + 1.1 + Math.max(0, (scaleCfg.velocityMult - 1.5) * 0.30);
            const airSteps = Math.max(12, Math.ceil(((vz0 - 0.15) + Math.sqrt(Math.max(0, (vz0 - 0.15) * (vz0 - 0.15) + 2 * 0.30 * z0))) / 0.30));
            const dragSum = 0.958 * (1 - Math.pow(0.958, airSteps)) / (1 - 0.958);
            const spawnDist = allowUnderToken
                ? tokenRadius * (0.14 + rng() * 0.32)
                : tokenRadius * (0.22 + rng() * 0.32);
            const minClearance = tokenRadius * (0.86 + rng() * 0.44);
            let spawnX = x + Math.cos(spawnAngle) * spawnDist;
            let spawnY = y + Math.sin(spawnAngle) * spawnDist;

            let effectiveSpeed;
            if (allowUnderToken) {
                effectiveSpeed = Math.max(0.75, (tokenRadius * (0.24 + rng() * 0.46)) / dragSum);
            } else {
                const targetDist = minClearance + speed * (5.5 + rng() * 5.0);
                const dx0 = spawnX - x;
                const dy0 = spawnY - y;
                const proj = dx0 * Math.cos(dir) + dy0 * Math.sin(dir);
                const perpSq = Math.max(0, dx0 * dx0 + dy0 * dy0 - proj * proj);
                const reqTravel = Math.max(10, Math.sqrt(Math.max(0, targetDist * targetDist - perpSq)) - proj);
                effectiveSpeed = reqTravel / dragSum;
            }
            let vx = Math.cos(dir) * effectiveSpeed;
            let vy = Math.sin(dir) * effectiveSpeed;

            if (walls.length > 0) {
                const spawnHit = raycastWallSegments(x, y, spawnX, spawnY, walls);
                if (spawnHit) {
                    const distToOrigin = Math.hypot(spawnHit.x - x, spawnHit.y - y);
                    const rollDist = Math.min(Math.max(3.5, distToOrigin * 0.68), 9.0 + rng() * 8.0);
                    spawnX = spawnHit.x + spawnHit.normalX * rollDist;
                    spawnY = spawnHit.y + spawnHit.normalY * rollDist;
                    allowUnderToken = true;
                    const dot = vx * spawnHit.normalX + vy * spawnHit.normalY;
                    if (dot < 0) {
                        vx = (vx - 2 * dot * spawnHit.normalX) * 0.48;
                        vy = (vy - 2 * dot * spawnHit.normalY) * 0.48;
                    }
                }
            }

            const color = pickPaletteTone(palette, rng);

            particles.push({
                phase: "air",
                isShrapnel: true,
                allowUnderToken,
                minClearance,
                walls,
                shapeKind,
                bounces: 0,
                maxBounces: isGrit ? 0 : 1,
                rot: rng() * Math.PI * 2,
                vRot: (rng() - 0.5) * 0.38,
                poly: createShrapnelPolygon(shardRadius, palette.dryKind, shapeKind, rng),
                x: spawnX,
                y: spawnY,
                vx,
                vy,
                z: z0,
                vz: vz0,
                life: -Math.floor(rng() * 5),
                maxLife: 85,
                size: shardRadius,
                alpha: 0.96,
                color,
                tint: color,
                palette,
                originCx: x,
                originCy: y,
                tokenRadius,
                weapon,
                smearLenMult: scaleCfg.smearLenMult
            });
        }
        return particles;
    }

    // FLUID CREATURES (Two-stage airborne circle -> landed ground smear)
    const baseCounts = { slashing: 22, piercing: 9, bludgeoning: 26 };
    const totalIntensity = weightCfg.mult * sizeScale * scaleCfg.dropletMult * volumeMult;
    const rawCount = weightCfg.isGraze
        ? Math.max(2, Math.round((2 + Math.floor(rng() * 3)) * scaleCfg.dropletMult * volumeMult))
        : Math.max(3, Math.round((baseCounts[weapon] || 20) * totalIntensity));
    const count = Math.min(maxCount, rawCount);
    if (count <= 0) return [];

    const strikeYawShift = weapon === "piercing"
        ? (rng() - 0.5) * 0.22
        : (rng() - 0.5) * 0.22;

    const particles = [];
    for (let i = 0; i < count; i++) {
        let dir, speed, zVel, dropSize, delay, smearFactor;

        if (weapon === "slashing") {
            const progress = count > 1 ? (i / count) : 0.5;
            const baseSlashDir = angle + swingParity * swingTheta;
            dir = baseSlashDir + swingParity * ((progress - 0.35) * 0.48) + (rng() - 0.5) * 0.32;
            speed = (1.2 + Math.pow(rng(), 0.75) * 2.5 + progress * 1.1) * weightCfg.speedMult * scaleCfg.velocityMult;
            zVel = (weightCfg.isGraze ? 0.9 : 1.2) + rng() * 1.5;
            dropSize = (1.1 + rng() * 2.0) * Math.pow(Math.max(0.35, weightCfg.mult), 0.30);
            delay = Math.floor(rng() * (weightCfg.isGraze ? 3 : 7));
            smearFactor = weightCfg.isGraze ? 0.75 : 0.95;
        } else if (weapon === "piercing") {
            dir = angle + strikeYawShift + (rng() - 0.5) * 0.22;
            speed = (1.6 + Math.pow(rng(), 0.8) * 2.9) * weightCfg.speedMult * scaleCfg.velocityMult;
            zVel = (weightCfg.isGraze ? 0.85 : 1.15) + rng() * 1.35;
            dropSize = (1.05 + rng() * 1.75) * Math.pow(Math.max(0.35, weightCfg.mult), 0.30);
            delay = Math.floor(rng() * (weightCfg.isGraze ? 3 : 7));
            smearFactor = weightCfg.isGraze ? 0.90 : 1.35;
        } else {
            dir = angle + strikeYawShift + (rng() - 0.5) * (weightCfg.isGraze ? Math.PI * 0.55 : Math.PI * 1.45);
            speed = (1.0 + rng() * 1.9) * weightCfg.speedMult * scaleCfg.velocityMult;
            zVel = (weightCfg.isGraze ? 1.0 : 1.4) + rng() * 1.7;
            dropSize = (1.3 + rng() * 2.3) * Math.pow(Math.max(0.35, weightCfg.mult), 0.34);
            delay = Math.floor(rng() * (weightCfg.isGraze ? 3 : 6));
            smearFactor = weightCfg.isGraze ? 0.60 : 0.72;
        }

        let allowUnderToken = !weightCfg.isGraze && (i % 4 === 1 || rng() < 0.18);
        const spawnAngle = dir + (rng() - 0.5) * (weightCfg.isGraze ? 0.22 : (allowUnderToken ? 0.85 : 0.42));
        const z0 = (weightCfg.isGraze ? 9 : 12) + rng() * 8;
        const vz0 = zVel + (weightCfg.isGraze ? 0.8 : 1.15) + Math.max(0, (scaleCfg.velocityMult - 1.5) * 0.35);
        const airSteps = Math.max(14, Math.ceil(((vz0 - 0.12) + Math.sqrt(Math.max(0, (vz0 - 0.12) * (vz0 - 0.12) + 2 * 0.24 * z0))) / 0.24));
        const dragSum = 0.955 * (1 - Math.pow(0.955, airSteps)) / (1 - 0.955);

        const rimOffset = allowUnderToken
            ? tokenRadius * (0.12 + rng() * 0.30)
            : tokenRadius * (0.20 + rng() * 0.32);
        const minClearance = tokenRadius * (weightCfg.isGraze ? (0.92 + rng() * 0.20) : (0.86 + rng() * 0.44));
        let spawnX = x + Math.cos(spawnAngle) * rimOffset;
        let spawnY = y + Math.sin(spawnAngle) * rimOffset;

        let effectiveSpeed;
        if (allowUnderToken) {
            effectiveSpeed = Math.max(0.65, (tokenRadius * (0.20 + rng() * 0.44)) / dragSum);
        } else {
            const targetDist = minClearance + speed * (6.5 + rng() * 5.5);
            const dx0 = spawnX - x;
            const dy0 = spawnY - y;
            const proj = dx0 * Math.cos(dir) + dy0 * Math.sin(dir);
            const perpSq = Math.max(0, dx0 * dx0 + dy0 * dy0 - proj * proj);
            const reqTravel = Math.max(12, Math.sqrt(Math.max(0, targetDist * targetDist - perpSq)) - proj);
            effectiveSpeed = reqTravel / dragSum;
        }
        let vx = Math.cos(dir) * effectiveSpeed;
        let vy = Math.sin(dir) * effectiveSpeed;
        let wallHitAngle = null;

        if (walls.length > 0) {
            const spawnHit = raycastWallSegments(x, y, spawnX, spawnY, walls);
            if (spawnHit) {
                const distToOrigin = Math.hypot(spawnHit.x - x, spawnHit.y - y);
                const maxSafeOut = Math.max(5.0, distToOrigin * 0.68);
                const rollDist = Math.min(maxSafeOut, 14.5 + rng() * 10.0);
                const tangDot = vx * spawnHit.tangentX + vy * spawnHit.tangentY;
                const sideSign = Math.abs(tangDot) > 0.2 ? Math.sign(tangDot) : (rng() < 0.5 ? -1 : 1);
                const latSpread = sideSign * (2.0 + rng() * 14.0);
                const anchorX = spawnHit.x + spawnHit.normalX * Math.min(maxSafeOut, 14.0);
                const anchorY = spawnHit.y + spawnHit.normalY * Math.min(maxSafeOut, 14.0);
                const clampedSpawn = constrainPointAgainstWalls(
                    anchorX,
                    anchorY,
                    spawnHit.x + spawnHit.normalX * rollDist + spawnHit.tangentX * latSpread,
                    spawnHit.y + spawnHit.normalY * rollDist + spawnHit.tangentY * latSpread,
                    8.5,
                    walls
                );
                spawnX = clampedSpawn.x;
                spawnY = clampedSpawn.y;
                allowUnderToken = true;
                const dirX = spawnHit.tangentX * sideSign * 0.74 + spawnHit.normalX * 0.26;
                const dirY = spawnHit.tangentY * sideSign * 0.74 + spawnHit.normalY * 0.26;
                wallHitAngle = Math.atan2(dirY, dirX);
                const rollSpeed = effectiveSpeed * 0.42;
                vx = Math.cos(wallHitAngle) * rollSpeed;
                vy = Math.sin(wallHitAngle) * rollSpeed;
                dropSize *= 1.35;
                smearFactor = 1.10;
            }
        }

        const color = typeof tint === "number" && !explicitPalette ? tint : pickPaletteTone(palette, rng);

        particles.push({
            phase: "air",
            isShrapnel: false,
            allowUnderToken,
            minClearance,
            walls,
            waterZones,
            elevation,
            wallHitAngle,
            x: spawnX,
            y: spawnY,
            vx,
            vy,
            z: z0,
            vz: vz0,
            life: -delay,
            maxLife: 90,
            size: dropSize,
            smearFactor,
            smearStep: 0,
            smearMaxSteps: 0,
            alpha: 0.86 + rng() * 0.14,
            color,
            tint: color,
            palette,
            originCx: x,
            originCy: y,
            tokenRadius,
            weapon,
            smearLenMult: scaleCfg.smearLenMult
        });
    }

    return particles;
}

/**
 * Advance a single particle by one frame (2-stage air -> ground smear for fluid,
 * or 1-bounce rigid fragment for shrapnel). Respects physical wall segments by pooling
 * and rolling blood back away from the wall edge so it stays visible outside wall shadows.
 * @param {Object} p
 * @param {() => number} [rng=Math.random]
 * @param {number} [dtScale=1]
 * @returns {boolean} True when the particle is ready to be permanently baked into the scene RenderTexture
 */
export function stepParticle(p, rng = Math.random, dtScale = 1) {
    const dt = Math.max(0.15, Math.min(2.5, Number.isFinite(dtScale) ? dtScale : 1));
    p.life += dt;
    if (p.life < 0) return false;

    // Legacy v1 particle compatibility (when z is undefined)
    if (typeof p.z !== "number") {
        const prevX = p.x;
        const prevY = p.y;
        const drag = Math.pow(0.97, dt);
        p.vx *= drag;
        p.vy *= drag;
        p.vy += 0.12 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.walls?.length) {
            const hit = raycastWallSegments(prevX, prevY, p.x, p.y, p.walls);
            if (hit) {
                const rollDist = 14.5 + rng() * 10.0;
                const sideSign = rng() < 0.5 ? -1 : 1;
                p.x = hit.x + hit.normalX * rollDist + hit.tangentX * sideSign * (3.0 + rng() * 12.0);
                p.y = hit.y + hit.normalY * rollDist + hit.tangentY * sideSign * (3.0 + rng() * 12.0);
                p.allowUnderToken = true;
                p.touchdownX = p.x;
                p.touchdownY = p.y;
                const dirX = hit.tangentX * sideSign * 0.74 + hit.normalX * 0.26;
                const dirY = hit.tangentY * sideSign * 0.74 + hit.normalY * 0.26;
                p.moveAngle = Math.atan2(dirY, dirX);
                p.fullSmear = p.size * 2.6;
                return true;
            }
        }
        if (p.life >= p.maxLife) {
            enforceTokenBoundary(p, rng);
            p.touchdownX = p.x;
            p.touchdownY = p.y;
            p.moveAngle = Math.atan2(p.vy, p.vx);
            p.fullSmear = p.size * 2.2;
            return true;
        }
        return false;
    }

    if (p.phase === "air") {
        const prevX = p.x;
        const prevY = p.y;
        const drag = Math.pow(p.isShrapnel ? 0.958 : 0.955, dt);
        p.vx *= drag;
        p.vy *= drag;
        p.vz -= (p.isShrapnel ? 0.30 : 0.24) * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
        if (p.isShrapnel) p.rot += p.vRot * dt;

        if (p.walls?.length) {
            const wallHit = raycastWallSegments(prevX, prevY, p.x, p.y, p.walls);
            if (wallHit) {
                p.allowUnderToken = true;
                const refX = typeof p.originCx === "number" ? p.originCx : prevX;
                const refY = typeof p.originCy === "number" ? p.originCy : prevY;
                const distToOrigin = Math.hypot(wallHit.x - refX, wallHit.y - refY);
                const maxSafeOut = Math.max(5.0, distToOrigin * 0.68);

                if (p.isShrapnel) {
                    const bounceInset = Math.min(maxSafeOut, 12.0 + rng() * 8.0);
                    p.x = wallHit.x + wallHit.normalX * bounceInset;
                    p.y = wallHit.y + wallHit.normalY * bounceInset;
                    const dot = p.vx * wallHit.normalX + p.vy * wallHit.normalY;
                    if (dot < 0) {
                        p.vx = (p.vx - 2 * dot * wallHit.normalX) * 0.48;
                        p.vy = (p.vy - 2 * dot * wallHit.normalY) * 0.48;
                    }
                    p.vRot = -p.vRot * 0.7;
                } else {
                    const rollDist = Math.min(maxSafeOut, 14.5 + rng() * 10.5);
                    const tangDot = p.vx * wallHit.tangentX + p.vy * wallHit.tangentY;
                    const sideSign = Math.abs(tangDot) > 0.2 ? Math.sign(tangDot) : (rng() < 0.5 ? -1 : 1);
                    const latSpread = sideSign * (2.5 + rng() * 14.0);
                    const anchorX = wallHit.x + wallHit.normalX * Math.min(maxSafeOut, 14.0);
                    const anchorY = wallHit.y + wallHit.normalY * Math.min(maxSafeOut, 14.0);
                    const clampedHit = constrainPointAgainstWalls(
                        anchorX,
                        anchorY,
                        wallHit.x + wallHit.normalX * rollDist + wallHit.tangentX * latSpread,
                        wallHit.y + wallHit.normalY * rollDist + wallHit.tangentY * latSpread,
                        8.5,
                        p.walls
                    );
                    p.x = clampedHit.x;
                    p.y = clampedHit.y;
                    p.size *= 1.35;
                    p.smearFactor = 1.12;
                    const dirX = wallHit.tangentX * sideSign * 0.74 + wallHit.normalX * 0.26;
                    const dirY = wallHit.tangentY * sideSign * 0.74 + wallHit.normalY * 0.26;
                    p.wallHitAngle = Math.atan2(dirY, dirX);
                    p.z = 0;
                }
            }
        }

        if (p.z <= 0 || p.life >= p.maxLife) {
            enforceTokenBoundary(p, rng);

            if (p.isShrapnel) {
                if (p.bounces < p.maxBounces && p.life < p.maxLife) {
                    p.bounces++;
                    p.z = 0.2;
                    p.vz = Math.max(0.8, Math.abs(p.vz) * (0.36 + rng() * 0.14));
                    const speed = Math.hypot(p.vx, p.vy) * 0.46;
                    const bounceAngle = Math.atan2(p.vy, p.vx) + (rng() - 0.5) * 0.65;
                    p.vx = Math.cos(bounceAngle) * speed;
                    p.vy = Math.sin(bounceAngle) * speed;
                    p.vRot = -p.vRot * 0.6;
                    return false;
                }
                return true;
            }

            const speed = Math.hypot(p.vx, p.vy);
            let moveAngle = typeof p.wallHitAngle === "number"
                ? p.wallHitAngle
                : Math.atan2(p.vy, p.vx);
            let fullSmear = p.size * (2.2 + speed * 0.95) * (p.smearFactor || 1.0) * (p.smearLenMult || 1.0);

            if (p.waterZones?.length) {
                const wq = queryWaterAt(p.x, p.y, p.waterZones, p.elevation);
                if (wq) {
                    p.waterQuery = wq;
                    if (wq.inWater) {
                        p.landedInWater = true;
                        p.touchdownX = p.x;
                        p.touchdownY = p.y;
                        p.moveAngle = moveAngle;
                        p.fullSmear = fullSmear;
                        return true;
                    }
                    if (wq.inSwashZone) {
                        p.landedInSwash = true;
                        const diff = Math.atan2(
                            Math.sin(wq.shoreNormalAngle - moveAngle),
                            Math.cos(wq.shoreNormalAngle - moveAngle)
                        );
                        moveAngle += diff * 0.40;
                        if (wq.signedDist >= -6.5) {
                            p.touchdownX = p.x;
                            p.touchdownY = p.y;
                            p.moveAngle = moveAngle;
                            p.fullSmear = fullSmear <= p.size * 1.15 ? 0 : fullSmear;
                            return true;
                        }
                    } else if (wq.inRunoffZone) {
                        p.landedInRunoff = true;
                    }
                }
            }

            if (p.walls?.length && fullSmear > 0) {
                const smearEndX = p.x + Math.cos(moveAngle) * fullSmear;
                const smearEndY = p.y + Math.sin(moveAngle) * fullSmear;
                const smearHit = raycastWallSegments(p.x, p.y, smearEndX, smearEndY, p.walls);
                if (smearHit) {
                    const sideSign = rng() < 0.5 ? -1 : 1;
                    const dirX = smearHit.tangentX * sideSign * 0.72 + smearHit.normalX * 0.28;
                    const dirY = smearHit.tangentY * sideSign * 0.72 + smearHit.normalY * 0.28;
                    moveAngle = Math.atan2(dirY, dirX);
                    const rollEndX = p.x + Math.cos(moveAngle) * fullSmear;
                    const rollEndY = p.y + Math.sin(moveAngle) * fullSmear;
                    const cornerHit = raycastWallSegments(p.x, p.y, rollEndX, rollEndY, p.walls);
                    if (cornerHit) {
                        fullSmear *= Math.max(0, cornerHit.t * 0.85);
                    }
                }
            }

            p.touchdownX = p.x;
            p.touchdownY = p.y;
            p.moveAngle = moveAngle;
            p.fullSmear = fullSmear <= p.size * 1.15 ? 0 : fullSmear;

            if (p.fullSmear === 0) {
                return true;
            }

            p.phase = "smearing";
            p.smearStep = 0;
            p.smearMaxSteps = Math.max(7, Math.min(14, Math.round(7 + speed * 1.4)));
            return false;
        }
        return false;
    }

    if (p.phase === "smearing") {
        p.smearStep += dt;
        return p.smearStep >= p.smearMaxSteps;
    }

    return true;
}

/**
 * Fast-forward a particle to its final resting state synchronously (used for instant F5 refresh bake).
 * @param {Object} p
 * @param {() => number} [rng=Math.random]
 * @returns {Object}
 */
export function fastForwardParticle(p, rng = Math.random) {
    let guard = 0;
    while (!stepParticle(p, rng, 1) && guard < 160) {
        guard++;
    }
    return p;
}

/**
 * Push a landed particle outside its origin token footprint along its radial vector
 * so decals appear cleanly around the token without forming a flat vertical wall,
 * while letting `allowUnderToken` particles rest beneath the token footprint and
 * rolling any wall-impacted particles back away from the wall shadow.
 * @param {Object} p
 * @param {() => number} [rng=Math.random]
 */
export function enforceTokenBoundary(p, rng = Math.random) {
    if (!p.allowUnderToken) {
        const dx = p.x - p.originCx;
        const dy = p.y - p.originCy;
        const distFromCenter = Math.hypot(dx, dy);
        const clearance = typeof p.minClearance === "number"
            ? p.minClearance
            : (p.tokenRadius * (0.84 + rng() * 0.46));

        if (distFromCenter < clearance) {
            const radialAngle = distFromCenter > 0.1
                ? Math.atan2(dy, dx)
                : (Math.hypot(p.vx, p.vy) > 0.1 ? Math.atan2(p.vy, p.vx) : rng() * Math.PI * 2);

            p.x = p.originCx + Math.cos(radialAngle) * clearance;
            p.y = p.originCy + Math.sin(radialAngle) * clearance;
        }
    }

    if (p.walls?.length && typeof p.originCx === "number" && typeof p.originCy === "number") {
        const hit = raycastWallSegments(p.originCx, p.originCy, p.x, p.y, p.walls);
        if (hit) {
            const distToOrigin = Math.hypot(hit.x - p.originCx, hit.y - p.originCy);
            const maxSafeOut = Math.max(5.0, distToOrigin * 0.68);
            const rollDist = Math.min(maxSafeOut, 14.5 + rng() * 10.0);
            const sideSign = rng() < 0.5 ? -1 : 1;
            const latSpread = sideSign * (2.5 + rng() * 13.0);
            const anchorX = hit.x + hit.normalX * Math.min(maxSafeOut, 14.0);
            const anchorY = hit.y + hit.normalY * Math.min(maxSafeOut, 14.0);
            const clampedHit = constrainPointAgainstWalls(
                anchorX,
                anchorY,
                hit.x + hit.normalX * rollDist + hit.tangentX * latSpread,
                hit.y + hit.normalY * rollDist + hit.tangentY * latSpread,
                8.5,
                p.walls
            );
            p.x = clampedHit.x;
            p.y = clampedHit.y;
            const dirX = hit.tangentX * sideSign * 0.74 + hit.normalX * 0.26;
            const dirY = hit.tangentY * sideSign * 0.74 + hit.normalY * 0.26;
            p.wallHitAngle = Math.atan2(dirY, dirX);
        }
    }
}

// ---- Wounded Movement Trail Generators ----------------------------------------

export function rollNextTrailStepDist(trailState, isDry, rng = Math.random) {
    const base = trailState === "neardeath"
        ? (isDry ? 22 : 16)
        : (isDry ? 34 : 27);
    const roll = rng();
    if (roll < 0.30) {
        return base * (0.28 + rng() * 0.35);
    } else if (roll < 0.75) {
        return base * (0.70 + rng() * 0.85);
    }
    return base * (1.55 + rng() * 1.15);
}

export function rollStepsUntilNextSmear(trailState, rng = Math.random) {
    return trailState === "neardeath"
        ? (2 + Math.floor(rng() * 6))
        : (4 + Math.floor(rng() * 7));
}

export function sampleFootprintLateralOffset(tokenRadius, rng = Math.random) {
    const u = (rng() - 0.5) * 2;
    const c = ((rng() - 0.5) + (rng() - 0.5));
    return (u * 0.65 + c * 0.35) * (tokenRadius * 0.66);
}

/**
 * Generate floor stamp specs (growing drag smears, immediate droplets/skids, dry shards, and rest pool)
 * for a wounded token moving along a path of `{x, y}` waypoints.
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {{growingSlices: Array<Object>, immediateSmears: Array<Object>, immediateShards: Array<Object>, immediatePuddles: Array<Object>, waterPlumes: Array<Object>, shoreRunoffs: Array<Object>}}
 */
export function generateTrailSegmentSpecs(opts, rng = Math.random) {
    const {
        points = [],
        tokenRadius = 36,
        trailState = "bloodied",
        palette = PALETTES.humanoid,
        scaleCfg = SCALE_PROFILES.visceral,
        moreBlood = false,
        includeRestPool = false,
        elevation = null
    } = opts;

    const stepDistScale = moreBlood ? 0.44 : 1.0;

    const growingSlices = [];
    const immediateSmears = [];
    const immediateShards = [];
    const immediatePuddles = [];
    const waterPlumes = [];
    const shoreRunoffs = [];
    const shoreSeepages = [];

    if (!trailState || trailState === "none" || points.length < 2) {
        return { growingSlices, immediateSmears, immediateShards, immediatePuddles, waterPlumes, shoreRunoffs, shoreSeepages };
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < points.length; i++) {
        if (points[i].x < minX) minX = points[i].x;
        if (points[i].y < minY) minY = points[i].y;
        if (points[i].x > maxX) maxX = points[i].x;
        if (points[i].y > maxY) maxY = points[i].y;
    }
    const pad = tokenRadius + 120;
    const bounds = {
        minX: minX - pad,
        minY: minY - pad,
        maxX: maxX + pad,
        maxY: maxY + pad
    };
    const walls = opts.walls ?? collectBlockingWallSegments(bounds);
    const waterZones = opts.waterZones ?? collectSceneWaterZones(bounds);

    const isNearDeath = trailState === "neardeath";
    const isDry = palette.material === "dry";

    let accumDist = 0;
    let nextStepDist = rollNextTrailStepDist(trailState, isDry, rng) * stepDistScale;
    let stepsUntilSmear = rollStepsUntilNextSmear(trailState, rng);
    let lastMoveAngle = 0;
    let waterStepIndex = 0;

    for (let segIdx = 0; segIdx < points.length - 1; segIdx++) {
        const p0 = points[segIdx];
        const p1 = points[segIdx + 1];
        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const segDist = Math.hypot(dx, dy);
        if (segDist < 0.5) continue;

        const moveAngle = Math.atan2(dy, dx);
        lastMoveAngle = moveAngle;
        const perp = moveAngle + Math.PI / 2;
        const ux = dx / segDist;
        const uy = dy / segDist;

        let rem = segDist;
        let currX = p0.x;
        let currY = p0.y;
        let maxWaterStepAlongSeg = 0;

        const emitWaterStrideStep = (stepAlongSeg, forceLongSmear = false) => {
            waterStepIndex++;
            const strideSign = (waterStepIndex % 2 === 0 ? 1 : -1) * (rng() < 0.24 ? -1 : 1);
            const wadeLat = strideSign * tokenRadius * (0.14 + Math.pow(rng(), 0.72) * 0.68)
                + (rng() - 0.5) * tokenRadius * 0.30;
            // Bias water droplets forward into the active stride (never behind p0 into the already-vacated square)
            const minForward = Math.min(segDist * 0.78, tokenRadius * 0.38);
            const forwardAlong = Math.max(
                minForward,
                Math.min(segDist + tokenRadius * 0.18, stepAlongSeg + (rng() - 0.22) * tokenRadius * 0.42)
            );
            const rawWx = p0.x + ux * forwardAlong + Math.cos(perp) * wadeLat;
            const rawWy = p0.y + uy * forwardAlong + Math.sin(perp) * wadeLat;
            const clampedW = constrainPointAgainstWalls(currX, currY, rawWx, rawWy, 9.0, walls);
            const wqHere = waterZones.length > 0 ? queryWaterAt(clampedW.x, clampedW.y, waterZones, elevation) : null;
            if (!wqHere?.inWater) return false;

            maxWaterStepAlongSeg = Math.max(maxWaterStepAlongSeg, forwardAlong);
            const stepFrac = Math.max(0, Math.min(1, forwardAlong / Math.max(36, segDist)));
            const baseDelayMs = Math.min(75, Math.round(stepFrac * 55) + Math.round(rng() * 18));

            const sizeRoll = rng();
            let wadeR;
            if (sizeRoll < 0.36) {
                wadeR = (isNearDeath ? 0.75 : 0.65) + rng() * 0.55;
            } else if (sizeRoll < 0.78) {
                wadeR = (isNearDeath ? 1.45 : 1.15) + rng() * (isNearDeath ? 0.85 : 0.65);
            } else {
                wadeR = (isNearDeath ? 2.25 : 1.75) + rng() * (isNearDeath ? 1.15 : 0.85);
            }
            const wadeLen = (forceLongSmear || rng() < 0.32)
                ? (10 + rng() * 14) * scaleCfg.smearLenMult
                : (3 + rng() * 8) * scaleCfg.smearLenMult;
            const kindRoll = forceLongSmear
                ? "wade"
                : (sizeRoll > 0.78 && rng() < 0.5 ? "puddle" : (rng() < 0.38 ? "wade" : "droplet"));
            const wadePalette = {
                ...palette,
                primary: palette.dark ?? palette.primary,
                bright: palette.primary
            };

            waterPlumes.push(createWaterPlumeSpec({
                kind: kindRoll,
                x: clampedW.x,
                y: clampedW.y,
                r: wadeR,
                smearLen: wadeLen,
                angle: moveAngle + Math.PI + (rng() - 0.5) * 1.45,
                waterQuery: wqHere,
                isContactPlume: true,
                opacityScale: isNearDeath ? 0.64 : 0.48,
                dispersionScale: isNearDeath ? 0.58 : 0.44,
                delayMs: baseDelayMs,
                palette: wadePalette,
                color: palette.dark ?? palette.primary
            }, rng));

            // Spawn 1–2 laterally scattered satellite micro-droplets of varied size and angle so
            // water steps never read as a single central row of uniform dots
            const satCount = isNearDeath
                ? (1 + Math.floor(rng() * 2))
                : (rng() < 0.65 ? 1 : 0);
            for (let s = 0; s < satCount; s++) {
                const satSide = (s % 2 === 0 ? -strideSign : strideSign) * (rng() < 0.3 ? -1 : 1);
                const satLat = satSide * tokenRadius * (0.18 + rng() * 0.72) + (rng() - 0.5) * tokenRadius * 0.25;
                const satAlong = Math.max(
                    minForward * 0.85,
                    Math.min(segDist + tokenRadius * 0.22, forwardAlong + (rng() - 0.45) * tokenRadius * 0.65)
                );
                const rawSx = p0.x + ux * satAlong + Math.cos(perp) * satLat;
                const rawSy = p0.y + uy * satAlong + Math.sin(perp) * satLat;
                const clampedSat = constrainPointAgainstWalls(currX, currY, rawSx, rawSy, 8.5, walls);
                const satWq = queryWaterAt(clampedSat.x, clampedSat.y, waterZones, elevation);
                if (!satWq?.inWater) continue;

                const satR = 0.55 + Math.pow(rng(), 1.25) * (isNearDeath ? 1.25 : 0.90);
                const satLen = (2.0 + rng() * 8.0) * scaleCfg.smearLenMult;
                waterPlumes.push(createWaterPlumeSpec({
                    kind: rng() < 0.28 ? "wade" : "droplet",
                    x: clampedSat.x,
                    y: clampedSat.y,
                    r: satR,
                    smearLen: satLen,
                    angle: moveAngle + Math.PI + (rng() - 0.5) * 2.2,
                    waterQuery: satWq,
                    isContactPlume: true,
                    opacityScale: isNearDeath ? 0.48 : 0.36,
                    dispersionScale: isNearDeath ? 0.46 : 0.36,
                    delayMs: baseDelayMs + 10 + Math.round(rng() * 35),
                    palette: wadePalette,
                    color: palette.dark ?? palette.primary
                }, rng));
            }
            return true;
        };

        while (accumDist + rem >= nextStepDist) {
            const stepNeed = nextStepDist - accumDist;
            currX += ux * stepNeed;
            currY += uy * stepNeed;
            rem -= stepNeed;
            accumDist = 0;

            stepsUntilSmear--;
            const triggerLongSmear = stepsUntilSmear <= 0;
            if (triggerLongSmear) {
                stepsUntilSmear = rollStepsUntilNextSmear(trailState, rng);
            }
            nextStepDist = rollNextTrailStepDist(trailState, isDry, rng) * stepDistScale;

            const latOffset = sampleFootprintLateralOffset(tokenRadius, rng);
            const backOffset = tokenRadius * (0.04 + rng() * 0.52);
            const rawDropX = currX - Math.cos(moveAngle) * backOffset + Math.cos(perp) * latOffset;
            const rawDropY = currY - Math.sin(moveAngle) * backOffset + Math.sin(perp) * latOffset;
            const clampedDrop = constrainPointAgainstWalls(currX, currY, rawDropX, rawDropY, 9.0, walls);
            const dropX = clampedDrop.x;
            const dropY = clampedDrop.y;

            if (isDry) {
                const chipR = isNearDeath ? (1.2 + rng() * 1.7) : (0.9 + rng() * 1.1);
                const shapeKind = rng() < 0.5 ? "splinter" : "chunk";
                immediateShards.push({
                    x: dropX,
                    y: dropY,
                    radius: chipR,
                    rot: rng() * Math.PI * 2,
                    poly: createShrapnelPolygon(chipR, palette.dryKind, shapeKind, rng),
                    color: pickPaletteTone(palette, rng),
                    palette,
                    alpha: 0.95
                });

                if (isNearDeath && rng() < 0.65) {
                    const rawGx = dropX + (rng() - 0.5) * 16;
                    const rawGy = dropY + (rng() - 0.5) * 16;
                    const clampedG = constrainPointAgainstWalls(currX, currY, rawGx, rawGy, 8.5, walls);
                    const gr = 0.7 + rng() * 0.85;
                    immediateShards.push({
                        x: clampedG.x,
                        y: clampedG.y,
                        radius: gr,
                        rot: rng() * Math.PI * 2,
                        poly: createShrapnelPolygon(gr, palette.dryKind, "grit", rng),
                        color: palette.dark,
                        palette,
                        alpha: 0.90
                    });
                }
                continue;
            }

            const stepWq = waterZones.length > 0 ? queryWaterAt(currX, currY, waterZones, elevation) : null;
            if (stepWq?.inWater || (waterZones.length > 0 && queryWaterAt(dropX, dropY, waterZones, elevation)?.inWater)) {
                if (emitWaterStrideStep(segDist - rem, triggerLongSmear)) {
                    continue;
                }
            }

            // 1. Occasional Ragged Drag Smear (short scuffs, long drags, broken skip-drags, and multi-streak wipes)
            if (triggerLongSmear) {
                const smearLat = sampleFootprintLateralOffset(tokenRadius, rng);
                const smearBack = tokenRadius * (0.05 + rng() * 0.45);
                const sx = currX - Math.cos(moveAngle) * smearBack + Math.cos(perp) * smearLat;
                const sy = currY - Math.sin(moveAngle) * smearBack + Math.sin(perp) * smearLat;

                const lenRoll = rng();
                let rawLen;
                if (lenRoll < 0.32) {
                    rawLen = isNearDeath ? (16 + rng() * 14) : (14 + rng() * 10);
                } else if (lenRoll < 0.75) {
                    rawLen = isNearDeath ? (30 + rng() * 22) : (24 + rng() * 16);
                } else {
                    rawLen = isNearDeath ? (52 + rng() * 28) : (38 + rng() * 18);
                }
                const dragLen = rawLen * scaleCfg.smearLenMult;

                const yawDrift = (rng() - 0.5) * 0.48;
                const dragAngle = moveAngle + yawDrift;
                const ex = sx + Math.cos(dragAngle) * dragLen;
                const ey = sy + Math.sin(dragAngle) * dragLen;

                const curveSign = rng() < 0.5 ? -1 : 1;
                const arch = curveSign * (rng() * dragLen * 0.16);
                const cx = (sx + ex) * 0.5 + Math.cos(perp) * arch;
                const cy = (sy + ey) * 0.5 + Math.sin(perp) * arch;
                const maxHalfWidth = isNearDeath
                    ? (1.2 + rng() * 2.2)
                    : (1.0 + rng() * 1.3);

                const archetypeRoll = rng();
                if (archetypeRoll < 0.28 && dragLen > 28) {
                    const seg1Len = dragLen * (0.42 + rng() * 0.16);
                    const gapLen = 4 + rng() * 7;
                    const seg2Len = Math.max(10, dragLen - seg1Len - gapLen);

                    const e1x = sx + Math.cos(dragAngle) * seg1Len;
                    const e1y = sy + Math.sin(dragAngle) * seg1Len;
                    const c1x = (sx + e1x) * 0.5 + Math.cos(perp) * (arch * 0.45);
                    const c1y = (sy + e1y) * 0.5 + Math.sin(perp) * (arch * 0.45);

                    const s2x = sx + Math.cos(dragAngle) * (seg1Len + gapLen);
                    const s2y = sy + Math.sin(dragAngle) * (seg1Len + gapLen);
                    const a2 = dragAngle + (rng() - 0.5) * 0.18;
                    const e2x = s2x + Math.cos(a2) * seg2Len;
                    const e2y = s2y + Math.sin(a2) * seg2Len;
                    const c2x = (s2x + e2x) * 0.5 - Math.cos(perp) * (arch * 0.35);
                    const c2y = (s2y + e2y) * 0.5 - Math.sin(perp) * (arch * 0.35);

                    growingSlices.push(buildGrowingSliceSpec({
                        sx, sy, cx: c1x, cy: c1y, ex: e1x, ey: e1y,
                        originX: currX, originY: currY,
                        walls,
                        waterZones,
                        elevation,
                        maxHalfWidth,
                        palette,
                        mistSide: curveSign,
                        includeMist: false,
                        mistDensity: 0,
                        envelopeMode: "smear",
                        delayMs: 0,
                        durationMs: 55
                    }, rng));
                    growingSlices.push(buildGrowingSliceSpec({
                        sx: s2x, sy: s2y, cx: c2x, cy: c2y, ex: e2x, ey: e2y,
                        originX: currX, originY: currY,
                        walls,
                        waterZones,
                        elevation,
                        maxHalfWidth: maxHalfWidth * 0.72,
                        palette,
                        mistSide: -curveSign,
                        includeMist: false,
                        mistDensity: 0,
                        envelopeMode: "smear",
                        delayMs: 35,
                        durationMs: 55
                    }, rng));
                } else {
                    growingSlices.push(buildGrowingSliceSpec({
                        sx, sy, cx, cy, ex, ey,
                        originX: currX, originY: currY,
                        walls,
                        waterZones,
                        elevation,
                        maxHalfWidth,
                        palette,
                        mistSide: curveSign,
                        includeMist: false,
                        mistDensity: 0,
                        envelopeMode: "smear",
                        delayMs: 0,
                        durationMs: 60 + rng() * 55
                    }, rng));

                    if (rng() < (isNearDeath ? 0.55 : 0.35)) {
                        const filSign = rng() < 0.5 ? -1 : 1;
                        const filOffset = filSign * (maxHalfWidth + 1.4 + rng() * 3.5);
                        const alongShift = (rng() - 0.25) * dragLen * 0.35;
                        const fsx = sx + Math.cos(perp) * filOffset + Math.cos(dragAngle) * alongShift;
                        const fsy = sy + Math.sin(perp) * filOffset + Math.sin(dragAngle) * alongShift;
                        const fLen = dragLen * (0.30 + rng() * 0.55);
                        const fAngle = dragAngle + (rng() - 0.5) * 0.16;
                        const fex = fsx + Math.cos(fAngle) * fLen;
                        const fey = fsy + Math.sin(fAngle) * fLen;
                        const fcx = (fsx + fex) * 0.5 + Math.cos(perp) * (arch * 0.5);
                        const fcy = (fsy + fey) * 0.5 + Math.sin(perp) * (arch * 0.5);

                        growingSlices.push(buildGrowingSliceSpec({
                            sx: fsx, sy: fsy, cx: fcx, cy: fcy, ex: fex, ey: fey,
                            originX: currX, originY: currY,
                            walls,
                            waterZones,
                            elevation,
                            maxHalfWidth: maxHalfWidth * (0.32 + rng() * 0.30),
                            palette,
                            mistSide: filSign,
                            includeMist: false,
                            mistDensity: 0,
                            envelopeMode: "smear",
                            delayMs: 10,
                            durationMs: 65
                        }, rng));
                    }
                }
                if (rng() < 0.35) continue;
            }

            // 2. Irregular Drip & Spatter Drops (~58% pure round/multi-lobe vertical blots, ~42% wide-angle flicks)
            const dropProfileRoll = rng();
            const headR = isNearDeath
                ? (0.95 + Math.pow(rng(), 0.85) * 2.6)
                : (0.80 + Math.pow(rng(), 0.90) * 1.6);

            let smearDist = 0;
            if (dropProfileRoll < 0.58) {
                smearDist = 0;
            } else if (dropProfileRoll < 0.86) {
                smearDist = headR * (0.7 + rng() * (isNearDeath ? 1.8 : 1.3)) * scaleCfg.smearLenMult;
            } else {
                smearDist = headR * (2.2 + rng() * (isNearDeath ? 2.8 : 1.8)) * scaleCfg.smearLenMult;
            }

            const smearAngle = clampedDrop.hit ? clampedDrop.hit.normalAngle : (moveAngle + (rng() - 0.5) * 1.35);
            if (isNearDeath && smearDist > headR * 1.2) {
                immediateSmears.push({
                    x: dropX,
                    y: dropY,
                    headR: headR * 1.08,
                    smearDist: smearDist * 0.90,
                    angle: smearAngle,
                    color: palette.primary,
                    palette,
                    alpha: 0.84,
                    withBeads: false
                });
            }
            immediateSmears.push({
                x: dropX,
                y: dropY,
                headR,
                smearDist,
                angle: smearAngle,
                color: pickPaletteTone(palette, rng),
                palette,
                alpha: 0.92,
                withBeads: smearDist > headR * 1.6
            });

            if (smearDist === 0 && headR > 1.6 && rng() < 0.55) {
                const lobeA = rng() * Math.PI * 2;
                const lobeD = headR * (0.45 + rng() * 0.45);
                const clampedLobe = constrainPointAgainstWalls(
                    currX, currY,
                    dropX + Math.cos(lobeA) * lobeD,
                    dropY + Math.sin(lobeA) * lobeD,
                    8.5, walls
                );
                immediateSmears.push({
                    x: clampedLobe.x,
                    y: clampedLobe.y,
                    headR: headR * (0.55 + rng() * 0.30),
                    smearDist: 0,
                    angle: lobeA,
                    color: pickPaletteTone(palette, rng),
                    palette,
                    alpha: 0.90,
                    withBeads: false
                });
            }

            const extraDrops = isNearDeath
                ? Math.floor(rng() * 4)
                : (rng() < 0.45 ? 1 : 0);

            for (let d = 0; d < extraDrops; d++) {
                const rawSx = currX - Math.cos(moveAngle) * (tokenRadius * rng() * 0.55) + Math.cos(perp) * sampleFootprintLateralOffset(tokenRadius, rng);
                const rawSy = currY - Math.sin(moveAngle) * (tokenRadius * rng() * 0.55) + Math.sin(perp) * sampleFootprintLateralOffset(tokenRadius, rng);
                const clampedS = constrainPointAgainstWalls(currX, currY, rawSx, rawSy, 8.5, walls);
                const sr = 0.65 + rng() * (isNearDeath ? 1.65 : 1.1);
                const sTail = rng() < 0.28 ? sr * (1.0 + rng() * 1.8) * scaleCfg.smearLenMult : 0;
                const sAngle = clampedS.hit ? clampedS.hit.normalAngle : (moveAngle + (rng() - 0.5) * 1.5);
                immediateSmears.push({
                    x: clampedS.x,
                    y: clampedS.y,
                    headR: sr,
                    smearDist: sTail,
                    angle: sAngle,
                    color: pickPaletteTone(palette, rng),
                    palette,
                    alpha: 0.86,
                    withBeads: false
                });
            }
        }

        if (!isDry && waterZones.length > 0 && maxWaterStepAlongSeg < segDist - tokenRadius * 0.55) {
            const endWq = queryWaterAt(p1.x, p1.y, waterZones, elevation);
            if (endWq?.inWater) {
                emitWaterStrideStep(segDist * (0.68 + rng() * 0.24), false);
            }
        }

        accumDist += rem;
    }

    for (let i = growingSlices.length - 1; i >= 0; i--) {
        const slice = growingSlices[i];
        if (Array.isArray(slice.wallPool)) {
            immediatePuddles.push(...slice.wallPool);
        } else if (slice.wallPool) {
            immediatePuddles.push(slice.wallPool);
        }
        if (Array.isArray(slice.waterPlumes) && slice.waterPlumes.length > 0) {
            waterPlumes.push(...slice.waterPlumes);
        }
        if (Array.isArray(slice.shoreRunoffs) && slice.shoreRunoffs.length > 0) {
            shoreRunoffs.push(...slice.shoreRunoffs);
        }
        if (Array.isArray(slice.shoreSeepages) && slice.shoreSeepages.length > 0) {
            shoreSeepages.push(...slice.shoreSeepages);
        }
        if (!Array.isArray(slice.spinePts) || slice.spinePts.length < 2) {
            growingSlices.splice(i, 1);
        }
    }

    if (includeRestPool && isNearDeath && !isDry && points.length >= 2) {
        const endPt = points[points.length - 1];
        const perp = lastMoveAngle + Math.PI / 2;
        const latJitter = (rng() - 0.5) * tokenRadius * 0.65;
        const rawPoolX = endPt.x - Math.cos(lastMoveAngle) * (tokenRadius * (0.28 + rng() * 0.28)) + Math.cos(perp) * latJitter;
        const rawPoolY = endPt.y - Math.sin(lastMoveAngle) * (tokenRadius * (0.28 + rng() * 0.28)) + Math.sin(perp) * latJitter;
        const pr = 3.2 + rng() * 2.0;
        const clampedPool = constrainPointAgainstWalls(endPt.x, endPt.y, rawPoolX, rawPoolY, pr * 0.75 + 9.0, walls);
        immediatePuddles.push({
            x: clampedPool.x,
            y: clampedPool.y,
            r: pr,
            angle: clampedPool.hit ? clampedPool.hit.normalAngle : (lastMoveAngle + Math.PI),
            palette
        });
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
                    isContactPlume: true,
                    palette: pud.palette || palette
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
                    swashStain: onWaterLip
                        ? { kind: "puddle", x: pud.x, y: pud.y, r: pud.r, angle: pud.angle }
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
                    palette: pud.palette || palette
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
                    color: sm.color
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
            } else if (wq.inRunoffZone && sm.headR >= 1.1) {
                const runSpec = createShoreRunoffSpec({
                    x: sm.x,
                    y: sm.y,
                    r: sm.headR,
                    angle: sm.angle || 0,
                    waterQuery: wq,
                    palette: sm.palette || palette,
                    color: sm.color
                }, rng);
                if (runSpec) {
                    shoreRunoffs.push(runSpec);
                    if (runSpec.seepageSpec) shoreSeepages.push(runSpec.seepageSpec);
                }
            }
        }
    }

    return { growingSlices, immediateSmears, immediateShards, immediatePuddles, waterPlumes, shoreRunoffs, shoreSeepages };
}
