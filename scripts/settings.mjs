/**
 * Ionrift Bloodshed: Centralized Settings Registration & Live-Preview Bridge.
 */

import { MODULE_ID, SETTINGS, SPLATTER_INTENSITY } from "./data/constants.mjs";
import { destroySplatter, clearTokenMarks } from "./services/SplatterService.mjs";
import { clearAllTokenShakes } from "./services/TokenShakeService.mjs";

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
 * Register the standard Ionrift library footer (Discord, Bug Report, Wiki).
 * Safe to call from both `init` and `setup` (since `ionrift-bloodshed` sorts
 * alphabetically before `ionrift-library`, the library context is created
 * after Bloodshed's `init` hook).
 */
export function registerLibraryFooter() {
    const SettingsLayout = game.ionrift?.library?.SettingsLayout;
    if (!SettingsLayout?.registerFooter) return;
    if (SettingsLayout._registeredModules?.has?.(MODULE_ID)) return;
    SettingsLayout.registerFooter(MODULE_ID);
}

/**
 * Register all module settings and the standard Ionrift hygiene footer.
 */
export function registerSettings() {
    game.settings.register(MODULE_ID, SETTINGS.SPLATTER_ENABLED, {
        name: "Enable Damage Splatter",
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

    game.settings.register(MODULE_ID, SETTINGS.TOKEN_MARKS_ENABLED, {
        name: "Enable Token Wounds & Scars",
        hint: "Stamp wound slashes, impact bruising, and battle scars directly onto damaged tokens.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearTokenMarks(); }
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

    game.settings.register(MODULE_ID, SETTINGS.MOVEMENT_TRAILS_ENABLED, {
        name: "Enable Wounded Movement Trails",
        hint: "Leave trailing drops and drag smears behind bloodied or near-death tokens when they move.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.TOKEN_SHAKE_ENABLED, {
        name: "Enable Token Impact Shake",
        hint: "Shake and recoil tokens when they take damage, scaled by hit severity and comparative creature size.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearAllTokenShakes(); }
    });

    registerLibraryFooter();
}

/**
 * Attach live-preview listeners when the Foundry Settings Config dialog renders.
 * @param {Array<{onSettingsPreview?: Function, onSettingsClose?: Function}>} controllers
 */
export function bindSettingsLivePreview(controllers) {
    _boundControllers = Array.isArray(controllers) ? controllers : [];
    Hooks.on("renderSettingsConfig", (app, html) => {
        const prefix = `${MODULE_ID}.`;
        const root = _resolveHtmlRoot(html);
        const form = root?.tagName === "FORM" ? root : root?.querySelector?.("form");
        if (!form) return;

        const inputs = form.querySelectorAll(`[name^="${prefix}"]`);
        for (const input of inputs) {
            const key = input.name.replace(prefix, "");
            const isRange = input.type === "range";
            const isCheckbox = input.type === "checkbox";
            const isNumber = input.type === "number";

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
