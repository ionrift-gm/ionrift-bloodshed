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
    previewTurnPulseSensory,
    previewKnockoutSensory,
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
        globalThis.ui?.notifications?.info?.("Cleared blood stains and battle debris from the active scene.");
        return this;
    }
}

export const BLOODSHED_SETTINGS_GROUPS = [
    {
        title: "Blood Stains & Trails",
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
        title: "Token Wounds & Impact",
        icon: "fas fa-user-injured",
        keys: [
            SETTINGS.TOKEN_MARKS_ENABLED,
            SETTINGS.TOKEN_SHAKE_ENABLED,
            SETTINGS.DEATH_DESATURATION_ENABLED
        ]
    },
    {
        title: "Camera Shake & Vignette",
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
        title: "Client Preferences",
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
    [SETTINGS.SPLATTER_INTENSITY]: "Bloodshed Scale",
    [SETTINGS.MORE_BLOOD_ENABLED]: "More Blood",
    [SETTINGS.MOVEMENT_TRAILS_ENABLED]: "Wounded Movement Trails",
    [SETTINGS.TOKEN_MARKS_ENABLED]: "Token Wounds & Scars",
    [SETTINGS.TOKEN_SHAKE_ENABLED]: "Token Impact Shake",
    [SETTINGS.DEATH_DESATURATION_ENABLED]: "Desaturate Defeated Tokens",
    [SETTINGS.SCREEN_SHAKE_ENABLED]: "Impact Screen Shake",
    [SETTINGS.AOE_SHAKE_ENABLED]: "AoE Blast Wave Shake",
    [SETTINGS.DAMAGE_VIGNETTE_ENABLED]: "Damage Flash Vignette",
    [SETTINGS.NEAR_DEATH_SENSORY_ENABLED]: "Near-Death Sensory State"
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
        desc: "Grounded floor stains and token wounds. No camera shake, trails, or near-death effects.",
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
        desc: "The default mix: visceral blood spray, trails, token recoil, camera impacts, and near-death effects.",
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
        desc: "Cinematic reach with More Blood and every impact effect on.",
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
            title: "Quick Setup",
            subtitle: "World presets for spray scale, token wounds, and camera impact.",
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
        name: "Blood & Battle Debris",
        hint: "Show directional blood spray, floor stains, and battle debris when tokens take damage.",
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
        name: "Bloodshed Scale",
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
        hint: "For the blood god.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: false
    });

    game.settings.register(MODULE_ID, SETTINGS.MOVEMENT_TRAILS_ENABLED, {
        name: "Wounded Movement Trails",
        hint: "Leave fresh wound smears and directional drops behind injured tokens as they move, subsiding over distance and time.",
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
            name: "Blood Colors & Overrides",
            label: "Configure Blood Colors",
            hint: "Customize blood and debris colors by creature type, or audit individual token overrides across scenes.",
            icon: "fas fa-palette",
            type: BloodPaletteApp,
            restricted: true
        });
    }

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

    // ── 3. Camera Shake & Vignette ───────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.SCREEN_SHAKE_ENABLED, {
        name: "Impact Screen Shake",
        hint: "Jolt the camera when a combatant takes a heavy blow, critical hit, or fatal strike.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.AOE_SHAKE_ENABLED, {
        name: "AoE Blast Wave Shake",
        hint: "Trigger a heavier shockwave across the scene when multiple combatants take heavy damage at once.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.DAMAGE_VIGNETTE_ENABLED, {
        name: "Damage Flash Vignette",
        hint: "Flash a crimson peripheral border when a combatant takes heavy or fatal damage.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.NEAR_DEATH_SENSORY_ENABLED, {
        name: "Near-Death Sensory State",
        hint: "Brief tunnel blur, camera sway, and muffled heartbeat when a combatant drops to 25% HP or below, then a calm edge frame that pulses on their turn.",
        scope: "world",
        config: true,
        restricted: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearSensoryState(); }
    });

    game.settings.register(MODULE_ID, SETTINGS.SCREEN_SHAKE_RECIPIENT, {
        name: "Camera Impact Recipients",
        hint: "Choose which connected users feel single-target camera shake and crimson vignette flashes.",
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
        name: "Personal Screen Shake",
        hint: "Allow camera shake effects on your screen. Uncheck to opt out locally for motion comfort.",
        scope: "client",
        config: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.DAMAGE_VIGNETTE_CLIENT, {
        name: "Personal Damage Vignette",
        hint: "Allow crimson peripheral flashes on your screen when taking heavy damage.",
        scope: "client",
        config: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, SETTINGS.NEAR_DEATH_SENSORY_CLIENT, {
        name: "Personal Near-Death Sensory Effects",
        hint: "Allow peripheral blur, slow camera sway, and heartbeat audio when your character is in critical health.",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: val => { if (!val) clearSensoryState(); }
    });

    // ── 5. Performance ───────────────────────────────────────
    game.settings.register(MODULE_ID, SETTINGS.PERFORMANCE_MODE, {
        name: "Effects Quality",
        hint: "Reduced drops near-death blur and sway, halves camera shake, caps live droplets, and lowers floor stain detail.",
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
            label: "Run Performance Check",
            hint: "Plays a short sequence of test effects on your screen and reports frame times.",
            icon: "fas fa-gauge-high",
            type: PerformanceCheckApp,
            restricted: false
        });
    }

    // ── 6. Scene Maintenance ─────────────────────────────────
    if (typeof game.settings?.registerMenu === "function") {
        game.settings.registerMenu(MODULE_ID, "clearSplatterMenu", {
            name: "Clear Scene Blood",
            label: "Clear Scene Blood",
            hint: "Remove all floor blood stains, battle debris, and token wounds from the active scene.",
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
 * and damage flash vignette toggles in the Ionrift Bloodshed settings panel.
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
            title: "Preview token impact recoil on the selected or first scene token",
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
                globalThis.ui?.notifications?.info?.("Previewing token impact shake.");
            }
        },
        {
            key: SETTINGS.SCREEN_SHAKE_ENABLED,
            previewId: "screenShake",
            label: "Preview",
            title: "Preview single-target camera impact shake",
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
            title: "Preview AoE blast wave tremor",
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
            title: "Preview crimson damage flash vignette",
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
            title: "Preview near-death shock wave (peripheral blur, sway, heartbeat, then calm acclimation)",
            onClick: () => {
                previewNearDeathSensory({
                    appElement: windowEl
                });
            }
        },
        {
            key: SETTINGS.NEAR_DEATH_SENSORY_ENABLED,
            previewId: "nearDeathTurnPulse",
            label: "Turn Pulse",
            title: "Preview the brief 2-beat reminder pulse that triggers when your combat turn begins at critical health",
            onClick: () => {
                previewTurnPulseSensory({
                    appElement: windowEl
                });
            }
        },
        {
            key: SETTINGS.NEAR_DEATH_SENSORY_ENABLED,
            previewId: "nearDeathKnockout",
            label: "Knockout",
            title: "Preview 0 HP unconscious blackout tunnel shock before settling",
            onClick: () => {
                previewKnockoutSensory({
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
        btn.title = spec.title;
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
