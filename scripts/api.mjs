/**
 * Ionrift Bloodshed: Public API Facade
 *
 * Exposed on game.modules.get('ionrift-bloodshed').api and game.ionrift.bloodshed.
 */

import { MODULE_ID, FLAGS } from "./data/constants.mjs";
import { resolveAttackAngle } from "./models/SplatterParticle.mjs";
import {
    spawnSplatter,
    spawnTrailSegment,
    bakeHistoryBatch,
    clearDecals,
    clearTokenMarks,
    shouldTokenSplatter
} from "./services/SplatterService.mjs";
import {
    getActorWounds,
    cleanActorWounds,
    clearSceneActorsWounds
} from "./services/ActorWoundService.mjs";
import {
    shakeToken,
    cancelTokenShake,
    clearAllTokenShakes
} from "./services/TokenShakeService.mjs";
import {
    shakeScreen,
    flashScreenVignette,
    previewScreenShake,
    previewAoeShake,
    previewDamageVignette
} from "./services/ScreenImpactService.mjs";
import {
    previewNearDeathSensory,
    previewTurnPulseSensory,
    previewKnockoutSensory,
    clearSensoryState
} from "./services/NearDeathSensoryService.mjs";
import { SplatterController } from "./controllers/SplatterController.mjs";

const splatterMethods = {

    /**
     * Trigger a splatter burst at a position.
     *
     * @param {Object} opts
     */
    spawn(opts) {
        spawnSplatter(opts);
    },

    /**
     * Trigger a wounded movement trail segment along a token path.
     *
     * @param {Object} opts
     */
    spawnTrail(opts) {
        spawnTrailSegment(opts);
    },

    /**
     * Trigger a non-destructive directional recoil and impact shake on a token.
     *
     * @param {Token} targetToken
     * @param {Object} [opts]
     */
    shakeToken(targetToken, opts) {
        shakeToken(targetToken, opts);
    },

    /**
     * Cancel an active token impact shake by token ID.
     *
     * @param {string} tokenId
     */
    cancelTokenShake(tokenId) {
        cancelTokenShake(tokenId);
    },

    /**
     * Cancel all active token impact shakes on the canvas.
     */
    clearTokenShakes() {
        clearAllTokenShakes();
    },

    /**
     * Trigger a camera screen shake via the shared library viewport service.
     *
     * @param {Object} [opts]
     */
    shakeScreen(opts) {
        return shakeScreen(opts);
    },

    /**
     * Trigger a crimson damage vignette flash via the shared library viewport service.
     *
     * @param {Object} [opts]
     */
    flashVignette(opts) {
        return flashScreenVignette(opts);
    },

    /**
     * Preview single-target Impact Screen Shake.
     *
     * @param {Object} [opts]
     */
    previewScreenShake(opts) {
        return previewScreenShake(opts);
    },

    /**
     * Preview AoE Blast Wave Shake.
     *
     * @param {Object} [opts]
     */
    previewAoeShake(opts) {
        return previewAoeShake(opts);
    },

    /**
     * Preview Crimson Damage Flash Vignette.
     *
     * @param {Object} [opts]
     */
    previewDamageVignette(opts) {
        return previewDamageVignette(opts);
    },

    /**
     * Preview Near-Death (<= 25% HP) Acute Shock -> Acclimation sensory envelope.
     *
     * @param {Object} [opts]
     */
    previewNearDeathSensory(opts) {
        return previewNearDeathSensory(opts);
    },

    /**
     * Preview the 2.6s Turn-Start Near-Death reminder pulse.
     *
     * @param {Object} [opts]
     */
    previewTurnPulseSensory(opts) {
        return previewTurnPulseSensory(opts);
    },

    /**
     * Preview the 0 HP Unconscious knockout sensory sink.
     *
     * @param {Object} [opts]
     */
    previewKnockoutSensory(opts) {
        return previewKnockoutSensory(opts);
    },

    /**
     * Clear any active near-death sensory overlay, sway, and audio ducking.
     */
    clearSensoryState() {
        clearSensoryState();
    },

    /**
     * Instant static bake of an array of persisted scene history events.
     *
     * @param {Array<Object>} events
     * @param {Object} [options]
     */
    bakeHistoryBatch(events, options) {
        bakeHistoryBatch(events, options);
    },

    /**
     * Remove all splatter decals and token marks from the current scene.
     */
    clear() {
        return SplatterController.clearSceneSplatter();
    },

    /**
     * Clear only the wound/scar overlay marks on tokens.
     */
    clearTokenMarks() {
        clearTokenMarks();
    },

    /**
     * Get the persisted cross-scene wound mark records for an Actor.
     *
     * @param {Actor} actor
     * @param {Token} [token]
     * @returns {Array<Object>}
     */
    getActorWounds(actor, token) {
        return getActorWounds(actor, token);
    },

    /**
     * Clean an Actor's persistent token wounds partially ("short") or fully ("long").
     *
     * @param {Actor} actor
     * @param {"short"|"long"} [restType="long"]
     * @param {Object} [options]
     * @returns {Array<Object>|null}
     */
    cleanActorWounds(actor, restType = "long", options = {}) {
        return cleanActorWounds(actor, restType, options);
    },

    /**
     * Compute the attack angle from attacker to target position.
     *
     * @param {number} fromX
     * @param {number} fromY
     * @param {number} toX
     * @param {number} toY
     * @returns {number}
     */
    angle(fromX, fromY, toX, toY) {
        return resolveAttackAngle(fromX, fromY, toX, toY);
    },

    /**
     * Enable or suppress damage splatter for a specific token.
     *
     * @param {TokenDocument} tokenDoc
     * @param {boolean} enabled
     * @returns {Promise<TokenDocument>}
     */
    async setTokenEnabled(tokenDoc, enabled) {
        if (!game.user?.isGM || !tokenDoc) return tokenDoc;
        if (enabled) {
            await tokenDoc.unsetFlag(MODULE_ID, FLAGS.NO_SPLATTER);
        } else {
            await tokenDoc.setFlag(MODULE_ID, FLAGS.NO_SPLATTER, true);
        }
        return tokenDoc;
    },

    /**
     * Check if a token is eligible to produce splatter decals.
     *
     * @param {Token|TokenDocument} tokenOrDoc
     * @returns {boolean}
     */
    isTokenEnabled(tokenOrDoc) {
        return shouldTokenSplatter(tokenOrDoc);
    }
};

export const BloodshedAPI = {
    ...splatterMethods,
    splatter: splatterMethods
};
