import { MODULE_ID, MODULE_LABEL, FLAGS } from "../data/constants.mjs";
import { resolveAttackAngle } from "../models/SplatterParticle.mjs";
import {
    spawnSplatter,
    spawnTrailSegment,
    bakeHistoryBatch,
    clearTokenMarks,
    shouldTokenSplatter
} from "../services/SplatterService.mjs";
import {
    getActorWounds,
    cleanActorWounds
} from "../services/ActorWoundService.mjs";
import {
    shakeToken,
    cancelTokenShake,
    clearAllTokenShakes
} from "../services/TokenShakeService.mjs";
import {
    shakeScreen,
    flashScreenVignette,
    previewScreenShake,
    previewAoeShake,
    previewDamageVignette
} from "../services/ScreenImpactService.mjs";
import {
    previewNearDeathSensory,
    previewTurnPulseSensory,
    previewKnockoutSensory,
    clearSensoryState
} from "../services/NearDeathSensoryService.mjs";
import { SplatterController } from "../services/SplatterController.mjs";
import {
    deferNextTokenImpact,
    clearPendingTokenImpactDeferrals
} from "../services/controller/SceneStrikePersistence.mjs";
import { collectBloodshedDiagnostics, runFrameCheck } from "../services/PerformanceDiagnostics.mjs";
import { scanWorldBloodOverrides } from "../services/BloodOverrideAuditService.mjs";
import { BloodPaletteApp } from "../ui/BloodPaletteApp.mjs";

const splatterMethods = {
    spawn(opts) {
        spawnSplatter(opts);
    },

    spawnTrail(opts) {
        spawnTrailSegment(opts);
    },

    shakeToken(targetToken, opts) {
        shakeToken(targetToken, opts);
    },

    cancelTokenShake(tokenId) {
        cancelTokenShake(tokenId);
    },

    clearTokenShakes() {
        clearAllTokenShakes();
    },

    deferNextImpact(targetTokenOrId, delayMs, opts) {
        return deferNextTokenImpact(targetTokenOrId, delayMs, opts);
    },

    clearPendingImpacts(targetTokenOrId = null) {
        clearPendingTokenImpactDeferrals(targetTokenOrId);
    },

    shakeScreen(opts) {
        return shakeScreen(opts);
    },

    flashVignette(opts) {
        return flashScreenVignette(opts);
    },

    previewScreenShake(opts) {
        return previewScreenShake(opts);
    },

    previewAoeShake(opts) {
        return previewAoeShake(opts);
    },

    previewDamageVignette(opts) {
        return previewDamageVignette(opts);
    },

    previewNearDeathSensory(opts) {
        return previewNearDeathSensory(opts);
    },

    previewTurnPulseSensory(opts) {
        return previewTurnPulseSensory(opts);
    },

    previewKnockoutSensory(opts) {
        return previewKnockoutSensory(opts);
    },

    clearSensoryState() {
        clearSensoryState();
    },

    bakeHistoryBatch(events, options) {
        bakeHistoryBatch(events, options);
    },

    clear() {
        return SplatterController.clearSceneSplatter();
    },

    clearTokenMarks() {
        clearTokenMarks();
    },

    getActorWounds(actor, token) {
        return getActorWounds(actor, token);
    },

    cleanActorWounds(actor, restType = "long", options = {}) {
        return cleanActorWounds(actor, restType, options);
    },

    angle(fromX, fromY, toX, toY) {
        return resolveAttackAngle(fromX, fromY, toX, toY);
    },

    async setTokenEnabled(tokenDoc, enabled) {
        if (!game.user?.isGM || !tokenDoc) return tokenDoc;
        if (enabled) {
            await tokenDoc.unsetFlag(MODULE_ID, FLAGS.NO_SPLATTER);
            if (tokenDoc.getFlag?.(MODULE_ID, FLAGS.BLOOD_OVERRIDE) === "none") {
                await tokenDoc.unsetFlag(MODULE_ID, FLAGS.BLOOD_OVERRIDE);
            }
        } else {
            await tokenDoc.setFlag(MODULE_ID, FLAGS.NO_SPLATTER, true);
        }
        return tokenDoc;
    },

    isTokenEnabled(tokenOrDoc) {
        return shouldTokenSplatter(tokenOrDoc);
    },

    openBloodColors(opts = {}) {
        const app = new BloodPaletteApp(opts);
        app.render?.(true);
        return app;
    },

    auditOverrides(opts = {}) {
        return scanWorldBloodOverrides(opts);
    },

    diagnostics() {
        return collectBloodshedDiagnostics();
    },

    runPerformanceCheck() {
        return runFrameCheck();
    }
};

export function createBloodshedContext(overrides = {}) {
    const Controller = overrides.SplatterController ?? SplatterController;
    return {
        MODULE_ID,
        MODULE_LABEL,
        ...splatterMethods,
        splatter: splatterMethods,
        SplatterController: Controller
    };
}

export const BloodshedAPI = createBloodshedContext();
