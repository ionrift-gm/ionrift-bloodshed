/**
 * TrailSegmentGenerator: builds floor stamps for a wounded token moving along a path.
 * Fluid creatures leave rolling smears (see RollingSmearBuilder); dry creatures shed shrapnel chips.
 */

import {
    PALETTES,
    SCALE_PROFILES,
    pickPaletteTone
} from "../../data/SplatterProfiles.mjs";
import { collectSceneWaterZones } from "../WaterlinePlume.mjs";
import {
    createShrapnelPolygon,
    collectBlockingWallSegments,
    constrainPointAgainstWalls
} from "../SplatterParticle.mjs";
import { buildRollingSmearSpecs } from "./RollingSmearBuilder.mjs";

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

function emptySpecs() {
    return {
        growingSlices: [],
        rollingSmears: [],
        immediateSmears: [],
        immediateShards: [],
        immediatePuddles: [],
        waterPlumes: [],
        shoreRunoffs: [],
        shoreSeepages: []
    };
}

function buildDryShardTrail({ points, tokenRadius, trailState, palette, walls, startB, hasExplicitBleed, resolveBleedAt, stepDistScale }, rng) {
    const shards = [];
    const isNearDeath = trailState === "neardeath";
    let accum = 0;
    let nextStep = rollNextTrailStepDist(trailState, true, rng) * stepDistScale;
    let pathBefore = 0;

    for (let i = 0; i < points.length - 1; i++) {
        const p0 = points[i];
        const p1 = points[i + 1];
        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const segDist = Math.hypot(dx, dy);
        if (segDist < 0.5) continue;
        const ux = dx / segDist;
        const uy = dy / segDist;
        const moveAngle = Math.atan2(dy, dx);
        const perp = moveAngle + Math.PI / 2;

        let rem = segDist;
        let currX = p0.x;
        let currY = p0.y;
        while (accum + rem >= nextStep) {
            const need = nextStep - accum;
            currX += ux * need;
            currY += uy * need;
            rem -= need;
            accum = 0;
            nextStep = rollNextTrailStepDist(trailState, true, rng) * stepDistScale;

            const localBleed = resolveBleedAt(pathBefore + (segDist - rem));
            if (hasExplicitBleed && localBleed < 0.05) return shards;

            const lat = sampleFootprintLateralOffset(tokenRadius, rng);
            const back = tokenRadius * (0.04 + rng() * 0.52);
            const drop = constrainPointAgainstWalls(
                currX, currY,
                currX - Math.cos(moveAngle) * back + Math.cos(perp) * lat,
                currY - Math.sin(moveAngle) * back + Math.sin(perp) * lat,
                9.0, walls
            );
            const chipR = hasExplicitBleed
                ? (0.75 + localBleed * 0.55 + rng() * (0.85 + localBleed * 0.95))
                : (isNearDeath ? (1.2 + rng() * 1.7) : (0.9 + rng() * 1.1));
            shards.push({
                x: drop.x,
                y: drop.y,
                radius: chipR,
                rot: rng() * Math.PI * 2,
                poly: createShrapnelPolygon(chipR, palette.dryKind, rng() < 0.5 ? "splinter" : "chunk", rng),
                color: pickPaletteTone(palette, rng),
                palette,
                alpha: 0.95
            });

            const gritChance = hasExplicitBleed ? (localBleed >= 0.45 ? 0.65 : 0) : (isNearDeath ? 0.65 : 0);
            if (gritChance > 0 && rng() < gritChance) {
                const along = Math.min(rem, (rng() - 0.5) * 14);
                const side = (rng() - 0.5) * 14;
                const grit = constrainPointAgainstWalls(
                    currX, currY,
                    drop.x + ux * along + Math.cos(perp) * side,
                    drop.y + uy * along + Math.sin(perp) * side,
                    8.5, walls
                );
                const gr = 0.7 + rng() * 0.85;
                shards.push({
                    x: grit.x,
                    y: grit.y,
                    radius: gr,
                    rot: rng() * Math.PI * 2,
                    poly: createShrapnelPolygon(gr, palette.dryKind, "grit", rng),
                    color: palette.dark,
                    palette,
                    alpha: 0.90
                });
            }
        }
        accum += rem;
        pathBefore += segDist;
    }
    return shards;
}

/**
 * Generate floor stamp specs for a wounded token moving along `{x, y}` waypoints.
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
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
        elevation = null,
        bleedStart,
        bleedEnd,
        baselineBleed,
        fadeDistPx,
        freshDeparture = false,
        isDrag = false,
        smearCarry = null
    } = opts;

    const specs = emptySpecs();
    if (!trailState || trailState === "none" || points.length < 2) return specs;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
    }
    const pad = tokenRadius + 120;
    const bounds = { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
    const walls = opts.walls ?? collectBlockingWallSegments(bounds);
    const waterZones = opts.waterZones ?? collectSceneWaterZones(bounds);

    const isNearDeath = trailState === "neardeath";
    const isDry = palette.material === "dry";
    const hasExplicitBleed = typeof bleedStart === "number" && Number.isFinite(bleedStart);
    const legacyBleed = trailState === "downed"
        ? 0.85
        : (isNearDeath ? 0.62 : (trailState === "fresh" ? 0.65 : 0.32));
    const startB = hasExplicitBleed ? Math.max(0, Math.min(1, bleedStart)) : legacyBleed;
    const endB = (typeof bleedEnd === "number" && Number.isFinite(bleedEnd)) ? Math.max(0, Math.min(1, bleedEnd)) : startB;
    const baseB = (typeof baselineBleed === "number" && Number.isFinite(baselineBleed)) ? Math.max(0, Math.min(1, baselineBleed)) : 0;
    const explicitFadePx = (typeof fadeDistPx === "number" && Number.isFinite(fadeDistPx) && fadeDistPx > 0) ? fadeDistPx : 0;

    if (isDry) {
        let totalPathDist = 0;
        for (let i = 1; i < points.length; i++) {
            totalPathDist += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
        }
        const resolveBleedAt = (d) => {
            if (!hasExplicitBleed) return startB;
            if (explicitFadePx > 0) return baseB + (startB - baseB) * Math.max(0, 1 - d / explicitFadePx);
            return totalPathDist > 0 ? startB + (endB - startB) * Math.min(1, d / totalPathDist) : startB;
        };
        specs.immediateShards = buildDryShardTrail({
            points, tokenRadius, trailState, palette, walls, startB, hasExplicitBleed, resolveBleedAt,
            stepDistScale: moreBlood ? 0.44 : 1.0
        }, rng);
        return specs;
    }

    const built = buildRollingSmearSpecs({
        points,
        tokenRadius,
        palette,
        scaleCfg,
        moreBlood,
        elevation,
        walls,
        waterZones,
        isDrag,
        isNearDeath,
        hasExplicitBleed,
        startB,
        endB,
        baseB,
        explicitFadePx,
        includeRestPool,
        smearCarry
    }, rng);

    specs.rollingSmears = built.rollingSmears;
    specs.waterPlumes = built.waterPlumes;
    specs.shoreRunoffs = built.shoreRunoffs;
    specs.shoreSeepages = built.shoreSeepages;
    specs.smearCarryOut = built.smearCarryOut ?? null;
    return specs;
}
