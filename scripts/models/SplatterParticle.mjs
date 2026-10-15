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

/**
 * Build spine geometry and progressive satellites for a 0.10s growing floor slice,
 * piercing exit jet, or ragged trail drag smear.
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {Object}
 */
export function buildGrowingSliceSpec(opts, rng = Math.random) {
    const {
        sx, sy, cx, cy, ex, ey,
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

    const steps = 28;
    const spinePts = [];
    const satellites = [];

    const freq1 = 2.5 + rng() * 2.2;
    const freq2 = 6.0 + rng() * 3.5;
    const phase = rng() * Math.PI * 2;
    const smearPeakShift = 0.25 + rng() * 0.45;

    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const inv = 1 - t;
        const px = inv * inv * sx + 2 * inv * t * cx + t * t * ex;
        const py = inv * inv * sy + 2 * inv * t * cy + t * t * ey;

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
        } else {
            const envelope = Math.sin(Math.pow(t, 0.42) * Math.PI) * Math.pow(1 - t * 0.74, 1.4);
            const undulation = 0.72 + 0.28 * Math.sin(t * Math.PI * freq1 + phase) + 0.14 * Math.cos(t * Math.PI * freq2);
            w = Math.max(0.25, maxHalfWidth * envelope * undulation);
        }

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
                const bx = px + nx * side * dist;
                const by = py + ny * side * dist;
                const headR = (1.1 + rng() * 1.9) * (1 - t * 0.35) * (0.75 + 0.25 * mistDensity);
                const smearLen = headR * (2.2 + rng() * 2.1);
                const peelAngle = tangentAngle + side * (0.12 + rng() * 0.22);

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

            if (rng() < Math.min(0.95, mistDensity * 1.05)) {
                const mistDots = Math.max(1, Math.round((1 + Math.floor(rng() * 3)) * mistDensity));
                for (let m = 0; m < mistDots; m++) {
                    const mSide = rng() < 0.78 ? side : -side;
                    const mDist = w + 2.0 + Math.pow(rng(), 1.4) * (10 + 9 * mistDensity);
                    const mx = px + nx * mSide * mDist + (rng() - 0.5) * 4;
                    const my = py + ny * mSide * mDist + (rng() - 0.5) * 4;
                    const mr = 0.65 + rng() * 1.35;
                    satellites.push({
                        t: Math.min(1, t + rng() * 0.08),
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

    for (const dash of extraDashes) {
        satellites.push(dash);
    }

    return {
        spinePts,
        satellites,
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
 * @returns {{growingSlices: Array<Object>, immediateSmears: Array<Object>, immediatePuddles: Array<Object>}}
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
        swingTheta = 0.75
    } = opts;

    const growingSlices = [];
    const immediateSmears = [];
    const immediatePuddles = [];

    if (weightCfg.isGraze || palette.material === "dry") {
        return { growingSlices, immediateSmears, immediatePuddles };
    }

    if (weapon === "slashing") {
        const numSlices = weightCfg.sliceCount;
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
                maxHalfWidth,
                palette,
                mistSide: swingParity,
                includeMist: true,
                mistDensity: weightCfg.mistDensity,
                delayMs: s * (16 + rng() * 14),
                durationMs: SLICE_GROW_DURATION_MS
            }, rng));
        }
    } else if (weapon === "piercing") {
        const perpBase = angle + Math.PI / 2;
        const pierceLatOffset = (rng() - 0.5) * tokenRadius * 0.52;
        const pierceAngle = angle + (rng() - 0.5) * 0.32;
        const perp = pierceAngle + Math.PI / 2;

        const entryX = x - Math.cos(angle) * (tokenRadius * (0.92 + rng() * 0.10)) + Math.cos(perpBase) * (pierceLatOffset * 0.65);
        const entryY = y - Math.sin(angle) * (tokenRadius * (0.92 + rng() * 0.10)) + Math.sin(perpBase) * (pierceLatOffset * 0.65);
        immediateSmears.push({
            x: entryX,
            y: entryY,
            headR: 1.4 + weightCfg.mult * (0.9 + rng() * 0.5),
            smearDist: 4.0 + rng() * 3.5,
            angle: angle + Math.PI + (rng() - 0.5) * 0.35,
            color: palette.dark,
            alpha: 0.88,
            withBeads: false
        });

        const exitStart = tokenRadius * (0.86 + rng() * 0.12);
        const jetLen = (15 + 42 * weightCfg.speedMult) * (0.82 + rng() * 0.42) * scaleCfg.sliceLenMult;
        const sx = x + Math.cos(angle) * exitStart + Math.cos(perpBase) * pierceLatOffset;
        const sy = y + Math.sin(angle) * exitStart + Math.sin(perpBase) * pierceLatOffset;
        const ex = sx + Math.cos(pierceAngle) * jetLen;
        const ey = sy + Math.sin(pierceAngle) * jetLen;
        const jetArch = (rng() - 0.5) * jetLen * 0.10;
        const cx = (sx + ex) * 0.5 + Math.cos(perp) * jetArch;
        const cy = (sy + ey) * 0.5 + Math.sin(perp) * jetArch;
        const maxHalfWidth = (1.3 + rng() * 0.5) + weightCfg.mult * (1.7 + rng() * 0.6);

        const extraDashes = [];
        const dashCount = Math.max(2, Math.round(weightCfg.mult * (2.6 + rng() * 1.6)));
        const maxTerminalTail = (12 + 16 * weightCfg.speedMult) * scaleCfg.sliceLenMult;
        for (let d = 0; d < dashCount; d++) {
            const frac = (d + 0.3 + rng() * 0.4) / dashCount;
            const dist = jetLen + 3 + frac * maxTerminalTail + rng() * 6;
            const jitter = (rng() - 0.5) * 6.0;
            const bx = sx + Math.cos(pierceAngle) * dist + Math.cos(perp) * jitter;
            const by = sy + Math.sin(pierceAngle) * dist + Math.sin(perp) * jitter;
            const br = Math.max(0.95, (2.0 - frac * 1.0) * Math.sqrt(weightCfg.mult) * (0.85 + rng() * 0.4));

            extraDashes.push({
                t: Math.min(0.98, 0.72 + frac * 0.26),
                kind: "smear",
                x: bx,
                y: by,
                headR: br,
                smearLen: br * (2.4 + rng() * 2.5),
                angle: pierceAngle + (rng() - 0.5) * 0.18,
                color: pickPaletteTone(palette, rng),
                alpha: 0.92,
                preBeads: [
                    { distOffset: 1.8 + rng() * 2.8, latOffset: (rng() - 0.5) * 1.0, r: Math.max(0.55, br * 0.34) }
                ]
            });
        }

        growingSlices.push(buildGrowingSliceSpec({
            sx, sy, cx, cy, ex, ey,
            maxHalfWidth,
            palette,
            mistSide: 0,
            includeMist: true,
            mistDensity: weightCfg.mistDensity,
            extraDashes,
            delayMs: 0,
            durationMs: SLICE_GROW_DURATION_MS
        }, rng));
    } else if (weapon === "bludgeoning") {
        const puddleCenters = Math.max(2, Math.round(weightCfg.mult * 4));
        for (let c = 0; c < puddleCenters; c++) {
            const spreadA = angle + (rng() - 0.5) * Math.PI * 1.35;
            const dist = tokenRadius * (0.95 + rng() * 0.20) + (6 + rng() * 22 * weightCfg.speedMult * scaleCfg.sliceLenMult);
            const px = x + Math.cos(spreadA) * dist;
            const py = y + Math.sin(spreadA) * dist;
            const pr = (3.5 + rng() * 5.0) * Math.pow(weightCfg.mult, 0.55);

            immediatePuddles.push({
                x: px,
                y: py,
                r: pr,
                angle: spreadA,
                palette
            });
        }
    }

    return { growingSlices, immediateSmears, immediatePuddles };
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
        tint
    } = opts;

    const weapon = explicitWeapon || (["slashing", "piercing", "bludgeoning"].includes(type) ? type : "slashing");
    const tokenRadius = explicitRadius ?? (Math.max(tokenW, tokenH, 64) / 2);
    const sizeScale = Math.max(0.75, Math.min(2.2, Math.max(tokenW, tokenH, 100) / 100));

    const palette = explicitPalette || resolvePalette(biology);
    const weightCfg = resolveHitWeight({ weight, isCritical, damageAmount, maxHp, intensity });
    const scaleCfg = resolveScaleProfile(scaleMode);

    // DRY SHRAPNEL & BONE DEBRIS (Construct & Skeleton — discrete solid chips that bounce once, ZERO liquid lines!)
    if (palette.material === "dry") {
        const baseFragments = { slashing: 7, piercing: 6, bludgeoning: 10 };
        const fragCount = weightCfg.isGraze
            ? (1 + Math.floor(rng() * 2))
            : Math.max(2, Math.round((baseFragments[weapon] || 7) * Math.pow(weightCfg.mult, 0.65) * scaleCfg.dropletMult));
        const gritCount = weightCfg.isGraze ? 1 : Math.round(fragCount * 1.1);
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
                speed = (isGrit ? (0.85 + rng() * 1.7) : (1.1 + rng() * 2.1)) * weightCfg.speedMult;
            } else if (weapon === "piercing") {
                const isEntrySpall = i % 2 === 0 || weightCfg.isGraze;
                if (isEntrySpall) {
                    const spread = strikeYawShift + (frac - 0.5) * 1.15 + (rng() - 0.5) * 0.38;
                    spawnAngle = angle + Math.PI + spread * 0.55;
                    dir = angle + Math.PI + spread;
                    speed = (0.8 + rng() * 1.45) * weightCfg.speedMult;
                } else {
                    const spread = strikeYawShift + (frac - 0.5) * 0.90 + (rng() - 0.5) * 0.32;
                    spawnAngle = angle + spread * 0.50;
                    dir = angle + spread;
                    speed = (1.15 + rng() * 2.0) * weightCfg.speedMult;
                }
            } else {
                const radialSpread = strikeYawShift + (frac - 0.5) * Math.PI * 1.65 + (rng() - 0.5) * 0.42;
                spawnAngle = angle + radialSpread * 0.82;
                dir = angle + radialSpread;
                speed = (isGrit ? (0.75 + rng() * 1.55) : (1.0 + rng() * 2.0)) * weightCfg.speedMult;
            }

            if (isGrit) {
                shardRadius = 0.85 + rng() * 0.75;
                zVel = 1.2 + rng() * 1.3;
            } else {
                shardRadius = (1.6 + rng() * 1.9) * Math.pow(Math.max(0.4, weightCfg.mult), 0.22);
                zVel = 1.7 + rng() * 1.8;
            }

            const spawnDist = tokenRadius * (0.98 + rng() * 0.24);
            const spawnX = x + Math.cos(spawnAngle) * spawnDist;
            const spawnY = y + Math.sin(spawnAngle) * spawnDist;
            const color = pickPaletteTone(palette, rng);

            particles.push({
                phase: "air",
                isShrapnel: true,
                shapeKind,
                bounces: 0,
                maxBounces: isGrit ? 0 : 1,
                rot: rng() * Math.PI * 2,
                vRot: (rng() - 0.5) * 0.38,
                poly: createShrapnelPolygon(shardRadius, palette.dryKind, shapeKind, rng),
                x: spawnX,
                y: spawnY,
                vx: Math.cos(dir) * speed,
                vy: Math.sin(dir) * speed,
                z: 5 + rng() * 6,
                vz: zVel,
                life: -Math.floor(rng() * 3),
                maxLife: 70,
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
    const baseCounts = { slashing: 22, piercing: 16, bludgeoning: 26 };
    const totalIntensity = weightCfg.mult * sizeScale * scaleCfg.dropletMult;
    const rawCount = weightCfg.isGraze
        ? Math.max(2, Math.round((2 + Math.floor(rng() * 3)) * scaleCfg.dropletMult))
        : Math.max(3, Math.round((baseCounts[weapon] || 20) * totalIntensity));
    const count = Math.min(maxCount, rawCount);
    if (count <= 0) return [];

    const strikeYawShift = weapon === "piercing"
        ? (rng() - 0.5) * 0.32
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
            delay = Math.floor(rng() * (weightCfg.isGraze ? 2 : 5));
            smearFactor = weightCfg.isGraze ? 0.75 : 0.95;
        } else if (weapon === "piercing") {
            dir = angle + strikeYawShift + (rng() - 0.5) * 0.28;
            speed = (1.6 + Math.pow(rng(), 0.8) * 2.9) * weightCfg.speedMult * scaleCfg.velocityMult;
            zVel = (weightCfg.isGraze ? 0.85 : 1.15) + rng() * 1.35;
            dropSize = (1.05 + rng() * 1.75) * Math.pow(Math.max(0.35, weightCfg.mult), 0.30);
            delay = Math.floor(rng() * (weightCfg.isGraze ? 2 : 5));
            smearFactor = weightCfg.isGraze ? 0.78 : 1.05;
        } else {
            dir = angle + strikeYawShift + (rng() - 0.5) * (weightCfg.isGraze ? Math.PI * 0.55 : Math.PI * 1.45);
            speed = (1.0 + rng() * 1.9) * weightCfg.speedMult * scaleCfg.velocityMult;
            zVel = (weightCfg.isGraze ? 1.0 : 1.4) + rng() * 1.7;
            dropSize = (1.3 + rng() * 2.3) * Math.pow(Math.max(0.35, weightCfg.mult), 0.34);
            delay = Math.floor(rng() * (weightCfg.isGraze ? 2 : 4));
            smearFactor = weightCfg.isGraze ? 0.60 : 0.72;
        }

        const spawnAngle = dir + (rng() - 0.5) * (weightCfg.isGraze ? 0.22 : 0.42);
        const rimOffset = tokenRadius * (weightCfg.isGraze ? (1.02 + rng() * 0.14) : (0.98 + rng() * 0.24));
        const spawnX = x + Math.cos(spawnAngle) * rimOffset;
        const spawnY = y + Math.sin(spawnAngle) * rimOffset;
        const color = typeof tint === "number" && !explicitPalette ? tint : pickPaletteTone(palette, rng);

        particles.push({
            phase: "air",
            isShrapnel: false,
            x: spawnX,
            y: spawnY,
            vx: Math.cos(dir) * speed,
            vy: Math.sin(dir) * speed,
            z: (weightCfg.isGraze ? 5 : 7) + rng() * 6,
            vz: zVel,
            life: -delay,
            maxLife: 75,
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
 * or 1-bounce rigid fragment for shrapnel).
 * @param {Object} p
 * @param {() => number} [rng=Math.random]
 * @returns {boolean} True when the particle is ready to be permanently baked into the scene RenderTexture
 */
export function stepParticle(p, rng = Math.random) {
    p.life++;
    if (p.life < 0) return false;

    // Legacy v1 particle compatibility (when z is undefined)
    if (typeof p.z !== "number") {
        p.vx *= 0.97;
        p.vy *= 0.97;
        p.vy += 0.12;
        p.x += p.vx;
        p.y += p.vy;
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
        p.vx *= p.isShrapnel ? 0.94 : 0.93;
        p.vy *= p.isShrapnel ? 0.94 : 0.93;
        p.vz -= p.isShrapnel ? 0.48 : 0.40;
        p.x += p.vx;
        p.y += p.vy;
        p.z += p.vz;
        if (p.isShrapnel) p.rot += p.vRot;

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
            const moveAngle = Math.atan2(p.vy, p.vx);
            const fullSmear = p.size * (2.0 + speed * 0.72) * (p.smearFactor || 1.0) * (p.smearLenMult || 1.0);

            p.touchdownX = p.x;
            p.touchdownY = p.y;
            p.moveAngle = moveAngle;
            p.fullSmear = fullSmear <= p.size * 1.15 ? 0 : fullSmear;

            if (p.fullSmear === 0) {
                return true;
            }

            p.phase = "smearing";
            p.smearStep = 0;
            p.smearMaxSteps = Math.max(4, Math.min(9, Math.round(4 + speed * 1.1)));
            return false;
        }
        return false;
    }

    if (p.phase === "smearing") {
        p.smearStep++;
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
    while (!stepParticle(p, rng) && guard < 160) {
        guard++;
    }
    return p;
}

/**
 * Push a landed particle outside its origin token footprint along its radial vector
 * so decals appear cleanly around the token without forming a flat vertical wall.
 * @param {Object} p
 * @param {() => number} [rng=Math.random]
 */
export function enforceTokenBoundary(p, rng = Math.random) {
    const dx = p.x - p.originCx;
    const dy = p.y - p.originCy;
    const distFromCenter = Math.hypot(dx, dy);
    const clearance = p.tokenRadius * (0.98 + rng() * 0.42);

    if (distFromCenter >= clearance) return;

    const radialAngle = distFromCenter > 0.1
        ? Math.atan2(dy, dx)
        : (Math.hypot(p.vx, p.vy) > 0.1 ? Math.atan2(p.vy, p.vx) : rng() * Math.PI * 2);

    p.x = p.originCx + Math.cos(radialAngle) * clearance;
    p.y = p.originCy + Math.sin(radialAngle) * clearance;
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
 * @returns {{growingSlices: Array<Object>, immediateSmears: Array<Object>, immediateShards: Array<Object>, immediatePuddles: Array<Object>}}
 */
export function generateTrailSegmentSpecs(opts, rng = Math.random) {
    const {
        points = [],
        tokenRadius = 36,
        trailState = "bloodied",
        palette = PALETTES.humanoid,
        scaleCfg = SCALE_PROFILES.visceral,
        includeRestPool = false
    } = opts;

    const growingSlices = [];
    const immediateSmears = [];
    const immediateShards = [];
    const immediatePuddles = [];

    if (!trailState || trailState === "none" || points.length < 2) {
        return { growingSlices, immediateSmears, immediateShards, immediatePuddles };
    }

    const isNearDeath = trailState === "neardeath";
    const isDry = palette.material === "dry";

    let accumDist = 0;
    let nextStepDist = rollNextTrailStepDist(trailState, isDry, rng);
    let stepsUntilSmear = rollStepsUntilNextSmear(trailState, rng);
    let lastMoveAngle = 0;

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
            nextStepDist = rollNextTrailStepDist(trailState, isDry, rng);

            const latOffset = sampleFootprintLateralOffset(tokenRadius, rng);
            const backOffset = tokenRadius * (0.04 + rng() * 0.52);
            const dropX = currX - Math.cos(moveAngle) * backOffset + Math.cos(perp) * latOffset;
            const dropY = currY - Math.sin(moveAngle) * backOffset + Math.sin(perp) * latOffset;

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
                    const gx = dropX + (rng() - 0.5) * 16;
                    const gy = dropY + (rng() - 0.5) * 16;
                    const gr = 0.7 + rng() * 0.85;
                    immediateShards.push({
                        x: gx,
                        y: gy,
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

            const smearAngle = moveAngle + (rng() - 0.5) * 1.35;
            if (isNearDeath && smearDist > headR * 1.2) {
                immediateSmears.push({
                    x: dropX,
                    y: dropY,
                    headR: headR * 1.08,
                    smearDist: smearDist * 0.90,
                    angle: smearAngle,
                    color: palette.dark,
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
                alpha: 0.92,
                withBeads: smearDist > headR * 1.6
            });

            if (smearDist === 0 && headR > 1.6 && rng() < 0.55) {
                const lobeA = rng() * Math.PI * 2;
                const lobeD = headR * (0.45 + rng() * 0.45);
                immediateSmears.push({
                    x: dropX + Math.cos(lobeA) * lobeD,
                    y: dropY + Math.sin(lobeA) * lobeD,
                    headR: headR * (0.55 + rng() * 0.30),
                    smearDist: 0,
                    angle: lobeA,
                    color: pickPaletteTone(palette, rng),
                    alpha: 0.90,
                    withBeads: false
                });
            }

            const extraDrops = isNearDeath
                ? Math.floor(rng() * 4)
                : (rng() < 0.45 ? 1 : 0);

            for (let d = 0; d < extraDrops; d++) {
                const sx = currX - Math.cos(moveAngle) * (tokenRadius * rng() * 0.55) + Math.cos(perp) * sampleFootprintLateralOffset(tokenRadius, rng);
                const sy = currY - Math.sin(moveAngle) * (tokenRadius * rng() * 0.55) + Math.sin(perp) * sampleFootprintLateralOffset(tokenRadius, rng);
                const sr = 0.65 + rng() * (isNearDeath ? 1.65 : 1.1);
                const sTail = rng() < 0.28 ? sr * (1.0 + rng() * 1.8) * scaleCfg.smearLenMult : 0;
                const sAngle = moveAngle + (rng() - 0.5) * 1.5;
                immediateSmears.push({
                    x: sx,
                    y: sy,
                    headR: sr,
                    smearDist: sTail,
                    angle: sAngle,
                    color: pickPaletteTone(palette, rng),
                    alpha: 0.86,
                    withBeads: false
                });
            }
        }

        accumDist += rem;
    }

    if (includeRestPool && isNearDeath && !isDry && points.length >= 2) {
        const endPt = points[points.length - 1];
        const perp = lastMoveAngle + Math.PI / 2;
        const latJitter = (rng() - 0.5) * tokenRadius * 0.35;
        const poolX = endPt.x - Math.cos(lastMoveAngle) * (tokenRadius * (0.45 + rng() * 0.25)) + Math.cos(perp) * latJitter;
        const poolY = endPt.y - Math.sin(lastMoveAngle) * (tokenRadius * (0.45 + rng() * 0.25)) + Math.sin(perp) * latJitter;
        immediatePuddles.push({
            x: poolX,
            y: poolY,
            r: 3.2 + rng() * 2.0,
            angle: lastMoveAngle + Math.PI,
            palette
        });
    }

    return { growingSlices, immediateSmears, immediateShards, immediatePuddles };
}
