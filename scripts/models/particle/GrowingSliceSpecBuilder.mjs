/**
 * GrowingSliceSpecBuilder: builds spine geometry and progressive satellites for
 * 0.10s growing floor slices, piercing exit jets, and ragged trail drag smears.
 */

import { SLICE_GROW_DURATION_MS } from "../../data/constants.mjs";
import {
    PALETTES,
    pickPaletteTone
} from "../../data/SplatterProfiles.mjs";
import {
    queryWaterAt,
    createWaterPlumeSpec,
    createShoreRunoffSpec,
    createShoreSeepageSpec
} from "../WaterlinePlume.mjs";
import {
    raycastWallSegments,
    constrainPointAgainstWalls
} from "../SplatterParticle.mjs";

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
        if (envelopeMode === "departureSmear") {
            // Wide rounded pickup blot on the wound/origin side (t = 0..0.10) tapering into a frayed directional tip at t = 1.0
            const headCap = t < 0.10 ? (0.42 + 0.58 * Math.sqrt(t / 0.10)) : 1.0;
            const forwardDecay = Math.pow(1 - Math.max(0, t - 0.10) / 0.90, 0.85);
            const friction = Math.max(0.22, 0.78 + 0.28 * Math.sin(t * Math.PI * freq1 + phase) + 0.18 * Math.cos(t * Math.PI * freq2 - phase));
            w = Math.max(0.22, maxHalfWidth * headCap * Math.max(0.08, forwardDecay) * friction);
        } else if (envelopeMode === "smear") {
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
