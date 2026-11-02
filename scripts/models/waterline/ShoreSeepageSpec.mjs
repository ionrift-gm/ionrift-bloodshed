import { SHORE_SEEPAGE_DURATION_MS } from "../../data/constants.mjs";
import {
    PALETTES,
    pickPaletteTone
} from "../../data/SplatterProfiles.mjs";

/**
 * Create a persistent shoreline blood seepage specification at a shoreline blood connection
 * `(shoreX, shoreY)` where permanent dry-land blood meets the water's edge.
 * @param {Object} opts
 * @param {() => number} [parentRng=Math.random]
 * @returns {Object|null}
 */
export function createShoreSeepageSpec(opts, parentRng = Math.random) {
    const {
        shoreX,
        shoreY,
        x,
        y,
        r: optR,
        radius: optRadius,
        palette = PALETTES.humanoid,
        waterQuery,
        delayMs = 450,
        durationMs: explicitDuration
    } = opts;

    if (!waterQuery) return null;
    const sx = typeof shoreX === "number" ? shoreX : (waterQuery.shoreX ?? x ?? 0);
    const sy = typeof shoreY === "number" ? shoreY : (waterQuery.shoreY ?? y ?? 0);

    const coordHash = Math.abs(Math.imul(Math.round(sx * 13), 73856093) ^ Math.imul(Math.round(sy * 13), 19349663));
    let subSeed = ((Math.floor(parentRng() * 2147483645) + 1) ^ (coordHash % 2147483645)) % 2147483646;
    if (subSeed <= 0) subSeed += 2147483645;
    const rng = () => {
        subSeed = (subSeed * 48271) % 2147483647;
        return (subSeed - 1) / 2147483646;
    };

    const rawRadius = Number(optRadius ?? optR ?? 3.4) || 3.4;
    const sizeVariance = 0.58 + Math.pow(rng(), 1.15) * 1.12;
    const radius = Math.max(1.5, Math.min(11.5, rawRadius * sizeVariance));

    const nx = waterQuery.shoreNormalX ?? 1;
    const ny = waterQuery.shoreNormalY ?? 0;
    const tx = waterQuery.downBankTangX ?? -ny;
    const ty = waterQuery.downBankTangY ?? nx;
    const driftX = waterQuery.driftX ?? tx;
    const driftY = waterQuery.driftY ?? ty;
    const rawSpeed = Math.max(0.08, Math.min(2.2, Number(waterQuery.speed || 0.65)));
    const proportionalSpeed = 0.14 + 0.86 * rawSpeed;

    const profileRoll = rng();
    const profileKind = profileRoll < 0.28
        ? "tendril"
        : (profileRoll < 0.54 ? "forked" : (profileRoll < 0.80 ? "billow" : "littoral"));

    let reachMult = 1.0;
    let offshoreMult = 1.0;
    let spreadMult = 1.0;
    if (profileKind === "tendril") {
        reachMult = 1.38 + rng() * 0.85;
        offshoreMult = 0.78 + rng() * 0.52;
        spreadMult = 0.52 + rng() * 0.38;
    } else if (profileKind === "forked") {
        reachMult = 0.92 + rng() * 0.72;
        offshoreMult = 0.88 + rng() * 0.68;
        spreadMult = 1.30 + rng() * 0.65;
    } else if (profileKind === "billow") {
        reachMult = 0.76 + rng() * 0.68;
        offshoreMult = 1.10 + rng() * 0.75;
        spreadMult = 1.12 + rng() * 0.55;
    } else {
        reachMult = 0.56 + rng() * 0.44;
        offshoreMult = 0.62 + rng() * 0.38;
        spreadMult = 1.50 + rng() * 0.70;
    }

    const volumeReachScale = 0.74 + Math.min(1.45, radius / 3.4) * 0.44;
    const reachPx = Math.max(19, (20 + proportionalSpeed * 26) * reachMult * volumeReachScale);
    const offshoreReachPx = Math.max(13.5, (11.5 + radius * 1.45) * offshoreMult);
    const cycleDurationMs = Math.round((26000 / Math.max(0.28, Math.pow(proportionalSpeed, 0.68))) * (0.76 + rng() * 0.48));
    const bankX = sx - nx * 2.0;
    const bankY = sy - ny * 2.0;

    const meniscusLobeCount = 3 + Math.floor(rng() * 3);
    const meniscusLobes = [];
    const bankSpan = radius * (1.25 + spreadMult * 0.75);
    for (let m = 0; m < meniscusLobeCount; m++) {
        const mf = meniscusLobeCount > 1 ? (m / (meniscusLobeCount - 1)) - 0.5 : 0;
        meniscusLobes.push({
            originX: sx,
            originY: sy,
            tangOffset: mf * bankSpan * 1.85 + (rng() - 0.5) * radius * 0.65,
            outOffset: (0.4 + rng() * 1.1) * radius * 0.55,
            rScale: (0.52 + rng() * 0.78) * (1.0 - Math.abs(mf) * 0.28),
            aspect: 1.15 + rng() * 0.65,
            birthOffsetMs: 0
        });
    }

    const wisps = [];
    const wispCount = 4;
    const dominantIdx = Math.floor(rng() * wispCount);
    const seepageSkew = (rng() - 0.5) * 8.5 * spreadMult;
    for (let i = 0; i < wispCount; i++) {
        const normIdx = (i - 1.5);
        const tangOffset = normIdx * Math.min(8.5, radius * 0.78 * spreadMult) + (rng() - 0.5) * 3.2;
        const isDominant = i === dominantIdx;
        const endTangOffset = profileKind === "forked"
            ? (normIdx * radius * (1.6 + rng() * 1.2) + seepageSkew)
            : (seepageSkew + (rng() - 0.5) * radius * 2.2 * spreadMult);
        wisps.push({
            originBankX: bankX,
            originBankY: bankY,
            birthOffsetMs: 0,
            phaseOffset: (i / wispCount + rng() * 0.18) % 1.0,
            tangOffset,
            endTangOffset,
            reachScale: isDominant
                ? (1.18 + rng() * 0.42)
                : (0.64 + rng() * 0.52),
            offshoreScale: 0.78 + rng() * 0.58,
            curlAmp: (2.4 + rng() * 5.2) * (profileKind === "tendril" ? 1.25 : 1.0),
            meanderFreq: 1.15 + rng() * 1.25,
            curlSign: (i % 2 === 0 ? 1 : -1) * (rng() < 0.25 ? -1 : 1),
            seedPhase: rng() * Math.PI * 2,
            widthScale: isDominant ? (0.95 + rng() * 0.38) : (0.58 + rng() * 0.46),
            color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
        });
    }

    const poolLobeCount = 3 + Math.floor(rng() * 3);
    const poolLobes = [];
    for (let i = 0; i < poolLobeCount; i++) {
        const pf = 0.22 + (i / Math.max(1, poolLobeCount - 1)) * (0.42 + rng() * 0.22);
        const taper = 1.0 - (pf - 0.22) * 0.62;
        poolLobes.push({
            frac: pf,
            latOffset: seepageSkew * pf + (rng() - 0.5) * radius * 2.4 * spreadMult,
            offshoreScale: 0.68 + rng() * 0.64,
            rScale: Math.max(1.15, (1.85 + rng() * 1.15) * taper),
            phaseOffset: rng() * Math.PI * 2
        });
    }

    const durationMs = explicitDuration ?? SHORE_SEEPAGE_DURATION_MS;

    return {
        animKind: "shoreSeepage",
        isTokenLeak: false,
        profileKind,
        zoneId: waterQuery.zoneId ?? waterQuery.zone?.id ?? null,
        shoreX: sx,
        shoreY: sy,
        bankX,
        bankY,
        signedDist: 6,
        radius,
        palette,
        shoreNormalX: nx,
        shoreNormalY: ny,
        downBankTangX: tx,
        downBankTangY: ty,
        driftX,
        driftY,
        speed: rawSpeed,
        reachPx,
        offshoreReachPx,
        spreadMult,
        cycleDurationMs,
        meniscusLobes,
        poolLobes,
        wisps,
        confluencePullX: 0,
        confluencePullY: 0,
        delayMs,
        durationMs
    };
}

/**
 * Create a persistent in-water blood leak specification for a damaged token standing in water,
 * scaled proportionally to the token's `damageSeverity` in `[0, 1]`.
 * @param {Object} opts
 * @param {() => number} [parentRng=Math.random]
 * @returns {Object|null}
 */
export function createTokenWaterLeakSpec(opts, parentRng = Math.random) {
    const {
        tokenId = null,
        x = 0,
        y = 0,
        tokenRadius = 36,
        damageSeverity = 0.45,
        palette = PALETTES.humanoid,
        waterQuery,
        delayMs = 120,
        durationMs: explicitDuration
    } = opts;

    if (!waterQuery) return null;
    const coordHash = Math.abs(Math.imul(Math.round(x * 11), 73856093) ^ Math.imul(Math.round(y * 11), 19349663));
    let subSeed = ((Math.floor(parentRng() * 2147483645) + 1) ^ (coordHash % 2147483645)) % 2147483646;
    if (subSeed <= 0) subSeed += 2147483645;
    const rng = () => {
        subSeed = (subSeed * 48271) % 2147483647;
        return (subSeed - 1) / 2147483646;
    };

    const sev = Math.max(0.12, Math.min(1.0, Number(damageSeverity) || 0.35));
    const tokR = Math.max(16, Number(tokenRadius) || 36);
    const radius = Math.max(2.2, Math.min(11.5, (tokR * 0.115) * (0.55 + 0.95 * sev)));

    const nx = waterQuery.shoreNormalX ?? 1;
    const ny = waterQuery.shoreNormalY ?? 0;
    const tx = waterQuery.downBankTangX ?? -ny;
    const ty = waterQuery.downBankTangY ?? nx;
    const driftX = waterQuery.driftX ?? tx;
    const driftY = waterQuery.driftY ?? ty;
    const rawSpeed = Math.max(0.08, Math.min(2.2, Number(waterQuery.speed || 0.65)));
    const proportionalSpeed = 0.14 + 0.86 * rawSpeed;

    const reachPx = (16 + 28 * sev) * (0.75 + 0.45 * proportionalSpeed) * (0.85 + rng() * 0.38);
    const cycleDurationMs = Math.round((26000 / Math.max(0.28, Math.pow(proportionalSpeed, 0.68))) * (0.84 + rng() * 0.32));

    const wispCount = Math.max(2, Math.min(5, Math.round(2 + sev * 3)));
    const wisps = [];
    const lateralSpan = tokR * (0.24 + 0.22 * sev);
    const leakSkew = (rng() - 0.5) * radius * 2.2;
    for (let i = 0; i < wispCount; i++) {
        const normIdx = wispCount > 1 ? (i / (wispCount - 1)) - 0.5 : 0;
        const tangOffset = normIdx * lateralSpan * 2 + (rng() - 0.5) * 3.2;
        const endTangOffset = leakSkew + normIdx * lateralSpan * (1.2 + rng() * 1.4) + (rng() - 0.5) * 5.0;
        wisps.push({
            phaseOffset: (i / wispCount + rng() * 0.16) % 1.0,
            tangOffset,
            endTangOffset,
            reachScale: 0.68 + rng() * 0.68,
            curlAmp: 2.2 + rng() * 4.2,
            meanderFreq: 1.15 + rng() * 1.15,
            curlSign: i % 2 === 0 ? 1 : -1,
            seedPhase: rng() * Math.PI * 2,
            widthScale: 0.72 + (1 - Math.abs(normIdx)) * 0.38 + (rng() - 0.5) * 0.18,
            color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
        });
    }

    const poolLobes = [];
    const poolLobeCount = 3 + Math.floor(rng() * 2);
    for (let i = 0; i < poolLobeCount; i++) {
        const pf = 0.20 + (i / Math.max(1, poolLobeCount - 1)) * (0.45 + rng() * 0.18);
        const taper = 1.0 - (pf - 0.20) * 0.58;
        poolLobes.push({
            frac: pf,
            latOffset: leakSkew * pf + (rng() - 0.5) * radius * 2.2,
            offshoreScale: 0.8 + rng() * 0.4,
            rScale: Math.max(1.15, (1.85 + rng() * 0.95) * taper),
            phaseOffset: rng() * Math.PI * 2
        });
    }

    const durationMs = explicitDuration ?? SHORE_SEEPAGE_DURATION_MS;

    return {
        animKind: "shoreSeepage",
        isTokenLeak: true,
        detached: false,
        tokenId,
        zoneId: waterQuery.zoneId ?? waterQuery.zone?.id ?? null,
        x,
        y,
        shoreX: x,
        shoreY: y,
        bankX: x,
        bankY: y,
        tokenRadius: tokR,
        damageSeverity: sev,
        fadeMultiplier: 1.0,
        signedDist: Math.max(12, waterQuery.signedDist ?? 24),
        radius,
        palette,
        shoreNormalX: nx,
        shoreNormalY: ny,
        downBankTangX: tx,
        downBankTangY: ty,
        driftX,
        driftY,
        speed: rawSpeed,
        reachPx,
        cycleDurationMs,
        poolLobes,
        wisps,
        delayMs,
        durationMs
    };
}

/**
 * Evaluate the continuous shoreline or damaged-token seepage state at `progress` or `elapsedMs`.
 * @param {Object} seepage
 * @param {number} progress
 * @param {number} [elapsedMs]
 * @returns {Object}
 */
export function evaluateShoreSeepageAtProgress(seepage, progress, elapsedMs) {
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    const totalMs = seepage.durationMs || SHORE_SEEPAGE_DURATION_MS;
    const tMs = typeof elapsedMs === "number" ? Math.max(0, elapsedMs) : (p * totalMs);

    const rampIn = Math.min(1, tMs / 2200);
    const lateFade = p < 0.90 ? 1.0 : Math.pow(Math.max(0, 1 - (p - 0.90) / 0.10), 1.4);
    const isTokenLeak = Boolean(seepage.isTokenLeak);
    const sev = isTokenLeak ? Math.max(0.10, Math.min(1.0, Number(seepage.damageSeverity ?? 0.5))) : 1.0;
    const severityAlphaScale = isTokenLeak ? (0.34 + 0.66 * Math.pow(sev, 0.78)) : 1.0;
    const fadeMult = Math.max(0, Math.min(1, Number(seepage.fadeMultiplier ?? 1.0)));
    const envelope = rampIn * lateFade * severityAlphaScale * fadeMult;

    const nx = seepage.shoreNormalX ?? 1;
    const ny = seepage.shoreNormalY ?? 0;
    const tx = seepage.downBankTangX ?? -ny;
    const ty = seepage.downBankTangY ?? nx;
    const dx = seepage.driftX ?? tx;
    const dy = seepage.driftY ?? ty;
    const perpX = -dy;
    const perpY = dx;

    const cycleMs = Math.max(8000, seepage.cycleDurationMs || 28000);
    const breath = 0.92 + 0.08 * Math.sin((tMs / Math.max(6000, cycleMs * 0.45)) * Math.PI * 2);

    const anchorX = isTokenLeak
        ? ((seepage.x ?? seepage.shoreX) + dx * ((seepage.tokenRadius || 36) * 0.36))
        : (seepage.shoreX + nx * 2.5 + dx * (seepage.radius * 0.45));
    const anchorY = isTokenLeak
        ? ((seepage.y ?? seepage.shoreY) + dy * ((seepage.tokenRadius || 36) * 0.36))
        : (seepage.shoreY + ny * 2.5 + dy * (seepage.radius * 0.45));

    const evaluatedMeniscusLobes = [];
    if (Array.isArray(seepage.meniscusLobes) && seepage.meniscusLobes.length > 0 && !isTokenLeak) {
        for (let m = 0; m < seepage.meniscusLobes.length; m++) {
            const ml = seepage.meniscusLobes[m];
            const localElapsed = Math.max(0, tMs - (ml.birthOffsetMs || 0));
            const localRamp = ml.birthOffsetMs > 0 ? Math.min(1, localElapsed / 2200) : rampIn;
            if (localRamp <= 0.005) continue;
            const localEnv = localRamp * lateFade * fadeMult;
            const ox = typeof ml.originX === "number" ? ml.originX : seepage.shoreX;
            const oy = typeof ml.originY === "number" ? ml.originY : seepage.shoreY;
            const outStep = ml.outOffset ?? (seepage.radius * 0.45);
            const tangStep = ml.tangOffset || 0;
            const baseR = Math.max(1.1, seepage.radius * (ml.rScale || 0.85) * breath);
            evaluatedMeniscusLobes.push({
                x: ox + nx * 2.2 + tx * tangStep + dx * outStep,
                y: oy + ny * 2.2 + ty * tangStep + dy * outStep,
                r: baseR,
                haloR: baseR * (ml.aspect || 1.45) * 1.35,
                coreAlpha: 0.38 * localEnv,
                haloAlpha: 0.20 * localEnv
            });
        }
    }

    const sizeRamp = Math.pow(rampIn, 0.68);
    const meniscus = {
        x: anchorX,
        y: anchorY,
        rx: seepage.radius * (isTokenLeak ? (2.15 + 0.65 * sev) : 1.95) * breath * sizeRamp,
        ry: seepage.radius * (isTokenLeak ? (1.25 + 0.45 * sev) : 1.08) * breath * sizeRamp,
        angle: Math.atan2(dy, dx),
        coreAlpha: 0.40 * envelope,
        haloAlpha: 0.20 * envelope,
        lobes: evaluatedMeniscusLobes
    };

    const evaluatedWisps = [];
    const wisps = seepage.wisps || [];
    const spineSteps = 14;
    const reachRamp = Math.pow(rampIn, 0.72);
    const baseReach = (seepage.reachPx || 38) * reachRamp;
    const baseOffshoreReach = (seepage.offshoreReachPx || (13.0 + seepage.radius * 1.35)) * reachRamp;
    const pullX = seepage.confluencePullX || 0;
    const pullY = seepage.confluencePullY || 0;

    for (let wIdx = 0; wIdx < wisps.length; wIdx++) {
        const w = wisps[wIdx];
        const wispElapsed = Math.max(0, tMs - (w.birthOffsetMs || 0));
        const wispRamp = (w.birthOffsetMs || 0) > 0 ? Math.min(1, wispElapsed / 2200) : rampIn;
        if (wispRamp <= 0.004) continue;
        const wispEnv = wispRamp * lateFade * severityAlphaScale * fadeMult;

        const tau = ((tMs / cycleMs) + (w.phaseOffset || 0)) % 1.0;
        const cyclePulse = Math.sin(tau * Math.PI);
        const wispAlpha = (0.52 + 0.48 * Math.pow(cyclePulse, 0.70)) * wispEnv;

        const localReachRamp = Math.pow(wispRamp, 0.72);
        const localSizeRamp = Math.pow(wispRamp, 0.68);
        const wispReach = (seepage.reachPx || 38) * localReachRamp * (w.reachScale || 1.0) * (0.84 + 0.16 * cyclePulse);
        const wispOffshore = baseOffshoreReach * (w.offshoreScale || 1.0) * (0.88 + 0.12 * cyclePulse);
        const baseR = Math.max(0.25, seepage.radius * 0.54 * (w.widthScale || 1.0) * localSizeRamp);
        const wBankX = typeof w.originBankX === "number" ? w.originBankX : seepage.bankX;
        const wBankY = typeof w.originBankY === "number" ? w.originBankY : seepage.bankY;

        const pts = [];
        for (let sIdx = 0; sIdx < spineSteps; sIdx++) {
            const s = sIdx / (spineSteps - 1);
            const startBlend = Math.pow(Math.max(0, 1 - s * 1.35), 1.35);
            const endLat = w.endTangOffset ?? 0;
            const latOffset = (w.tangOffset || 0) * startBlend + endLat * Math.pow(s, 0.85) * (1 - startBlend * 0.5);

            const mFreq = w.meanderFreq || 1.65;
            const curl = Math.sin(s * Math.PI * mFreq - tau * Math.PI * 2 + (w.seedPhase || 0))
                * (w.curlAmp || 3.2)
                * (w.curlSign || 1)
                * Math.pow(s, 0.72);

            const confluenceWeight = Math.pow(s, 1.15) * (1 - s * 0.25);

            let px;
            let py;
            if (isTokenLeak) {
                const rimOriginX = (seepage.x ?? seepage.shoreX) + dx * ((seepage.tokenRadius || 36) * 0.34) + perpX * latOffset;
                const rimOriginY = (seepage.y ?? seepage.shoreY) + dy * ((seepage.tokenRadius || 36) * 0.34) + perpY * latOffset;
                const downstream = (2.4 + Math.pow(s, 0.82) * wispReach) * (0.88 + 0.12 * cyclePulse);
                px = rimOriginX + dx * downstream + perpX * curl + pullX * confluenceWeight;
                py = rimOriginY + dy * downstream + perpY * curl + pullY * confluenceWeight;
            } else {
                const originX = wBankX + tx * latOffset;
                const originY = wBankY + ty * latOffset;
                const offshore = 3.0 + Math.pow(s, 0.65) * wispOffshore;
                const downstream = Math.pow(s, 0.85) * wispReach;
                px = originX + nx * offshore + dx * downstream + perpX * curl + pullX * confluenceWeight;
                py = originY + ny * offshore + dy * downstream + perpY * curl + pullY * confluenceWeight;
            }

            const dispersionFade = Math.pow(Math.max(0, 1 - s), 1.15);
            const coreFade = Math.pow(Math.max(0, 1 - s / 0.48), 1.65);
            const coreR = Math.max(0.55, baseR * (1.0 - s * 0.56));
            const haloR = baseR * (1.85 + Math.pow(s, 0.72) * 3.85);

            const ptAlpha = wispAlpha * dispersionFade;
            pts.push({
                x: px,
                y: py,
                s,
                coreR,
                haloR,
                alpha: ptAlpha,
                coreAlpha: ptAlpha * 0.54 * coreFade,
                haloAlpha: ptAlpha * 0.19 * (0.68 + 0.42 * Math.sin(s * Math.PI))
            });
        }

        evaluatedWisps.push({
            wispAlpha,
            color: w.color ?? seepage.palette?.primary ?? 0x7A0912,
            points: pts
        });
    }

    const amalgamatedPool = [];
    const poolSpecs = Array.isArray(seepage.poolLobes) && seepage.poolLobes.length >= 3
        ? seepage.poolLobes
        : [
            { frac: 0.28, latOffset: 0, offshoreScale: 0.9, rScale: 2.35, phaseOffset: 0 },
            { frac: 0.48, latOffset: seepage.radius * 0.4, offshoreScale: 1.0, rScale: 2.05, phaseOffset: 1.2 },
            { frac: 0.68, latOffset: -seepage.radius * 0.35, offshoreScale: 0.95, rScale: 1.65, phaseOffset: 2.4 }
        ];
    for (let i = 0; i < poolSpecs.length; i++) {
        const ps = poolSpecs[i];
        const pf = ps.frac;
        const poolSlide = 0.88 + 0.12 * Math.sin((tMs / cycleMs) * Math.PI * 2 - (ps.phaseOffset || i * 0.9));
        const sway = Math.sin((tMs / cycleMs) * Math.PI * 2 + (ps.phaseOffset || i * 1.4)) * seepage.radius * 0.55 + (ps.latOffset || 0);
        const confluenceShift = Math.pow(pf, 1.05);
        let poolX;
        let poolY;
        if (isTokenLeak) {
            const dist = ((seepage.tokenRadius || 36) * 0.38) + Math.pow(pf, 0.82) * baseReach * poolSlide;
            poolX = (seepage.x ?? seepage.shoreX) + dx * dist + perpX * sway + pullX * confluenceShift;
            poolY = (seepage.y ?? seepage.shoreY) + dy * dist + perpY * sway + pullY * confluenceShift;
        } else {
            const offshore = (3.0 + Math.pow(pf, 0.65) * baseOffshoreReach * (ps.offshoreScale || 1.0)) * poolSlide;
            const downstream = Math.pow(pf, 0.85) * baseReach * poolSlide;
            poolX = seepage.bankX + nx * offshore + dx * downstream + perpX * sway + pullX * confluenceShift;
            poolY = seepage.bankY + ny * offshore + dy * downstream + perpY * sway + pullY * confluenceShift;
        }
        const fade = Math.pow(Math.max(0.08, 1 - pf * 0.82), 1.30);
        amalgamatedPool.push({
            x: poolX,
            y: poolY,
            r: seepage.radius * (ps.rScale || 2.1) * breath * sizeRamp,
            coreAlpha: 0.12 * envelope * fade,
            haloAlpha: 0.08 * envelope * fade
        });
    }

    return {
        envelope,
        meniscus,
        amalgamatedPool,
        wisps: evaluatedWisps
    };
}

/**
 * Compute mutual wake attraction vectors (`confluencePullX`, `confluencePullY`) and littoral/downstream
 * linking bridges between neighboring active shoreline seepages.
 * @param {Array<Object>} seepages
 * @returns {Array<Object>}
 */
export function evaluateShoreSeepageLinks(seepages) {
    if (!Array.isArray(seepages) || seepages.length < 2) {
        if (Array.isArray(seepages) && seepages.length === 1 && seepages[0]) {
            seepages[0].confluencePullX = 0;
            seepages[0].confluencePullY = 0;
        }
        return [];
    }

    for (let i = 0; i < seepages.length; i++) {
        const sp = seepages[i];
        if (sp) {
            sp.confluencePullX = 0;
            sp.confluencePullY = 0;
        }
    }

    const links = [];
    const maxLinkDist = 118;

    for (let i = 0; i < seepages.length; i++) {
        const a = seepages[i];
        if (!a || a.isTokenLeak || (a.currentProgress ?? 0) <= 0 || (a.currentProgress ?? 0) >= 1) continue;
        const envA = Math.min(1, (a.elapsedMs ?? 2200) / 2200) * Math.max(0, Math.min(1, a.fadeMultiplier ?? 1));
        if (envA <= 0.02) continue;

        for (let j = i + 1; j < seepages.length; j++) {
            const b = seepages[j];
            if (!b || b.isTokenLeak || (b.currentProgress ?? 0) <= 0 || (b.currentProgress ?? 0) >= 1) continue;
            if (a.zoneId && b.zoneId && a.zoneId !== b.zoneId) continue;

            const dxShore = b.shoreX - a.shoreX;
            const dyShore = b.shoreY - a.shoreY;
            const dist = Math.hypot(dxShore, dyShore);
            if (dist < 4 || dist > maxLinkDist) continue;

            const envB = Math.min(1, (b.elapsedMs ?? 2200) / 2200) * Math.max(0, Math.min(1, b.fadeMultiplier ?? 1));
            if (envB <= 0.02) continue;

            const prox = Math.pow(1 - dist / maxLinkDist, 1.15);
            const sharedEnv = Math.min(envA, envB) * prox;
            if (sharedEnv <= 0.02) continue;

            const pullStrength = Math.min(18, dist * 0.24 * prox);
            const ux = dxShore / dist;
            const uy = dyShore / dist;
            a.confluencePullX = (a.confluencePullX || 0) + ux * pullStrength;
            a.confluencePullY = (a.confluencePullY || 0) + uy * pullStrength;
            b.confluencePullX = (b.confluencePullX || 0) - ux * pullStrength;
            b.confluencePullY = (b.confluencePullY || 0) - uy * pullStrength;

            const nx = (a.shoreNormalX ?? 1) * 0.5 + (b.shoreNormalX ?? 1) * 0.5;
            const ny = (a.shoreNormalY ?? 0) * 0.5 + (b.shoreNormalY ?? 0) * 0.5;
            const driftX = (a.driftX ?? 1) * 0.5 + (b.driftX ?? 1) * 0.5;
            const driftY = (a.driftY ?? 0) * 0.5 + (b.driftY ?? 0) * 0.5;
            const avgR = ((a.radius || 3.2) + (b.radius || 3.2)) * 0.5;
            const avgReach = ((a.reachPx || 32) + (b.reachPx || 32)) * 0.5;
            const avgOffshore = ((a.offshoreReachPx || 16) + (b.offshoreReachPx || 16)) * 0.5;

            const shoreNodes = [];
            const steps = Math.max(2, Math.min(5, Math.round(dist / 22)));
            for (let s = 1; s < steps; s++) {
                const t = s / steps;
                const arch = Math.sin(t * Math.PI);
                const waveMeander = Math.sin(t * Math.PI * 2 + (a.shoreX + b.shoreY) * 0.05) * 2.2;
                const sx = a.shoreX + dxShore * t + nx * (2.2 + arch * avgR * 0.45 + waveMeander) + driftX * (arch * avgR * 0.35);
                const sy = a.shoreY + dyShore * t + ny * (2.2 + arch * avgR * 0.45 + waveMeander) + driftY * (arch * avgR * 0.35);
                const rNode = Math.max(1.2, avgR * (0.48 + 0.38 * arch));
                shoreNodes.push({
                    x: sx,
                    y: sy,
                    r: rNode,
                    alpha: sharedEnv * (0.28 + 0.18 * arch)
                });
            }

            const midBankX = (a.bankX + b.bankX) * 0.5;
            const midBankY = (a.bankY + b.bankY) * 0.5;
            const wakeLobes = [];
            for (const wf of [0.24, 0.46]) {
                const wx = midBankX + nx * (2.8 + Math.pow(wf, 0.65) * avgOffshore * 0.85) + driftX * (Math.pow(wf, 0.85) * avgReach * 0.72);
                const wy = midBankY + ny * (2.8 + Math.pow(wf, 0.65) * avgOffshore * 0.85) + driftY * (Math.pow(wf, 0.85) * avgReach * 0.72);
                const wr = Math.max(2.4, avgR * (1.55 - wf * 0.45) + dist * 0.14);
                const fade = 1 - wf * 0.65;
                wakeLobes.push({
                    x: wx,
                    y: wy,
                    r: wr,
                    coreAlpha: 0.095 * sharedEnv * fade,
                    haloAlpha: 0.068 * sharedEnv * fade
                });
            }

            links.push({
                shoreNodes,
                wakeLobes,
                palette: a.palette || b.palette || PALETTES.humanoid
            });
        }
    }

    return links;
}
