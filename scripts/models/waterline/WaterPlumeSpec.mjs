import {
    WATER_PLUME_DURATION_MS,
    SHORE_RUNOFF_DURATION_MS
} from "../../data/constants.mjs";
import {
    PALETTES,
    pickPaletteTone
} from "../../data/SplatterProfiles.mjs";
import { createShoreSeepageSpec } from "./ShoreSeepageSpec.mjs";

export const RIVULET_SAMPLE_SPACING = 1.5;

/**
 * Create an exaggerated-timeline in-water blood plume specification (`slice`, `crater`, or `droplet`)
 * that blooms on impact, streaks/curls with the water current, and gradually washes away over ~30-50s.
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {Object}
 */
export function createWaterPlumeSpec(opts, rng = Math.random) {
    const {
        kind = "droplet",
        x = 0,
        y = 0,
        r: optR,
        radius: optRadius,
        smearLen = 0,
        angle = 0,
        spinePts = null,
        palette = PALETTES.humanoid,
        waterQuery = null,
        isContactPlume = false,
        opacityScale = 1.0,
        dispersionScale = 1.0,
        delayMs = 0,
        durationMs: explicitDuration
    } = opts;
    const radius = Number(optRadius ?? optR ?? 3.2) || 3.2;

    const wq = waterQuery || {
        inWater: true,
        signedDist: 24,
        shoreX: x - 24,
        shoreY: y,
        shoreNormalX: 1,
        shoreNormalY: 0,
        downBankTangX: 0,
        downBankTangY: 1,
        driftX: Math.cos(angle),
        driftY: Math.sin(angle),
        speed: 0.65,
        swashSurge: 20,
        archetype: "river"
    };

    const rawSpeed = Math.max(0.08, Math.min(2.2, Number(wq.speed || 0.65)));
    const proportionalSpeed = 0.14 + 0.86 * rawSpeed;
    const baseDuration = explicitDuration
        ?? Math.round(WATER_PLUME_DURATION_MS * (0.90 + rng() * 0.26) / Math.pow(Math.max(0.30, proportionalSpeed), 0.25));

    // Proportional subsurface drift distance with wide per-plume variation in length and angle skew
    const archetypeDriftMult = wq.archetype === "river"
        ? 1.12
        : (wq.archetype === "ocean" || wq.archetype === "coast" ? 0.95 : 0.68);
    const maxDriftPx = (16 + 40 * proportionalSpeed) * archetypeDriftMult * (0.52 + Math.pow(rng(), 0.9) * 1.25);
    const driftSkew = (rng() - 0.5) * (kind === "wade" || kind === "droplet" ? 0.68 : 0.46);
    const cosSkew = Math.cos(driftSkew);
    const sinSkew = Math.sin(driftSkew);
    const plumeDriftX = wq.driftX * cosSkew - wq.driftY * sinSkew;
    const plumeDriftY = wq.driftX * sinSkew + wq.driftY * cosSkew;

    let plumeProfile = kind;
    const nodes = [];
    if (kind === "slice" && Array.isArray(spinePts) && spinePts.length >= 2) {
        const stride = Math.max(1, Math.floor(spinePts.length / 10));
        for (let i = 0; i < spinePts.length; i += stride) {
            const pt = spinePts[i];
            const frac = i / Math.max(1, spinePts.length - 1);
            nodes.push({
                x: pt.x,
                y: pt.y,
                originX: pt.x,
                originY: pt.y,
                r: Math.max(1.8, (pt.w || radius) * (1.15 + 0.55 * Math.sin(frac * Math.PI) + (rng() - 0.5) * 0.35)),
                streamRank: frac * (0.45 + rng() * 0.35),
                mobility: 0.34 + frac * 0.68 + (rng() - 0.5) * 0.24,
                curlAmp: (3.2 + rng() * 7.5) * (0.55 + frac * 0.65),
                curlPhase: frac * Math.PI * 2.0 + rng() * 2.2,
                shorePull: Math.max(0, 1 - (pt.signedDist ?? wq.signedDist) / 68) * (8.0 + frac * 12.0 * (0.6 + rng() * 0.8)),
                color: i % 3 === 0 ? palette.dark : pickPaletteTone(palette, rng)
            });
        }
        const lastPt = spinePts[spinePts.length - 1];
        if (nodes.length < 2 || Math.hypot(nodes[nodes.length - 1].x - lastPt.x, nodes[nodes.length - 1].y - lastPt.y) > 2) {
            nodes.push({
                x: lastPt.x,
                y: lastPt.y,
                originX: lastPt.x,
                originY: lastPt.y,
                r: Math.max(1.6, (lastPt.w || radius) * (0.95 + rng() * 0.35)),
                streamRank: 0.55,
                mobility: 0.85 + rng() * 0.30,
                curlAmp: 4.5 + rng() * 5.8,
                curlPhase: Math.PI * 2.0 + rng() * 1.8,
                shorePull: 9.0 + rng() * 6.0,
                color: palette.primary
            });
        }
        // Leading confluence lobes using a deterministic local PRNG so upstream burst particle RNG state is unaffected
        const slashDirX = Math.cos(angle) * 0.22 + plumeDriftX * 0.78 + wq.shoreNormalX * 0.20;
        const slashDirY = Math.sin(angle) * 0.22 + plumeDriftY * 0.78 + wq.shoreNormalY * 0.20;
        const sLen = Math.hypot(slashDirX, slashDirY) || 1;
        const leadUx = slashDirX / sLen;
        const leadUy = slashDirY / sLen;
        const perpUx = -leadUy;
        const perpUy = leadUx;
        let wakeSeed = (Math.floor(Math.abs(lastPt.x * 31 + lastPt.y * 17)) % 2147483646) + 1;
        const wakeRng = () => {
            wakeSeed = (wakeSeed * 48271) % 2147483647;
            return (wakeSeed - 1) / 2147483646;
        };
        const wakeCount = 3;
        for (let wIdx = 1; wIdx <= wakeCount; wIdx++) {
            const wf = wIdx / wakeCount;
            const stepDist = wIdx * Math.max(2.2, radius * (0.75 + wakeRng() * 0.65));
            const latSpread = ((wIdx % 2 === 0 ? 1 : -1) * (0.4 + wakeRng() * 0.9) * Math.max(1.8, radius * 0.75));
            nodes.push({
                x: lastPt.x + leadUx * stepDist + perpUx * latSpread,
                y: lastPt.y + leadUy * stepDist + perpUy * latSpread,
                originX: lastPt.x,
                originY: lastPt.y,
                r: Math.max(1.4, (lastPt.w || radius) * (1.15 - wf * 0.42 + (wakeRng() - 0.5) * 0.22)),
                streamRank: 0.50 + wf * 0.42,
                mobility: 0.68 + wf * 0.52,
                curlAmp: 3.8 + wf * 6.2 + wakeRng() * 4.0,
                curlPhase: Math.PI * (1.0 + wf * 1.3) + wakeRng() * 1.8,
                shorePull: Math.max(0, 1 - (wq.signedDist || 12) / 68) * (9.0 + wf * 10.0),
                color: wIdx === wakeCount ? palette.bright : pickPaletteTone(palette, wakeRng)
            });
        }
    } else if (kind === "crater") {
        const count = 6 + Math.floor(rng() * 4);
        for (let i = 0; i < count; i++) {
            const frac = i / Math.max(1, count - 1);
            const lobeA = angle + (frac - 0.5) * Math.PI * 1.25 + (rng() - 0.5) * 0.48;
            const lobeD = i === 0 ? 0 : radius * (0.22 + rng() * 0.75);
            const flowLead = frac * radius * (0.75 + rng() * 0.85);
            nodes.push({
                x: x + Math.cos(lobeA) * lobeD + plumeDriftX * flowLead,
                y: y + Math.sin(lobeA) * lobeD + plumeDriftY * flowLead,
                originX: x,
                originY: y,
                r: Math.max(2.0, radius * (1.32 - frac * 0.52 + rng() * 0.28)),
                streamRank: frac * (0.65 + rng() * 0.35),
                mobility: 0.26 + frac * (0.65 + rng() * 0.45),
                curlAmp: 3.2 + frac * 7.2 + rng() * 3.8,
                curlPhase: i * 1.25 + rng() * 1.8,
                shorePull: Math.max(0, 1 - (wq.signedDist || 20) / 68) * (8.0 + frac * 11.0),
                color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
            });
        }
    } else {
        // Droplet / wading step / puddle plume: 4 distinct morphological profiles ("bead", "comma",
        // "ribbon", "scatter") seeded from both rng() and spatial coordinates
        const coordMix = Math.abs(Math.imul(Math.round(x * 19), 73856093) ^ Math.imul(Math.round(y * 19), 19349663));
        let pSeed = ((Math.floor(rng() * 2147483645) + 1) ^ (coordMix % 2147483645)) % 2147483646;
        if (pSeed <= 0) pSeed += 2147483645;
        const pRng = () => {
            pSeed = (pSeed * 48271) % 2147483647;
            return (pSeed - 1) / 2147483646;
        };

        const profRoll = pRng();
        if (kind === "wade" || smearLen >= 13) {
            plumeProfile = profRoll < 0.46 ? "ribbon" : (profRoll < 0.76 ? "comma" : "scatter");
        } else if (kind === "puddle") {
            plumeProfile = profRoll < 0.54 ? "scatter" : (profRoll < 0.80 ? "comma" : "ribbon");
        } else if (radius <= 1.45) {
            plumeProfile = profRoll < 0.52 ? "bead" : (profRoll < 0.82 ? "comma" : "scatter");
        } else {
            plumeProfile = profRoll < 0.26
                ? "bead"
                : (profRoll < 0.54 ? "comma" : (profRoll < 0.78 ? "ribbon" : "scatter"));
        }

        const entryBlend = 0.22 + pRng() * 0.42;
        const entryDirX = Math.cos(angle) * entryBlend + plumeDriftX * (1 - entryBlend) + wq.shoreNormalX * (0.08 + pRng() * 0.24);
        const entryDirY = Math.sin(angle) * entryBlend + plumeDriftY * (1 - entryBlend) + wq.shoreNormalY * (0.08 + pRng() * 0.24);
        const eLen = Math.hypot(entryDirX, entryDirY) || 1;
        const ux = entryDirX / eLen;
        const uy = entryDirY / eLen;
        const px = -uy;
        const py = ux;

        if (plumeProfile === "bead") {
            const nodeCount = radius < 1.25 ? 2 : (2 + Math.floor(pRng() * 2));
            const step = Math.max(0.75, radius * (0.28 + pRng() * 0.42));
            for (let i = 0; i < nodeCount; i++) {
                const frac = i / Math.max(1, nodeCount - 1);
                const lobeAngle = angle + (pRng() - 0.5) * Math.PI * 1.4;
                const d = i === 0 ? 0 : step * (0.65 + pRng() * 0.75);
                nodes.push({
                    x: x + Math.cos(lobeAngle) * d + ux * (frac * step * 0.45),
                    y: y + Math.sin(lobeAngle) * d + uy * (frac * step * 0.45),
                    originX: x,
                    originY: y,
                    r: Math.max(0.70, radius * (0.82 + pRng() * 0.44 - frac * 0.22)),
                    streamRank: frac * (0.28 + pRng() * 0.25),
                    mobility: 0.22 + frac * 0.38 + pRng() * 0.22,
                    curlAmp: (1.2 + pRng() * 2.8) * (0.6 + frac * 0.5),
                    curlPhase: pRng() * Math.PI * 2,
                    shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (5.5 + frac * 6.0),
                    color: i === 0 ? pickPaletteTone(palette, pRng) : palette.dark
                });
            }
        } else if (plumeProfile === "comma") {
            const nodeCount = 3 + Math.floor(pRng() * 3);
            const curveSign = pRng() < 0.5 ? -1 : 1;
            const totalTurn = curveSign * (0.65 + pRng() * 1.05);
            const baseReach = Math.max(radius * 1.8, Math.min(24, (smearLen || radius * 2.8) * (0.55 + pRng() * 0.55)));
            const baseHeading = Math.atan2(uy, ux) + (pRng() - 0.5) * 0.45;
            let cx = x;
            let cy = y;
            for (let i = 0; i < nodeCount; i++) {
                const frac = i / Math.max(1, nodeCount - 1);
                if (i > 0) {
                    const segLen = (baseReach / Math.max(1, nodeCount - 1)) * (0.72 + pRng() * 0.52);
                    const theta = baseHeading + totalTurn * Math.pow(frac, 0.85);
                    cx += Math.cos(theta) * segLen;
                    cy += Math.sin(theta) * segLen;
                }
                const swell = i === 1 ? 1.18 : (1.12 - frac * 0.52);
                nodes.push({
                    x: cx,
                    y: cy,
                    originX: x,
                    originY: y,
                    r: Math.max(0.80, radius * (swell + (pRng() - 0.5) * 0.26)),
                    streamRank: frac * (0.58 + pRng() * 0.35),
                    mobility: 0.24 + frac * (0.62 + pRng() * 0.42),
                    curlAmp: (2.4 + frac * 5.8) * (0.65 + pRng() * 0.70),
                    curlPhase: frac * Math.PI * 1.6 + pRng() * Math.PI * 2,
                    shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (6.5 + frac * 9.5),
                    color: i === 0 ? palette.dark : pickPaletteTone(palette, pRng)
                });
            }
        } else if (plumeProfile === "ribbon") {
            const nodeCount = 4 + Math.floor(pRng() * 4);
            const totalLen = Math.max(radius * 2.5, Math.min(34, (smearLen || radius * 3.8) * (0.68 + pRng() * 0.68)));
            const waveSign = pRng() < 0.5 ? -1 : 1;
            const waveFreq = 1.15 + pRng() * 1.25;
            const waveAmp = Math.max(1.4, radius * (0.55 + pRng() * 0.95));
            for (let i = 0; i < nodeCount; i++) {
                const frac = i / Math.max(1, nodeCount - 1);
                const along = Math.pow(frac, 0.92) * totalLen;
                const lat = waveSign * Math.sin(frac * Math.PI * waveFreq) * waveAmp + (pRng() - 0.5) * radius * 0.55;
                const beadMod = 0.74 + 0.42 * Math.sin(frac * Math.PI * 2.2 + pRng() * 2.0);
                nodes.push({
                    x: x + ux * along + px * lat,
                    y: y + uy * along + py * lat,
                    originX: x,
                    originY: y,
                    r: Math.max(0.75, radius * (1.16 - frac * 0.48) * beadMod),
                    streamRank: frac * (0.72 + pRng() * 0.35),
                    mobility: 0.20 + frac * (0.75 + pRng() * 0.45),
                    curlAmp: (2.6 + frac * 6.8) * (0.65 + pRng() * 0.75),
                    curlPhase: frac * Math.PI * 2.1 + pRng() * Math.PI * 2,
                    shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (7.0 + frac * 11.0),
                    color: i % 2 === 0 ? pickPaletteTone(palette, pRng) : palette.dark
                });
            }
        } else {
            // "scatter": ragged burst / forked sub-lobes that fan out and drift apart
            const nodeCount = 3 + Math.floor(pRng() * 4);
            const baseHeading = Math.atan2(uy, ux);
            for (let i = 0; i < nodeCount; i++) {
                const frac = i / Math.max(1, nodeCount - 1);
                const splayAngle = baseHeading + (pRng() - 0.5) * Math.PI * 1.35;
                const dist = i === 0
                    ? radius * (pRng() * 0.35)
                    : (radius * (0.65 + pRng() * 1.85) + (smearLen || 0) * 0.24 * pRng());
                nodes.push({
                    x: x + Math.cos(splayAngle) * dist,
                    y: y + Math.sin(splayAngle) * dist,
                    originX: x,
                    originY: y,
                    r: Math.max(0.75, radius * (i === 0 ? (0.95 + pRng() * 0.42) : (0.48 + pRng() * 0.68))),
                    streamRank: frac * (0.55 + pRng() * 0.45),
                    mobility: 0.24 + pRng() * 0.82,
                    curlAmp: 2.0 + pRng() * 6.2,
                    curlPhase: pRng() * Math.PI * 2,
                    shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (6.0 + pRng() * 9.5),
                    color: i === 0 ? palette.dark : pickPaletteTone(palette, pRng)
                });
            }
        }
    }

    return {
        animKind: "waterPlume",
        plumeKind: kind,
        plumeProfile,
        isContactPlume: Boolean(isContactPlume),
        zoneId: wq.zoneId ?? wq.zone?.id ?? null,
        archetype: wq.archetype ?? "river",
        x,
        y,
        radius,
        palette,
        nodes,
        driftX: plumeDriftX,
        driftY: plumeDriftY,
        shoreNormalX: wq.shoreNormalX,
        shoreNormalY: wq.shoreNormalY,
        downBankTangX: wq.downBankTangX,
        downBankTangY: wq.downBankTangY,
        shoreX: wq.shoreX,
        shoreY: wq.shoreY,
        signedDist: wq.signedDist,
        speed: rawSpeed,
        maxDriftPx,
        curlFreq: (0.42 + 0.52 * proportionalSpeed) * (0.85 + rng() * 0.30),
        waveCycles: (0.90 + 1.25 * proportionalSpeed) * (0.85 + rng() * 0.30),
        swashAmp: Math.min(10, (wq.swashSurge || 18) * 0.30),
        hasImpactRing: !isContactPlume && radius >= 2.2 && (kind === "crater" || ((Math.round(Math.abs(x * 7 + y * 13)) % 3) !== 0)),
        opacityScale: Math.max(0.08, Math.min(1.5, Number(opacityScale) || 1.0)),
        dispersionScale: Math.max(0.18, Math.min(1.5, Number(dispersionScale) || 1.0)),
        delayMs,
        durationMs: baseDuration
    };
}

/**
 * Evaluate the advected world positions, diffused radii, and wash-out opacity of a water plume
 * at normalized `progress` in `[0, 1]`.
 * @param {Object} plume
 * @param {number} progress
 * @returns {{alpha: number, haloAlpha: number, coreAlpha: number, points: Array<{x: number, y: number, s: number, r: number, haloR: number, color: number}>, ringRadius: number, ringAlpha: number}}
 */
export function evaluateWaterPlumeAtProgress(plume, progress) {
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    const isContact = Boolean(plume.isContactPlume);
    const opScale = Math.max(0.08, Math.min(1.5, Number(plume.opacityScale ?? 1.0)));
    const dispScale = Math.max(0.18, Math.min(1.5, Number(plume.dispersionScale ?? 1.0)));

    const tweenIn = Math.min(1, p / 0.042);
    const bloomEnv = isContact
        ? Math.pow(tweenIn, 1.15)
        : (0.86 + 0.14 * Math.min(1, p / 0.008));
    const washRemain = p < 0.32
        ? 1.0
        : Math.pow(Math.max(0, 1 - (p - 0.32) / 0.68), 1.48);
    const alpha = bloomEnv * washRemain * opScale;

    const driftProgress = Math.pow(p, 0.88);
    const radiusScale = isContact
        ? (Math.pow(tweenIn, 0.72) * (1.0 + 1.35 * dispScale * Math.pow(p, 0.78)))
        : (1.0 + 1.55 * dispScale * Math.pow(p, 0.78));
    const spreadEnv = isContact
        ? Math.pow(tweenIn, 0.78)
        : (plume.plumeKind === "slice"
            ? (0.55 + 0.45 * Math.min(1, Math.pow(p / 0.025, 0.70)))
            : (0.35 + 0.65 * Math.min(1, Math.pow(p / 0.035, 0.65))));

    const perpX = -plume.driftY;
    const perpY = plume.driftX;
    const waveSlosh = Math.sin(p * Math.PI * 2 * (plume.waveCycles || 2)) * (plume.swashAmp || 4) * Math.min(1, p * 3);

    const points = [];
    const nodes = plume.nodes || [];
    const lastIdx = Math.max(1, nodes.length - 1);
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const sNorm = i / lastIdx;
        const rank = n.streamRank ?? sNorm;
        const streamStretch = (rank - 0.15) * (plume.radius || 3.2) * 1.45 * Math.pow(p, 0.72);
        const travel = plume.maxDriftPx * driftProgress * (n.mobility ?? 1.0) + streamStretch;
        const curl = Math.sin(p * Math.PI * (plume.curlFreq || 0.8) * 2 + (n.curlPhase || 0))
            * (n.curlAmp || 4.5)
            * Math.pow(p, 0.70);
        const offshorePull = (n.shorePull || 0) * Math.pow(p, 0.82) + waveSlosh * 0.32;

        const ox = n.originX ?? n.x;
        const oy = n.originY ?? n.y;
        const baseX = ox + (n.x - ox) * spreadEnv;
        const baseY = oy + (n.y - oy) * spreadEnv;

        let nx = baseX + plume.driftX * travel + perpX * curl + plume.shoreNormalX * offshorePull;
        let ny = baseY + plume.driftY * travel + perpY * curl + plume.shoreNormalY * offshorePull;

        if (typeof plume.shoreX === "number" && typeof plume.shoreY === "number") {
            const relX = nx - plume.shoreX;
            const relY = ny - plume.shoreY;
            const projShore = relX * plume.shoreNormalX + relY * plume.shoreNormalY;
            if (projShore < 3.5) {
                const push = 3.5 - projShore;
                nx += plume.shoreNormalX * push;
                ny += plume.shoreNormalY * push;
            }
        }

        const rScaled = n.r * radiusScale;
        const haloMult = (1.65 + 0.90 * dispScale) + p * (1.15 * dispScale);
        points.push({
            x: nx,
            y: ny,
            s: sNorm,
            r: rScaled,
            haloR: rScaled * haloMult,
            color: n.color ?? plume.palette?.primary ?? 0x7A0912
        });
    }

    const ringProgress = Math.min(1, p / 0.09);
    const ringRadius = plume.hasImpactRing && ringProgress < 1
        ? plume.radius * (1.2 + 3.4 * Math.pow(ringProgress, 0.65))
        : 0;
    const ringAlpha = ringRadius > 0
        ? (1 - ringProgress) * 0.34 * bloomEnv
        : 0;

    return {
        alpha,
        coreAlpha: 0.56 * alpha * Math.pow(Math.max(0, 1 - p * 0.58), 1.3),
        haloAlpha: 0.24 * alpha,
        points,
        ringProgress,
        ringRadius,
        ringAlpha
    };
}

/**
 * Create a shoreline bank runoff & swash wave-washing specification for blood that lands
 * on the bank near the waterline (`-runoffMargin <= signedDist <= 0`).
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {Object|null}
 */
export function createShoreRunoffSpec(opts, rng = Math.random) {
    const {
        x,
        y,
        r: optR,
        radius: optRadius,
        palette = PALETTES.humanoid,
        waterQuery,
        swashStain = null,
        delayMs = 0,
        durationMs: explicitDuration
    } = opts;
    const radius = Number(optRadius ?? optR ?? 2.8) || 2.8;

    if (!waterQuery || waterQuery.inWater) return null;
    const bankDist = Math.max(1.5, -waterQuery.signedDist);
    if (bankDist > (waterQuery.runoffMargin || 64)) return null;

    const nx = waterQuery.shoreNormalX;
    const ny = waterQuery.shoreNormalY;
    const tx = waterQuery.downBankTangX;
    const ty = waterQuery.downBankTangY;

    const rivuletCount = radius >= 3.6 && bankDist <= 42 ? 2 : 1;
    const rivulets = [];
    const tangFlowAlign = Math.abs((waterQuery.driftX || 0) * tx + (waterQuery.driftY || 0) * ty);

    for (let rIdx = 0; rIdx < rivuletCount; rIdx++) {
        const startLat = rIdx === 0 ? 0 : ((rng() < 0.5 ? -1 : 1) * Math.min(8, radius * 0.9));
        const sx = x + tx * startLat;
        const sy = y + ty * startLat;
        const totalLen = bankDist + 5.0 + rng() * 4.0;
        const segSteps = Math.max(8, Math.min(72, Math.ceil(totalLen / RIVULET_SAMPLE_SPACING)));
        const pts = [];
        const dryPts = [];
        const phase = rng() * Math.PI * 2;
        const driftTang = (0.12 + 0.35 * tangFlowAlign + rng() * 0.16) * bankDist;

        for (let s = 0; s <= segSteps; s++) {
            const t = s / segSteps;
            const along = totalLen * t;
            const meander = Math.sin(t * Math.PI * 1.8 + phase) * Math.min(3.5, bankDist * 0.12) * Math.sin(t * Math.PI);
            const tangShift = driftTang * Math.pow(t, 1.35) + meander;
            const px = sx + nx * along + tx * tangShift;
            const py = sy + ny * along + ty * tangShift;
            const localSignedDist = waterQuery.signedDist + along;
            const inSwash = localSignedDist > -(waterQuery.swashMargin * 0.78);
            const w = Math.max(0.55, Math.min(2.1, radius * 0.36) * (1.0 - t * 0.38 + 0.18 * Math.sin(t * Math.PI)));

            const ptObj = { x: px, y: py, w, t, signedDist: localSignedDist, inSwash };
            pts.push(ptObj);

            if (!inSwash) {
                dryPts.push(ptObj);
            }
        }

        const entryPt = pts[pts.length - 1];
        rivulets.push({
            pts,
            dryPts,
            entryX: entryPt.x,
            entryY: entryPt.y,
            headR: Math.max(0.85, Math.min(2.2, radius * 0.42)),
            staggerFrac: rIdx * 0.04
        });
    }

    const durationMs = explicitDuration
        ?? Math.round(SHORE_RUNOFF_DURATION_MS * (0.90 + rng() * 0.25));
    const creepFrac = 0.036 + rng() * 0.024;
    const arrivalDelayMs = delayMs + Math.round(durationMs * creepFrac);

    const primaryEntry = rivulets[0];
    const contactPlume = createWaterPlumeSpec({
        kind: "droplet",
        x: primaryEntry.entryX + nx * (3.0 + rng() * 3.0),
        y: primaryEntry.entryY + ny * (3.0 + rng() * 3.0),
        radius: Math.max(1.4, radius * (0.48 + rng() * 0.45)),
        angle: Math.atan2(ny * 0.38 + waterQuery.driftY * 0.62, nx * 0.38 + waterQuery.driftX * 0.62) + (rng() - 0.5) * 0.45,
        palette,
        isContactPlume: true,
        waterQuery: {
            ...waterQuery,
            inWater: true,
            signedDist: 6.0
        }
    }, rng);

    const seepageSpec = createShoreSeepageSpec({
        shoreX: primaryEntry.entryX - nx * 2.0,
        shoreY: primaryEntry.entryY - ny * 2.0,
        radius: Math.max(1.5, radius * (0.55 + rng() * 0.85)),
        palette,
        waterQuery,
        delayMs: arrivalDelayMs
    }, rng);

    return {
        animKind: "shoreRunoff",
        zoneId: waterQuery.zoneId ?? waterQuery.zone?.id ?? null,
        x,
        y,
        radius,
        palette,
        rivulets,
        contactPlume,
        seepageSpec,
        swashStain,
        creepFrac,
        shoreNormalX: nx,
        shoreNormalY: ny,
        shoreNormal: { x: nx, y: ny },
        downBankTangX: tx,
        downBankTangY: ty,
        downBankTang: { x: tx, y: ty },
        driftX: waterQuery.driftX,
        driftY: waterQuery.driftY,
        swashMargin: waterQuery.swashMargin,
        signedDist: waterQuery.signedDist,
        waveCycles: 4 + Math.floor(rng() * 3),
        dryBankBaked: false,
        delayMs,
        durationMs
    };
}
