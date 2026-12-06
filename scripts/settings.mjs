/**
 * Ionrift Bloodshed: Centralized Settings Registration & Live-Preview Bridge.
 */

import { MODULE_ID, MODULE_LABEL, SETTINGS, FLAGS, SPLATTER_INTENSITY, SHAKE_RECIPIENT, PERFORMANCE_MODE } from "./data/constants.mjs";
import { PerformanceCheckApp } from "./ui/PerformanceCheckApp.mjs";
import { BloodPaletteApp } from "./ui/BloodPaletteApp.mjs";
import { destroySplatter, clearDecals, clearTokenMarks } from "./services/SplatterService.mjs";
import { clearSceneActorsWounds } from "./services/ActorWoundService.mjs";
import { shakeToken, clearAllTokenShakes } from "./services/TokenShakeService.mjs";
import {
    previewScreenShake,
    previewAoeShake,
    previewDamageVignette
} from "./services/ScreenImpactService.mjs";
import {
    previewNearDeathSensory,
    clearSensoryState
} from "./services/NearDeathSensoryService.mjs";
import { SplatterController } from "./services/SplatterController.mjs";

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
            if (game.user?.isGM && canvas?.scene) {
                if (typeof canvas.scene.setFlag === "function") {
                    try { await canvas.scene.setFlag(MODULE_ID, FLAGS.SCENE_HISTORY, null); } catch {}
                }
                if (typeof canvas.scene.unsetFlag === "function") {
                    try { await canvas.scene.unsetFlag(MODULE_ID, FLAGS.SCENE_HISTORY); } catch {}
                }
            }
        }
        globalThis.ui?.notifications?.info?.("Cleared all blood stains and effects from the scene.");
        return this;
    }
}

export const BLOODSHED_SETTINGS_GROUPS = [
    {
        title: "Blood particles & Trails",
        icon: "fas fa-droplet",
        keys: [
            SETTINGS.SPLATTER_ENABLED,
            SETTINGS.SPLATTER_INTENSITY,
            SETTINGS.MORE_BLOOD_ENABLED,
            SETTINGS.MOVEMENT_TRAILS_ENABLED,
            "bloodColorsMenu"
        ]
    },
    {
        title: "Token wounds & impact",
        icon: "fas fa-user-injured",
        keys: [
            SETTINGS.TOKEN_MARKS_ENABLED,
            SETTINGS.TOKEN_SHAKE_ENABLED,
            SETTINGS.DEATH_DESATURATION_ENABLED
        ]
    },
    {
        title: "Camera shakes & vignette",
        icon: "fas fa-burst",
        keys: [
            SETTINGS.SCREEN_SHAKE_ENABLED,
            SETTINGS.AOE_SHAKE_ENABLED,
            SETTINGS.DAMAGE_VIGNETTE_ENABLED,
            SETTINGS.NEAR_DEATH_SENSORY_ENABLED,
            SETTINGS.SCREEN_SHAKE_RECIPIENT
        ]
    },
    {
        title: "Client prefs",
        icon: "fas fa-sliders",
        keys: [
            SETTINGS.SCREEN_SHAKE_CLIENT,
            SETTINGS.DAMAGE_VIGNETTE_CLIENT,
            SETTINGS.NEAR_DEATH_SENSORY_CLIENT
        ]
    },
    {
        title: "Performance",
        icon: "fas fa-gauge-high",
        keys: [
            SETTINGS.PERFORMANCE_MODE,
            "performanceCheckMenu"
        ]
    },
    {
        title: "Clean up",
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

export const BLOODSHED_PROFILE_KEYS = [
    SETTINGS.SPLATTER_INTENSITY,
    SETTINGS.MORE_BLOOD_ENABLED,
    SETTINGS.MOVEMENT_TRAILS_ENABLED,
    SETTINGS.TOKEN_MARKS_ENABLED,
    SETTINGS.TOKEN_SHAKE_ENABLED,
    SETTINGS.DEATH_DESATURATION_ENABLED,
    SETTINGS.SCREEN_SHAKE_ENABLED,
    SETTINGS.AOE_SHAKE_ENABLED,
    SETTINGS.DAMAGE_VIGNETTE_ENABLED,
    SETTINGS.NEAR_DEATH_SENSORY_ENABLED
];

const PROFILE_KEY_LABELS = {
    [SETTINGS.SPLATTER_INTENSITY]: "Bloodshed scale",
    [SETTINGS.MORE_BLOOD_ENABLED]: "More Blood",
    [SETTINGS.MOVEMENT_TRAILS_ENABLED]: "Wounded trails",
    [SETTINGS.TOKEN_MARKS_ENABLED]: "Token wounds & scars",
    [SETTINGS.TOKEN_SHAKE_ENABLED]: "Token impact shake",
    [SETTINGS.DEATH_DESATURATION_ENABLED]: "Desaturate defeated tokens",
    [SETTINGS.SCREEN_SHAKE_ENABLED]: "Impact screen shake",
    [SETTINGS.AOE_SHAKE_ENABLED]: "AoE camera shake",
    [SETTINGS.DAMAGE_VIGNETTE_ENABLED]: "Damage vignette",
    [SETTINGS.NEAR_DEATH_SENSORY_ENABLED]: "'Near-Death' sensory state"
};

const SPLATTER_SCALE_LABELS = {
    [SPLATTER_INTENSITY.GROUNDED]: "Grounded",
    [SPLATTER_INTENSITY.VISCERAL]: "Visceral",
    [SPLATTER_INTENSITY.CINEMATIC]: "Cinematic"
};

export const BLOODSHED_QUICK_SETUP_PROFILES = [
    {
        id: "lightweight",
        label: "Lightweight",
        icon: "fas fa-feather",
        desc: "Floor stains, token wounds, no camera shakes, no blood trails or 'near-death' effects",
        values: {
            [SETTINGS.SPLATTER_INTENSITY]: SPLATTER_INTENSITY.GROUNDED,
            [SETTINGS.MORE_BLOOD_ENABLED]: false,
            [SETTINGS.MOVEMENT_TRAILS_ENABLED]: false,
            [SETTINGS.TOKEN_MARKS_ENABLED]: true,
            [SETTINGS.TOKEN_SHAKE_ENABLED]: false,
            [SETTINGS.DEATH_DESATURATION_ENABLED]: true,
            [SETTINGS.SCREEN_SHAKE_ENABLED]: false,
            [SETTINGS.AOE_SHAKE_ENABLED]: false,
            [SETTINGS.DAMAGE_VIGNETTE_ENABLED]: true,
            [SETTINGS.NEAR_DEATH_SENSORY_ENABLED]: false
        }
    },
    {
        id: "standard",
        label: "Standard",
        icon: "fas fa-droplet",
        desc: "Standard blood particles, blood trails, token shakes, camera impacts and 'near-death' effects",
        values: {
            [SETTINGS.SPLATTER_INTENSITY]: SPLATTER_INTENSITY.VISCERAL,
            [SETTINGS.MORE_BLOOD_ENABLED]: false,
            [SETTINGS.MOVEMENT_TRAILS_ENABLED]: true,
            [SETTINGS.TOKEN_MARKS_ENABLED]: true,
            [SETTINGS.TOKEN_SHAKE_ENABLED]: true,
            [SETTINGS.DEATH_DESATURATION_ENABLED]: true,
            [SETTINGS.SCREEN_SHAKE_ENABLED]: true,
            [SETTINGS.AOE_SHAKE_ENABLED]: true,
            [SETTINGS.DAMAGE_VIGNETTE_ENABLED]: true,
            [SETTINGS.NEAR_DEATH_SENSORY_ENABLED]: true
        }
    },
    {
        id: "cinematic",
        label: "Cinematic",
        icon: "fas fa-film",
        desc: "Same as default but blood sprays / particles go further and more of them",
        values: {
            [SETTINGS.SPLATTER_INTENSITY]: SPLATTER_INTENSITY.CINEMATIC,
            [SETTINGS.MORE_BLOOD_ENABLED]: true,
            [SETTINGS.MOVEMENT_TRAILS_ENABLED]: true,
            [SETTINGS.TOKEN_MARKS_ENABLED]: true,
            [SETTINGS.TOKEN_SHAKE_ENABLED]: true,
            [SETTINGS.DEATH_DESATURATION_ENABLED]: true,
            [SETTINGS.SCREEN_SHAKE_ENABLED]: true,
            [SETTINGS.AOE_SHAKE_ENABLED]: true,
            [SETTINGS.DAMAGE_VIGNETTE_ENABLED]: true,
            [SETTINGS.NEAR_DEATH_SENSORY_ENABLED]: true
        }
    }
];

function _formatProfileCell(key, value) {
    if (key === SETTINGS.SPLATTER_INTENSITY) {
        return { text: SPLATTER_SCALE_LABELS[value] ?? String(value), cssClass: "value" };
    }
    const fallback = game.ionrift?.library?.ModuleConfigProfiles?.formatCellDefault;
    if (typeof fallback === "function") return fallback(key, value);
    return { text: value ? "On" : "Off", cssClass: value ? "on" : "off" };
}

/**
 * Build the ModuleConfigProfiles descriptor for Ionrift Bloodshed.
 * @returns {object}
 */
export function buildBloodshedProfileConfig() {
    return {
        moduleId: MODULE_ID,
        moduleLabel: MODULE_LABEL,
        anchorKey: SETTINGS.SPLATTER_ENABLED,
        quickSetup: {
            title: "Preset settings",
            subtitle: "Presets for particle scales, token wounds and camera effects",
            profiles: BLOODSHED_QUICK_SETUP_PROFILES,
            profileKeys: BLOODSHED_PROFILE_KEYS,
            keyLabels: PROFILE_KEY_LABELS,
            formatCell: _formatProfileCell
        },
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
    // ── 1. Blood Stains & Trails ───────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.SPLATTER_ENABLED, {
        name: "Blood & Shrapnel",
        hint: "Show blood particles and sprays, floor stains and shrapnel when tokens take damage",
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
        name: "Bloodshed scale",
        hint: "Particle and spray reach, particle count cap / density.",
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
        hint: "For the blood god.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: false
    });

    game.settings.register(MODULE_ID, SETTINGS.MOVEMENT_TRAILS_ENABLED, {
        name: "Wounded trails",
        hint: "Leave a trail of blood on the ground when freshly injured tokens move around the battle field (subsides over distance and time)",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.BLOOD_PALETTE_OVERRIDES, {
        scope: "world",
        config: false,
        restricted: true,
        type: Object,
        default: {},
        onChange: () => _notifyPreview(_boundControllers, SETTINGS.BLOOD_PALETTE_OVERRIDES)
    });

    if (typeof game.settings?.registerMenu === "function") {
        game.settings.registerMenu(MODULE_ID, "bloodColorsMenu", {
            name: "Blood color overrides",
            label: "Configure Blood Colors",
            hint: "Override blood and shrapnel colors by creature type and audit all individual token overrides across the world",
            icon: "fas fa-palette",
            type: BloodPaletteApp,
            restricted: true
        });
    }

    // ── 2. Token Wounds & Impact ─────────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.TOKEN_MARKS_ENABLED, {
        name: "Token wounds & scars",
        hint: "Mark wound slashes, bludgeoning and piercing scars onto tokens",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearTokenMarks(); }
    });

    game.settings.register(MODULE_ID, SETTINGS.TOKEN_SHAKE_ENABLED, {
        name: "Token impact shake",
        hint: "Shakes and moves the token when receiving hits (proportional to amount of damage)",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearAllTokenShakes(); }
    });

    game.settings.register(MODULE_ID, SETTINGS.DEATH_DESATURATION_ENABLED, {
        name: "Desaturate defeated tokens",
        hint: "Desaturate tokens to 70% but keeps the blood wounds at full color",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: () => _notifyPreview(_boundControllers, SETTINGS.DEATH_DESATURATION_ENABLED)
    });

    // ── 3. Camera Shake & Vignette ───────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.SCREEN_SHAKE_ENABLED, {
        name: "Impact screen shake",
        hint: "Shake the camera when owned tokens take damage",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.AOE_SHAKE_ENABLED, {
        name: "AoE camera shake",
        hint: "Heavier camera shake when multiple tokens owned by the same player receive damage around the same moment",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.DAMAGE_VIGNETTE_ENABLED, {
        name: "Damage vignette",
        hint: "Flash/pulse a red vignette when owned token takes heavy damage",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.NEAR_DEATH_SENSORY_ENABLED, {
        name: "'Near-Death' sensory state",
        hint: "Camera sway and blur when a token drops past ~25% HP, short sequence then a calm 'reminder' pulses when their turn in combat returns",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearSensoryState(); }
    });

    game.settings.register(MODULE_ID, SETTINGS.SCREEN_SHAKE_RECIPIENT, {
        name: "Camera impact recipients",
        hint: "select which users receive camera shakes and vignette pulses",
        scope: "world",
        config: true,
        restricted: true,
        type: String,
        choices: {
            [SHAKE_RECIPIENT.OWNER_AND_GM]: "Token Owner & GM",
            [SHAKE_RECIPIENT.EVERYONE]: "All Players",
            [SHAKE_RECIPIENT.GM_ONLY]: "GM Only"
        },
        default: SHAKE_RECIPIENT.OWNER_AND_GM
    });

    // ── 4. Client Preferences ────────────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.SCREEN_SHAKE_CLIENT, {
        name: "Personal screen shake",
        hint: "Allow camera shakes on your machine (uncheck to opt out for comfort)",
        scope: "client",
        config: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.DAMAGE_VIGNETTE_CLIENT, {
        name: "Personal damage vignette",
        hint: "Allow a red vignette flash/pulse when taking heavy damage",
        scope: "client",
        config: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.NEAR_DEATH_SENSORY_CLIENT, {
        name: "Personal 'Near-death' effect",
        hint: "Allow camera sway, blur when your character drops to critical health",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearSensoryState(); }
    });

    // ── 5. Performance ───────────────────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.PERFORMANCE_MODE, {
        name: "Effects quality",
        hint: "Reduces the 'near-death' blur and sway. Reduces particle counts and lowers floor stain detail level.",
        scope: "client",
        config: true,
        type: String,
        choices: {
            [PERFORMANCE_MODE.FULL]: "Full",
            [PERFORMANCE_MODE.REDUCED]: "Reduced"
        },
        default: PERFORMANCE_MODE.FULL,
        onChange: () => {
            clearSensoryState();
            if (globalThis.canvas?.ready && typeof globalThis.canvas.draw === "function") {
                globalThis.canvas.draw();
            }
        }
    });

    if (typeof game.settings?.registerMenu === "function") {
        game.settings.registerMenu(MODULE_ID, "performanceCheckMenu", {
            name: "Performance Check",
            label: "Run performance check",
            hint: "Runs a short benchmark to collect performance metrics.",
            icon: "fas fa-gauge-high",
            type: PerformanceCheckApp,
            restricted: false
        });
    }

    // ── 6. Scene Maintenance ─────────────────────────────────
    if (typeof game.settings?.registerMenu === "function") {
        game.settings.registerMenu(MODULE_ID, "clearSplatterMenu", {
            name: "Clear scene blood",
            label: "Clear scene blood",
            hint: "Removes all blood effects and token wounds from the scene",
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

        // Ensure Clear Splatter Decals sits after the last setting row even in Foundry v13
        const clearBtn = form.querySelector(`button[data-key="${MODULE_ID}.clearSplatterMenu"]`);
        const lastInput = form.querySelector(`[name="${MODULE_ID}.${SETTINGS.NEAR_DEATH_SENSORY_CLIENT}"]`)
            ?? form.querySelector(`[name="${MODULE_ID}.${SETTINGS.DAMAGE_VIGNETTE_CLIENT}"]`)
            ?? form.querySelector(`[name="${MODULE_ID}.${SETTINGS.DEATH_DESATURATION_ENABLED}"]`);
        const clearRow = clearBtn?.closest?.(".form-group");
        const lastRow = lastInput?.closest?.(".form-group");
        if (clearRow && lastRow && clearRow !== lastRow && clearRow.parentElement === lastRow.parentElement) {
            lastRow.insertAdjacentElement("afterend", clearRow);
        }

        injectShakePreviewButtons(form, root);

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

/**
 * Inject inline Preview buttons beside the token shake, screen shake, AoE blast shake,
 * damage flash vignette, and near-death sensory state toggles in the Ionrift Bloodshed settings panel.
 *
 * @param {ParentNode} form
 * @param {HTMLElement|null} [root=null]
 */
export function injectShakePreviewButtons(form, root = null) {
    if (!form?.querySelector) return;

    const windowEl = root?.closest?.(".application, .window-app") ?? root ?? form;

    const previewSpecs = [
        {
            key: SETTINGS.TOKEN_SHAKE_ENABLED,
            previewId: "tokenShake",
            label: "Preview",
            onClick: () => {
                const tok = globalThis.canvas?.tokens?.controlled?.[0]
                    ?? globalThis.canvas?.tokens?.placeables?.[0]
                    ?? null;
                if (tok) {
                    shakeToken(tok, {
                        damageAmount: 18,
                        maxHp: 40,
                        weight: "heavy",
                        scaleMode: getSetting(SETTINGS.SPLATTER_INTENSITY)
                    });
                }
            }
        },
        {
            key: SETTINGS.SCREEN_SHAKE_ENABLED,
            previewId: "screenShake",
            label: "Preview",
            onClick: () => {
                previewScreenShake({
                    scaleMode: getSetting(SETTINGS.SPLATTER_INTENSITY),
                    appElement: windowEl
                });
            }
        },
        {
            key: SETTINGS.AOE_SHAKE_ENABLED,
            previewId: "aoeShake",
            label: "Preview",
            onClick: () => {
                previewAoeShake({
                    scaleMode: getSetting(SETTINGS.SPLATTER_INTENSITY),
                    appElement: windowEl
                });
            }
        },
        {
            key: SETTINGS.DAMAGE_VIGNETTE_ENABLED,
            previewId: "damageVignette",
            label: "Preview",
            onClick: () => {
                previewDamageVignette({
                    scaleMode: getSetting(SETTINGS.SPLATTER_INTENSITY)
                });
            }
        },
        {
            key: SETTINGS.NEAR_DEATH_SENSORY_ENABLED,
            previewId: "nearDeathSensory",
            label: "Preview",
            onClick: () => {
                previewNearDeathSensory({
                    appElement: windowEl
                });
            }
        }
    ];

    for (const spec of previewSpecs) {
        const input = form.querySelector(`[name="${MODULE_ID}.${spec.key}"]`);
        const fields = input?.closest?.(".form-fields") ?? input?.parentElement;
        if (!fields || fields.querySelector(`[data-bloodshed-preview="${spec.previewId}"]`)) continue;

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `${MODULE_ID}-preview-btn`;
        btn.dataset.bloodshedPreview = spec.previewId;
        btn.style.cssText = [
            "flex: 0 0 auto",
            "width: auto",
            "height: 24px",
            "padding: 0 9px",
            "margin-right: 6px",
            "font-size: 0.75rem",
            "line-height: 22px",
            "display: inline-flex",
            "align-items: center",
            "gap: 5px",
            "border-radius: 4px",
            "background: rgba(255, 255, 255, 0.06)",
            "border: 1px solid rgba(255, 255, 255, 0.14)",
            "color: #e2e8f0",
            "cursor: pointer"
        ].join("; ");
        btn.innerHTML = `<i class="fas fa-play" style="font-size: 0.65rem;"></i> <span>${spec.label}</span>`;
        btn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            spec.onClick();
        });

        fields.insertBefore(btn, input);
    }
}

function _resolveHtmlRoot(html) {
    if (!html) return null;
    if (typeof HTMLElement !== "undefined" && html instanceof HTMLElement) return html;
    return html[0] ?? html;
}
