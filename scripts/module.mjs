/**
 * Ionrift Bloodshed: Module Entry Point (MVCS)
 *
 * Directional blood and fluid splatter for Foundry VTT.
 */

import { MODULE_ID, SETTINGS, SPLATTER_INTENSITY } from "./data/constants.mjs";
import { registerSettings, registerLibraryFooter, bindSettingsLivePreview } from "./settings.mjs";
import { createBloodshedContext } from "./composition/createBloodshedContext.mjs";
import { registerAccessors } from "./composition/accessors.mjs";
import { SplatterController } from "./services/SplatterController.mjs";
import { attachBloodshedBugReport } from "./services/PerformanceDiagnostics.mjs";
import { getLogger } from "./utils/logger.mjs";

const CONTROLLERS = [
    SplatterController
];

Hooks.once("init", () => {
    getLogger().log(`Initialising Ionrift Bloodshed (${CONTROLLERS.length} controllers)`);

    const context = createBloodshedContext();
    registerAccessors(context);

    registerSettings();
});

Hooks.once("setup", () => {
    registerLibraryFooter();
});

Hooks.once("ready", () => {
    registerLibraryFooter();
    if (game.user?.isGM) {
        try {
            const rawScale = game.settings.get(MODULE_ID, SETTINGS.SPLATTER_INTENSITY);
            const validChoices = new Set([
                SPLATTER_INTENSITY.GROUNDED,
                SPLATTER_INTENSITY.VISCERAL,
                SPLATTER_INTENSITY.CINEMATIC
            ]);
            if (typeof rawScale !== "string" || !validChoices.has(rawScale)) {
                game.settings.set(MODULE_ID, SETTINGS.SPLATTER_INTENSITY, SPLATTER_INTENSITY.VISCERAL);
            }
        } catch {}
    }
    const moduleDoc = game.modules.get(MODULE_ID);
    if (moduleDoc && !moduleDoc.api) {
        registerAccessors(createBloodshedContext());
    }
    getLogger().log("Ready");
});

// ---- Controller Hook Dispatch -------------------------------------------------

const _hookMap = new Map();

for (const ctrl of CONTROLLERS) {
    if (!ctrl.hooks) continue;
    for (const [hookName, handler] of Object.entries(ctrl.hooks)) {
        if (!_hookMap.has(hookName)) _hookMap.set(hookName, []);
        _hookMap.get(hookName).push(handler);
    }
}

for (const [hookName, handlers] of _hookMap) {
    Hooks.on(hookName, (...args) => {
        for (const handler of handlers) {
            try {
                handler(...args);
            } catch (err) {
                getLogger().error(`Error in ${hookName} handler:`, err);
            }
        }
    });
}

Hooks.on("ionrift.collectBugReport", (builder) => attachBloodshedBugReport(builder));

bindSettingsLivePreview(CONTROLLERS);
