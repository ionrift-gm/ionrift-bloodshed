/**
 * Ionrift Bloodshed: Public API Facade
 *
 * Exposed on game.modules.get('ionrift-bloodshed').api and game.ionrift.bloodshed.
 */

import { MODULE_ID, FLAGS } from "./data/constants.mjs";
import { resolveAttackAngle } from "./models/SplatterParticle.mjs";
import {
    spawnSplatter,
    clearDecals,
    shouldTokenSplatter
} from "./services/SplatterService.mjs";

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
     * Remove all splatter decals from the current scene.
     */
    clear() {
        clearDecals();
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
