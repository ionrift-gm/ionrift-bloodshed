/**
 * RollingSmearBuilder: overlapping tapered smear spots along a bleeding token's path.
 * Every station carries its path distance `s`; the live drawer paints only up to the token.
 */

import { PALETTES } from "../../data/SplatterProfiles.mjs";
import { queryWaterAt } from "../WaterlinePlume.mjs";
import {
    raycastWallSegments,
    constrainPointAgainstWalls
} from "../SplatterParticle.mjs";
import { emitTrailWaterStrideStep } from "./TrailWaterInteractions.mjs";
import { createSpotProfile, rollNextSpotOffset, buildSpotStations, buildSpotDrops } from "./SmearSpotProfile.mjs";

const MIN_SPOT_BLEED = 0.05;
const MAX_SPOTS = 28;

function buildPathSampler(points, walls) {
    const segs = [];
    let totalLen = 0;
    for (let i = 0; i < points.length - 1; i++) {
        const dx = points[i + 1].x - points[i].x;
        const dy = points[i + 1].y - points[i].y;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) continue;
        segs.push({
            x0: points[i].x,
            y0: points[i].y,
            len,
            ux: dx / len,
            uy: dy / len,
            angle: Math.atan2(dy, dx),
            startS: totalLen
        });
        totalLen += len;
    }

    const evalAt = (s) => {
        const clamped = Math.max(0, Math.min(totalLen, s));
        let seg = segs[segs.length - 1];
        for (let i = 0; i < segs.length; i++) {
            if (clamped <= segs[i].startS + segs[i].len) {
                seg = segs[i];
                break;
            }
        }
        const local = Math.max(0, Math.min(seg.len, clamped - seg.startS));
        return {
            x: seg.x0 + seg.ux * local,
            y: seg.y0 + seg.uy * local,
            ux: seg.ux,
            uy: seg.uy,
            nx: -seg.uy,
            ny: seg.ux,
            angle: seg.angle
        };
    };

    // Stop the path at the first blocking wall
    let wallLimit = totalLen;
    if (segs.length && walls.length > 0) {
        const probes = Math.max(8, Math.ceil(totalLen / 6));
        let prev = evalAt(0);
        for (let i = 1; i <= probes; i++) {
            const s = (i / probes) * totalLen;
            const curr = evalAt(s);
            const hit = raycastWallSegments(prev.x, prev.y, curr.x, curr.y, walls);
            if (hit) {
                const prevS = ((i - 1) / probes) * totalLen;
                wallLimit = Math.max(0, prevS + Math.hypot(hit.x - prev.x, hit.y - prev.y) - 6.5);
                break;
            }
            prev = curr;
        }
    }

    return { segs, totalLen, wallLimit, evalAt };
}

function emitWaterStrides(ctx, rng) {
    const { points, tokenRadius, walls, waterZones, elevation, isNearDeath, scaleCfg, palette, waterPlumes } = ctx;
    if (!waterZones.length) return;

    let waterStepIndex = 0;
    let carry = 0;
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

        let along = carry;
        while (along <= segDist) {
            const cx = p0.x + ux * along;
            const cy = p0.y + uy * along;
            if (queryWaterAt(cx, cy, waterZones, elevation)?.inWater) {
                waterStepIndex++;
                emitTrailWaterStrideStep({
                    p0, ux, uy, moveAngle, perp, segDist,
                    currX: cx,
                    currY: cy,
                    stepAlongSeg: along,
                    forceLongSmear: rng() < 0.2,
                    waterStepIndex,
                    tokenRadius,
                    walls,
                    waterZones,
                    elevation,
                    isNearDeath,
                    scaleCfg,
                    palette,
                    waterPlumes
                }, rng);
            }
            along += (isNearDeath ? 14 : 20) * (0.7 + rng() * 0.6);
        }
        carry = along - segDist;
    }
}

/**
 * Build rolling smear specifications for a bleeding fluid token moving along `points`.
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {{rollingSmears: Array<Object>, waterPlumes: Array<Object>, shoreRunoffs: Array<Object>, shoreSeepages: Array<Object>}}
 */
export function buildRollingSmearSpecs(opts, rng = Math.random) {
    const {
        points = [],
        tokenRadius = 36,
        palette = PALETTES.humanoid,
        scaleCfg = { smearLenMult: 1.0 },
        moreBlood = false,
        elevation = null,
        walls = [],
        waterZones = [],
        isDrag = false,
        isNearDeath = false,
        hasExplicitBleed = false,
        startB = 0.5,
        endB = 0.5,
        baseB = 0,
        explicitFadePx = 0,
        includeRestPool = false,
        smearCarry = null
    } = opts;

    const rollingSmears = [];
    const waterPlumes = [];
    const shoreRunoffs = [];
    const shoreSeepages = [];
    const result = { rollingSmears, waterPlumes, shoreRunoffs, shoreSeepages };

    const sampler = buildPathSampler(points, walls);
    if (!sampler.segs.length || sampler.totalLen < 10) return result;

    emitWaterStrides({ points, tokenRadius, walls, waterZones, elevation, isNearDeath, scaleCfg, palette, waterPlumes }, rng);

    const totalLen = sampler.totalLen;
    const resolveBleed = (s) => {
        if (!hasExplicitBleed) return startB;
        if (explicitFadePx > 0) {
            const frac = Math.max(0, 1 - s / explicitFadePx);
            return baseB + (startB - baseB) * frac;
        }
        return startB + (endB - startB) * Math.min(1, s / Math.max(1, totalLen));
    };

    // Paints to the token centre; the next move resumes from `smearCarry`.
    let limit = Math.min(sampler.wallLimit, totalLen);
    if (hasExplicitBleed && explicitFadePx > 0 && baseB <= MIN_SPOT_BLEED && startB > MIN_SPOT_BLEED) {
        limit = Math.min(limit, explicitFadePx * (1 - MIN_SPOT_BLEED / startB));
    }
    if (limit < 8) return result;
    const reachedEnd = limit >= totalLen - 0.5;
    const bledOut = !reachedEnd || resolveBleed(limit) < MIN_SPOT_BLEED;

    const scaleMult = Math.max(0.75, Math.min(1.3, scaleCfg.smearLenMult ?? 1.0)) * (moreBlood ? 1.2 : 1.0);
    const ctx = {
        isDrag,
        tokenRadius,
        scaleMult,
        moreBlood,
        lateralSpread: isDrag ? 0.8 : 1.0,
        lateralSpan: tokenRadius * (isDrag ? 0.55 : 0.5)
    };
    // Bled out or wall-stopped: running spots taper to a point by `limit`.
    const env = { walls, waterZones, elevation, finishS: bledOut ? limit : null };
    const spots = [];

    const carry = (smearCarry && Boolean(smearCarry.drag) === Boolean(isDrag)) ? smearCarry : null;
    if (carry?.dir && typeof carry.dir.x === "number" && typeof carry.dir.y === "number") {
        env.leadDir = { x: carry.dir.x, y: carry.dir.y };
    }
    let prevLat = typeof carry?.prevLat === "number" ? carry.prevLat : null;
    let spotIdx = carry?.idx ?? 0;
    const running = [];
    const pushSpot = (profile, igniteS) => {
        const stations = buildSpotStations(profile, igniteS, limit, sampler, env);
        if (stations.length >= 2) {
            const drops = buildSpotDrops(profile, stations, rng);
            spots.push({ igniteS, endS: igniteS + profile.budgetPx, latNorm: profile.latNorm, w0: profile.w0, tone: profile.tone, stations, lanes: profile.lanes, ...(drops.length ? { drops } : {}) });
        }
        running.push({ profile, igniteS });
    };

    // Resume every spot still running when the previous move ended
    const carriedLive = Array.isArray(carry?.live)
        ? carry.live
        : (carry?.profile && typeof carry.igniteS === "number" ? [{ profile: carry.profile, igniteS: carry.igniteS }] : []);
    for (const item of carriedLive) {
        if (item?.profile && typeof item.igniteS === "number") pushSpot(item.profile, item.igniteS);
    }

    let cursor;
    if (typeof carry?.nextS === "number") cursor = Math.max(0, carry.nextS);
    else if (typeof carry?.gap === "number") cursor = Math.max(0, carry.gap);
    else cursor = isDrag ? 0 : Math.min(limit * 0.2, rng() * tokenRadius * 0.3);

    while (cursor < limit - 4 && spots.length < MAX_SPOTS) {
        const bleed = resolveBleed(cursor);
        if (bleed < MIN_SPOT_BLEED) break;

        const profile = createSpotProfile(ctx, bleed, prevLat, rng);
        prevLat = profile.latNorm;
        pushSpot(profile, cursor);

        // Heavy wounds sometimes smear in two places at once
        if (bleed >= 0.6 && rng() < 0.18) {
            const side = rng() < 0.5 ? -1 : 1;
            const sibLat = Math.max(-ctx.lateralSpread, Math.min(ctx.lateralSpread, profile.latNorm + side * (0.3 + rng() * 0.15)));
            const sib = createSpotProfile(ctx, bleed, null, rng, { latNorm: sibLat, budgetScale: 0.35 + rng() * 0.25, widthScale: 0.55 + rng() * 0.25 });
            pushSpot(sib, Math.min(limit - 4, cursor + rng() * 12));
        }

        cursor += rollNextSpotOffset(isDrag, bleed, profile.budgetPx, rng);
        spotIdx++;
    }

    let smearCarryOut = null;
    if (reachedEnd && !bledOut) {
        const endDir = sampler.evalAt(limit);
        const live = running
            .filter(r => r.igniteS + r.profile.budgetPx > limit + 1)
            .slice(-4)
            .map(r => ({ profile: r.profile, igniteS: Number((r.igniteS - limit).toFixed(2)) }));
        smearCarryOut = {
            drag: isDrag ? 1 : 0,
            prevLat,
            idx: spotIdx,
            dir: { x: Number(endDir.ux.toFixed(3)), y: Number(endDir.uy.toFixed(3)) },
            nextS: Number(Math.max(0, cursor - limit).toFixed(2)),
            ...(live.length ? { live } : {})
        };
    }
    result.smearCarryOut = smearCarryOut;

    let restPool = null;
    // Occasional stop pool; chained moves pool less often to avoid one dot per square
    const restChance = carry ? 0.15 : 0.45;
    if (includeRestPool && resolveBleed(limit) >= 0.35 && rng() < restChance) {
        const end = sampler.evalAt(limit);
        const back = tokenRadius * (0.1 + rng() * 0.35);
        const side = tokenRadius * (rng() - 0.5) * 0.5;
        const tx = end.x - end.ux * back + end.nx * side;
        const ty = end.y - end.uy * back + end.ny * side;
        const pt = walls.length ? constrainPointAgainstWalls(end.x, end.y, tx, ty, 8.0, walls) : { x: tx, y: ty };
        if (!(waterZones.length > 0 && queryWaterAt(pt.x, pt.y, waterZones, elevation)?.inWater)) {
            restPool = {
                s: Number(limit.toFixed(2)),
                x: pt.x,
                y: pt.y,
                r: tokenRadius * (0.09 + rng() * 0.13),
                angle: end.angle + (rng() - 0.5) * 1.2
            };
        }
    }

    if (spots.length > 0 || restPool) {
        rollingSmears.push({
            palette,
            totalPathDist: totalLen,
            clippedDist: limit,
            spots,
            restPool
        });
    }

    return result;
}
