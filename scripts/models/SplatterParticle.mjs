/**
 * SplatterParticle: pure ballistic particle state, velocity step, and boundary math.
 */

import { PARTICLE_GRAVITY } from "../data/constants.mjs";
import { getDropletCount, getSpreadPattern, DEFAULT_BLOOD_TINT } from "../data/SplatterProfiles.mjs";

/**
 * @typedef {Object} SplatterParticle
 * @property {number} x
 * @property {number} y
 * @property {number} vx
 * @property {number} vy
 * @property {number} life       Negative = delayed (not yet visible)
 * @property {number} maxLife
 * @property {number} size
 * @property {number} tint
 * @property {number} originCx
 * @property {number} originCy
 * @property {number} tokenRadius
 */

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
 * Create a burst of ballistic splatter particles for an impact.
 * @param {Object} opts
 * @param {number} maxCount  Maximum particles allowed by current scene budget
 * @returns {SplatterParticle[]}
 */
export function createSplatterBurstParticles(opts, maxCount) {
    const {
        x, y,
        tokenW = 0, tokenH = 0,
        angle = Math.random() * Math.PI * 2,
        type = "slashing",
        intensity = 0.6,
        tint = DEFAULT_BLOOD_TINT
    } = opts;

    const count = Math.min(getDropletCount(type, intensity), maxCount);
    if (count <= 0) return [];

    const tokenRadius = Math.max(tokenW, tokenH, 40) / 2;
    const exitAngle = angle;
    const woundDepth = tokenRadius * (0.3 + Math.random() * 0.2);
    const towardAttacker = angle + Math.PI;
    const spread = getSpreadPattern(type);

    const particles = [];

    for (let i = 0; i < count; i++) {
        const perpAngle = towardAttacker + Math.PI / 2;
        const perpOffset = (Math.random() - 0.5) * tokenRadius * 0.5;
        const depthJitter = woundDepth * (0.7 + Math.random() * 0.6);

        const spawnX = x + Math.cos(towardAttacker) * depthJitter
                          + Math.cos(perpAngle) * perpOffset;
        const spawnY = y + Math.sin(towardAttacker) * depthJitter
                          + Math.sin(perpAngle) * perpOffset;

        const isOutlier = Math.random() < 0.15;
        const arcRange = isOutlier ? spread.arc * 1.5 : spread.arc * 0.5;
        const dir = exitAngle + (Math.random() - 0.5) * arcRange;

        const speedMult = isOutlier ? 1.0 : 0.3 + Math.random() * 0.5;
        const speed = (spread.baseSpeed + Math.random() * spread.speedVariance) * speedMult;

        const maxLife = isOutlier
            ? 50 + Math.floor(Math.random() * 30)
            : 20 + Math.floor(Math.random() * 25);

        const delay = Math.floor(Math.random() * (isOutlier ? 5 : 8));

        particles.push({
            x: spawnX,
            y: spawnY,
            vx: Math.cos(dir) * speed,
            vy: Math.sin(dir) * speed,
            life: -delay,
            maxLife,
            size: 2 + Math.random() * 4 * intensity,
            tint,
            originCx: x,
            originCy: y,
            tokenRadius
        });
    }

    return particles;
}

/**
 * Advance a single particle by one frame.
 * @param {SplatterParticle} p
 * @returns {boolean} True when the particle has landed and should stamp a decal
 */
export function stepParticle(p) {
    p.life++;
    if (p.life < 0) return false;

    p.vx *= 0.97;
    p.vy *= 0.97;
    p.vy += PARTICLE_GRAVITY;
    p.x += p.vx;
    p.y += p.vy;

    return p.life >= p.maxLife;
}

/**
 * Push a landed particle outside its origin token footprint so decals appear around the token.
 * @param {SplatterParticle} p
 */
export function enforceTokenBoundary(p) {
    const dx = p.x - p.originCx;
    const dy = p.y - p.originCy;
    const distFromCenter = Math.sqrt(dx * dx + dy * dy);
    const clearance = p.tokenRadius * (0.85 + Math.random() * 0.3);

    if (distFromCenter >= clearance) return;

    const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
    let pushAngle;
    if (speed > 0.1) {
        pushAngle = Math.atan2(p.vy, p.vx);
    } else if (distFromCenter > 0.1) {
        pushAngle = Math.atan2(dy, dx);
    } else {
        pushAngle = Math.random() * Math.PI * 2;
    }

    const pushDist = clearance - distFromCenter;
    p.x += Math.cos(pushAngle) * pushDist;
    p.y += Math.sin(pushAngle) * pushDist;
}
