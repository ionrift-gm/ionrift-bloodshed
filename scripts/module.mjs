/**
 * Ionrift Bloodshed: Module Entry Point (MVCS)
 *
 * Directional blood and fluid splatter for Foundry VTT.
 */

import { MODULE_ID } from "./data/constants.mjs";
import { registerSettings, bindSettingsLivePreview } from "./settings.mjs";
import { BloodshedAPI } from "./api.mjs";
import { SplatterController } from "./controllers/SplatterController.mjs";
import { getLogger } from "./utils/logger.mjs";

const CONTROLLERS = [
    SplatterController
];

Hooks.once("init", () => {
    getLogger().log(`Initialising Ionrift Bloodshed (${CONTROLLERS.length} controllers)`);

    const moduleDoc = game.modules.get(MODULE_ID);
    if (moduleDoc) moduleDoc.api = BloodshedAPI;

    game.ionrift = game.ionrift || {};
    game.ionrift.bloodshed = BloodshedAPI;

    registerSettings();
});

Hooks.once("ready", () => {
    const moduleDoc = game.modules.get(MODULE_ID);
    if (moduleDoc && !moduleDoc.api) moduleDoc.api = BloodshedAPI;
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

bindSettingsLivePreview(CONTROLLERS);
