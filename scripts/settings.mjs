/**
 * Ionrift Bloodshed: Centralized Settings Registration & Live-Preview Bridge.
 */

import { MODULE_ID, MODULE_LABEL, SETTINGS, FLAGS, SPLATTER_INTENSITY } from "./data/constants.mjs";
import { destroySplatter, clearDecals, clearTokenMarks } from "./services/SplatterService.mjs";
import { clearSceneActorsWounds } from "./services/ActorWoundService.mjs";
import { clearAllTokenShakes } from "./services/TokenShakeService.mjs";
import { SplatterController } from "./controllers/SplatterController.mjs";

const BaseMenuApp = globalThis.foundry?.applications?.api?.ApplicationV2
    ?? globalThis.FormApplication
    ?? class {};

/**
 * Settings menu action that clears all splatter decals and token wounds from the active scene.
 */
export class ClearSplatterMenuApp extends BaseMenuApp {
    async render() {
        if (typeof SplatterController?.clearSceneSplatter === "function") {
            await SplatterController.clearSceneSplatter();
        } else {
            clearDecals();
            clearSceneActorsWounds();
            clearAllTokenShakes();
            if (game.user?.isGM && canvas?.scene?.unsetFlag) {
                try { await canvas.scene.unsetFlag(MODULE_ID, FLAGS.SCENE_HISTORY); } catch {}
            }
        }
        globalThis.ui?.notifications?.info?.("Cleared splatter decals from the active scene.");
        return this;
    }
}

export const BLOODSHED_SETTINGS_GROUPS = [
    {
        title: "Floor Splatter & Trails",
        icon: "fas fa-droplet",
        keys: [
            SETTINGS.SPLATTER_ENABLED,
            SETTINGS.SPLATTER_INTENSITY,
            SETTINGS.MORE_BLOOD_ENABLED,
            SETTINGS.MOVEMENT_TRAILS_ENABLED
        ]
    },
    {
        title: "Token Wounds & Impact",
        icon: "fas fa-user-injured",
        keys: [
            SETTINGS.TOKEN_MARKS_ENABLED,
            SETTINGS.TOKEN_SHAKE_ENABLED,
            SETTINGS.DEATH_DESATURATION_ENABLED
        ]
    },
    {
        title: "Scene Maintenance",
        icon: "fas fa-broom",
        keys: ["clearSplatterMenu"]
    }
];

/** @type {Map<string, any>} Temporary overrides while the settings form is open */
export const liveOverrides = new Map();

/**
 * Read a module setting with live-preview override support.
 * @param {string} key  Setting key (without module prefix)
 * @returns {any}
 */
export function getSetting(key) {
    if (liveOverrides.has(key)) return liveOverrides.get(key);
    const val = game.settings.get(MODULE_ID, key);
    if (key === SETTINGS.SPLATTER_INTENSITY) {
        if (typeof val === "number" || (typeof val === "string" && val.trim() !== "" && !Number.isNaN(Number(val)))) {
            const num = Number(val);
            if (num <= 0.75) return SPLATTER_INTENSITY.GROUNDED;
            if (num >= 1.5) return SPLATTER_INTENSITY.CINEMATIC;
            return SPLATTER_INTENSITY.VISCERAL;
        }
    }
    return val;
}

/** @type {Array<{onSettingsPreview?: Function, onSettingsClose?: Function}>} */
let _boundControllers = [];

/**
 * Build the ModuleConfigProfiles descriptor for Ionrift Bloodshed.
 * @returns {object}
 */
export function buildBloodshedProfileConfig() {
    return {
        moduleId: MODULE_ID,
        moduleLabel: MODULE_LABEL,
        anchorKey: SETTINGS.SPLATTER_ENABLED,
        groups: BLOODSHED_SETTINGS_GROUPS
    };
}

/**
 * Register the standard Ionrift library footer (Discord, Bug Report, Wiki)
 * and the grouped settings panel.
 * Safe to call from both `init` and `setup` (since `ionrift-bloodshed` sorts
 * alphabetically before `ionrift-library`, the library context is created
 * after Bloodshed's `init` hook).
 */
export function registerLibraryFooter() {
    const SettingsLayout = game.ionrift?.library?.SettingsLayout;
    if (SettingsLayout?.registerFooter && !SettingsLayout._registeredModules?.has?.(MODULE_ID)) {
        SettingsLayout.registerFooter(MODULE_ID);
    }

    const ModuleConfigProfiles = game.ionrift?.library?.ModuleConfigProfiles;
    if (ModuleConfigProfiles?.register && !ModuleConfigProfiles._registry?.has?.(MODULE_ID)) {
        ModuleConfigProfiles.register(buildBloodshedProfileConfig());
    }
}

/**
 * Register all module settings and the standard Ionrift hygiene footer.
 */
export function registerSettings() {
    // ── 1. Floor Splatter & Trails ───────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.SPLATTER_ENABLED, {
        name: "Damage Splatter",
        hint: "Show directional splatter bursts, floor stains, and battle debris when tokens take damage.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => {
            if (!val) destroySplatter();
            _notifyPreview(_boundControllers, SETTINGS.SPLATTER_ENABLED);
        }
    });

    game.settings.register(MODULE_ID, SETTINGS.SPLATTER_INTENSITY, {
        name: "Splatter Scale",
        hint: "Controls overall spray reach, slice length, and droplet density across all hit weights.",
        scope: "world",
        config: true,
        restricted: true,
        type: String,
        choices: {
            [SPLATTER_INTENSITY.GROUNDED]: "Grounded",
            [SPLATTER_INTENSITY.VISCERAL]: "Visceral",
            [SPLATTER_INTENSITY.CINEMATIC]: "Cinematic"
        },
        default: SPLATTER_INTENSITY.VISCERAL
    });

    game.settings.register(MODULE_ID, SETTINGS.MORE_BLOOD_ENABLED, {
        name: "More Blood",
        hint: "At least doubles the volume of blood droplets, floor pools, and portrait wounds across all splatter scales.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: false
    });

    game.settings.register(MODULE_ID, SETTINGS.MOVEMENT_TRAILS_ENABLED, {
        name: "Wounded Movement Trails",
        hint: "Leave trailing drops and drag smears behind bloodied or near-death tokens when they move.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    // ── 2. Token Wounds & Impact ─────────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.TOKEN_MARKS_ENABLED, {
        name: "Token Wounds & Scars",
        hint: "Stamp wound slashes, impact bruising, and battle scars directly onto damaged tokens.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearTokenMarks(); }
    });

    game.settings.register(MODULE_ID, SETTINGS.TOKEN_SHAKE_ENABLED, {
        name: "Token Impact Shake",
        hint: "Shake and recoil tokens when they take damage, scaled by hit severity and comparative creature size.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearAllTokenShakes(); }
    });

    game.settings.register(MODULE_ID, SETTINGS.DEATH_DESATURATION_ENABLED, {
        name: "Desaturate Defeated Tokens",
        hint: "Drain defeated token portraits to 70% grayscale while keeping blood wounds and drips in full color.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: () => _notifyPreview(_boundControllers, SETTINGS.DEATH_DESATURATION_ENABLED)
    });

    // ── 3. Scene Maintenance ─────────────────────────────────
    if (typeof game.settings?.registerMenu === "function") {
        game.settings.registerMenu(MODULE_ID, "clearSplatterMenu", {
            name: "Clear Splatter Decals",
            label: "Clear Splatter Decals",
            hint: "Remove all blood splatter decals and token wounds from the active scene.",
            icon: "fas fa-broom",
            type: ClearSplatterMenuApp,
            restricted: true
        });
    }

    registerLibraryFooter();
}

/**
 * Attach live-preview listeners when the Foundry Settings Config dialog renders.
 * @param {Array<{onSettingsPreview?: Function, onSettingsClose?: Function}>} controllers
 */
export function bindSettingsLivePreview(controllers) {
    _boundControllers = Array.isArray(controllers) ? controllers : [];
    Hooks.on("renderSettingsConfig", (app, html) => {
        registerLibraryFooter();

        const prefix = `${MODULE_ID}.`;
        const root = _resolveHtmlRoot(html);
        const form = root?.tagName === "FORM" ? root : root?.querySelector?.("form");
        if (!form) return;

        // Ensure Clear Splatter Decals sits after Desaturate Defeated Tokens even in Foundry v13
        const clearBtn = form.querySelector(`button[data-key="${MODULE_ID}.clearSplatterMenu"]`);
        const desatInput = form.querySelector(`[name="${MODULE_ID}.${SETTINGS.DEATH_DESATURATION_ENABLED}"]`);
        const clearRow = clearBtn?.closest?.(".form-group");
        const desatRow = desatInput?.closest?.(".form-group");
        if (clearRow && desatRow && clearRow !== desatRow && clearRow.parentElement === desatRow.parentElement) {
            desatRow.insertAdjacentElement("afterend", clearRow);
        }

        const inputs = form.querySelectorAll(`[name^="${prefix}"]`);
        for (const input of inputs) {
            const key = input.name.replace(prefix, "");
            const isRange = input.type === "range";
            const isCheckbox = input.type === "checkbox";
            const isNumber = input.type === "number";
            const isSelect = input.tagName === "SELECT";

            if (isRange || isNumber) {
                input.addEventListener("input", () => {
                    liveOverrides.set(key, parseFloat(input.value));
                    _notifyPreview(controllers, key);
                });
            }

            if (isCheckbox) {
                input.addEventListener("change", () => {
                    liveOverrides.set(key, input.checked);
                    _notifyPreview(controllers, key);
                });
            }

            if (isSelect) {
                input.addEventListener("change", () => {
                    liveOverrides.set(key, input.value);
                    _notifyPreview(controllers, key);
                });
            }
        }

        if (typeof app?.close === "function" && !app._ionriftBloodshedWrappedClose) {
            const origClose = app.close.bind(app);
            app._ionriftBloodshedWrappedClose = true;
            app.close = async function (...args) {
                liveOverrides.clear();
                for (const ctrl of controllers) {
                    try { ctrl.onSettingsClose?.(); } catch {}
                }
                return origClose(...args);
            };
        }
    });
}

function _notifyPreview(controllers, key) {
    for (const ctrl of controllers) {
        try { ctrl.onSettingsPreview?.(key); } catch {}
    }
}

function _resolveHtmlRoot(html) {
    if (!html) return null;
    if (typeof HTMLElement !== "undefined" && html instanceof HTMLElement) return html;
    return html[0] ?? html;
}
