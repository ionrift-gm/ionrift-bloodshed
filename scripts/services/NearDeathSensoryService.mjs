/**
 * NearDeathSensoryService: manages the low-health ("Near Death" <= 25% HP) and
 * knockout ("Unconscious" 0 HP) sensory state for the owning player.
 *
 * Solves tabletop time-dilation fatigue via a 3-phase envelope:
 *   1. Acute Trauma Shock (5.5s–6.0s on crossing into Near Death or Unconscious):
 *      - Under-UI peripheral radial blur, chromatic fringe, and pulsing crimson/charcoal tunnel (`z-index: 5`, strictly beneath Foundry UI).
 *      - Slow, heavy disoriented camera sway via `ViewportService.setSway`.
 *      - Audio high-frequency roll-off / ambient ducking + synthesized low-pass vascular pressure & sub-bass `lub-dub` heartbeats.
 *   2. Adrenaline Acclimation (after ~5.5s):
 *      - Blur, chromatic aberration, camera sway, and audio muffling all clear back to 100% normal clarity.
 *      - Only a subtle, static corner frame (`~14–18%` opacity beneath all UI) remains while the character stays in critical health.
 *   3. Contextual Turn-Start Re-Pulse (2.6s when the Combat Tracker advances to the player's turn):
 *      - Brief 2-beat somatic reminder (heartbeat + momentary peripheral tighten + brief audio dip) right when the player acts or rolls a Death Save.
 */

import { MODULE_ID, SETTINGS, SHAKE_INTENSITY_FACTORS, SPLATTER_INTENSITY } from "../data/constants.mjs";
import { getSetting } from "../settings.mjs";
import { isReducedEffects } from "./PerformanceMode.mjs";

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
const ACUTE_NEAR_DEATH_MS = 5500;
const ACUTE_UNCONSCIOUS_MS = 6000;
const TURN_PULSE_MS = 2600;

/** @type {Map<string, string>} actorKey -> last known SENSORY_STATE */
const _actorSensoryStates = new Map();

/** @type {string|null} Currently tracked local actorKey driving the overlay */
let _activeActorKey = null;

/** @type {string} Current SENSORY_STATE ("healthy" | "neardeath" | "unconscious") */
let _currentState = SENSORY_STATE.HEALTHY;

/** @type {string} Current SENSORY_PHASE ("inactive" | "acute" | "turnPulse" | "acclimated") */
let _currentPhase = SENSORY_PHASE.INACTIVE;

/** @type {number} Timestamp when the active acute/turnPulse envelope started */
let _envelopeStartTime = 0;

/** @type {number} Duration of the active acute/turnPulse envelope in ms */
let _envelopeDurationMs = 0;

/** @type {number|null} requestAnimationFrame ID for the active sensory envelope */
let _rafId = null;

/** @type {HTMLElement|null} Root overlay element (`#ionrift-bloodshed-periphery`, z-index 5 beneath UI) */
let _overlayEl = null;

/** @type {HTMLElement|null} Peripheral backdrop-filter blur ring element */
let _blurEl = null;

/** @type {HTMLElement|null} Peripheral chromatic fringe & crimson/charcoal vignette element */
let _vignetteEl = null;

/** @type {AudioContext|null} Fallback WebAudio context when `game.audio.context` is unavailable */
let _fallbackAudioCtx = null;

/** @type {Map<object, number>} Active Foundry sound / HTMLMediaElement -> original volume before ducking */
const _duckedAudioElements = new Map();

/** @type {Map<object, {filter: BiquadFilterNode, gainNode: AudioNode, dest: AudioNode}>} */
const _insertedLowPassFilters = new Map();

/** @type {string|null} Last combat turn signature (`${combatId}:${round}:${turn}`) to prevent duplicate turn pulses */
let _lastCombatTurnKey = null;

/** @type {WeakMap<object, Map<number, AudioBuffer>>} Brown-noise buffers keyed by audio context, then frame count */
const _noiseBufferCache = new WeakMap();

function _now() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function _resolveViewport() {
    return globalThis.game?.ionrift?.library?.viewport ?? null;
}

/**
 * Check whether the Near-Death Sensory State is enabled in world and client settings.
 * @returns {boolean}
 */
export function isNearDeathSensoryEnabled() {
    try {
        if (!getSetting(SETTINGS.NEAR_DEATH_SENSORY_ENABLED)) return false;
        if (getSetting(SETTINGS.NEAR_DEATH_SENSORY_CLIENT) === false) return false;
        return true;
    } catch {
        return true;
    }
}

/**
 * Determine whether the current client should experience the personal Near-Death sensory state
 * for a given Actor / Token.
 * - Non-GM players receive it only for their assigned character or an actor they own.
 * - The GM receives it when no active player owns the actor AND the actor is a character (`type === "character"`)
 *   or the GM currently has the token selected (`token?.controlled`).
 *
 * @param {Actor|null} actor
 * @param {Token|null} [token=null]
 * @returns {boolean}
 */
export function shouldClientReceiveSensoryState(actor, token = null) {
    if (!actor) return false;
    const user = globalThis.game?.user;
    if (!user) return true;

    if (!user.isGM) {
        if (user.character?.id && actor.id === user.character.id) return true;
        return Boolean(actor.isOwner);
    }

    // If an active non-GM player owns this actor, do not hijack the GM's screen
    const users = globalThis.game?.users;
    if (users && typeof actor.testUserPermission === "function") {
        const iter = Array.isArray(users) ? users : (users.contents ?? []);
        const hasActivePlayerOwner = iter.some(u =>
            u && !u.isGM && u.active && actor.testUserPermission(u, "OWNER")
        );
        if (hasActivePlayerOwner) return false;
    }

    if (user.character?.id && actor.id === user.character.id) return true;
    if (token?.controlled) return true;
    if (actor.type === "character" || actor.hasPlayerOwner) return true;
    return false;
}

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

function _ensureOverlayElements() {
    if (typeof document === "undefined" || !document.body) return null;

    const styleId = `${MODULE_ID}-sensory-styles`;
    const overlayId = `${MODULE_ID}-periphery`;
    if (document.head && !document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = `
#${overlayId} {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 5;
    overflow: hidden;
    opacity: 0;
    transition: opacity 420ms ease-out;
    will-change: opacity;
}
#${overlayId} .ionrift-periphery-blur {
    position: absolute;
    inset: 0;
    pointer-events: none;
    backdrop-filter: blur(0px) saturate(1) brightness(1);
    -webkit-backdrop-filter: blur(0px) saturate(1) brightness(1);
    mask-image: radial-gradient(ellipse at center, transparent 36%, rgba(0, 0, 0, 0.48) 64%, rgba(0, 0, 0, 0.96) 92%);
    -webkit-mask-image: radial-gradient(ellipse at center, transparent 36%, rgba(0, 0, 0, 0.48) 64%, rgba(0, 0, 0, 0.96) 92%);
    will-change: backdrop-filter;
}
#${overlayId} .ionrift-periphery-vignette {
    position: absolute;
    inset: 0;
    pointer-events: none;
    will-change: background, box-shadow, transform;
}
`;
        document.head.appendChild(style);
    }

    if (!_overlayEl || !_overlayEl.isConnected) {
        _overlayEl = document.getElementById(overlayId);
        if (!_overlayEl) {
            _overlayEl = document.createElement("div");
            _overlayEl.id = overlayId;

            _blurEl = document.createElement("div");
            _blurEl.className = "ionrift-periphery-blur";

            _vignetteEl = document.createElement("div");
            _vignetteEl.className = "ionrift-periphery-vignette";

            _overlayEl.appendChild(_blurEl);
            _overlayEl.appendChild(_vignetteEl);

            // Insert immediately after #board if present so it sits beneath #interface / Foundry UI
            const board = document.getElementById("board");
            if (board?.parentNode) {
                board.insertAdjacentElement("afterend", _overlayEl);
            } else {
                document.body.appendChild(_overlayEl);
            }
        } else {
            _blurEl = _overlayEl.querySelector(".ionrift-periphery-blur");
            _vignetteEl = _overlayEl.querySelector(".ionrift-periphery-vignette");
        }
    }

    return _overlayEl;
}

/**
 * Evaluate two-beat `lub-dub` cardiac pulse intensity in `[0, 1]` at normalized cycle phase `cyclePhase` in `[0, 1)`.
 * @param {number} cyclePhase
 * @returns {number}
 */
export function evaluateHeartbeatWave(cyclePhase) {
    const p = ((cyclePhase % 1) + 1) % 1;
    // Primary systolic "lub" peak around p = 0.10, secondary diastolic "dub" peak around p = 0.28
    const lub = Math.exp(-Math.pow((p - 0.10) / 0.055, 2));
    const dub = 0.68 * Math.exp(-Math.pow((p - 0.27) / 0.065, 2));
    return Math.min(1, lub + dub);
}

/**
 * Evaluate the sensory visual & audio parameters at `elapsedMs` for a given state and phase.
 * Pure mathematical helper exported for deterministic unit testing.
 *
 * @param {Object} opts
 * @param {string} opts.state       SENSORY_STATE.NEAR_DEATH | SENSORY_STATE.UNCONSCIOUS
 * @param {string} opts.phase       SENSORY_PHASE.ACUTE | SENSORY_PHASE.TURN_PULSE | SENSORY_PHASE.ACCLIMATED
 * @param {number} opts.elapsedMs
 * @param {number} [opts.durationMs=5500]
 * @param {number} [opts.scaleFactor=1.0]
 * @returns {{
 *   acclimated: boolean,
 *   acuteEnvelope: number,
 *   heartbeat: number,
 *   blurPx: number,
 *   saturation: number,
 *   brightness: number,
 *   chromaOffsetPx: number,
 *   vignetteOpacity: number,
 *   swayX: number,
 *   swayY: number,
 *   swayRot: number,
 *   swayScale: number,
 *   audioDuckRatio: number,
 *   lowPassHz: number
 * }}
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
    // Turn pulse snaps in faster (160ms) and holds plateau longer (54%) so both heartbeats hit with full presence
    const attackMs = isTurnPulse ? 160 : 320;
    const plateauEnd = isTurnPulse ? 0.54 : 0.35;
    const attack = Math.min(1, elapsedMs / attackMs);
    const decay = progress < plateauEnd
        ? 1.0
        : 0.5 * (1 + Math.cos(Math.PI * ((progress - plateauEnd) / (1 - plateauEnd))));
    const acuteEnvelope = attack * decay;

    // Cardiac cycle: ~62 BPM (960ms period) for Near Death, slowing ~46 BPM (1300ms period) for Unconscious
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

    // Constrict the inner clear aperture inward on each cardiac beat (especially pronounced on Turn Pulse)
    const restAperture = isUnconscious ? 38 : 42;
    const vignetteAperturePct = isTurnPulse
        ? Math.max(20, restAperture - 5 * acuteEnvelope - 15 * heartbeat)
        : Math.max(26, restAperture - 6 * acuteEnvelope - 8 * heartbeat);

    // Camera sway: Turn Pulse keeps lateral/rotational movement minimal (~24%) so targeting/clicking on your turn stays steady
    const tSec = elapsedMs / 1000;
    const swayMult = isTurnPulse ? 0.24 : 1.0;
    const swayAmp = (isUnconscious ? 6.5 : 5.4) * swayMult * scaleFactor * acuteEnvelope;
    const swayRotAmp = (isUnconscious ? 0.48 : 0.38) * swayMult * scaleFactor * acuteEnvelope;
    const swayX = Math.sin(tSec * 2.1) * swayAmp;
    const swayY = Math.sin(tSec * 4.2) * (swayAmp * 0.62) + (!isTurnPulse && isUnconscious ? acuteEnvelope * 3.0 : 0);
    const swayRot = Math.cos(tSec * 2.1) * swayRotAmp;
    const swayScale = 1 + ((isTurnPulse ? 0.0042 : 0.0075) * heartbeat * scaleFactor);

    // Audio low-pass cutoff & ambient ducking: drops during shock, opens smoothly back to 100% clarity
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

function _applyVisualFrame(env, state, reduced = false) {
    const el = _ensureOverlayElements();
    if (!el) return;

    const isUnconscious = state === SENSORY_STATE.UNCONSCIOUS;
    el.style.opacity = "1";

    if (_blurEl) {
        if (reduced || (env.blurPx <= 0.08 && Math.abs(env.saturation - 1) <= 0.02)) {
            _blurEl.style.backdropFilter = "none";
            _blurEl.style.webkitBackdropFilter = "none";
        } else {
            const filterStr = `blur(${env.blurPx.toFixed(2)}px) saturate(${env.saturation.toFixed(2)}) brightness(${env.brightness.toFixed(2)})`;
            _blurEl.style.backdropFilter = filterStr;
            _blurEl.style.webkitBackdropFilter = filterStr;
        }
    }

    if (_vignetteEl) {
        const vOp = env.vignetteOpacity;
        const beat = env.heartbeat ?? 0;
        const midAlpha = Math.min(0.88, vOp * (0.48 + 0.18 * beat)).toFixed(3);
        const edgeAlpha = Math.min(0.96, vOp * (0.90 + 0.08 * beat)).toFixed(3);
        const innerPct = Math.round(env.vignetteAperturePct ?? (isUnconscious ? 38 : 42));
        const midPct = Math.min(82, innerPct + 31);
        const chroma = env.chromaOffsetPx;

        if (isUnconscious) {
            _vignetteEl.style.background = `radial-gradient(circle at center, transparent ${innerPct}%, rgba(28, 10, 14, ${midAlpha}) ${midPct}%, rgba(12, 4, 6, ${edgeAlpha}) 100%)`;
        } else {
            _vignetteEl.style.background = `radial-gradient(circle at center, transparent ${innerPct}%, rgba(135, 8, 14, ${midAlpha}) ${midPct}%, rgba(185, 6, 12, ${edgeAlpha}) 100%)`;
        }

        if (chroma > 0.25 && !reduced) {
            const cRed = Math.min(0.68, 0.38 * env.acuteEnvelope + 0.28 * beat).toFixed(3);
            const cCyan = Math.min(0.45, 0.24 * env.acuteEnvelope + 0.16 * beat).toFixed(3);
            const glow = Math.min(0.82, 0.46 * vOp + 0.26 * beat).toFixed(3);
            const glowSpread = Math.round(95 + 50 * beat);
            _vignetteEl.style.boxShadow = [
                `inset ${chroma.toFixed(1)}px 0 ${Math.round(28 + chroma * 4)}px rgba(255, 24, 36, ${cRed})`,
                `inset -${chroma.toFixed(1)}px 0 ${Math.round(28 + chroma * 4)}px rgba(0, 210, 255, ${cCyan})`,
                `inset 0 0 ${glowSpread}px rgba(175, 10, 18, ${glow})`
            ].join(", ");
        } else {
            const subtleGlow = (0.32 * vOp).toFixed(3);
            _vignetteEl.style.boxShadow = `inset 0 0 70px rgba(120, 8, 14, ${subtleGlow})`;
        }
    }

    const viewport = _resolveViewport();
    if (viewport?.setSway) {
        if (env.acclimated || reduced) {
            viewport.resetSway();
        } else {
            viewport.setSway({
                x: env.swayX,
                y: env.swayY,
                rotation: env.swayRot,
                scale: env.swayScale
            });
        }
    }
}

function _applyAudioDuckFrame(env) {
    const playing = globalThis.game?.audio?.playing;
    if (playing && typeof playing.values === "function") {
        for (const sound of playing.values()) {
            if (!sound) continue;
            const mediaEl = sound.element ?? sound.container?.element ?? sound.node ?? null;
            if (mediaEl && typeof mediaEl.volume === "number") {
                if (!_duckedAudioElements.has(mediaEl)) {
                    _duckedAudioElements.set(mediaEl, mediaEl.volume);
                }
                const origVol = _duckedAudioElements.get(mediaEl) ?? 1;
                if (env.acclimated) {
                    mediaEl.volume = origVol;
                } else {
                    mediaEl.volume = Math.max(0, Math.min(1, origVol * env.audioDuckRatio));
                }
            }
        }
    }

    if (env.acclimated) {
        _restoreDuckedAudio();
    }
}

function _restoreDuckedAudio() {
    for (const [mediaEl, origVol] of _duckedAudioElements.entries()) {
        try {
            if (mediaEl && typeof origVol === "number") {
                mediaEl.volume = Math.max(0, Math.min(1, origVol));
            }
        } catch {}
    }
    _duckedAudioElements.clear();

    for (const [, entry] of _insertedLowPassFilters.entries()) {
        try {
            entry.filter.frequency.value = 20000;
        } catch {}
    }
}

function _getAudioContext() {
    const foundryCtx = globalThis.game?.audio?.context;
    if (foundryCtx && foundryCtx.state !== "closed") {
        if (foundryCtx.state === "suspended" && typeof foundryCtx.resume === "function") {
            foundryCtx.resume().catch(() => {});
        }
        return foundryCtx;
    }
    if (_fallbackAudioCtx && _fallbackAudioCtx.state !== "closed") {
        if (_fallbackAudioCtx.state === "suspended" && typeof _fallbackAudioCtx.resume === "function") {
            _fallbackAudioCtx.resume().catch(() => {});
        }
        return _fallbackAudioCtx;
    }
    const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext ?? null;
    if (!Ctor) return null;
    try {
        _fallbackAudioCtx = new Ctor();
        return _fallbackAudioCtx;
    } catch {
        return null;
    }
}

/**
 * Synthesize a low-pass filtered vascular ear-pressure swell and sub-bass `lub-dub`
 * heartbeat sequence via WebAudio so the player hears the muffled high-frequency drop
 * and somatic pulse during the acute or turn-start window.
 *
 * @param {string} state
 * @param {string} phase
 * @param {number} durationMs
 */
function _playSensoryAudioEnvelope(state, phase, durationMs) {
    const ctx = _getAudioContext();
    if (!ctx || typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") return;

    try {
        const now = ctx.currentTime;
        const durSec = Math.max(1.0, durationMs / 1000);
        const isUnconscious = state === SENSORY_STATE.UNCONSCIOUS;
        const isTurnPulse = phase === SENSORY_PHASE.TURN_PULSE;

        // 1. Low-pass filtered brown-noise vascular pressure rush ("muffled tunnel hearing")
        if (typeof ctx.createBuffer === "function" && typeof ctx.createBufferSource === "function" && typeof ctx.createBiquadFilter === "function") {
            const noiseSrc = ctx.createBufferSource();
            noiseSrc.buffer = _getBrownNoiseBuffer(ctx, durSec);

            const lowPass = ctx.createBiquadFilter();
            lowPass.type = "lowpass";
            const startCutoff = isUnconscious ? 210 : 320;
            lowPass.frequency.setValueAtTime(900, now);
            lowPass.frequency.exponentialRampToValueAtTime(startCutoff, now + 0.35);
            lowPass.frequency.exponentialRampToValueAtTime(1400, now + durSec);

            const noiseGain = ctx.createGain();
            const peakNoiseGain = isTurnPulse ? 0.14 : (isUnconscious ? 0.24 : 0.20);
            noiseGain.gain.setValueAtTime(0.001, now);
            noiseGain.gain.linearRampToValueAtTime(peakNoiseGain, now + 0.30);
            noiseGain.gain.setValueAtTime(peakNoiseGain * 0.85, now + durSec * 0.38);
            noiseGain.gain.exponentialRampToValueAtTime(0.0008, now + durSec);

            noiseSrc.connect(lowPass);
            lowPass.connect(noiseGain);
            noiseGain.connect(ctx.destination);
            noiseSrc.start(now);
            noiseSrc.stop(now + durSec);
        }

        // 2. Sub-bass `lub-dub` cardiac thuds through a low-pass filter
        const beatPeriodSec = isUnconscious ? 1.30 : 0.96;
        const beatCount = isTurnPulse ? 2 : (isUnconscious ? 3 : 4);

        const lubGain = isTurnPulse ? 0.36 : 0.28;
        const dubGain = isTurnPulse ? 0.25 : 0.19;
        for (let b = 0; b < beatCount; b++) {
            const beatStart = now + 0.06 + b * beatPeriodSec;
            if (beatStart + 0.45 > now + durSec) break;
            const beatDecay = 1 - (b / (beatCount + 0.8)) * 0.55;

            _scheduleHeartThud(ctx, beatStart, 64, 34, lubGain * beatDecay);
            _scheduleHeartThud(ctx, beatStart + 0.18, 54, 30, dubGain * beatDecay);
        }
    } catch {
        // Ignore WebAudio autoplay restrictions in locked browsers
    }
}

/**
 * Brown-noise buffers are a few hundred thousand samples; building one blocks the main thread,
 * so each length is generated once per audio context and reused.
 * @param {BaseAudioContext} ctx
 * @param {number} durSec
 * @returns {AudioBuffer}
 */
function _getBrownNoiseBuffer(ctx, durSec) {
    const sampleRate = ctx.sampleRate || 44100;
    const frameCount = Math.floor(sampleRate * durSec);
    let byLength = _noiseBufferCache.get(ctx);
    if (!byLength) {
        byLength = new Map();
        _noiseBufferCache.set(ctx, byLength);
    }
    const cached = byLength.get(frameCount);
    if (cached) return cached;

    const buffer = ctx.createBuffer(1, frameCount, sampleRate);
    const data = buffer.getChannelData(0);
    let lastOut = 0;
    for (let i = 0; i < frameCount; i++) {
        const white = Math.random() * 2 - 1;
        lastOut = (lastOut + (0.02 * white)) / 1.02;
        data[i] = lastOut * 3.2;
    }
    byLength.set(frameCount, buffer);
    return buffer;
}

function _scheduleHeartThud(ctx, startTime, startFreq, endFreq, peakGain) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(startFreq, startTime);
    osc.frequency.exponentialRampToValueAtTime(endFreq, startTime + 0.16);

    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.20);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + 0.22);
}

function _scaleFactor() {
    try {
        const mode = getSetting(SETTINGS.SPLATTER_INTENSITY) || SPLATTER_INTENSITY.VISCERAL;
        return SHAKE_INTENSITY_FACTORS[mode] ?? 1.0;
    } catch {
        return 1.0;
    }
}

function _startEnvelopeLoop(state, phase, durationMs, playAudio = true) {
    if (_rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(_rafId);
        _rafId = null;
    }

    _currentState = state;
    _currentPhase = phase;
    _envelopeStartTime = _now();
    _envelopeDurationMs = durationMs;

    const factor = _scaleFactor();
    const reduced = isReducedEffects();

    if (playAudio) {
        _playSensoryAudioEnvelope(state, phase, durationMs);
    }

    // Apply initial frame synchronously so headless tests and instant callers observe state immediately
    const initialEnv = evaluateSensoryEnvelope({
        state,
        phase,
        elapsedMs: 120,
        durationMs,
        scaleFactor: factor
    });
    _applyVisualFrame(initialEnv, state, reduced);
    _applyAudioDuckFrame(initialEnv);

    if (typeof requestAnimationFrame !== "function") return;

    const step = (now) => {
        const elapsed = Math.max(0, now - _envelopeStartTime);
        const env = evaluateSensoryEnvelope({
            state: _currentState,
            phase: _currentPhase,
            elapsedMs: elapsed,
            durationMs: _envelopeDurationMs,
            scaleFactor: factor
        });

        _applyVisualFrame(env, _currentState, reduced);
        _applyAudioDuckFrame(env);

        if (env.acclimated) {
            _currentPhase = SENSORY_PHASE.ACCLIMATED;
            _rafId = null;
            return;
        }

        _rafId = requestAnimationFrame(step);
    };

    _rafId = requestAnimationFrame(step);
}

/**
 * Trigger the Near-Death (`<= 25% HP`) or Unconscious (`0 HP`) sensory state on this client.
 *
 * @param {Object} [options]
 * @param {string} [options.state=SENSORY_STATE.NEAR_DEATH]
 * @param {string} [options.phase=SENSORY_PHASE.ACUTE]
 * @param {string|null} [options.actorKey=null]
 * @param {boolean} [options.playAudio=true]
 * @returns {boolean}
 */
export function triggerSensoryState({
    state = SENSORY_STATE.NEAR_DEATH,
    phase = SENSORY_PHASE.ACUTE,
    actorKey = null,
    playAudio = true
} = {}) {
    if (!isNearDeathSensoryEnabled()) return false;
    if (typeof document !== "undefined" && document.hidden) return false;

    if (actorKey) _activeActorKey = actorKey;

    if (state === SENSORY_STATE.HEALTHY) {
        clearSensoryState();
        return false;
    }

    const durationMs = phase === SENSORY_PHASE.TURN_PULSE
        ? TURN_PULSE_MS
        : (state === SENSORY_STATE.UNCONSCIOUS ? ACUTE_UNCONSCIOUS_MS : ACUTE_NEAR_DEATH_MS);

    _startEnvelopeLoop(state, phase, durationMs, playAudio);
    return true;
}

/**
 * Clear any active or acclimated Near-Death / Unconscious sensory state and restore
 * `#board` sway and audio volumes to normal.
 */
export function clearSensoryState() {
    if (_rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(_rafId);
        _rafId = null;
    }

    _currentState = SENSORY_STATE.HEALTHY;
    _currentPhase = SENSORY_PHASE.INACTIVE;
    _activeActorKey = null;
    _restoreDuckedAudio();

    const viewport = _resolveViewport();
    if (viewport?.resetSway) {
        viewport.resetSway();
    }

    if (_overlayEl) {
        _overlayEl.style.opacity = "0";
    }
    if (_blurEl) {
        _blurEl.style.backdropFilter = "none";
        _blurEl.style.webkitBackdropFilter = "none";
    }
}

/**
 * Reset all tracked actor sensory states and clear active effects (used on `canvasTearDown`).
 */
export function resetAllSensoryState() {
    _actorSensoryStates.clear();
    _lastCombatTurnKey = null;
    clearSensoryState();
}

/**
 * Evaluate an Actor's HP transition and trigger or clear the Near-Death / Unconscious
 * sensory state if this client owns/controls the Actor.
 *
 * @param {Actor|null} actor
 * @param {Token|null} token
 * @param {number|null} prevHp
 * @param {number|null} newHp
 * @param {number|null} maxHp
 * @returns {{ triggered: boolean, state: string, phase: string }}
 */
export function evaluateActorSensoryTransition(actor, token, prevHp, newHp, maxHp) {
    if (!actor || typeof newHp !== "number" || typeof maxHp !== "number" || maxHp <= 0) {
        return { triggered: false, state: SENSORY_STATE.HEALTHY, phase: SENSORY_PHASE.INACTIVE };
    }

    const key = actor.id ?? actor.uuid ?? token?.id ?? "unknown";
    const priorState = _actorSensoryStates.get(key)
        ?? (typeof prevHp === "number" ? classifySensoryState(prevHp, maxHp) : SENSORY_STATE.HEALTHY);
    const nextState = classifySensoryState(newHp, maxHp);
    _actorSensoryStates.set(key, nextState);

    if (!shouldClientReceiveSensoryState(actor, token)) {
        return { triggered: false, state: nextState, phase: SENSORY_PHASE.INACTIVE };
    }

    if (nextState === SENSORY_STATE.HEALTHY) {
        if (_activeActorKey === key || _currentState !== SENSORY_STATE.HEALTHY) {
            clearSensoryState();
        }
        return { triggered: false, state: SENSORY_STATE.HEALTHY, phase: SENSORY_PHASE.INACTIVE };
    }

    if (!isNearDeathSensoryEnabled()) {
        return { triggered: false, state: nextState, phase: SENSORY_PHASE.INACTIVE };
    }

    // Crossing into UNCONSCIOUS (0 HP) or crossing from HEALTHY into NEAR_DEATH (<= 25% HP): full Acute Shock
    if (nextState !== priorState) {
        const ok = triggerSensoryState({
            state: nextState,
            phase: SENSORY_PHASE.ACUTE,
            actorKey: key
        });
        return { triggered: ok, state: nextState, phase: SENSORY_PHASE.ACUTE };
    }

    // Taking additional damage while already in NEAR_DEATH: trigger a shorter 2.6s somatic re-pulse
    if (nextState === SENSORY_STATE.NEAR_DEATH && typeof prevHp === "number" && newHp < prevHp) {
        const ok = triggerSensoryState({
            state: SENSORY_STATE.NEAR_DEATH,
            phase: SENSORY_PHASE.TURN_PULSE,
            actorKey: key
        });
        return { triggered: ok, state: nextState, phase: SENSORY_PHASE.TURN_PULSE };
    }

    return { triggered: false, state: nextState, phase: _currentPhase };
}

/**
 * Evaluate a Combat Tracker turn change (`updateCombat`) and trigger a 2.6s
 * Turn-Start Re-Pulse if the active combatant belongs to this client and is
 * currently in Near Death (`<= 25% HP`) or Unconscious (`0 HP`).
 *
 * @param {Combat} combat
 * @returns {boolean}
 */
export function evaluateCombatTurnSensoryPulse(combat) {
    if (!combat?.started || !isNearDeathSensoryEnabled()) return false;
    const combatant = combat.combatant;
    if (!combatant) return false;

    const turnSig = `${combat.id ?? "c"}:${combat.round ?? 0}:${combat.turn ?? 0}:${combatant.id ?? ""}`;
    if (turnSig === _lastCombatTurnKey) return false;
    _lastCombatTurnKey = turnSig;

    const actor = combatant.actor ?? null;
    const tokenObj = combatant.token?.object
        ?? (combatant.tokenId ? globalThis.canvas?.tokens?.get?.(combatant.tokenId) : null)
        ?? null;
    if (!actor || !shouldClientReceiveSensoryState(actor, tokenObj)) return false;

    const hpObj = actor.system?.attributes?.hp
        ?? actor.system?.hp
        ?? actor.system?.resources?.hp
        ?? null;
    if (!hpObj || typeof hpObj.value !== "number" || typeof hpObj.max !== "number" || hpObj.max <= 0) {
        return false;
    }

    const state = classifySensoryState(hpObj.value, hpObj.max);
    if (state === SENSORY_STATE.HEALTHY) return false;

    return triggerSensoryState({
        state,
        phase: SENSORY_PHASE.TURN_PULSE,
        actorKey: actor.id ?? actor.uuid ?? null
    });
}

function _fadeWindowForPreview(appElement, durationMs) {
    if (!appElement?.style) return;
    const prevOpacity = appElement.style.opacity;
    const prevTransition = appElement.style.transition;
    appElement.style.transition = "opacity 180ms ease";
    appElement.style.opacity = "0.18";
    setTimeout(() => {
        appElement.style.opacity = prevOpacity;
        setTimeout(() => {
            appElement.style.transition = prevTransition;
        }, 220);
    }, durationMs);
}

/**
 * Preview the Near-Death (`<= 25% HP`) Acute Shock -> Acclimation sensory envelope.
 * @param {Object} [options]
 * @param {HTMLElement|null} [options.appElement=null]
 * @returns {boolean}
 */
export function previewNearDeathSensory({ appElement = null } = {}) {
    _fadeWindowForPreview(appElement, 4200);
    _startEnvelopeLoop(SENSORY_STATE.NEAR_DEATH, SENSORY_PHASE.ACUTE, ACUTE_NEAR_DEATH_MS, true);
    setTimeout(() => {
        if (_currentPhase === SENSORY_PHASE.ACCLIMATED) clearSensoryState();
    }, ACUTE_NEAR_DEATH_MS + 1200);
    globalThis.ui?.notifications?.info?.("Previewing Near-Death sensory shock (5.5s acute, then acclimated).");
    return true;
}

/**
 * Preview the 2.6s Turn-Start Re-Pulse (what the player feels when their turn arrives while Near Death).
 * @param {Object} [options]
 * @param {HTMLElement|null} [options.appElement=null]
 * @returns {boolean}
 */
export function previewTurnPulseSensory({ appElement = null } = {}) {
    _fadeWindowForPreview(appElement, 2600);
    _startEnvelopeLoop(SENSORY_STATE.NEAR_DEATH, SENSORY_PHASE.TURN_PULSE, TURN_PULSE_MS, true);
    setTimeout(() => {
        if (_currentPhase === SENSORY_PHASE.ACCLIMATED) clearSensoryState();
    }, TURN_PULSE_MS + 900);
    globalThis.ui?.notifications?.info?.("Previewing Turn-Start Near-Death reminder pulse (2.6s).");
    return true;
}

/**
 * Preview the Unconscious (`0 HP`) Knockout Sink -> Acclimation sensory envelope.
 * @param {Object} [options]
 * @param {HTMLElement|null} [options.appElement=null]
 * @returns {boolean}
 */
export function previewKnockoutSensory({ appElement = null } = {}) {
    _fadeWindowForPreview(appElement, 4600);
    _startEnvelopeLoop(SENSORY_STATE.UNCONSCIOUS, SENSORY_PHASE.ACUTE, ACUTE_UNCONSCIOUS_MS, true);
    setTimeout(() => {
        if (_currentPhase === SENSORY_PHASE.ACCLIMATED) clearSensoryState();
    }, ACUTE_UNCONSCIOUS_MS + 1200);
    globalThis.ui?.notifications?.info?.("Previewing Knockout (0 HP) sensory sink (6.0s acute, then acclimated).");
    return true;
}

/**
 * Return current internal sensory state for diagnostics and tests.
 * @returns {{ state: string, phase: string, activeActorKey: string|null }}
 */
export function getActiveSensoryState() {
    return {
        state: _currentState,
        phase: _currentPhase,
        activeActorKey: _activeActorKey
    };
}
