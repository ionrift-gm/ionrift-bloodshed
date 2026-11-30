/**
 * BloodPaletteApp: GM-only Ionrift Glass window for configuring blood/debris colors
 * by creature type and auditing individual token & prototype overrides across scenes.
 */

import {
    buildCreaturePaletteRows,
    scanWorldBloodOverrides,
    clearBloodOverrideByTarget,
    clearAllWorldBloodOverrides,
    setArchetypePaletteOverride,
    resetArchetypePaletteOverride,
    resetAllArchetypePaletteOverrides
} from "../services/BloodOverrideAuditService.mjs";

const BaseMenuApp = globalThis.foundry?.applications?.api?.ApplicationV2
    ?? globalThis.FormApplication
    ?? class {};

function _escape(text) {
    return String(text ?? "").replace(/[&<>"]/g, ch => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "\"": "&quot;"
    }[ch]));
}

/**
 * Render the complete HTML body for `BloodPaletteApp` (shared by AppV2, FormApplication, and tests).
 * @param {Object} state
 * @param {"palettes"|"audit"} [state.activeTab="palettes"]
 * @param {Array<Object>} [state.rows=[]]
 * @param {Array<Object>} [state.auditItems=[]]
 * @param {number} [state.auditTotal=0]
 * @param {string} [state.searchQuery=""]
 * @returns {string}
 */
export function renderBloodPaletteAppHtml(state = {}) {
    const activeTab = state.activeTab === "audit" ? "audit" : "palettes";
    const rows = Array.isArray(state.rows) ? state.rows : [];
    const auditItems = Array.isArray(state.auditItems) ? state.auditItems : [];
    const auditTotal = typeof state.auditTotal === "number" ? state.auditTotal : auditItems.length;
    const searchQuery = String(state.searchQuery ?? "");
    const anyCustomized = rows.some(r => r.isCustomized);

    const paletteRowsHtml = rows.map(row => {
        const dots = row.swatches.map(hex =>
            `<span class="ibp-swatch-dot" style="background:${_escape(hex)};" title="${_escape(hex)}"></span>`
        ).join("");
        return `
            <div class="ibp-row ${row.isCustomized ? "is-customized" : ""} ${row.muted ? "is-muted" : ""}" data-archetype="${_escape(row.key)}">
                <div class="ibp-row-info">
                    <div class="ibp-row-title">
                        <span>${_escape(row.label)}</span>
                        <span class="ibp-material-badge">${_escape(row.materialLabel)}</span>
                    </div>
                    <div class="ibp-row-sub">${_escape(row.subtitle)}</div>
                </div>
                <div class="ibp-ramp" aria-hidden="true">${dots}</div>
                <div class="ibp-row-controls">
                    <input type="color" class="ibp-color-input" data-archetype-color="${_escape(row.key)}" value="${_escape(row.colorHex)}" title="Pick blood or debris color" ${row.muted ? "disabled" : ""} />
                    <code class="ibp-hex-code">${_escape(row.colorHex)}</code>
                    <label class="ionrift-toggle" title="Toggle blood effects for this creature">
                        <input type="checkbox" data-archetype-enabled="${_escape(row.key)}" ${row.enabled ? "checked" : ""} />
                        <span class="ionrift-toggle-slider"></span>
                    </label>
                    <button type="button" class="ibp-icon-btn" data-action="resetArchetype" data-archetype="${_escape(row.key)}" title="Reset to default color" ${row.isCustomized ? "" : "disabled"}>
                        <i class="fas fa-rotate-left"></i>
                    </button>
                </div>
            </div>`;
    }).join("");

    const auditRowsHtml = auditItems.length > 0
        ? auditItems.map(item => {
            const swatchHtml = item.isBloodless
                ? `<i class="fas fa-ban ibp-bloodless-icon"></i>`
                : `<span class="ibp-badge-dot" style="background:${_escape(item.swatchHex || "#9e1322")};"></span>`;
            const panBtn = item.isCurrentScene
                ? `<button type="button" class="ibp-icon-btn" data-action="panToken" data-token-id="${_escape(item.tokenId)}" title="Pan to token on canvas"><i class="fas fa-crosshairs"></i></button>`
                : "";
            const activePill = item.isCurrentScene
                ? `<span class="ibp-active-pill">Active Scene</span>`
                : "";
            return `
                <div class="ibp-audit-row" data-override-id="${_escape(item.id)}">
                    <img class="ibp-avatar" src="${_escape(item.img)}" alt="${_escape(item.name)}" />
                    <div class="ibp-audit-info">
                        <div class="ibp-row-title">
                            <span>${_escape(item.name)}</span>
                            ${activePill}
                        </div>
                        <div class="ibp-row-sub">${_escape(item.scopeLabel)}</div>
                    </div>
                    <div class="ibp-override-badge">
                        ${swatchHtml}
                        <span>${_escape(item.label)}</span>
                    </div>
                    <div class="ibp-audit-actions">
                        ${panBtn}
                        <button type="button" class="ibp-icon-btn" data-action="editTarget" data-kind="${_escape(item.kind)}" data-actor-id="${_escape(item.actorId || "")}" data-scene-id="${_escape(item.sceneId || "")}" data-token-id="${_escape(item.tokenId || "")}" title="Open token configuration">
                            <i class="fas fa-pen"></i>
                        </button>
                        <button type="button" class="ibp-icon-btn danger" data-action="removeOverride" data-kind="${_escape(item.kind)}" data-actor-id="${_escape(item.actorId || "")}" data-scene-id="${_escape(item.sceneId || "")}" data-token-id="${_escape(item.tokenId || "")}" title="Remove blood override">
                            <i class="fas fa-trash"></i>
                        </button>
                    </div>
                </div>`;
        }).join("")
        : `
            <div class="ibp-empty">
                <i class="fas fa-droplet-slash"></i>
                <p>No individual token or prototype blood overrides found.</p>
                <span class="ibp-row-sub">Configure overrides from any Token or Prototype Token Appearance tab.</span>
            </div>`;

    const footerLeftHtml = activeTab === "palettes"
        ? `<button type="button" class="ibp-btn ghost" data-action="resetAllPalettes" ${anyCustomized ? "" : "disabled"}><i class="fas fa-rotate-left"></i> Reset All Colors</button>`
        : `<button type="button" class="ibp-btn danger" data-action="clearAllOverrides" ${auditTotal > 0 ? "" : "disabled"}><i class="fas fa-trash"></i> Clear All Overrides</button>`;

    return `
        <style>
            .ionrift-bloodshed-palettes-app .window-content {
                padding: 0 !important;
                display: flex;
                flex-direction: column;
                height: 100%;
                overflow: hidden;
            }
            .ibp-root {
                display: flex;
                flex-direction: column;
                height: 100%;
                min-height: 0;
                color: var(--ionrift-text-main, #e2e8f0);
            }
            .ibp-tab-bar {
                display: flex;
                align-items: center;
                gap: 0.75rem;
                padding: 0.6rem 1.25rem 0;
                border-bottom: 1px solid var(--ionrift-surface-border, rgba(255, 255, 255, 0.08));
                background: var(--ionrift-surface-l1, rgba(0, 0, 0, 0.22));
                flex: 0 0 auto;
            }
            /* Step 1: Nuclear reset in its own rule block */
            .ionrift-bloodshed-palettes-app .ibp-tab-btn,
            .ionrift-bloodshed-palettes-app .ibp-btn,
            .ionrift-bloodshed-palettes-app .ibp-icon-btn {
                all: unset !important;
            }
            /* Step 2: Intentional styles */
            .ionrift-bloodshed-palettes-app .ibp-tab-btn {
                box-sizing: border-box !important;
                display: inline-flex !important;
                align-items: center !important;
                gap: 0.6rem !important;
                padding: 0.55rem 1rem !important;
                font-size: 0.82rem !important;
                font-weight: 600 !important;
                color: rgba(255, 255, 255, 0.55) !important;
                border-bottom: 2px solid transparent !important;
                cursor: pointer !important;
                transition: color 0.15s ease, border-color 0.15s ease !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-tab-btn:hover {
                color: rgba(255, 255, 255, 0.88) !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-tab-btn.active {
                color: var(--ionrift-accent-lavender, #c4a0dc) !important;
                border-bottom-color: var(--ionrift-accent, #9b59b6) !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-tab-btn:focus,
            .ionrift-bloodshed-palettes-app .ibp-tab-btn:active,
            .ionrift-bloodshed-palettes-app .ibp-btn:focus,
            .ionrift-bloodshed-palettes-app .ibp-btn:active,
            .ionrift-bloodshed-palettes-app .ibp-icon-btn:focus,
            .ionrift-bloodshed-palettes-app .ibp-icon-btn:active {
                outline: none !important;
                box-shadow: none !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-tab-btn:focus-visible,
            .ionrift-bloodshed-palettes-app .ibp-btn:focus-visible,
            .ionrift-bloodshed-palettes-app .ibp-icon-btn:focus-visible {
                outline: 2px solid rgba(139, 92, 246, 0.9) !important;
                outline-offset: 2px !important;
            }
            .ibp-count-pill {
                margin-left: 0.35rem;
                padding: 1px 7px;
                border-radius: 999px;
                font-size: 0.72rem;
                background: rgba(155, 89, 182, 0.22);
                border: 1px solid rgba(155, 89, 182, 0.4);
                color: var(--ionrift-accent-lavender, #c4a0dc);
            }
            .ibp-panel {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                padding: 0.85rem 1.25rem 1rem !important;
                display: flex;
                flex-direction: column;
                gap: 0.55rem;
            }
            .ibp-lead {
                margin: 0 0 0.25rem;
                font-size: 0.8rem;
                color: var(--ionrift-text-muted, #94a3b8);
            }
            .ibp-row,
            .ibp-audit-row {
                display: flex;
                align-items: center;
                gap: 0.75rem;
                padding: 0.6rem 0.8rem;
                border-radius: 6px;
                background: var(--ionrift-surface-l2, rgba(0, 0, 0, 0.28));
                border: 1px solid var(--ionrift-surface-border, rgba(255, 255, 255, 0.06));
            }
            .ibp-row.is-customized {
                border-left: 3px solid var(--ionrift-accent, #9b59b6);
            }
            .ibp-row.is-muted {
                opacity: 0.58;
            }
            .ibp-row-info,
            .ibp-audit-info {
                flex: 1 1 auto;
                min-width: 0;
            }
            .ibp-row-title {
                display: flex;
                align-items: center;
                gap: 0.45rem;
                font-weight: 600;
                font-size: 0.88rem;
                color: var(--ionrift-text-main, #f1f5f9);
            }
            .ibp-row-sub {
                font-size: 0.74rem;
                color: var(--ionrift-text-muted, #94a3b8);
                margin-top: 2px;
            }
            .ibp-material-badge,
            .ibp-active-pill {
                font-size: 0.66rem;
                font-weight: 600;
                text-transform: uppercase;
                letter-spacing: 0.04em;
                padding: 1px 6px;
                border-radius: 999px;
                background: rgba(255, 255, 255, 0.06);
                border: 1px solid rgba(255, 255, 255, 0.12);
                color: rgba(226, 232, 240, 0.8);
            }
            .ibp-active-pill {
                background: rgba(34, 211, 238, 0.14);
                border-color: rgba(34, 211, 238, 0.35);
                color: #22d3ee;
            }
            .ibp-ramp {
                display: flex;
                align-items: center;
                gap: 4px;
                flex: 0 0 auto;
            }
            .ibp-swatch-dot,
            .ibp-badge-dot {
                width: 11px;
                height: 11px;
                border-radius: 50%;
                border: 1px solid rgba(255, 255, 255, 0.25);
                display: inline-block;
            }
            .ibp-row-controls,
            .ibp-audit-actions {
                display: flex;
                align-items: center;
                gap: 0.55rem;
                flex: 0 0 auto;
            }
            .ibp-color-input {
                width: 34px;
                height: 24px;
                padding: 1px;
                border-radius: 4px;
                border: 1px solid rgba(255, 255, 255, 0.16);
                background: var(--ionrift-surface-l3, rgba(0, 0, 0, 0.35));
                cursor: pointer;
            }
            .ibp-hex-code {
                font-size: 0.74rem;
                color: rgba(226, 232, 240, 0.78);
                width: 58px;
                text-align: center;
            }
            .ibp-search-bar {
                display: flex;
                align-items: center;
                gap: 0.55rem;
                margin-bottom: 0.25rem;
            }
            .ibp-search-input {
                flex: 1 1 auto;
                height: 30px;
                padding: 0 0.7rem;
                border-radius: 4px;
                background: var(--ionrift-surface-l3, rgba(0, 0, 0, 0.35));
                border: 1px solid rgba(255, 255, 255, 0.12);
                color: var(--ionrift-text-main, #f1f5f9);
            }
            .ibp-avatar {
                width: 28px;
                height: 28px;
                border-radius: 4px;
                object-fit: cover;
                border: none;
                flex: 0 0 auto;
            }
            .ibp-override-badge {
                display: inline-flex;
                align-items: center;
                gap: 0.45rem;
                padding: 0.25rem 0.65rem;
                border-radius: 999px;
                font-size: 0.75rem;
                background: rgba(255, 255, 255, 0.05);
                border: 1px solid rgba(255, 255, 255, 0.12);
                flex: 0 0 auto;
            }
            .ibp-bloodless-icon {
                color: #f87171;
            }
            .ionrift-bloodshed-palettes-app .ibp-icon-btn {
                box-sizing: border-box !important;
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
                width: 28px !important;
                height: 28px !important;
                border-radius: 4px !important;
                background: rgba(255, 255, 255, 0.06) !important;
                border: 1px solid rgba(255, 255, 255, 0.12) !important;
                color: rgba(226, 232, 240, 0.85) !important;
                cursor: pointer !important;
                font-size: 0.75rem !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-icon-btn:hover:not(:disabled) {
                background: rgba(155, 89, 182, 0.22) !important;
                border-color: rgba(196, 160, 220, 0.5) !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-icon-btn.danger:hover:not(:disabled) {
                background: rgba(239, 68, 68, 0.2) !important;
                border-color: rgba(239, 68, 68, 0.45) !important;
                color: #fca5a5 !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-icon-btn:disabled,
            .ionrift-bloodshed-palettes-app .ibp-btn:disabled {
                opacity: 0.35 !important;
                cursor: default !important;
            }
            .ibp-empty {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                text-align: center;
                padding: 2.5rem 1rem;
                color: var(--ionrift-text-muted, #94a3b8);
                gap: 0.45rem;
            }
            .ibp-empty i {
                font-size: 2rem;
                opacity: 0.45;
            }
            .ibp-footer {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 0.65rem 1.25rem;
                border-top: 1px solid var(--ionrift-surface-border, rgba(255, 255, 255, 0.08));
                background: var(--ionrift-surface-l1, rgba(0, 0, 0, 0.22));
                flex: 0 0 auto;
            }
            .ionrift-bloodshed-palettes-app .ibp-btn {
                box-sizing: border-box !important;
                display: inline-flex !important;
                align-items: center !important;
                gap: 0.6rem !important;
                padding: 0.45rem 1rem !important;
                border-radius: 4px !important;
                font-size: 0.8rem !important;
                font-weight: 600 !important;
                cursor: pointer !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-btn.primary {
                background: rgba(155, 89, 182, 0.2) !important;
                border: 1px solid rgba(155, 89, 182, 0.45) !important;
                color: #e9d5ff !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-btn.ghost {
                background: rgba(255, 255, 255, 0.06) !important;
                border: 1px solid rgba(255, 255, 255, 0.14) !important;
                color: rgba(226, 232, 240, 0.88) !important;
            }
            .ionrift-bloodshed-palettes-app .ibp-btn.danger {
                background: rgba(239, 68, 68, 0.14) !important;
                border: 1px solid rgba(239, 68, 68, 0.3) !important;
                color: #fca5a5 !important;
            }
        </style>
        <div class="ibp-root">
            <div class="ibp-tab-bar">
                <button type="button" class="ibp-tab-btn ${activeTab === "palettes" ? "active" : ""}" data-tab="palettes">
                    <i class="fas fa-palette"></i> Creature Palettes
                </button>
                <button type="button" class="ibp-tab-btn ${activeTab === "audit" ? "active" : ""}" data-tab="audit">
                    <i class="fas fa-list-check"></i> Token Overrides <span class="ibp-count-pill">${auditTotal}</span>
                </button>
            </div>
            <div class="ibp-panel">
                ${activeTab === "palettes"
                    ? `<p class="ibp-lead">Customize blood and debris colors per creature type, or disable blood effects for an entire creature group.</p>${paletteRowsHtml}`
                    : `<div class="ibp-search-bar">
                           <input type="text" class="ibp-search-input" data-audit-search value="${_escape(searchQuery)}" placeholder="Filter overridden actors and tokens..." />
                           <button type="button" class="ibp-icon-btn" data-action="refreshAudit" title="Refresh override list"><i class="fas fa-sync"></i></button>
                       </div>
                       ${auditRowsHtml}`
                }
            </div>
            <div class="ibp-footer">
                <div>${footerLeftHtml}</div>
                <button type="button" class="ibp-btn primary" data-action="closeWindow"><i class="fas fa-check"></i> Close</button>
            </div>
        </div>`;
}

export class BloodPaletteApp extends BaseMenuApp {
    static DEFAULT_OPTIONS = {
        id: "ionrift-bloodshed-palettes",
        window: {
            title: "Blood Colors & Overrides",
            icon: "fas fa-palette",
            resizable: true
        },
        position: { width: 660, height: 580 },
        classes: ["ionrift-window", "glass-ui", "ionrift-bloodshed-palettes-app"]
    };

    static get defaultOptions() {
        const base = super.defaultOptions ?? {};
        return globalThis.foundry?.utils?.mergeObject
            ? globalThis.foundry.utils.mergeObject(base, {
                id: "ionrift-bloodshed-palettes",
                title: "Blood Colors & Overrides",
                width: 660,
                height: 580,
                resizable: true,
                classes: ["ionrift-window", "glass-ui", "ionrift-bloodshed-palettes-app"]
            })
            : base;
    }

    constructor(options = {}) {
        super(options);
        this._activeTab = options?.initialTab === "audit" ? "audit" : "palettes";
        this._searchQuery = "";
    }

    _collectState() {
        const rows = buildCreaturePaletteRows();
        const audit = scanWorldBloodOverrides({ query: this._searchQuery });
        return {
            activeTab: this._activeTab,
            rows,
            auditItems: audit.items,
            auditTotal: audit.totalCount,
            searchQuery: this._searchQuery
        };
    }

    async _prepareContext() {
        return this._collectState();
    }

    async _renderHTML(context) {
        const wrapper = document.createElement("div");
        wrapper.style.height = "100%";
        wrapper.innerHTML = renderBloodPaletteAppHtml(context);
        return wrapper;
    }

    _replaceHTML(result, content) {
        content.replaceChildren(result);
    }

    _onRender(_context, _options) {
        this._bindListeners(this.element);
    }

    async _renderInner() {
        const el = document.createElement("div");
        el.style.height = "100%";
        el.innerHTML = renderBloodPaletteAppHtml(this._collectState());
        return globalThis.jQuery ? globalThis.jQuery(el) : el;
    }

    activateListeners(html) {
        super.activateListeners?.(html);
        const root = html?.[0] ?? html;
        this._bindListeners(root);
    }

    async _updateObject() {}

    _bindListeners(root) {
        if (!root?.querySelectorAll) return;

        for (const tabBtn of root.querySelectorAll("[data-tab]")) {
            tabBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                this._activeTab = tabBtn.dataset.tab === "audit" ? "audit" : "palettes";
                this.render(true);
            });
        }

        for (const colorInput of root.querySelectorAll("[data-archetype-color]")) {
            colorInput.addEventListener("change", async () => {
                await setArchetypePaletteOverride(colorInput.dataset.archetypeColor, {
                    color: colorInput.value
                });
                this.render(true);
            });
        }

        for (const toggleInput of root.querySelectorAll("[data-archetype-enabled]")) {
            toggleInput.addEventListener("change", async () => {
                await setArchetypePaletteOverride(toggleInput.dataset.archetypeEnabled, {
                    muted: !toggleInput.checked
                });
                this.render(true);
            });
        }

        for (const resetBtn of root.querySelectorAll("[data-action='resetArchetype']")) {
            resetBtn.addEventListener("click", async (ev) => {
                ev.preventDefault();
                await resetArchetypePaletteOverride(resetBtn.dataset.archetype);
                this.render(true);
            });
        }

        const resetAllBtn = root.querySelector("[data-action='resetAllPalettes']");
        resetAllBtn?.addEventListener("click", async (ev) => {
            ev.preventDefault();
            await resetAllArchetypePaletteOverrides();
            this.render(true);
        });

        const clearAllBtn = root.querySelector("[data-action='clearAllOverrides']");
        clearAllBtn?.addEventListener("click", async (ev) => {
            ev.preventDefault();
            await clearAllWorldBloodOverrides();
            this.render(true);
        });

        const searchInput = root.querySelector("[data-audit-search]");
        searchInput?.addEventListener("change", () => {
            this._searchQuery = searchInput.value || "";
            this.render(true);
        });

        const refreshBtn = root.querySelector("[data-action='refreshAudit']");
        refreshBtn?.addEventListener("click", (ev) => {
            ev.preventDefault();
            this.render(true);
        });

        for (const panBtn of root.querySelectorAll("[data-action='panToken']")) {
            panBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                const tok = globalThis.canvas?.tokens?.get?.(panBtn.dataset.tokenId);
                if (!tok) return;
                tok.control?.({ releaseOthers: true });
                globalThis.canvas?.animatePan?.({ x: tok.center.x, y: tok.center.y, duration: 250 });
            });
        }

        for (const editBtn of root.querySelectorAll("[data-action='editTarget']")) {
            editBtn.addEventListener("click", async (ev) => {
                ev.preventDefault();
                const { kind, actorId, sceneId, tokenId } = editBtn.dataset;
                if (kind === "actor" && actorId) {
                    const actor = globalThis.game?.actors?.get?.(actorId);
                    const sheet = actor?.prototypeToken?.sheet ?? actor?.sheet;
                    sheet?.render?.(true);
                    return;
                }
                if (kind === "token" && tokenId) {
                    const scene = sceneId ? globalThis.game?.scenes?.get?.(sceneId) : globalThis.canvas?.scene;
                    const doc = scene?.tokens?.get?.(tokenId) ?? globalThis.canvas?.tokens?.get?.(tokenId)?.document;
                    doc?.sheet?.render?.(true);
                }
            });
        }

        for (const rmBtn of root.querySelectorAll("[data-action='removeOverride']")) {
            rmBtn.addEventListener("click", async (ev) => {
                ev.preventDefault();
                const { kind, actorId, sceneId, tokenId } = rmBtn.dataset;
                await clearBloodOverrideByTarget({ kind, actorId, sceneId, tokenId });
                this.render(true);
            });
        }

        const closeBtn = root.querySelector("[data-action='closeWindow']");
        closeBtn?.addEventListener("click", (ev) => {
            ev.preventDefault();
            this.close?.();
        });
    }
}
