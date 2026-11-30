/**
 * Ionrift Bloodshed: Screen Impact & Vignette Service.
 *
 * Evaluates settled combat damage strikes for:
 *  - Single-target Impact Screen Shake (heavy, critical, and fatal blows)
 *  - Multi-target AoE Blast Wave Shake (coalesced simultaneous strikes)
 *  - Peripheral Crimson Damage Vignette
 *
 * Delegates DOM transform composition and vignette rendering to
 * `game.ionrift.library.viewport` (`ViewportService`).
 */

import {
    SETTINGS,
    SPLATTER_INTENSITY,
    SHAKE_INTENSITY_FACTORS,
    HIT_WEIGHT,
    SHAKE_RECIPIENT
} from "../data/constants.mjs";
import { getSetting } from "../settings.mjs";
import { getShakeScale } from "./PerformanceMode.mjs";

const BATCH_COALESCE_MS = 80;

let _pendingBatch = [];
let _batchTimeout = null;

function _safeSetting(key, fallback) {
    try {
        const val = getSetting(key);
        return val !== undefined ? val : fallback;
    } catch {
        return fallback;
    }
}

function _getViewport() {
    return globalThis.game?.ionrift?.library?.viewport ?? null;
}

function _resolveTokenCenter(token) {
    if (!token) return null;
    if ( token.center && Number.isFinite(token.center.x) && Number.isFinite(token.center.y) ) {
        return { x: token.center.x, y: token.center.y };
    }
    const doc = token.document ?? token;
    const x = Number(token.x ?? doc.x);
    const y = Number(token.y ?? doc.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const w = Number(token.w ?? ((doc.width ?? 1) * (globalThis.canvas?.grid?.size || 100))) || 0;
    const h = Number(token.h ?? ((doc.height ?? 1) * (globalThis.canvas?.grid?.size || 100))) || 0;
    return { x: x + (w / 2), y: y + (h / 2) };
}

/**
 * Check whether any world-level screen impact feature is enabled.
 * @returns {boolean}
 */
export function isScreenImpactEnabled() {
    return Boolean(
        _safeSetting(SETTINGS.SCREEN_SHAKE_ENABLED, true) ||
        _safeSetting(SETTINGS.AOE_SHAKE_ENABLED, true) ||
        _safeSetting(SETTINGS.DAMAGE_VIGNETTE_ENABLED, true)
    );
}

/**
 * Determine whether the current client should feel single-target camera shake
 * or damage vignette for the given actor.
 *
 * @param {object|null} actor
 * @param {string} [recipientMode]
 * @returns {boolean}
 */
export function shouldClientReceiveImpact(actor, recipientMode) {
    const mode = recipientMode ?? _safeSetting(SETTINGS.SCREEN_SHAKE_RECIPIENT, SHAKE_RECIPIENT.OWNER_AND_GM);
    if (mode === SHAKE_RECIPIENT.EVERYONE) return true;
    if (mode === SHAKE_RECIPIENT.GM_ONLY) return Boolean(globalThis.game?.user?.isGM);

    // Default: OWNER_AND_GM
    if (!actor) return Boolean(globalThis.game?.user?.isGM);

    const isGM = Boolean(globalThis.game?.user?.isGM);
    if (!isGM) {
        return Boolean(actor.isOwner);
    }

    // For the GM: shake for monsters/NPCs or characters without an active non-GM owner
    const hasActivePlayerOwner = Boolean(
        globalThis.game?.users?.some?.(u =>
            !u.isGM &&
            u.active &&
            (typeof actor.testUserPermission === "function"
                ? actor.testUserPermission(u, "OWNER")
                : false)
        )
    );
    return !hasActivePlayerOwner;
}

/**
 * Determine whether a single strike is severe enough to trigger camera shake / vignette.
 * Filters out light grazing chip damage.
 *
 * @param {object} hit
 * @returns {boolean}
 */
export function isSignificantScreenHit(hit) {
    if (!hit) return false;
    if (hit.isFatal) return true;
    if (hit.weightKey === HIT_WEIGHT.CRITICAL || hit.weightKey === HIT_WEIGHT.HEAVY) return true;
    const ratio = Number(hit.damageRatio) || 0;
    const dmg = Number(hit.damageAmount) || 0;
    if (ratio >= 0.20) return true;
    if (dmg >= 15 && ratio >= 0.15) return true;
    return false;
}

/**
 * Trigger a screen shake via the shared library viewport service.
 *
 * @param {object} [options]
 * @param {number} [options.strength=15]
 * @param {number} [options.duration=400]
 * @param {number} [options.rotation=0.8]
 * @param {{x: number, y: number}|null} [options.origin=null]
 * @param {boolean} [options.force=false] Ignore client opt-out when true
 * @returns {boolean}
 */
export function shakeScreen(options = {}) {
    if (!options.force && !_safeSetting(SETTINGS.SCREEN_SHAKE_CLIENT, true)) {
        return false;
    }
    const viewport = _getViewport();
    if (viewport?.shake) {
        return viewport.shake(_scaleShakeOptions(options));
    }
    return false;
}

function _scaleShakeOptions(options) {
    const scale = getShakeScale();
    if (scale === 1) return options;
    return {
        ...options,
        strength: (options.strength ?? 15) * scale,
        rotation: (options.rotation ?? 0.8) * scale
    };
}

/**
 * Trigger a peripheral damage vignette flash via the shared library viewport service.
 *
 * @param {object} [options]
 * @param {number} [options.severity=0.5]
 * @param {number} [options.duration=600]
 * @param {string|null} [options.color=null]
 * @param {boolean} [options.force=false] Ignore client opt-out when true
 * @returns {boolean}
 */
export function flashScreenVignette(options = {}) {
    if (!options.force && !_safeSetting(SETTINGS.DAMAGE_VIGNETTE_CLIENT, true)) {
        return false;
    }
    const viewport = _getViewport();
    if (viewport?.flashVignette) {
        return viewport.flashVignette(options);
    }
    return false;
}

/**
 * Queue a settled token damage strike for screen shake & vignette evaluation.
 * Coalesces simultaneous multi-target strikes within an 80ms window.
 *
 * @param {object} strike
 * @param {object} strike.actor
 * @param {object} strike.targetToken
 * @param {number} strike.damageAmount
 * @param {number} strike.newHp
 * @param {number} strike.maxHp
 * @param {string} [strike.weightKey]
 * @param {string} [strike.scaleMode]
 * @param {object} [strike.options]
 */
export function queueStrikeScreenImpact({
    actor,
    targetToken,
    damageAmount,
    newHp,
    maxHp,
    weightKey = HIT_WEIGHT.STANDARD,
    scaleMode = SPLATTER_INTENSITY.VISCERAL,
    options = null
} = {}) {
    if (options?.ionriftSuppressShake) return;
    if (!isScreenImpactEnabled()) return;

    const dmg = Number(damageAmount) || 0;
    if (dmg <= 0) return;

    const safeMax = Math.max(1, Number(maxHp) || 1);
    const damageRatio = Math.min(1.5, dmg / safeMax);
    const isFatal = Number(newHp) <= 0;
    const center = _resolveTokenCenter(targetToken);

    _pendingBatch.push({
        actor,
        targetToken,
        center,
        damageAmount: dmg,
        damageRatio,
        isFatal,
        weightKey,
        scaleMode
    });

    if (_batchTimeout) clearTimeout(_batchTimeout);
    _batchTimeout = setTimeout(() => {
        flushPendingScreenImpacts();
    }, BATCH_COALESCE_MS);
}

/**
 * Immediately flush and evaluate all queued strikes.
 * @returns {{ mode: string, triggeredShake: boolean, triggeredVignette: boolean }}
 */
export function flushPendingScreenImpacts() {
    if (_batchTimeout) {
        clearTimeout(_batchTimeout);
        _batchTimeout = null;
    }
    const batch = _pendingBatch;
    _pendingBatch = [];
    return evaluateScreenImpactBatch(batch);
}

/**
 * Clear any pending queued screen impacts without firing them.
 */
export function clearPendingScreenImpacts() {
    if (_batchTimeout) {
        clearTimeout(_batchTimeout);
        _batchTimeout = null;
    }
    _pendingBatch = [];
}

/**
 * Evaluate a batch of simultaneous strikes and trigger AoE or single-target
 * screen shake and crimson vignette flashes.
 *
 * @param {Array<object>} batch
 * @returns {{ mode: string, triggeredShake: boolean, triggeredVignette: boolean }}
 */
export function evaluateScreenImpactBatch(batch) {
    if (!Array.isArray(batch) || batch.length === 0) {
        return { mode: "none", triggeredShake: false, triggeredVignette: false };
    }

    const screenShakeEnabled = Boolean(_safeSetting(SETTINGS.SCREEN_SHAKE_ENABLED, true));
    const aoeShakeEnabled = Boolean(_safeSetting(SETTINGS.AOE_SHAKE_ENABLED, true));
    const vignetteEnabled = Boolean(_safeSetting(SETTINGS.DAMAGE_VIGNETTE_ENABLED, true));
    const clientShakeAllowed = Boolean(_safeSetting(SETTINGS.SCREEN_SHAKE_CLIENT, true));
    const clientVignetteAllowed = Boolean(_safeSetting(SETTINGS.DAMAGE_VIGNETTE_CLIENT, true));

    const scaleMode = batch[0]?.scaleMode ?? _safeSetting(SETTINGS.SPLATTER_INTENSITY, SPLATTER_INTENSITY.VISCERAL);
    const scaleFactor = SHAKE_INTENSITY_FACTORS[scaleMode] ?? 1.0;

    let triggeredShake = false;
    let triggeredVignette = false;

    // 1. Check for Multi-Target Cataclysmic AoE Blast Wave
    if (aoeShakeEnabled && batch.length >= 2) {
        let totalDamage = 0;
        let fatalCount = 0;
        let maxRatio = 0;
        const centers = [];

        for (const hit of batch) {
            totalDamage += hit.damageAmount;
            if (hit.isFatal) fatalCount++;
            if (hit.damageRatio > maxRatio) maxRatio = hit.damageRatio;
            if (hit.center) centers.push(hit.center);
        }

        const isCataclysmicAoe =
            totalDamage >= 50 ||
            fatalCount >= 2 ||
            (batch.length >= 3 && totalDamage >= 35) ||
            maxRatio >= 0.35;

        if (isCataclysmicAoe) {
            let avgX;
            let avgY;
            if (centers.length > 0) {
                avgX = centers.reduce((sum, c) => sum + c.x, 0) / centers.length;
                avgY = centers.reduce((sum, c) => sum + c.y, 0) / centers.length;
            }

            let severity = Math.min(1.0, (totalDamage / 120) + (batch.length * 0.08) + (fatalCount * 0.15));
            severity = Math.max(0.4, severity);

            const strength = (12 + (severity * 24)) * scaleFactor;
            const duration = 500 + (severity * 550);
            const rotation = (0.5 + (severity * 1.8)) * scaleFactor;

            if (clientShakeAllowed) {
                const viewport = _getViewport();
                if (viewport?.shakeForAoe) {
                    const res = viewport.shakeForAoe({
                        x: avgX,
                        y: avgY,
                        strength: strength * getShakeScale(),
                        duration,
                        rotation: rotation * getShakeScale(),
                        severity,
                        flashVignette: false
                    });
                    triggeredShake = Boolean(res?.triggered);
                } else {
                    triggeredShake = shakeScreen({ strength, duration, rotation });
                }
            }

            // Personal crimson vignette for recipients caught in the AoE
            if (vignetteEnabled && clientVignetteAllowed) {
                const recipientHits = batch.filter(h => shouldClientReceiveImpact(h.actor) && isSignificantScreenHit(h));
                if (recipientHits.length > 0) {
                    const vDuration = Math.min(1200, duration * 1.15);
                    triggeredVignette = flashScreenVignette({ severity, duration: vDuration });
                }
            }

            return { mode: "aoe", triggeredShake, triggeredVignette };
        }
    }

    // 2. Single-Target / Recipient-Scoped Heavy Impact
    const recipientSignificantHits = batch.filter(
        h => shouldClientReceiveImpact(h.actor) && isSignificantScreenHit(h)
    );

    if (recipientSignificantHits.length === 0) {
        return { mode: "none", triggeredShake: false, triggeredVignette: false };
    }

    let totalRatio = 0;
    let totalDamage = 0;
    let anyFatal = false;
    let hasCritical = false;
    let primaryCenter = null;

    for (const hit of recipientSignificantHits) {
        totalRatio += hit.damageRatio;
        totalDamage += hit.damageAmount;
        if (hit.isFatal) anyFatal = true;
        if (hit.weightKey === HIT_WEIGHT.CRITICAL) hasCritical = true;
        if (!primaryCenter && hit.center) primaryCenter = hit.center;
    }

    const viewport = _getViewport();
    if (primaryCenter && viewport?.isPointInView && !viewport.isPointInView(primaryCenter.x, primaryCenter.y, 150)) {
        return { mode: "culled", triggeredShake: false, triggeredVignette: false };
    }

    let severity = Math.min(1.0, Math.max(
        totalRatio,
        totalDamage / 80,
        anyFatal ? 0.85 : 0,
        hasCritical ? 0.60 : 0.35
    ));
    if (anyFatal) {
        severity = Math.min(1.0, severity * 1.25);
    }

    const strength = (6 + (severity * 22)) * scaleFactor;
    const duration = 260 + (severity * 480);
    const rotation = (0.25 + (severity * 1.35)) * scaleFactor;

    if (screenShakeEnabled && clientShakeAllowed) {
        triggeredShake = shakeScreen({
            strength,
            duration,
            rotation,
            origin: primaryCenter
        });
    }

    if (vignetteEnabled && clientVignetteAllowed) {
        const vDuration = Math.min(1200, duration * 1.25);
        triggeredVignette = flashScreenVignette({
            severity,
            duration: vDuration
        });
    }

    return { mode: "single", triggeredShake, triggeredVignette };
}

function _animatePreviewElement(el, { strength = 14, duration = 500, rotation = 0.8 } = {}) {
    if (!el || typeof el.animate !== "function") return;
    const dx = Math.round(strength * 0.65);
    const dy = Math.round(strength * 0.5);
    const rot = Number((rotation * 0.55).toFixed(2));
    try {
        el.animate([
            { offset: 0.00, transform: "translate3d(0px, 0px, 0) rotate(0deg)" },
            { offset: 0.12, transform: `translate3d(${-dx}px, ${dy}px, 0) rotate(${-rot}deg)` },
            { offset: 0.26, transform: `translate3d(${Math.round(dx * 0.85)}px, ${-Math.round(dy * 0.85)}px, 0) rotate(${Number((rot * 0.85).toFixed(2))}deg)` },
            { offset: 0.42, transform: `translate3d(${-Math.round(dx * 0.6)}px, ${-Math.round(dy * 0.5)}px, 0) rotate(${-Number((rot * 0.55).toFixed(2))}deg)` },
            { offset: 0.60, transform: `translate3d(${Math.round(dx * 0.4)}px, ${Math.round(dy * 0.4)}px, 0) rotate(${Number((rot * 0.35).toFixed(2))}deg)` },
            { offset: 0.78, transform: `translate3d(${-Math.round(dx * 0.2)}px, ${Math.round(dy * 0.2)}px, 0) rotate(${-Number((rot * 0.15).toFixed(2))}deg)` },
            { offset: 1.00, transform: "translate3d(0px, 0px, 0) rotate(0deg)" }
        ], { duration, easing: " ease-out".trim() });
    } catch {
        /* ignore animation errors in headless environments */
    }
}

/**
 * Trigger a preview of single-target Impact Screen Shake.
 *
 * @param {object} [options]
 * @param {string} [options.scaleMode]
 * @param {HTMLElement|null} [options.appElement=null]
 * @returns {boolean}
 */
export function previewScreenShake({ scaleMode = null, appElement = null } = {}) {
    const mode = scaleMode || _safeSetting(SETTINGS.SPLATTER_INTENSITY, SPLATTER_INTENSITY.VISCERAL);
    const scaleFactor = SHAKE_INTENSITY_FACTORS[mode] ?? 1.0;
    const strength = 18 * scaleFactor;
    const duration = 550;
    const rotation = 1.0 * scaleFactor;

    const shook = shakeScreen({ strength, duration, rotation, force: true });
    if (_safeSetting(SETTINGS.DAMAGE_VIGNETTE_ENABLED, true)) {
        flashScreenVignette({ severity: Math.min(1.0, 0.65 * scaleFactor), duration: 700, force: true });
    }
    _animatePreviewElement(appElement, { strength, duration, rotation });
    return shook;
}

/**
 * Trigger a preview of Cataclysmic AoE Blast Wave Shake.
 *
 * @param {object} [options]
 * @param {string} [options.scaleMode]
 * @param {HTMLElement|null} [options.appElement=null]
 * @returns {boolean}
 */
export function previewAoeShake({ scaleMode = null, appElement = null } = {}) {
    const mode = scaleMode || _safeSetting(SETTINGS.SPLATTER_INTENSITY, SPLATTER_INTENSITY.VISCERAL);
    const scaleFactor = SHAKE_INTENSITY_FACTORS[mode] ?? 1.0;
    const strength = 30 * scaleFactor;
    const duration = 900;
    const rotation = 1.8 * scaleFactor;

    const shook = shakeScreen({ strength, duration, rotation, force: true });
    if (_safeSetting(SETTINGS.DAMAGE_VIGNETTE_ENABLED, true)) {
        flashScreenVignette({ severity: Math.min(1.0, 0.85 * scaleFactor), duration: 1000, force: true });
    }
    _animatePreviewElement(appElement, { strength, duration, rotation });
    return shook;
}

/**
 * Trigger a preview of the Crimson Damage Flash Vignette.
 *
 * @param {object} [options]
 * @param {string} [options.scaleMode]
 * @returns {boolean}
 */
export function previewDamageVignette({ scaleMode = null } = {}) {
    const mode = scaleMode || _safeSetting(SETTINGS.SPLATTER_INTENSITY, SPLATTER_INTENSITY.VISCERAL);
    const scaleFactor = SHAKE_INTENSITY_FACTORS[mode] ?? 1.0;
    return flashScreenVignette({
        severity: Math.min(1.0, 0.75 * scaleFactor),
        duration: 750,
        force: true
    });
}
