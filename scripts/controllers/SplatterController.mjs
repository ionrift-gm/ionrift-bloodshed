/**
 * SplatterController: hooks damage events, wounded token movement, scene controls,
 * scene history restoration, and TokenConfig UI to SplatterService.
 */

import {
    MODULE_ID,
    SETTINGS,
    FLAGS,
    SPLATTER_INTENSITY,
    TRAIL_STATE,
    MAX_HISTORY_EVENTS,
    DEDUP_WINDOW_MS
} from "../data/constants.mjs";
import {
    resolveSplatterTint,
    resolveCreatureType,
    resolveBiologyKey,
    resolveHitWeight,
    resolveVisualTokenRadius
} from "../data/SplatterProfiles.mjs";
import {
    resolveAttackAngle,
    rollSlashSwingTheta
} from "../models/SplatterParticle.mjs";
import {
    spawnSplatter,
    spawnTrailSegment,
    bakeHistoryBatch,
    clearDecals,
    destroySplatter,
    shouldTokenSplatter
} from "../services/SplatterService.mjs";
import {
    shakeToken,
    cancelTokenShake,
    clearAllTokenShakes
} from "../services/TokenShakeService.mjs";
import { getSetting } from "../settings.mjs";
import { createSeededRng, generateSeed } from "../utils/prng.mjs";

/** @type {Map<string, number>} actorKey -> timestamp of last splatter to prevent double-firing */
const _recentDamageEvents = new Map();

/** @type {Map<string, number>} actorKey -> pre-update HP value for generic HP delta detection */
const _preUpdateHp = new Map();

/** @type {Map<string, {x: number, y: number, w: number, h: number}>} tokenId -> pre-update token center for movement trails */
const _preMoveTokenPos = new Map();

/** @type {number} Alternating slash parity (+1 / -1) */
let _swingParity = 1;

function _isEnabled() {
    try { return Boolean(getSetting(SETTINGS.SPLATTER_ENABLED)); }
    catch { return true; }
}

function _isTokenMarksEnabled() {
    try { return getSetting(SETTINGS.TOKEN_MARKS_ENABLED) !== false; }
    catch { return true; }
}

function _isMovementTrailsEnabled() {
    try { return getSetting(SETTINGS.MOVEMENT_TRAILS_ENABLED) !== false; }
    catch { return true; }
}

function _isTokenShakeEnabled() {
    try { return getSetting(SETTINGS.TOKEN_SHAKE_ENABLED) !== false; }
    catch { return true; }
}

function _scaleMode() {
    try {
        return getSetting(SETTINGS.SPLATTER_INTENSITY) || SPLATTER_INTENSITY.VISCERAL;
    } catch {
        return SPLATTER_INTENSITY.VISCERAL;
    }
}

function _intensityMultiplier() {
    const level = _scaleMode();
    if (level === SPLATTER_INTENSITY.CINEMATIC || level === SPLATTER_INTENSITY.DRAMATIC) return 1.0;
    if (level === SPLATTER_INTENSITY.VISCERAL || level === SPLATTER_INTENSITY.MODERATE) return 0.7;
    return 0.4;
}

export class SplatterController {
    static hooks = {
        canvasReady() {
            if (!_isEnabled()) return;
            const history = canvas?.scene?.getFlag?.(MODULE_ID, FLAGS.SCENE_HISTORY);
            if (Array.isArray(history) && history.length > 0) {
                bakeHistoryBatch(history, {
                    scaleMode: _scaleMode(),
                    enableTokenMarks: _isTokenMarksEnabled()
                });
            }
        },

        canvasTearDown() {
            _recentDamageEvents.clear();
            _preUpdateHp.clear();
            _preMoveTokenPos.clear();
            clearAllTokenShakes();
            destroySplatter();
        },

        refreshToken(token) {
            if (token?.id) cancelTokenShake(token.id);
        },

        deleteToken(tokenDoc) {
            const id = tokenDoc?.id ?? tokenDoc?._id;
            if (id) cancelTokenShake(id);
        },

        "dnd5e.applyDamage"(actor, damageApplied, options) {
            if (!_isEnabled() && !_isTokenShakeEnabled()) return;
            const amount = typeof damageApplied === "number" ? damageApplied : Number(damageApplied?.total ?? 1);
            if (amount <= 0) return;

            const targetToken = _findTokenForActor(actor);
            if (!targetToken) return;
            if (!shouldTokenSplatter(targetToken) && !_isTokenShakeEnabled()) return;

            const key = _actorKey(actor, targetToken);
            _markActorDamaged(key);

            const damageType = _extractDamageType(options);
            const currentHp = _readActorHp(actor);
            _triggerTokenStrike(actor, targetToken, amount, currentHp, damageType, options?.attacker, options);
        },

        preUpdateActor(actor, changes, options) {
            if ((!_isEnabled() && !_isTokenShakeEnabled()) || !actor?.id) return;
            if (!_touchesHp(changes)) return;
            const currentHp = _readActorHp(actor);
            if (typeof currentHp === "number") {
                const targetToken = _findTokenForActor(actor);
                const key = _actorKey(actor, targetToken);
                _preUpdateHp.set(key, currentHp);
                if (options && typeof options === "object") {
                    options._bloodshedPriorHp = currentHp;
                }
            }
        },

        updateActor(actor, _changes, options) {
            if ((!_isEnabled() && !_isTokenShakeEnabled()) || !actor?.id) return;
            const targetToken = _findTokenForActor(actor);
            const key = _actorKey(actor, targetToken);

            const prevHp = (options && typeof options._bloodshedPriorHp === "number")
                ? options._bloodshedPriorHp
                : _preUpdateHp.get(key);
            _preUpdateHp.delete(key);
            if (typeof prevHp !== "number") return;

            const newHp = _readActorHp(actor);
            if (typeof newHp !== "number" || newHp >= prevHp) return;

            if (_wasRecentlyDamaged(key)) return;
            if (!targetToken) return;
            if (!shouldTokenSplatter(targetToken) && !_isTokenShakeEnabled()) return;

            _markActorDamaged(key);

            const amount = prevHp - newHp;
            _triggerTokenStrike(actor, targetToken, amount, newHp, null, null, options);
        },

        preUpdateToken(tokenDoc, changes) {
            if (!_isEnabled() || !_isMovementTrailsEnabled() || !tokenDoc?.id) return;
            if (changes?.x === undefined && changes?.y === undefined) return;

            const tokenObj = tokenDoc.object ?? canvas?.tokens?.get?.(tokenDoc.id) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenDoc.id);
            const { w, h } = _getTokenDimensions(tokenObj ?? tokenDoc);
            const startX = (tokenDoc.x ?? tokenObj?.x ?? 0) + w / 2;
            const startY = (tokenDoc.y ?? tokenObj?.y ?? 0) + h / 2;
            _preMoveTokenPos.set(tokenDoc.id, { x: startX, y: startY, w, h });
        },

        updateToken(tokenDoc, changes) {
            if (!_isEnabled() || !_isMovementTrailsEnabled() || !tokenDoc?.id) return;
            const start = _preMoveTokenPos.get(tokenDoc.id);
            _preMoveTokenPos.delete(tokenDoc.id);
            if (!start) return;
            if (changes?.x === undefined && changes?.y === undefined) return;

            const tokenObj = tokenDoc.object ?? canvas?.tokens?.get?.(tokenDoc.id) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenDoc.id) ?? tokenDoc;
            if (!shouldTokenSplatter(tokenObj)) return;

            const actor = tokenObj.actor ?? tokenDoc.actor;
            const trailState = _resolveActorTrailState(actor);
            if (!trailState) return;

            const endX = (changes.x ?? tokenDoc.x ?? 0) + start.w / 2;
            const endY = (changes.y ?? tokenDoc.y ?? 0) + start.h / 2;
            const dist = Math.hypot(endX - start.x, endY - start.y);
            if (dist < 12) return;

            const bioKey = resolveBiologyKey(actor);
            if (bioKey === "incorporeal") return;

            const seed = generateSeed();
            const tokenRadius = resolveVisualTokenRadius(tokenObj, actor, start.w, start.h);
            const includeRestPool = trailState === TRAIL_STATE.NEAR_DEATH;

            spawnTrailSegment({
                points: [{ x: start.x, y: start.y }, { x: endX, y: endY }],
                token: tokenObj,
                actor,
                tokenW: start.w,
                tokenH: start.h,
                tokenRadius,
                biology: bioKey,
                trailState,
                scaleMode: _scaleMode(),
                includeRestPool,
                seed
            });

            _appendSceneHistory({
                k: "t",
                pts: [Math.round(start.x), Math.round(start.y), Math.round(endX), Math.round(endY)],
                r: Math.round(tokenRadius),
                bio: bioKey,
                tr: trailState,
                pool: includeRestPool ? 1 : 0,
                seed
            });
        },

        updateScene(scene, changes) {
            if (!scene || scene.id !== canvas?.scene?.id) return;
            const flagChanges = changes?.flags?.[MODULE_ID];
            if (!flagChanges) return;
            if (`-=${FLAGS.SCENE_HISTORY}` in flagChanges || flagChanges[FLAGS.SCENE_HISTORY] === null) {
                clearDecals();
            }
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
                onChange: () => _clearSceneSplatter(),
                onClick: () => _clearSceneSplatter()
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

    static resolveAttacker(targetActor, options = {}) {
        const targetToken = _findTokenForActor(targetActor);
        return _resolveAttacker(targetActor, targetToken, options);
    }

    static onSettingsPreview() {}
    static onSettingsClose() {}
}

function _triggerTokenStrike(actor, targetToken, damageAmount, newHp, explicitDamageType, explicitAttacker, options) {
    const center = _getTokenCenter(targetToken);
    let angle;
    const attackerToken = explicitAttacker
        ? _findTokenForActor(explicitAttacker)
        : _resolveAttacker(actor, targetToken, options);

    if (attackerToken) {
        const ac = _getTokenCenter(attackerToken);
        angle = resolveAttackAngle(ac.x, ac.y, center.x, center.y);
    }

    const damageType = explicitDamageType || _extractDamageType(options, attackerToken);
    const weapon = _normalizeWeaponShape(damageType);

    const seed = generateSeed();
    const rng = createSeededRng(seed);
    if (typeof angle !== "number") {
        angle = rng() * Math.PI * 2;
    }

    _swingParity = rng() < 0.25 ? _swingParity : (_swingParity * -1);
    const swingParity = _swingParity;
    const swingTheta = rollSlashSwingTheta(rng);

    const creatureType = resolveCreatureType(actor);
    const bioKey = resolveBiologyKey(actor);
    const maxHp = _readActorMaxHp(actor);
    const isLethal = typeof newHp === "number" && newHp <= 0 && damageAmount > 0;
    const weightKey = isLethal
        ? "critical"
        : resolveHitWeight({ damageAmount, maxHp, intensity: _intensityMultiplier() }).key;

    if (_isTokenShakeEnabled()) {
        shakeToken(targetToken, {
            attackerToken,
            angle: attackerToken ? angle : undefined,
            damageAmount,
            maxHp,
            scaleMode: _scaleMode()
        });
    }

    if (!_isEnabled() || !shouldTokenSplatter(targetToken)) return;

    const { w: tokenW, h: tokenH } = _getTokenDimensions(targetToken);
    const tokenRadius = resolveVisualTokenRadius(targetToken, actor, tokenW, tokenH);

    spawnSplatter({
        x: center.x,
        y: center.y,
        tokenW,
        tokenH,
        tokenRadius,
        token: targetToken,
        tokenId: targetToken.id,
        actor,
        biology: bioKey,
        angle,
        type: damageType,
        weapon,
        weight: weightKey,
        damageAmount,
        maxHp,
        scaleMode: _scaleMode(),
        intensity: _intensityMultiplier(),
        tint: resolveSplatterTint(damageType, creatureType),
        enableTokenMarks: _isTokenMarksEnabled(),
        swingParity,
        swingTheta,
        seed
    });

    _appendSceneHistory({
        k: "s",
        x: Math.round(center.x),
        y: Math.round(center.y),
        r: Math.round(tokenRadius),
        a: Number(angle.toFixed(3)),
        w: weapon,
        wt: weightKey,
        bio: bioKey,
        tokId: targetToken.id,
        sp: swingParity,
        st: Number(swingTheta.toFixed(3)),
        seed
    });
}

function _clearSceneSplatter() {
    clearDecals();
    clearAllTokenShakes();
    if (game.user?.isGM && canvas?.scene?.unsetFlag) {
        try { canvas.scene.unsetFlag(MODULE_ID, FLAGS.SCENE_HISTORY); } catch {}
    }
}

function _appendSceneHistory(eventRecord) {
    if (!game.user?.isGM || !canvas?.scene?.getFlag || !canvas?.scene?.setFlag) return;
    try {
        const existing = canvas.scene.getFlag(MODULE_ID, FLAGS.SCENE_HISTORY);
        const list = Array.isArray(existing) ? existing.slice() : [];
        list.push(eventRecord);
        const trimmed = list.length > MAX_HISTORY_EVENTS
            ? list.slice(list.length - MAX_HISTORY_EVENTS)
            : list;
        canvas.scene.setFlag(MODULE_ID, FLAGS.SCENE_HISTORY, trimmed);
    } catch {
        /* ignore persistence errors in headless or uninitialized scenes */
    }
}

function _actorKey(actor, targetToken = null) {
    const tokId = targetToken?.id ?? actor?.token?.id ?? actor?.token?.object?.id;
    if (tokId) return `token:${tokId}`;
    return actor?.uuid ?? actor?.id ?? "unknown";
}

function _findTokenForActor(actor) {
    if (!actor) return null;
    if (actor.token?.object) return actor.token.object;
    const tokId = actor.token?.id ?? actor.token?._id;
    if (tokId) {
        const byGet = canvas?.tokens?.get?.(tokId);
        if (byGet) return byGet;
        const byPlaceables = canvas?.tokens?.placeables?.find?.(t => t.id === tokId);
        if (byPlaceables) return byPlaceables;
    }
    if (!canvas?.tokens?.placeables) return null;
    return canvas.tokens.placeables.find(t => t.actor?.id === actor.id) ?? null;
}

function _resolveAttacker(targetActor, targetToken, options = {}) {
    if (!targetActor && !targetToken) return null;
    const targetTokenId = targetToken?.id ?? targetActor?.token?.id;
    const targetActorId = targetActor?.id ?? targetToken?.actor?.id;

    // 1. Direct message origin
    const originMessage = options?.origin ?? options?.originatingMessage;
    if (originMessage) {
        const msg = typeof originMessage === "string"
            ? game.messages?.get?.(originMessage)
            : originMessage;
        const fromSpeaker = _tokenFromSpeaker(msg?.speaker, targetTokenId, targetActorId);
        if (fromSpeaker) return fromSpeaker;
    }

    // 2. Recent attack or damage roll chat message within the last 120 seconds
    const recentMessages = game.messages?.contents?.slice?.(-8)?.reverse?.() ?? [];
    const now = Date.now();
    for (const msg of recentMessages) {
        if (msg?.timestamp && (now - msg.timestamp > 120000)) break;
        const ctxType = msg?.flags?.pf2e?.context?.type;
        if (ctxType === "damage-taken") continue;
        const isCombatRoll = msg?.flags?.dnd5e?.roll?.type === "damage"
            || msg?.flags?.dnd5e?.roll?.type === "attack"
            || ctxType === "damage-roll"
            || ctxType === "attack-roll"
            || ctxType === "spell-cast"
            || Boolean(msg?.flags?.pf2e?.origin?.uuid)
            || msg?.rolls?.some?.(r => r?.options?.type === "damage" || r?.constructor?.name?.includes?.("Damage"));
        if (isCombatRoll && msg.speaker) {
            const fromSpeaker = _tokenFromSpeaker(msg.speaker, targetTokenId, targetActorId);
            if (fromSpeaker) return fromSpeaker;
        }
    }

    // 3. Active combatant in current combat
    if (game.combat?.started && game.combat.combatant) {
        const combatant = game.combat.combatant;
        const combatantActorId = combatant.actorId ?? combatant.actor?.id;
        const activeToken = combatant.token?.object ?? canvas?.tokens?.get?.(combatant.tokenId);
        const combatantTokenId = combatant.tokenId ?? activeToken?.id;

        const isSameToken = Boolean(
            (targetTokenId && combatantTokenId === targetTokenId)
            || (targetTokenId && activeToken?.id === targetTokenId)
        );
        const isSameActor = Boolean(
            (targetActorId && combatantActorId === targetActorId)
            || (targetActorId && activeToken?.actor?.id === targetActorId)
        );

        if (activeToken && !isSameToken && !isSameActor) {
            return activeToken;
        }
    }

    // 4. Controlled token that is not the target
    if (canvas?.tokens?.controlled?.length) {
        return canvas.tokens.controlled.find(t =>
            t.id !== targetTokenId && (!targetActorId || t.actor?.id !== targetActorId)
        ) ?? null;
    }

    return null;
}

function _tokenFromSpeaker(speaker, targetTokenId, targetActorId) {
    if (!speaker) return null;
    if (speaker.token && speaker.token !== targetTokenId) {
        const tok = canvas?.tokens?.get?.(speaker.token)
            ?? canvas?.tokens?.placeables?.find?.(t => t.id === speaker.token);
        if (tok) return tok;
    }
    if (speaker.actor && speaker.actor !== targetActorId) {
        const tok = canvas?.tokens?.placeables?.find?.(t => t.actor?.id === speaker.actor);
        if (tok) return tok;
    }
    return null;
}

function _getTokenDimensions(token) {
    const gridSize = canvas?.grid?.size ?? 100;
    const doc = token?.document ?? token;
    const w = token?.w ?? token?.bounds?.width ?? ((doc?.width ?? 1) * gridSize);
    const h = token?.h ?? token?.bounds?.height ?? ((doc?.height ?? 1) * gridSize);
    return { w, h };
}

function _getTokenCenter(token) {
    if (token?.center) return token.center;
    const { w, h } = _getTokenDimensions(token);
    return {
        x: (token?.x ?? token?.document?.x ?? 0) + w / 2,
        y: (token?.y ?? token?.document?.y ?? 0) + h / 2
    };
}

const WEAPON_GROUP_DAMAGE_MAP = {
    club: "bludgeoning",
    hammer: "bludgeoning",
    flail: "bludgeoning",
    brawling: "bludgeoning",
    sling: "bludgeoning",
    shield: "bludgeoning",
    spear: "piercing",
    bow: "piercing",
    crossbow: "piercing",
    dart: "piercing",
    pick: "piercing",
    firearm: "piercing",
    knife: "piercing",
    sword: "slashing",
    axe: "slashing",
    polearm: "slashing"
};

function _normalizeWeaponShape(damageType) {
    const d = String(damageType ?? "").toLowerCase().trim();
    if (d === "bludgeoning" || d === "blunt" || d === "crushing" || d === "force" || d === "sonic" || d === "thunder") {
        return "bludgeoning";
    }
    if (d === "piercing" || d === "puncture" || d === "impale") {
        return "piercing";
    }
    return "slashing";
}

function _inferDamageTypeFromText(text) {
    if (!text) return null;
    const lower = String(text).toLowerCase();
    if (/\b(bludgeoning|blunt|crushing)\b/.test(lower)) return "bludgeoning";
    if (/\b(piercing|puncture)\b/.test(lower)) return "piercing";
    if (/\b(slashing)\b/.test(lower)) return "slashing";

    // Weapon name fallback (e.g. "Strike: Staff", "Mace", "Warhammer", "Shortbow", "Crossbow", "Rapier", "Spear")
    if (/\b(staff|bo\s+staff|quarterstaff|mace|club|greatclub|hammer|warhammer|maul|flail|morningstar|sling|fist|unarmed|gauntlet|sap|cudgel|rock|tail)\b/.test(lower)) {
        return "bludgeoning";
    }
    if (/\b(spear|longspear|trident|lance|pike|javelin|rapier|shortsword|dagger|stiletto|pick|bow|shortbow|longbow|crossbow|dart|blowgun|bite|fangs|horn|tusk|stinger|beak)\b/.test(lower)) {
        return "piercing";
    }
    if (/\b(sword|longsword|greatsword|scimitar|falchion|bastard\s+sword|axe|battleaxe|greataxe|handaxe|hatchet|glaive|halberd|guisarme|scythe|sickle|whip|kukri|claw|talon)\b/.test(lower)) {
        return "slashing";
    }
    return null;
}

function _extractItemDamageType(item) {
    if (!item) return null;
    const sys = item.system;
    if (sys) {
        // 1. PF2e Weapon damage: { damageType: "bludgeoning", dice: 1, die: "d4" }
        if (typeof sys.damage?.damageType === "string" && sys.damage.damageType.trim()) {
            return sys.damage.damageType.toLowerCase().trim();
        }

        // 2. PF2e NPC Strike damageRolls: { [key]: { damageType: "bludgeoning", ... } }
        if (sys.damageRolls && typeof sys.damageRolls === "object") {
            for (const roll of Object.values(sys.damageRolls)) {
                if (typeof roll?.damageType === "string" && roll.damageType.trim()) {
                    return roll.damageType.toLowerCase().trim();
                }
            }
        }

        // 3. D&D 5e v4+ damage.base.types (Set or Array)
        const baseTypes = sys.damage?.base?.types;
        if (baseTypes instanceof Set && baseTypes.size) {
            return String([...baseTypes][0]).toLowerCase().trim();
        }
        if (Array.isArray(baseTypes) && baseTypes.length) {
            return String(baseTypes[0]).toLowerCase().trim();
        }

        // 4. D&D 5e legacy damage.parts: [["1d6", "bludgeoning"]]
        if (Array.isArray(sys.damage?.parts) && sys.damage.parts[0]?.[1]) {
            return String(sys.damage.parts[0][1]).toLowerCase().trim();
        }

        // 5. PF2e Spell damage: { "0": { type: "bludgeoning" } }
        if (sys.damage && typeof sys.damage === "object" && !Array.isArray(sys.damage.parts)) {
            for (const part of Object.values(sys.damage)) {
                const t = part?.type ?? part?.damageType;
                if (typeof t === "string" && t.trim()) {
                    return t.toLowerCase().trim();
                }
            }
        }

        // 6. PF2e weapon group / baseItem fallback
        const group = typeof sys.group === "string" ? sys.group.toLowerCase().trim() : "";
        if (group && WEAPON_GROUP_DAMAGE_MAP[group]) {
            return WEAPON_GROUP_DAMAGE_MAP[group];
        }
        const fromBase = _inferDamageTypeFromText(sys.baseItem ?? sys.slug);
        if (fromBase) return fromBase;
    }

    return _inferDamageTypeFromText(item.name);
}

function _resolveMessageItem(msg) {
    if (!msg) return null;
    if (msg.item) return msg.item;
    if (typeof msg.getAssociatedItem === "function") {
        try {
            const assoc = msg.getAssociatedItem();
            if (assoc) return assoc;
        } catch {}
    }

    const uuids = [
        msg.flags?.pf2e?.origin?.uuid,
        msg.flags?.pf2e?.context?.origin?.uuid,
        msg.flags?.dnd5e?.item?.uuid,
        msg.flags?.dnd5e?.use?.itemUuid
    ];
    for (const uuid of uuids) {
        if (!uuid || typeof globalThis.fromUuidSync !== "function") continue;
        try {
            const doc = globalThis.fromUuidSync(uuid);
            if (doc) return doc;
        } catch {}
    }

    // PF2e strike index lookup on speaker actor
    const strike = msg.flags?.pf2e?.strike;
    if (strike) {
        const speakerActor = msg.speakerActor
            ?? globalThis.ChatMessage?.getSpeakerActor?.(msg.speaker)
            ?? (msg.speaker?.actor ? game?.actors?.get?.(msg.speaker.actor) : null);
        const action = speakerActor?.system?.actions?.[strike.index];
        if (action?.item) return action.item;
    }

    return null;
}

function _extractMessageDamageType(msg) {
    if (!msg) return null;

    // 1. Check PF2e / D&D5e roll instances directly
    if (Array.isArray(msg.rolls)) {
        for (const roll of msg.rolls) {
            if (Array.isArray(roll?.instances)) {
                for (const inst of roll.instances) {
                    if (typeof inst?.type === "string" && inst.type.trim()) {
                        return inst.type.toLowerCase().trim();
                    }
                }
            }
            const rollOptType = roll?.options?.damage?.type ?? roll?.options?.type;
            if (typeof rollOptType === "string" && rollOptType.trim() && rollOptType !== "damage") {
                return rollOptType.toLowerCase().trim();
            }
            const fromFormula = _inferDamageTypeFromText(roll?.formula);
            if (fromFormula) return fromFormula;
        }
    }

    // 2. Check the item associated with the chat message (works on both Attack Rolls and Damage Rolls!)
    const item = _resolveMessageItem(msg);
    const fromItem = _extractItemDamageType(item);
    if (fromItem) return fromItem;

    // 3. Check PF2e roll context options (e.g. "item:damage:type:bludgeoning", "item:group:club", "item:base:staff")
    const rawOptions = msg.flags?.pf2e?.context?.options;
    const optList = Array.isArray(rawOptions)
        ? rawOptions
        : (rawOptions instanceof Set ? [...rawOptions] : []);
    for (const opt of optList) {
        const s = String(opt).toLowerCase();
        const dm = /(?:item:)?damage:type:([a-z]+)/.exec(s);
        if (dm) return dm[1];
        const gm = /item:group:([a-z]+)/.exec(s);
        if (gm && WEAPON_GROUP_DAMAGE_MAP[gm[1]]) return WEAPON_GROUP_DAMAGE_MAP[gm[1]];
        const bm = /item:(?:base|slug):([a-z0-9-]+)/.exec(s);
        if (bm) {
            const inferred = _inferDamageTypeFromText(bm[1].replace(/-/g, " "));
            if (inferred) return inferred;
        }
    }

    // 4. Check flavor and content text (including weapon names in "Strike: Staff")
    return _inferDamageTypeFromText(`${msg.flavor ?? ""} ${msg.content ?? ""}`);
}

function _extractDamageType(options, attackerToken = null) {
    const types = options?.damageTypes ?? options?.type ?? options?.damageType;
    if (Array.isArray(types) && types.length) return String(types[0]).toLowerCase().trim();
    if (typeof types === "string" && types.trim()) return types.toLowerCase().trim();
    if (types instanceof Set && types.size) return String([...types][0]).toLowerCase().trim();

    if (options?.item) {
        const fromOptItem = _extractItemDamageType(options.item);
        if (fromOptItem) return fromOptItem;
    }

    // Check recent PF2e / D&D5e combat chat messages (up to 120 seconds)
    const recentMessages = game.messages?.contents?.slice?.(-8)?.reverse?.() ?? [];
    const now = Date.now();
    for (const msg of recentMessages) {
        if (msg?.timestamp && (now - msg.timestamp > 120000)) break;
        const extracted = _extractMessageDamageType(msg);
        if (extracted) return extracted;
    }

    // Fallback to attacker token's held/primary weapon when HP is adjusted manually without a roll card
    const attackerActor = attackerToken?.actor;
    if (attackerActor) {
        // PF2e actor.system.actions (Strikes)
        const actions = attackerActor.system?.actions;
        if (Array.isArray(actions) && actions.length > 0) {
            const readyAction = actions.find(a => a?.ready && a?.item) ?? actions[0];
            const fromAction = _extractItemDamageType(readyAction?.item ?? readyAction);
            if (fromAction) return fromAction;
        }
        // Equipped weapon items on actor
        const items = attackerActor.items ? Array.from(attackerActor.items) : [];
        const weapons = items.filter(i => i?.type === "weapon" || i?.type === "melee");
        const equipped = weapons.find(w => w.system?.equipped?.carryType === "held" || w.system?.equipped === true) ?? weapons[0];
        const fromWeapon = _extractItemDamageType(equipped);
        if (fromWeapon) return fromWeapon;
    }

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

function _readActorMaxHp(actor) {
    const sys = actor?.system;
    if (!sys) return null;
    const max = sys.attributes?.hp?.max
        ?? sys.resources?.hp?.max
        ?? sys.hp?.max;
    return typeof max === "number" && max > 0 ? max : null;
}

function _resolveActorTrailState(actor) {
    const hp = _readActorHp(actor);
    const maxHp = _readActorMaxHp(actor);
    if (typeof hp !== "number" || typeof maxHp !== "number" || maxHp <= 0) return null;
    if (hp <= 0) return null;
    const ratio = hp / maxHp;
    if (ratio < 0.25) return TRAIL_STATE.NEAR_DEATH;
    if (ratio <= 0.50) return TRAIL_STATE.BLOODIED;
    return null;
}

function _markActorDamaged(actorKey) {
    if (!actorKey) return;
    _recentDamageEvents.set(actorKey, Date.now());
}

function _wasRecentlyDamaged(actorKey) {
    const last = _recentDamageEvents.get(actorKey);
    if (!last) return false;
    return (Date.now() - last) < DEDUP_WINDOW_MS;
}

function _resolveHtmlRoot(html) {
    if (!html) return null;
    if (typeof HTMLElement !== "undefined" && html instanceof HTMLElement) return html;
    return html[0] ?? html;
}
