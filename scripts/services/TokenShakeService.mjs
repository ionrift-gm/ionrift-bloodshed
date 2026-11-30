/**
 * TokenShakeService: Kinetic token impact shake and recoil for Ionrift Bloodshed.
 *
 * Combines directional spring recoil (away from the attacker or strike angle),
 * comparative creature size scaling, damage-proportional displacement, and
 * micro-rotational shock with lockstep token wound overlay movement.
 *
 * Invariant Guarantee:
 * - Animates token.mesh and token.pivot relative to live token.center / rotation
 *   each frame (never mutates token.document.x/y).
 * - Restores canonical coordinates, angles, and pivots upon completion or cancellation.
 */

import {
    MODULE_ID,
    SIZE_SCALES,
    SHAKE_INTENSITY_FACTORS,
    SPLATTER_INTENSITY
} from "../data/constants.mjs";

/** @type {Map<string, { cleanup: Function }>} tokenId -> active shake cleanup handle */
const _activeShakes = new Map();

/**
 * Calculates direction vector and distance between attacker and target.
 *
 * @param {Object|null} attackerToken - Token placeable or position object
 * @param {Object|null} targetToken - Token placeable or position object
 * @returns {{nx: number, ny: number, dist: number, hasAttacker: boolean}}
 */
export function calculateAttackerVector(attackerToken, targetToken) {
    if (!attackerToken || !targetToken) {
        return { nx: 0, ny: 0, dist: 0, hasAttacker: false };
    }

    const ax = attackerToken.center?.x ?? attackerToken.x ?? 0;
    const ay = attackerToken.center?.y ?? attackerToken.y ?? 0;
    const tx = targetToken.center?.x ?? targetToken.x ?? 0;
    const ty = targetToken.center?.y ?? targetToken.y ?? 0;

    const dx = tx - ax;
    const dy = ty - ay;
    const dist = Math.hypot(dx, dy);

    if (dist < 0.001) {
        return { nx: 0, ny: 0, dist: 0, hasAttacker: false };
    }

    return {
        nx: dx / dist,
        ny: dy / dist,
        dist,
        hasAttacker: true
    };
}

/**
 * Computes comparative size multiplier between attacker and target.
 *
 * Scaling range: [0.25, 2.5]
 * - Medium (1.0) hitting Huge (3.0): 0.333x
 * - Huge (3.0) hitting Medium (1.0): 2.5x (clamped)
 * - Medium (1.0) hitting Medium (1.0): 1.0x
 *
 * @param {Object|null} attackerActor
 * @param {Object|null} targetActor
 * @returns {number}
 */
export function calculateSizeMultiplier(attackerActor, targetActor) {
    if (!attackerActor || !targetActor) return 1.0;

    const attackerTrait = _extractActorSizeCode(attackerActor);
    const targetTrait = _extractActorSizeCode(targetActor);

    const attackerScale = SIZE_SCALES[attackerTrait] ?? Math.max(0.5, Number(attackerActor.token?.width) || 1.0);
    const targetScale = SIZE_SCALES[targetTrait] ?? Math.max(0.5, Number(targetActor.token?.width) || 1.0);

    if (targetScale <= 0) return 1.0;

    const ratio = attackerScale / targetScale;
    return Math.max(0.25, Math.min(2.5, ratio));
}

function _extractActorSizeCode(actor) {
    const raw = actor?.system?.traits?.size?.value ?? actor?.system?.traits?.size;
    return typeof raw === "string" ? raw.toLowerCase().trim() : null;
}

/**
 * Calculates damage severity ratio relative to effective max HP.
 *
 * @param {number} damageTaken
 * @param {Object|number|null} targetActorOrMaxHp
 * @returns {number} Value in [0.05, 1.0]
 */
export function calculateDamageProportion(damageTaken, targetActorOrMaxHp) {
    const rawDamage = Math.max(0, Number(damageTaken) || 0);
    let effectiveMax = 10;

    if (typeof targetActorOrMaxHp === "number" && targetActorOrMaxHp > 0) {
        effectiveMax = targetActorOrMaxHp;
    } else if (targetActorOrMaxHp && typeof targetActorOrMaxHp === "object") {
        const hpObj = targetActorOrMaxHp.system?.attributes?.hp
            ?? targetActorOrMaxHp.system?.resources?.hp
            ?? targetActorOrMaxHp.system?.hp;
        const baseMax = Number(hpObj?.max) || 10;
        const tempMax = Number(hpObj?.tempmax) || 0;
        effectiveMax = Math.max(1, baseMax + tempMax);
    }

    const ratio = rawDamage / effectiveMax;
    return Math.max(0.05, Math.min(1.0, ratio));
}

/**
 * Calculates the peak displacement in canvas pixels.
 *
 * Formula: baseDistance * intensityFactor * sizeMultiplier * sqrt(damageRatio * 2)
 * Clamped strictly to [0.5, maxDisplacement] pixels to keep animations grounded on the grid.
 *
 * @param {Object} [params]
 * @param {number} [params.sizeMultiplier=1.0]
 * @param {number} [params.damageRatio=0.2]
 * @param {number} [params.intensityFactor=1.0]
 * @param {number} [params.baseDistance=4.0]
 * @param {number} [params.maxDisplacement=12.0]
 * @returns {number}
 */
export function calculateFlinchDisplacement({
    sizeMultiplier = 1.0,
    damageRatio = 0.2,
    intensityFactor = 1.0,
    baseDistance = 4.0,
    maxDisplacement = 12.0
} = {}) {
    const damageFactor = Math.sqrt(Math.max(0.05, damageRatio) * 2);
    const raw = baseDistance * intensityFactor * sizeMultiplier * damageFactor;
    return Math.max(0.5, Math.min(maxDisplacement, raw));
}

/**
 * Evaluates the animated offsets and rotation at a given normalized frame progress p in [0, 1].
 *
 * @param {number} p - Progress between 0 and 1
 * @param {number} displacement - Peak pixel displacement
 * @param {Object} [options]
 * @param {boolean} [options.hasAttacker=true]
 * @param {number} [options.nx=0]
 * @param {number} [options.ny=0]
 * @param {boolean} [options.enableRotation=true]
 * @param {number} [options.sizeMultiplier=1.0]
 * @param {boolean} [options.judder=false]
 * @returns {{offsetX: number, offsetY: number, shockAngle: number}}
 */
export function calculateTweenFrame(p, displacement, {
    hasAttacker = true,
    nx = 0,
    ny = 0,
    enableRotation = true,
    sizeMultiplier = 1.0,
    judder = false,
    damageRatio = 0.35
} = {}) {
    if (p >= 1.0) {
        return { offsetX: 0, offsetY: 0, shockAngle: 0 };
    }

    const severity = Math.min(1.25, Math.max(0.20, Math.pow(Math.max(0.05, damageRatio) / 0.35, 0.75)));

    if (hasAttacker) {
        // Underdamped harmonic spring pushing away from attacker, then rebounding elastically
        const spring = Math.sin(2.5 * Math.PI * p) * Math.exp(-2.8 * p);
        const recoil = spring * displacement * 1.45;

        // High-frequency workbench impact judder along and across the strike axis, scaled by hit severity
        const axialJudder = judder
            ? Math.sin(11 * Math.PI * p) * Math.pow(1 - p, 1.2) * displacement * 0.65 * severity
            : 0;
        const perpJudder = judder
            ? Math.sin(15 * Math.PI * p) * Math.pow(1 - p, 1.35) * displacement * 0.45 * severity
            : 0;

        const rotFreq = judder ? 9 : 3;
        const baseRotAmp = judder
            ? Math.min(6.0, 2.8 * sizeMultiplier)
            : Math.min(3.5, 1.4 * sizeMultiplier);
        const rotAmp = baseRotAmp * severity;
        const shockAngle = enableRotation
            ? Math.sin(rotFreq * Math.PI * p) * Math.exp(-3.2 * p) * rotAmp
            : 0;

        const totalAxial = recoil + axialJudder;
        return {
            offsetX: (nx * totalAxial) - (ny * perpJudder),
            offsetY: (ny * totalAxial) + (nx * perpJudder),
            shockAngle
        };
    }

    // Omnidirectional judder / tremor for untargeted or environmental damage
    const freq = judder ? 12 : 6;
    const decay = Math.exp(-3.2 * p);
    const jitter = Math.sin(freq * Math.PI * p) * decay;
    const offsetX = jitter * (displacement * (judder ? 0.95 : 0.7));
    const offsetY = Math.cos((freq + 3) * Math.PI * p) * decay * (displacement * (judder ? 0.75 : 0.4));
    const shockAngle = enableRotation ? (jitter * (judder ? 4.0 : 2.0) * severity) : 0;

    return {
        offsetX,
        offsetY,
        shockAngle
    };
}

/**
 * Plays a non-destructive directional recoil and impact shake on a token.
 * Moves both token.mesh and token.pivot so Bloodshed wound overlays move in lockstep.
 *
 * @param {Token} targetToken
 * @param {Object} [options]
 * @param {Token|null} [options.attackerToken=null]
 * @param {number} [options.angle] - Explicit strike angle in radians (attacker -> target)
 * @param {number} [options.damageAmount=10]
 * @param {number} [options.damage] - Alias for damageAmount
 * @param {number} [options.maxHp]
 * @param {string} [options.weight] - Optional hit weight tier ("graze" | "standard" | "heavy" | "critical")
 * @param {string} [options.scaleMode]
 * @param {number} [options.duration]
 * @param {number} [options.overrideDistance]
 * @param {boolean} [options.enableRotation=true]
 */
export function shakeToken(targetToken, options = {}) {
    if (!targetToken?.mesh || targetToken.destroyed || targetToken._destroyed || targetToken.mesh.destroyed) {
        return;
    }

    const tokenId = targetToken.id;
    if (tokenId) cancelTokenShake(tokenId);

    const attackerToken = options.attackerToken ?? null;
    let { nx, ny, hasAttacker } = calculateAttackerVector(attackerToken, targetToken);
    if (!hasAttacker && typeof options.angle === "number" && Number.isFinite(options.angle)) {
        nx = Math.cos(options.angle);
        ny = Math.sin(options.angle);
        hasAttacker = true;
    }

    const damage = options.damageAmount ?? options.damage ?? 10;
    const sizeMultiplier = calculateSizeMultiplier(attackerToken?.actor, targetToken.actor);
    const rawDamageRatio = calculateDamageProportion(damage, options.maxHp ?? targetToken.actor);
    const damageRatio = options.weight === "critical"
        ? Math.max(0.55, rawDamageRatio)
        : rawDamageRatio;
    const scaleKey = options.scaleMode ?? SPLATTER_INTENSITY.VISCERAL;
    const numScale = typeof scaleKey === "number" ? scaleKey : Number.parseFloat(scaleKey);
    const intensityFactor = Number.isFinite(numScale)
        ? (numScale <= 1.0 ? 0.65 + (numScale - 0.5) * 0.70 : 1.0 + (numScale - 1.0) * 0.40)
        : (SHAKE_INTENSITY_FACTORS[scaleKey] ?? 1.0);

    const tokenSpan = Math.max(targetToken.w ?? 0, targetToken.h ?? 0, canvas?.grid?.size ?? 100);
    const gridScale = Math.max(1.0, tokenSpan / 100);

    // Low-ratio hits (< 20% max HP) taper down smoothly so grazes feel like a light flinch
    const lowEndTaper = damageRatio < 0.20 ? (0.45 + 0.55 * (damageRatio / 0.20)) : 1.0;
    const displacement = options.overrideDistance ?? calculateFlinchDisplacement({
        sizeMultiplier,
        damageRatio,
        intensityFactor,
        baseDistance: 9.0 * gridScale * lowEndTaper,
        maxDisplacement: 24.0 * gridScale
    });

    // Scale duration from 155ms (5% graze) up to 320ms (50%+ heavy/critical blow)
    const severityNorm = Math.min(1.0, Math.max(0, (damageRatio - 0.05) / 0.45));
    const defaultDuration = Math.round(155 + severityNorm * 165);
    const duration = Math.max(60, Number(options.duration) || defaultDuration);
    const enableRotation = options.enableRotation !== false;
    const fallbackX = targetToken.center?.x ?? targetToken.x ?? 0;
    const fallbackY = targetToken.center?.y ?? targetToken.y ?? 0;
    const startTime = _now();

    const syncAttachedOverlayAngle = (angleDeg) => {
        if (!Array.isArray(targetToken.children)) return;
        const rotRad = (angleDeg * Math.PI) / 180;
        for (const child of targetToken.children) {
            if (child?.name === `${MODULE_ID}-token-marks` || child?.name === `${MODULE_ID}-token-drips`) {
                child.angle = angleDeg;
                child.rotation = rotRad;
            }
        }
    };

    const cleanup = () => {
        canvas?.app?.ticker?.remove?.(tick);
        if (tokenId) _activeShakes.delete(tokenId);
        if (!targetToken.destroyed && !targetToken._destroyed && targetToken.mesh && !targetToken.mesh.destroyed) {
            const restingAngle = targetToken.document?.lockRotation ? 0 : (targetToken.document?.rotation || 0);
            targetToken.mesh.angle = restingAngle;
            syncAttachedOverlayAngle(restingAngle);
            const cx = targetToken.center?.x ?? fallbackX;
            const cy = targetToken.center?.y ?? fallbackY;
            targetToken.mesh.position?.set?.(cx, cy);
            targetToken.pivot?.set?.(0, 0);
        }
    };

    const tick = () => {
        if (targetToken.destroyed || targetToken._destroyed || !targetToken.mesh || targetToken.mesh.destroyed) {
            cleanup();
            return;
        }

        const elapsed = _now() - startTime;
        const p = Math.min(1.0, Math.max(0, elapsed / duration));

        const frame = calculateTweenFrame(p, displacement, {
            hasAttacker,
            nx,
            ny,
            enableRotation,
            sizeMultiplier,
            judder: true,
            damageRatio
        });

        const restingAngle = targetToken.document?.lockRotation ? 0 : (targetToken.document?.rotation || 0);
        const cx = targetToken.center?.x ?? fallbackX;
        const cy = targetToken.center?.y ?? fallbackY;
        const shockAngleDeg = restingAngle + frame.shockAngle;

        targetToken.mesh.angle = shockAngleDeg;
        syncAttachedOverlayAngle(shockAngleDeg);
        targetToken.mesh.position?.set?.(cx + frame.offsetX, cy + frame.offsetY);
        targetToken.pivot?.set?.(-frame.offsetX, -frame.offsetY);

        if (p >= 1.0) {
            cleanup();
        }
    };

    if (tokenId) {
        _activeShakes.set(tokenId, { cleanup });
    }
    canvas?.app?.ticker?.add?.(tick);
}

/**
 * Cancels an active token shake and restores the token's resting transform.
 *
 * @param {string} tokenId
 */
export function cancelTokenShake(tokenId) {
    if (!tokenId) return;
    const entry = _activeShakes.get(tokenId);
    if (entry) {
        entry.cleanup();
        _activeShakes.delete(tokenId);
    }
}

/**
 * Cancels all active token shakes across the scene.
 */
export function clearAllTokenShakes() {
    for (const [, entry] of _activeShakes) {
        try { entry.cleanup(); } catch {}
    }
    _activeShakes.clear();
}

/**
 * Checks whether a token currently has an active shake animation.
 *
 * @param {string} tokenId
 * @returns {boolean}
 */
export function hasActiveTokenShake(tokenId) {
    return _activeShakes.has(tokenId);
}

function _now() {
    return (typeof performance !== "undefined" && typeof performance.now === "function")
        ? performance.now()
        : Date.now();
}
