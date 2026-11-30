/**
 * SensoryEnvelopeModel: pure mathematical curves and HP bracket classification
 * for Bloodshed's Near-Death (<= 25% HP) and Unconscious (0 HP) sensory states.
 */

export const SENSORY_STATE = {
    HEALTHY: "healthy",
    NEAR_DEATH: "neardeath",
    UNCONSCIOUS: "unconscious"
};

export const SENSORY_PHASE = {
    INACTIVE: "inactive",
    ACUTE: "acute",
    TURN_PULSE: "turnPulse",
    ACCLIMATED: "acclimated"
};

export const NEAR_DEATH_THRESHOLD = 0.25;
export const ACUTE_NEAR_DEATH_MS = 5500;
export const ACUTE_UNCONSCIOUS_MS = 6000;
export const TURN_PULSE_MS = 2600;

/**
 * Resolve the sensory state bracket ("healthy" | "neardeath" | "unconscious") from HP values.
 * @param {number} hp
 * @param {number} maxHp
 * @returns {string}
 */
export function classifySensoryState(hp, maxHp) {
    if (typeof hp !== "number" || typeof maxHp !== "number" || maxHp <= 0) {
        return SENSORY_STATE.HEALTHY;
    }
    if (hp <= 0) return SENSORY_STATE.UNCONSCIOUS;
    const ratio = hp / maxHp;
    if (ratio <= NEAR_DEATH_THRESHOLD) return SENSORY_STATE.NEAR_DEATH;
    return SENSORY_STATE.HEALTHY;
}

/**
 * Evaluate two-beat `lub-dub` cardiac pulse intensity in `[0, 1]` at normalized cycle phase `cyclePhase` in `[0, 1)`.
 * @param {number} cyclePhase
 * @returns {number}
 */
export function evaluateHeartbeatWave(cyclePhase) {
    const p = ((cyclePhase % 1) + 1) % 1;
    const lub = Math.exp(-Math.pow((p - 0.10) / 0.055, 2));
    const dub = 0.68 * Math.exp(-Math.pow((p - 0.27) / 0.065, 2));
    return Math.min(1, lub + dub);
}

/**
 * Evaluate the sensory visual and audio parameters at `elapsedMs` for a given state and phase.
 * Pure mathematical helper exported for deterministic unit testing.
 *
 * @param {Object} opts
 * @param {string} opts.state
 * @param {string} opts.phase
 * @param {number} opts.elapsedMs
 * @param {number} [opts.durationMs=5500]
 * @param {number} [opts.scaleFactor=1.0]
 */
export function evaluateSensoryEnvelope({
    state = SENSORY_STATE.NEAR_DEATH,
    phase = SENSORY_PHASE.ACUTE,
    elapsedMs = 0,
    durationMs = ACUTE_NEAR_DEATH_MS,
    scaleFactor = 1.0
} = {}) {
    const isUnconscious = state === SENSORY_STATE.UNCONSCIOUS;
    const isTurnPulse = phase === SENSORY_PHASE.TURN_PULSE;

    if (phase === SENSORY_PHASE.ACCLIMATED || elapsedMs >= durationMs) {
        return {
            acclimated: true,
            acuteEnvelope: 0,
            heartbeat: 0,
            blurPx: 0,
            saturation: 1,
            brightness: 1,
            chromaOffsetPx: 0,
            vignetteOpacity: isUnconscious ? 0.18 : 0.14,
            vignetteAperturePct: isUnconscious ? 40 : 44,
            swayX: 0,
            swayY: 0,
            swayRot: 0,
            swayScale: 1,
            audioDuckRatio: 1,
            lowPassHz: 18000
        };
    }

    const progress = Math.max(0, Math.min(1, elapsedMs / Math.max(1, durationMs)));
    const attackMs = isTurnPulse ? 160 : 320;
    const plateauEnd = isTurnPulse ? 0.54 : 0.35;
    const attack = Math.min(1, elapsedMs / attackMs);
    const decay = progress < plateauEnd
        ? 1.0
        : 0.5 * (1 + Math.cos(Math.PI * ((progress - plateauEnd) / (1 - plateauEnd))));
    const acuteEnvelope = attack * decay;

    const periodMs = isUnconscious ? 1300 : 960;
    const heartbeat = evaluateHeartbeatWave(elapsedMs / periodMs) * acuteEnvelope;

    const peakBlur = (isUnconscious ? 6.8 : (isTurnPulse ? 4.4 : 5.2)) * scaleFactor;
    const blurPx = peakBlur * (isTurnPulse
        ? (0.40 * acuteEnvelope + 0.60 * heartbeat)
        : (0.65 * acuteEnvelope + 0.35 * heartbeat));

    const saturation = isUnconscious
        ? (1 - 0.76 * acuteEnvelope)
        : (1 + (isTurnPulse ? 0.34 : 0.24) * acuteEnvelope);
    const brightness = isUnconscious
        ? (1 - 0.28 * acuteEnvelope)
        : (1 - (isTurnPulse ? 0.12 : 0.08) * acuteEnvelope);

    const chromaOffsetPx = (isUnconscious ? 4.5 : (isTurnPulse ? 7.2 : 6.5)) * scaleFactor * (
        isTurnPulse
            ? (0.35 * acuteEnvelope + 0.65 * heartbeat)
            : (0.55 * acuteEnvelope + 0.45 * heartbeat)
    );

    const baseRestOpacity = isUnconscious ? 0.18 : 0.14;
    const peakVignette = isTurnPulse
        ? (isUnconscious ? 0.94 : 0.90)
        : (isUnconscious ? 0.82 : 0.72);
    const pulseMix = isTurnPulse
        ? Math.min(1.0, 0.38 * acuteEnvelope + 0.72 * heartbeat)
        : (0.62 * acuteEnvelope + 0.38 * heartbeat);
    const vignetteOpacity = baseRestOpacity + (peakVignette - baseRestOpacity) * pulseMix;

    const restAperture = isUnconscious ? 38 : 42;
    const vignetteAperturePct = isTurnPulse
        ? Math.max(20, restAperture - 5 * acuteEnvelope - 15 * heartbeat)
        : Math.max(26, restAperture - 6 * acuteEnvelope - 8 * heartbeat);

    const tSec = elapsedMs / 1000;
    const swayMult = isTurnPulse ? 0.24 : 1.0;
    const swayAmp = (isUnconscious ? 6.5 : 5.4) * swayMult * scaleFactor * acuteEnvelope;
    const swayRotAmp = (isUnconscious ? 0.48 : 0.38) * swayMult * scaleFactor * acuteEnvelope;
    const swayX = Math.sin(tSec * 2.1) * swayAmp;
    const swayY = Math.sin(tSec * 4.2) * (swayAmp * 0.62) + (!isTurnPulse && isUnconscious ? acuteEnvelope * 3.0 : 0);
    const swayRot = Math.cos(tSec * 2.1) * swayRotAmp;
    const swayScale = 1 + ((isTurnPulse ? 0.0042 : 0.0075) * heartbeat * scaleFactor);

    const minCutoff = isUnconscious ? 220 : 360;
    const lowPassHz = Math.round(minCutoff * Math.pow(18000 / minCutoff, 1 - acuteEnvelope));
    const audioDuckRatio = 1 - (isUnconscious ? 0.62 : 0.52) * acuteEnvelope;

    return {
        acclimated: false,
        acuteEnvelope,
        heartbeat,
        blurPx,
        saturation,
        brightness,
        chromaOffsetPx,
        vignetteOpacity,
        vignetteAperturePct,
        swayX,
        swayY,
        swayRot,
        swayScale,
        audioDuckRatio,
        lowPassHz
    };
}
