/**
 * SplatterController: hooks damage events, scene controls, and TokenConfig UI
 * to SplatterService.
 */

import {
    MODULE_ID,
    SETTINGS,
    FLAGS,
    SPLATTER_INTENSITY,
    DEDUP_WINDOW_MS
} from "../data/constants.mjs";
import { resolveSplatterTint, resolveCreatureType } from "../data/SplatterProfiles.mjs";
import { resolveAttackAngle } from "../models/SplatterParticle.mjs";
import {
    spawnSplatter,
    clearDecals,
    destroySplatter,
    shouldTokenSplatter
} from "../services/SplatterService.mjs";
import { getSetting } from "../settings.mjs";

/** @type {Map<string, number>} actorId -> timestamp of last splatter to prevent double-firing */
const _recentDamageEvents = new Map();

/** @type {Map<string, number>} actorId -> pre-update HP value for generic HP delta detection */
const _preUpdateHp = new Map();

function _isEnabled() {
    try { return Boolean(getSetting(SETTINGS.SPLATTER_ENABLED)); }
    catch { return true; }
}

function _intensityMultiplier() {
    let level = SPLATTER_INTENSITY.SUBTLE;
    try { level = getSetting(SETTINGS.SPLATTER_INTENSITY) || SPLATTER_INTENSITY.SUBTLE; }
    catch { /* use default */ }
    if (level === SPLATTER_INTENSITY.DRAMATIC) return 1.0;
    if (level === SPLATTER_INTENSITY.MODERATE) return 0.7;
    return 0.4;
}

export class SplatterController {
    static hooks = {
        canvasTearDown() {
            _recentDamageEvents.clear();
            _preUpdateHp.clear();
            destroySplatter();
        },

        "dnd5e.applyDamage"(actor, damageApplied, options) {
            if (!_isEnabled()) return;
            const amount = typeof damageApplied === "number" ? damageApplied : Number(damageApplied?.total ?? 1);
            if (amount <= 0) return;

            const targetToken = _findTokenForActor(actor);
            if (!targetToken || !shouldTokenSplatter(targetToken)) return;

            _markActorDamaged(actor.id);

            const center = _getTokenCenter(targetToken);
            let angle;
            const attackerToken = options?.attacker
                ? _findTokenForActor(options.attacker)
                : _findTargetedAttacker(targetToken);

            if (attackerToken) {
                const ac = _getTokenCenter(attackerToken);
                angle = resolveAttackAngle(ac.x, ac.y, center.x, center.y);
            }

            const damageType = _extractDamageType(options);
            const creatureType = resolveCreatureType(actor);

            spawnSplatter({
                x: center.x,
                y: center.y,
                tokenW: targetToken.w ?? 100,
                tokenH: targetToken.h ?? 100,
                angle,
                type: damageType,
                intensity: _intensityMultiplier(),
                tint: resolveSplatterTint(damageType, creatureType)
            });
        },

        preUpdateActor(actor, changes) {
            if (!_isEnabled() || !actor?.id) return;
            if (!_touchesHp(changes)) return;
            const currentHp = _readActorHp(actor);
            if (typeof currentHp === "number") {
                _preUpdateHp.set(actor.id, currentHp);
            }
        },

        updateActor(actor) {
            if (!_isEnabled() || !actor?.id) return;
            const prevHp = _preUpdateHp.get(actor.id);
            _preUpdateHp.delete(actor.id);
            if (typeof prevHp !== "number") return;

            const newHp = _readActorHp(actor);
            if (typeof newHp !== "number" || newHp >= prevHp) return;

            if (_wasRecentlyDamaged(actor.id)) return;

            const targetToken = _findTokenForActor(actor);
            if (!targetToken || !shouldTokenSplatter(targetToken)) return;

            _markActorDamaged(actor.id);

            const center = _getTokenCenter(targetToken);
            let angle;
            const attackerToken = _findTargetedAttacker(targetToken);
            if (attackerToken) {
                const ac = _getTokenCenter(attackerToken);
                angle = resolveAttackAngle(ac.x, ac.y, center.x, center.y);
            }

            const creatureType = resolveCreatureType(actor);
            spawnSplatter({
                x: center.x,
                y: center.y,
                tokenW: targetToken.w ?? 100,
                tokenH: targetToken.h ?? 100,
                angle,
                type: "slashing",
                intensity: _intensityMultiplier(),
                tint: resolveSplatterTint("slashing", creatureType)
            });
        },

        renderTokenConfig(app, html) {
            if (!game.user?.isGM || !_isEnabled()) return;

            const tokenDoc = app.document ?? app.object;
            if (!tokenDoc) return;

            const root = _resolveHtmlRoot(html);
            if (!root || root.querySelector?.(".ionrift-bloodshed-no-splatter")) return;

            const noSplatter = Boolean(tokenDoc.getFlag(MODULE_ID, FLAGS.NO_SPLATTER));

            const fieldHtml = `
                <div class="form-group ionrift-bloodshed-no-splatter">
                    <label>Suppress Damage Splatter</label>
                    <div class="form-fields">
                        <input type="checkbox" name="flags.${MODULE_ID}.${FLAGS.NO_SPLATTER}" ${noSplatter ? "checked" : ""} />
                    </div>
                    <p class="hint">Disable fluid splatter bursts when this token takes damage.</p>
                </div>
            `;

            const appearanceTab = root.querySelector?.('.tab[data-tab="appearance"]');
            const target = appearanceTab ?? root.querySelector?.("form");
            if (target) {
                target.insertAdjacentHTML("beforeend", fieldHtml);
                app.setPosition?.({ height: "auto" });
            }
        },

        getSceneControlButtons(controls) {
            if (!game.user?.isGM || !controls || !_isEnabled()) return;

            const tokenGroup = Array.isArray(controls)
                ? controls.find(c => c.name === "token" || c.name === "tokens")
                : (controls.tokens ?? controls.token);
            if (!tokenGroup) return;

            const clearTool = {
                name: "bloodshed-clear-splatter",
                title: "Clear Splatter Decals",
                icon: "fas fa-broom",
                button: true,
                visible: true,
                onChange: () => clearDecals(),
                onClick: () => clearDecals()
            };

            if (Array.isArray(tokenGroup.tools)) {
                const idx = tokenGroup.tools.findIndex(t => t.name === clearTool.name);
                if (idx >= 0) tokenGroup.tools[idx] = clearTool;
                else tokenGroup.tools.push(clearTool);
            } else {
                tokenGroup.tools ??= {};
                tokenGroup.tools[clearTool.name] = clearTool;
            }
        }
    };

    static onSettingsPreview() {}
    static onSettingsClose() {}
}

function _findTokenForActor(actor) {
    if (!actor || !canvas?.tokens?.placeables) return null;
    return canvas.tokens.placeables.find(t => t.actor?.id === actor.id) ?? null;
}

function _findTargetedAttacker(targetToken) {
    if (!canvas?.tokens?.controlled?.length) return null;
    return canvas.tokens.controlled.find(t => t.id !== targetToken.id) ?? null;
}

function _getTokenCenter(token) {
    return token.center ?? {
        x: (token.x ?? 0) + (token.w ?? 100) / 2,
        y: (token.y ?? 0) + (token.h ?? 100) / 2
    };
}

function _extractDamageType(options) {
    const types = options?.damageTypes ?? options?.type;
    if (Array.isArray(types) && types.length) return String(types[0]).toLowerCase();
    if (typeof types === "string" && types.trim()) return types.toLowerCase().trim();
    if (types instanceof Set && types.size) return String([...types][0]).toLowerCase();
    return "slashing";
}

function _touchesHp(changes) {
    const sys = changes?.system;
    if (!sys) return false;
    return Boolean(
        sys.attributes?.hp !== undefined
        || sys.resources?.hp !== undefined
        || sys.hp !== undefined
    );
}

function _readActorHp(actor) {
    const sys = actor?.system;
    if (!sys) return null;
    const val = sys.attributes?.hp?.value
        ?? sys.resources?.hp?.value
        ?? sys.hp?.value;
    return typeof val === "number" ? val : null;
}

function _markActorDamaged(actorId) {
    if (!actorId) return;
    _recentDamageEvents.set(actorId, Date.now());
}

function _wasRecentlyDamaged(actorId) {
    const last = _recentDamageEvents.get(actorId);
    if (!last) return false;
    return (Date.now() - last) < DEDUP_WINDOW_MS;
}

function _resolveHtmlRoot(html) {
    if (!html) return null;
    if (typeof HTMLElement !== "undefined" && html instanceof HTMLElement) return html;
    return html[0] ?? html;
}
