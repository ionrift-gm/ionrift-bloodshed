/**
 * SplatterBurstPhysics: ballistic particle burst generation, airborne/smearing
 * frame stepping, synchronous fast-forward, and token footprint boundary clamping.
 */

import {
    pickPaletteTone,
    resolvePalette,
    resolveHitWeight,
    resolveScaleProfile,
    resolveBulkProfile,
    resolveGridDropScale
} from "../../data/SplatterProfiles.mjs";
import {
    collectSceneWaterZones,
    queryWaterAt
} from "../WaterlinePlume.mjs";
import {
    createShrapnelPolygon,
    collectBlockingWallSegments,
    raycastWallSegments,
    constrainPointAgainstWalls
} from "../SplatterParticle.mjs";

/** Strike shrapnel size by dry kind. Bone chips are pale-edged but mostly dark, so they need extra size to read on a floor. */
export const DRY_SHARD_SCALE = { skeleton: 1.5, construct: 1 };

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
    const bulk = resolveBulkProfile(tokenRadius);
    const dropScale = bulk.sizeMult * resolveGridDropScale();
    const totalIntensity = weightCfg.mult * sizeScale * scaleCfg.dropletMult * volumeMult * bulk.countMult;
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
        dropSize *= dropScale;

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
