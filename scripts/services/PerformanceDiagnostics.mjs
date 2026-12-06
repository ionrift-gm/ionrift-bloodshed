/**
 * PerformanceDiagnostics: per-client snapshot of Bloodshed's GPU and scene footprint,
 * plus a short frame-time check that plays camera effects locally.
 * Attached to library bug reports so support can see load without a screen share.
 */

import { MODULE_ID, SETTINGS, FLAGS, SPLATTER_INTENSITY } from "../data/constants.mjs";
import { getPerformanceMode, getParticleBudget, getShakeScale } from "./PerformanceMode.mjs";
import {
    splatterState,
    _activeParticles,
    _activeSlices,
    _activeTokenDrips,
    _activeWaterPlumes,
    _activeShoreRunoffs,
    _activeShoreSeepages,
    _tokenOverlays
} from "./splatter/SplatterLayerState.mjs";
import { previewScreenShake, previewDamageVignette } from "./ScreenImpactService.mjs";
import {
    triggerSensoryState,
    clearSensoryState,
    getActiveSensoryState,
    SENSORY_STATE,
    SENSORY_PHASE
} from "./NearDeathSensoryService.mjs";

export const FRAME_CHECK_IDLE_MS = 2000;
export const FRAME_CHECK_EFFECTS_MS = 3500;
const LONG_FRAME_MS = 50;
const BYTES_PER_MB = 1024 * 1024;

/** @type {object|null} Result of the most recent frame check on this client */
let _lastFrameCheck = null;

/**
 * Summarise frame intervals (ms) into the numbers support needs.
 * @param {number[]} deltas
 * @returns {{ frames: number, fps: number, p50: number, p95: number, max: number, longFrames: number }}
 */
export function summarizeFrameTimes(deltas) {
    const valid = (Array.isArray(deltas) ? deltas : []).filter(d => Number.isFinite(d) && d >= 0);
    if (!valid.length) return { frames: 0, fps: 0, p50: 0, p95: 0, max: 0, longFrames: 0 };
    const sorted = valid.slice().sort((a, b) => a - b);
    const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    const total = valid.reduce((sum, d) => sum + d, 0);
    const round1 = (n) => Math.round(n * 10) / 10;
    return {
        frames: valid.length,
        fps: total > 0 ? round1((valid.length * 1000) / total) : 0,
        p50: round1(pick(0.5)),
        p95: round1(pick(0.95)),
        max: round1(sorted[sorted.length - 1]),
        longFrames: valid.filter(d => d > LONG_FRAME_MS).length
    };
}

/**
 * Plain-language verdict for a frame check. Idle is the baseline: a slow idle screen
 * points at the scene or machine rather than Bloodshed's effects.
 * @param {{ idle: object, effects: object }} check
 * @param {string} performanceMode
 * @returns {{ level: "smooth"|"minor"|"heavy"|"baseline", text: string }}
 */
export function classifyFrameCheck(check, performanceMode = getPerformanceMode()) {
    const idleP95 = check?.idle?.p95 ?? 0;
    const fxP95 = check?.effects?.p95 ?? 0;
    if (idleP95 > LONG_FRAME_MS) {
        return {
            level: "baseline",
            text: "The scene is running slow with no effect playing. The scene or browser/machine is the bottleneck (not Bloodshed effects)"
        };
    }
    if (fxP95 <= 25) {
        return { level: "smooth", text: "Effects observed to run smoothly on this screen" };
    }
    const tip = performanceMode === "reduced"
        ? "Turning off 'Personal screen shake' and 'near-death' effects may help further."
        : "Setting Effects quality to 'Reduced' should help";
    if (fxP95 <= LONG_FRAME_MS) {
        return { level: "minor", text: `Some frames dropped when running the benchmark. ${tip}` };
    }
    return { level: "heavy", text: `Heavy stutter and frame drops observed by the benchmark. ${tip}` };
}

function _textureFootprint(rt) {
    const base = rt?.baseTexture;
    if (!base) return null;
    const width = Math.round(base.realWidth ?? (base.width * (base.resolution ?? 1)));
    const height = Math.round(base.realHeight ?? (base.height * (base.resolution ?? 1)));
    return { width, height, resolution: base.resolution ?? 1, bytes: width * height * 4 };
}

function _describeRenderer() {
    const renderer = globalThis.canvas?.app?.renderer;
    const gl = renderer?.gl;
    let gpu = null;
    try {
        const ext = gl?.getExtension?.("WEBGL_debug_renderer_info");
        gpu = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : (gl?.getParameter?.(gl.RENDERER) ?? null);
    } catch {
        gpu = null;
    }
    return {
        gpu,
        webglVersion: renderer?.context?.webGLVersion ?? null,
        maxTextureSize: renderer?.gl?.getParameter?.(renderer.gl.MAX_TEXTURE_SIZE) ?? null,
        devicePixelRatio: globalThis.window?.devicePixelRatio ?? null
    };
}

function _describeHistory(scene) {
    let events = 0;
    let approxKb = 0;
    try {
        const history = scene?.getFlag?.(MODULE_ID, FLAGS.SCENE_HISTORY);
        if (Array.isArray(history)) {
            events = history.length;
            approxKb = Math.round(JSON.stringify(history).length / 102.4) / 10;
        }
    } catch { /* scene not ready */ }
    return { events, approxKb };
}

function _readSettings() {
    const out = {};
    for (const key of Object.values(SETTINGS)) {
        try {
            out[key] = game.settings.get(MODULE_ID, key);
        } catch { /* menu keys and unregistered settings */ }
    }
    return out;
}

/**
 * Snapshot of this client's Bloodshed footprint.
 * @returns {object}
 */
export function collectBloodshedDiagnostics() {
    const scene = globalThis.canvas?.scene ?? null;
    const dims = globalThis.canvas?.dimensions ?? null;
    const layers = [
        _textureFootprint(splatterState.renderTexture),
        _textureFootprint(splatterState.poolRenderTexture)
    ].filter(Boolean);
    const decalBytes = layers.reduce((sum, layer) => sum + layer.bytes, 0);

    return {
        version: game.modules?.get?.(MODULE_ID)?.version ?? null,
        isGM: Boolean(game.user?.isGM),
        performanceMode: getPerformanceMode(),
        budgets: { liveDroplets: getParticleBudget(), shakeScale: getShakeScale() },
        renderer: _describeRenderer(),
        scene: {
            width: dims?.sceneWidth ?? null,
            height: dims?.sceneHeight ?? null,
            tokens: globalThis.canvas?.tokens?.placeables?.length ?? 0
        },
        floorLayer: {
            ready: layers.length > 0,
            texture: layers[0] ? `${layers[0].width}x${layers[0].height} @ ${Math.round(layers[0].resolution * 100) / 100}` : null,
            gpuMemoryMb: Math.round((decalBytes / BYTES_PER_MB) * 10) / 10,
            stamps: splatterState.stampCount
        },
        activity: {
            animating: Boolean(splatterState.tickerBound),
            droplets: _activeParticles.length,
            slices: _activeSlices.length,
            tokenDrips: _activeTokenDrips.length,
            waterPlumes: _activeWaterPlumes.length,
            shoreRunoffs: _activeShoreRunoffs.length,
            shoreSeepages: _activeShoreSeepages.length,
            woundedTokens: _tokenOverlays.size,
            sensoryState: getActiveSensoryState?.() ?? null
        },
        history: _describeHistory(scene),
        settings: _readSettings(),
        lastFrameCheck: _lastFrameCheck
    };
}

/**
 * Record animation-frame intervals for `durationMs`.
 * @param {number} durationMs
 * @returns {Promise<number[]>}
 */
export function sampleFrameTimes(durationMs) {
    const raf = globalThis.requestAnimationFrame;
    if (typeof raf !== "function") return Promise.resolve([]);
    const now = () => globalThis.performance?.now?.() ?? Date.now();
    return new Promise(resolve => {
        const deltas = [];
        const start = now();
        let last = start;
        const step = () => {
            const t = now();
            deltas.push(t - last);
            last = t;
            if (t - start >= durationMs) {
                resolve(deltas.slice(1));
                return;
            }
            raf(step);
        };
        raf(step);
    });
}

function _playCheckEffects() {
    const mode = SPLATTER_INTENSITY.VISCERAL;
    const timers = [
        setTimeout(() => previewScreenShake({ scaleMode: mode }), 100),
        setTimeout(() => previewDamageVignette({ scaleMode: mode }), 900),
        setTimeout(() => triggerSensoryState({
            state: SENSORY_STATE.NEAR_DEATH,
            phase: SENSORY_PHASE.TURN_PULSE,
            playAudio: false
        }), 1500),
        setTimeout(() => previewScreenShake({ scaleMode: mode }), 2600)
    ];
    return () => timers.forEach(clearTimeout);
}

/**
 * Idle sample, then a sample while shake, vignette, and a near-death pulse play on this
 * screen only. Nothing is written to the scene.
 * @returns {Promise<object>}
 */
export async function runFrameCheck() {
    const idle = summarizeFrameTimes(await sampleFrameTimes(FRAME_CHECK_IDLE_MS));
    const cancelEffects = _playCheckEffects();
    let effects;
    try {
        effects = summarizeFrameTimes(await sampleFrameTimes(FRAME_CHECK_EFFECTS_MS));
    } finally {
        cancelEffects();
        clearSensoryState();
    }
    const performanceMode = getPerformanceMode();
    const result = {
        at: new Date().toISOString(),
        performanceMode,
        idle,
        effects
    };
    result.verdict = classifyFrameCheck(result, performanceMode);
    _lastFrameCheck = result;
    return result;
}

export function getLastFrameCheck() {
    return _lastFrameCheck;
}

/**
 * Library bug-report hook: attach this client's snapshot under `bloodshed`.
 * @param {{ attach?: Function }} builder
 */
export function attachBloodshedBugReport(builder) {
    if (typeof builder?.attach !== "function") return;
    try {
        builder.attach("bloodshed", collectBloodshedDiagnostics());
    } catch (err) {
        builder.attach("bloodshed", { error: String(err?.message ?? err) });
    }
}
