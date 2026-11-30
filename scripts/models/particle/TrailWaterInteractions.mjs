/**
 * TrailWaterInteractions: builds water-stride contact plumes for tokens wading through water.
 */

import {
    queryWaterAt,
    createWaterPlumeSpec
} from "../WaterlinePlume.mjs";
import { constrainPointAgainstWalls } from "../SplatterParticle.mjs";

export function emitTrailWaterStrideStep({
    p0, ux, uy, moveAngle, perp, segDist,
    currX, currY, stepAlongSeg, forceLongSmear = false,
    waterStepIndex, tokenRadius, walls, waterZones, elevation,
    isNearDeath, scaleCfg, palette, waterPlumes
}, rng) {
    const strideSign = (waterStepIndex % 2 === 0 ? 1 : -1) * (rng() < 0.24 ? -1 : 1);
    const wadeLat = strideSign * tokenRadius * (0.14 + Math.pow(rng(), 0.72) * 0.68)
        + (rng() - 0.5) * tokenRadius * 0.30;
    const minForward = Math.min(segDist * 0.78, tokenRadius * 0.38);
    const forwardAlong = Math.max(
        minForward,
        Math.min(segDist + tokenRadius * 0.18, stepAlongSeg + (rng() - 0.22) * tokenRadius * 0.42)
    );
    const rawWx = p0.x + ux * forwardAlong + Math.cos(perp) * wadeLat;
    const rawWy = p0.y + uy * forwardAlong + Math.sin(perp) * wadeLat;
    const clampedW = constrainPointAgainstWalls(currX, currY, rawWx, rawWy, 9.0, walls);
    const wqHere = waterZones.length > 0 ? queryWaterAt(clampedW.x, clampedW.y, waterZones, elevation) : null;
    if (!wqHere?.inWater) {
        return { emitted: false, forwardAlong: 0 };
    }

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

    return { emitted: true, forwardAlong };
}
