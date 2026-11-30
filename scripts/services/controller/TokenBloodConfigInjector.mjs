/**
 * TokenBloodConfigInjector: injects the Blood & Debris override selector and color picker
 * into Foundry's TokenConfig and PrototypeTokenConfig Appearance tab for GMs.
 */

import { MODULE_ID, FLAGS } from "../../data/constants.mjs";
import { normalizeHexColor, readTokenBloodOverride } from "../../data/SplatterProfiles.mjs";
import { TOKEN_BLOOD_CHOICES } from "../BloodOverrideAuditService.mjs";
import { _isEnabled, _resolveHtmlRoot } from "./CombatStrikeResolver.mjs";

export function injectTokenBloodConfig(app, html) {
    if (!globalThis.game?.user?.isGM || !_isEnabled()) return;

    const tokenDoc = app?.document ?? app?.token ?? app?.object;
    if (!tokenDoc) return;

    const root = _resolveHtmlRoot(html);
    if (!root || root.querySelector?.(`.${MODULE_ID}-token-blood`)) return;

    const ovr = readTokenBloodOverride(tokenDoc, null, { fallbackToPrototype: false });
    const effectiveMode = ovr.explicit ? ovr.mode : "";
    const isCustom = effectiveMode === "customFluid" || effectiveMode === "customDry";
    const initialColor = normalizeHexColor(
        ovr.color ?? tokenDoc.getFlag?.(MODULE_ID, FLAGS.BLOOD_COLOR) ?? tokenDoc.flags?.[MODULE_ID]?.[FLAGS.BLOOD_COLOR],
        effectiveMode === "customDry" ? "#94a3b8" : "#9e1322"
    );

    const optionsHtml = TOKEN_BLOOD_CHOICES.map(opt =>
        `<option value="${opt.value}" ${opt.value === effectiveMode ? "selected" : ""}>${opt.label}</option>`
    ).join("");

    const fieldHtml = `
        <div class="form-group ${MODULE_ID}-token-blood">
            <label>Blood &amp; Debris</label>
            <div class="form-fields">
                <select name="flags.${MODULE_ID}.${FLAGS.BLOOD_OVERRIDE}">${optionsHtml}</select>
                <input type="color" name="flags.${MODULE_ID}.${FLAGS.BLOOD_COLOR}" value="${initialColor}" style="flex:0 0 44px; ${isCustom ? "" : "display:none;"}" />
                <input type="hidden" name="flags.${MODULE_ID}.${FLAGS.NO_SPLATTER}" data-dtype="Boolean" value="${effectiveMode === "none" ? "true" : "false"}" />
            </div>
            <p class="hint">Override creature blood color, dry debris, or disable blood effects for this token.</p>
        </div>
    `;

    let appearanceTab = null;
    if (typeof root.querySelectorAll === "function") {
        for (const el of root.querySelectorAll('[data-tab="appearance"]')) {
            const tag = String(el.tagName ?? "").toUpperCase();
            if (tag === "A" || tag === "BUTTON" || tag === "LI" || el.closest?.("nav, .tabs, [role='tablist']")) {
                continue;
            }
            appearanceTab = el;
            break;
        }
    } else {
        appearanceTab = root.querySelector?.('.tab[data-tab="appearance"]');
    }
    const target = appearanceTab ?? root.querySelector?.("form") ?? root;
    if (!target?.insertAdjacentHTML) return;

    target.insertAdjacentHTML("beforeend", fieldHtml);

    const container = root.querySelector?.(`.${MODULE_ID}-token-blood`);
    const selectEl = container?.querySelector?.(`select[name="flags.${MODULE_ID}.${FLAGS.BLOOD_OVERRIDE}"]`);
    const colorEl = container?.querySelector?.(`input[name="flags.${MODULE_ID}.${FLAGS.BLOOD_COLOR}"]`);
    const noSplatterEl = container?.querySelector?.(`input[name="flags.${MODULE_ID}.${FLAGS.NO_SPLATTER}"]`);

    selectEl?.addEventListener?.("change", () => {
        const val = selectEl.value;
        const showColor = val === "customFluid" || val === "customDry";
        if (colorEl) colorEl.style.display = showColor ? "" : "none";
        if (noSplatterEl) noSplatterEl.value = val === "none" ? "true" : "false";
    });

    app.setPosition?.({ height: "auto" });
}
