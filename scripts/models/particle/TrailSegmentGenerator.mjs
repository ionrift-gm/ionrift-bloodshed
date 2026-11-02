/**
 * TrailSegmentGenerator: generates wounded movement trail stamp specifications
 * (growing drag smears, immediate droplets/skids, dry shards, rest pools, and water wade plumes).
 */

import {
    PALETTES,
    SCALE_PROFILES,
    pickPaletteTone
} from "../../data/SplatterProfiles.mjs";
import {
    collectSceneWaterZones,
    queryWaterAt,
    createWaterPlumeSpec,
    createShoreRunoffSpec
} from "../WaterlinePlume.mjs";
import {
    createShrapnelPolygon,
    collectBlockingWallSegments,
    constrainPointAgainstWalls
} from "../SplatterParticle.mjs";
import { buildGrowingSliceSpec } from "./GrowingSliceSpecBuilder.mjs";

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
