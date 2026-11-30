/**
 * NearDeathSensoryService: coordinates the low-health ("Near Death" <= 25% HP) and
 * knockout ("Unconscious" 0 HP) sensory state for the owning player across
 * SensoryEnvelopeModel, SensoryOverlayDom, and SensoryAudioEngine.
 */

import { SETTINGS, SHAKE_INTENSITY_FACTORS, SPLATTER_INTENSITY } from "../data/constants.mjs";
import { getSetting } from "../settings.mjs";
import { isReducedEffects } from "./PerformanceMode.mjs";
import {
    SENSORY_STATE,
    SENSORY_PHASE,
    NEAR_DEATH_THRESHOLD,
    ACUTE_NEAR_DEATH_MS,
    ACUTE_UNCONSCIOUS_MS,
    TURN_PULSE_MS,
    classifySensoryState,
    evaluateHeartbeatWave,
    evaluateSensoryEnvelope
} from "../models/SensoryEnvelopeModel.mjs";
import {
    applySensoryVisualFrame,
    clearSensoryOverlayDom,
    fadeWindowForSensoryPreview
} from "./sensory/SensoryOverlayDom.mjs";
import {
    applySensoryAudioDuckFrame,
    restoreSensoryDuckedAudio,
    playSensoryAudioEnvelope
} from "./sensory/SensoryAudioEngine.mjs";

export {
    SENSORY_STATE,
    SENSORY_PHASE,
    NEAR_DEATH_THRESHOLD,
    classifySensoryState,
    evaluateHeartbeatWave,
    evaluateSensoryEnvelope
};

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

/** @type {string|null} Last combat turn signature to prevent duplicate turn pulses */
let _lastCombatTurnKey = null;

function _now() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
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
        playSensoryAudioEnvelope(state, phase, durationMs);
    }

    const initialEnv = evaluateSensoryEnvelope({
        state,
        phase,
        elapsedMs: 120,
        durationMs,
        scaleFactor: factor
    });
    applySensoryVisualFrame(initialEnv, state, reduced);
    applySensoryAudioDuckFrame(initialEnv);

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

        applySensoryVisualFrame(env, _currentState, reduced);
        applySensoryAudioDuckFrame(env);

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
    restoreSensoryDuckedAudio();
    clearSensoryOverlayDom();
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

    if (nextState !== priorState) {
        const ok = triggerSensoryState({
            state: nextState,
            phase: SENSORY_PHASE.ACUTE,
            actorKey: key
        });
        return { triggered: ok, state: nextState, phase: SENSORY_PHASE.ACUTE };
    }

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

export function previewNearDeathSensory({ appElement = null } = {}) {
    fadeWindowForSensoryPreview(appElement, 4200);
    _startEnvelopeLoop(SENSORY_STATE.NEAR_DEATH, SENSORY_PHASE.ACUTE, ACUTE_NEAR_DEATH_MS, true);
    setTimeout(() => {
        if (_currentPhase === SENSORY_PHASE.ACCLIMATED) clearSensoryState();
    }, ACUTE_NEAR_DEATH_MS + 1200);
    globalThis.ui?.notifications?.info?.("Previewing Near-Death sensory shock (5.5s acute, then acclimated).");
    return true;
}

export function previewTurnPulseSensory({ appElement = null } = {}) {
    fadeWindowForSensoryPreview(appElement, 2600);
    _startEnvelopeLoop(SENSORY_STATE.NEAR_DEATH, SENSORY_PHASE.TURN_PULSE, TURN_PULSE_MS, true);
    setTimeout(() => {
        if (_currentPhase === SENSORY_PHASE.ACCLIMATED) clearSensoryState();
    }, TURN_PULSE_MS + 900);
    globalThis.ui?.notifications?.info?.("Previewing Turn-Start Near-Death reminder pulse (2.6s).");
    return true;
}

export function previewKnockoutSensory({ appElement = null } = {}) {
    fadeWindowForSensoryPreview(appElement, 4600);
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
