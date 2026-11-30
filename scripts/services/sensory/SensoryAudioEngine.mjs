/**
 * SensoryAudioEngine: synthesizes WebAudio vascular brown-noise pressure swells and
 * sub-bass `lub-dub` cardiac thuds, plus ambient Foundry audio ducking and restoration.
 */

import { SENSORY_STATE, SENSORY_PHASE } from "../../models/SensoryEnvelopeModel.mjs";

/** @type {AudioContext|null} Fallback WebAudio context when `game.audio.context` is unavailable */
let _fallbackAudioCtx = null;

/** @type {Map<object, number>} Active Foundry sound / HTMLMediaElement -> original volume before ducking */
const _duckedAudioElements = new Map();

/** @type {Map<object, {filter: BiquadFilterNode, gainNode: AudioNode, dest: AudioNode}>} */
const _insertedLowPassFilters = new Map();

/** @type {WeakMap<object, Map<number, AudioBuffer>>} Brown-noise buffers keyed by audio context, then frame count */
const _noiseBufferCache = new WeakMap();

export function applySensoryAudioDuckFrame(env) {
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
        restoreSensoryDuckedAudio();
    }
}

export function restoreSensoryDuckedAudio() {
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
 * heartbeat sequence via WebAudio during the acute or turn-start window.
 *
 * @param {string} state
 * @param {string} phase
 * @param {number} durationMs
 */
export function playSensoryAudioEnvelope(state, phase, durationMs) {
    const ctx = _getAudioContext();
    if (!ctx || typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") return;

    try {
        const now = ctx.currentTime;
        const durSec = Math.max(1.0, durationMs / 1000);
        const isUnconscious = state === SENSORY_STATE.UNCONSCIOUS;
        const isTurnPulse = phase === SENSORY_PHASE.TURN_PULSE;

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
