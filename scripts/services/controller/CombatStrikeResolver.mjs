/**
 * CombatStrikeResolver: pure helper functions for resolving attacker tokens,
 * weapon/message damage types, hit deduplication keys, deterministic seeds,
 * actor HP/trail state, and Bloodshed setting flags.
 */

import {
    SETTINGS,
    SPLATTER_INTENSITY,
    TRAIL_STATE
} from "../../data/constants.mjs";
import { getActorWounds } from "../ActorWoundService.mjs";
import { isScreenImpactEnabled } from "../ScreenImpactService.mjs";
import { isNearDeathSensoryEnabled } from "../NearDeathSensoryService.mjs";
import { getSetting } from "../../settings.mjs";

export const HIT_DEDUP_WINDOW_MS = 5000;

export function _isEnabled() {
    try { return Boolean(getSetting(SETTINGS.SPLATTER_ENABLED)); }
    catch { return true; }
}

export function _isTokenMarksEnabled() {
    try { return getSetting(SETTINGS.TOKEN_MARKS_ENABLED) !== false; }
    catch { return true; }
}

export function _isDeathDesaturationEnabled() {
    try { return getSetting(SETTINGS.DEATH_DESATURATION_ENABLED) !== false; }
    catch { return true; }
}

export function _isMoreBloodEnabled() {
    try { return Boolean(getSetting(SETTINGS.MORE_BLOOD_ENABLED)); }
    catch { return false; }
}

export function _isMovementTrailsEnabled() {
    try { return getSetting(SETTINGS.MOVEMENT_TRAILS_ENABLED) !== false; }
    catch { return true; }
}

export function _isTokenShakeEnabled() {
    try { return getSetting(SETTINGS.TOKEN_SHAKE_ENABLED) !== false; }
    catch { return true; }
}

export function _isAnyImpactEnabled() {
    return _isEnabled() || _isTokenShakeEnabled() || isScreenImpactEnabled() || isNearDeathSensoryEnabled();
}

export function _scaleMode() {
    try { return getSetting(SETTINGS.SPLATTER_INTENSITY) || SPLATTER_INTENSITY.VISCERAL; }
    catch { return SPLATTER_INTENSITY.VISCERAL; }
}

export function _intensityMultiplier() {
    const level = _scaleMode();
    if (typeof level === "number" && Number.isFinite(level)) {
        return Math.max(0.25, Math.min(1.5, level * 0.7));
    }
    if (level === SPLATTER_INTENSITY.CINEMATIC || level === SPLATTER_INTENSITY.DRAMATIC) return 1.0;
    if (level === SPLATTER_INTENSITY.VISCERAL || level === SPLATTER_INTENSITY.MODERATE) return 0.7;
    return 0.4;
}

export function _resolveTokenLevelId(tokenOrDoc) {
    const doc = tokenOrDoc?.document ?? tokenOrDoc;
    const lvl = doc?.level ?? canvas?.level?.id ?? null;
    return typeof lvl === "string" && lvl.length > 0 ? lvl : null;
}

export function _resolveTokenElevation(tokenOrDoc) {
    const doc = tokenOrDoc?.document ?? tokenOrDoc;
    const elev = doc?.elevation ?? tokenOrDoc?.mesh?.elevation;
    return typeof elev === "number" && Number.isFinite(elev) ? elev : null;
}

export function _readTokenPosSnapshot(tokenDoc, changes = null, fallback = null) {
    const tokenObj = tokenDoc?.object ?? canvas?.tokens?.get?.(tokenDoc?.id) ?? canvas?.tokens?.placeables?.find?.(t => t.id === tokenDoc?.id);
    const dims = fallback ? { w: fallback.w, h: fallback.h } : _getTokenDimensions(tokenObj ?? tokenDoc);
    const rawX = changes?.x ?? tokenDoc?.x ?? tokenObj?.x ?? 0;
    const rawY = changes?.y ?? tokenDoc?.y ?? tokenObj?.y ?? 0;
    const elevation = changes?.elevation ?? tokenDoc?.elevation ?? tokenObj?.document?.elevation ?? fallback?.elevation ?? 0;
    const level = changes?.level ?? tokenDoc?.level ?? tokenObj?.document?.level ?? fallback?.level ?? null;
    return {
        x: rawX + dims.w / 2,
        y: rawY + dims.h / 2,
        w: dims.w,
        h: dims.h,
        elevation: typeof elevation === "number" && Number.isFinite(elevation) ? elevation : 0,
        level: typeof level === "string" && level.length > 0 ? level : null
    };
}

/**
 * Center points of the path the token actually animates along. Foundry passes the move's
 * waypoints in `options._movement`; without them the path is a straight line.
 * @param {TokenDocument} tokenDoc
 * @param {object|null} options
 * @param {{x: number, y: number, w: number, h: number}} start
 * @param {{x: number, y: number}} end
 * @returns {Array<{x: number, y: number}>}
 */
export function _movementPathPoints(tokenDoc, options, start, end) {
    const points = [{ x: start.x, y: start.y }];
    const waypoints = options?._movement?.[tokenDoc?.id]?.passed?.waypoints;
    if (Array.isArray(waypoints)) {
        const gridSize = canvas?.grid?.size ?? 100;
        for (const wp of waypoints) {
            if (typeof wp?.x !== "number" || typeof wp?.y !== "number") continue;
            const w = typeof wp.width === "number" ? wp.width * gridSize : start.w;
            const h = typeof wp.height === "number" ? wp.height * gridSize : start.h;
            const pt = { x: wp.x + w / 2, y: wp.y + h / 2 };
            const prev = points[points.length - 1];
            if (Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 2) points.push(pt);
        }
    }
    const last = points[points.length - 1];
    if (Math.hypot(end.x - last.x, end.y - last.y) >= 2) points.push({ x: end.x, y: end.y });
    else points[points.length - 1] = { x: end.x, y: end.y };
    return points;
}

export function _extractHitId(options) {
    if (!options || typeof options !== "object") return null;
    const direct = options.hitKey
        ?? options.hitId
        ?? options.messageId
        ?? options.chatMessageId
        ?? options.updateId
        ?? (typeof options.origin === "string" ? options.origin : options.origin?.id)
        ?? (typeof options.originatingMessage === "string" ? options.originatingMessage : options.originatingMessage?.id)
        ?? options.chatMessage?.id
        ?? options.workflow?.id
        ?? options.dnd5e?.messageId
        ?? options.dnd5e?.itemUuid
        ?? null;
    if (direct !== null && direct !== undefined && String(direct).trim() !== "") {
        return String(direct).trim();
    }
    return null;
}

export function _findRecentChatMessageId(windowMs = HIT_DEDUP_WINDOW_MS) {
    const msgs = game?.messages?.contents;
    if (!Array.isArray(msgs) || !msgs.length) return null;
    const now = Date.now();
    for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 4); i--) {
        const m = msgs[i];
        const msgId = m?.id ?? m?._id;
        if (!msgId) continue;
        const ts = Number(m?.timestamp) || 0;
        if (!ts || (now - ts) <= windowMs) {
            return String(msgId);
        }
    }
    return null;
}

export function _buildHitKey(actor, targetToken, damageAmount, newHp, options) {
    if (options && typeof options === "object" && typeof options._bloodshedHitKey === "string" && options._bloodshedHitKey) {
        return options._bloodshedHitKey;
    }
    const key = _actorKey(actor, targetToken);
    const explicitId = _extractHitId(options);
    let hitKey;
    if (explicitId) {
        hitKey = `${key}|${explicitId}`;
    } else {
        const recentMsgId = _findRecentChatMessageId();
        const dmgPart = Math.round(Number(damageAmount) || 0);
        const hpPart = typeof newHp === "number" && Number.isFinite(newHp) ? Math.round(newHp) : "x";
        const woundCount = getActorWounds(actor, targetToken).length;
        const timeBucket = Math.floor(Date.now() / 5000);
        hitKey = recentMsgId
            ? `${key}|msg:${recentMsgId}|${dmgPart}|${hpPart}|${woundCount}|${timeBucket}`
            : `${key}|${dmgPart}|${hpPart}|${woundCount}|${timeBucket}`;
    }
    if (options && typeof options === "object") {
        options._bloodshedHitKey = hitKey;
    }
    return hitKey;
}

export function _seedFromHitKey(hitKey) {
    const sig = String(hitKey || "unknown");
    let hash = 2166136261;
    for (let i = 0; i < sig.length; i++) {
        hash ^= sig.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) || 1;
}

export function _deriveStrikeSeed(actor, targetToken, damageAmount, newHp, options, hitKey = null) {
    if (typeof options?.seed === "number" && Number.isFinite(options.seed)) {
        return options.seed >>> 0;
    }
    const resolvedKey = hitKey || _buildHitKey(actor, targetToken, damageAmount, newHp, options);
    return _seedFromHitKey(resolvedKey);
}

export function _deriveTrailSeed(tokenId, x1, y1, x2, y2, nonce = "") {
    const sig = `${tokenId}|${Math.round(x1)},${Math.round(y1)}->${Math.round(x2)},${Math.round(y2)}|${nonce}`;
    return _seedFromHitKey(sig);
}

// Per-move value every client agrees on (server update time, then movement id), so all clients
// paint the same marks and history replay deduplicates by seed.
export function _trailSeedNonce(tokenDoc, options = {}) {
    const stamp = tokenDoc?._stats?.modifiedTime;
    if (typeof stamp === "number" && Number.isFinite(stamp)) return String(stamp);
    const moveId = options?._movement?.[tokenDoc?.id]?.id;
    return typeof moveId === "string" ? moveId : "";
}

export function _actorKey(actor, targetToken = null) {
    const tokId = targetToken?.id ?? actor?.token?.id ?? actor?.token?.object?.id;
    if (tokId) return `token:${tokId}`;
    return actor?.uuid ?? actor?.id ?? "unknown";
}

export function _findTokenForActor(actor) {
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

export function _isSuppressedHpUpdate(options) {
    return Boolean(
        options?.ionriftInternalRest
        || options?.bloodshedIgnore
        || options?._bloodshedIgnore
    );
}

export function _resolveAttacker(targetActor, targetToken, options = {}) {
    if (!targetActor && !targetToken) return null;
    if (options?.noAttacker || options?.ionriftRestEvent) return null;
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

export function _tokenFromSpeaker(speaker, targetTokenId, targetActorId) {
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

export function _getTokenDimensions(token) {
    const gridSize = canvas?.grid?.size ?? 100;
    const doc = token?.document ?? token;
    const w = token?.w ?? token?.bounds?.width ?? ((doc?.width ?? 1) * gridSize);
    const h = token?.h ?? token?.bounds?.height ?? ((doc?.height ?? 1) * gridSize);
    return { w, h };
}

export function _getTokenCenter(token) {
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

export function _normalizeWeaponShape(damageType) {
    const d = String(damageType ?? "").toLowerCase().trim();
    if (d === "slashing" || d === "slash" || d === "cutting" || d === "cut" || d === "bleed" || d === "rend") {
        return "slashing";
    }
    if (d === "piercing" || d === "puncture" || d === "impale") {
        return "piercing";
    }
    return "bludgeoning";
}

export function _inferDamageTypeFromText(text) {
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

export function _extractItemDamageType(item) {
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

export function _resolveMessageItem(msg) {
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

export function _extractMessageDamageType(msg) {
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

export function _extractDamageType(options, attackerToken = null) {
    const types = options?.damageTypes ?? options?.type ?? options?.damageType ?? options?.ionriftDamageType;
    if (Array.isArray(types) && types.length) return String(types[0]).toLowerCase().trim();
    if (typeof types === "string" && types.trim()) return types.toLowerCase().trim();
    if (types instanceof Set && types.size) return String([...types][0]).toLowerCase().trim();

    if (options?.item) {
        const fromOptItem = _extractItemDamageType(options.item);
        if (fromOptItem) return fromOptItem;
    }

    if (!options?.noAttacker && !options?.ionriftRestEvent) {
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
    }

    return "bludgeoning";
}

export function _touchesHp(changes) {
    const sys = changes?.system;
    if (!sys) return false;
    return Boolean(
        sys.attributes?.hp !== undefined
        || sys.resources?.hp !== undefined
        || sys.hp !== undefined
    );
}

export function _readActorHp(actor) {
    const sys = actor?.system;
    if (!sys) return null;
    const val = sys.attributes?.hp?.value
        ?? sys.resources?.hp?.value
        ?? sys.hp?.value;
    return typeof val === "number" ? val : null;
}

export function _readActorMaxHp(actor) {
    const sys = actor?.system;
    if (!sys) return null;
    const max = sys.attributes?.hp?.max
        ?? sys.resources?.hp?.max
        ?? sys.hp?.max;
    return typeof max === "number" && max > 0 ? max : null;
}

export function _resolveActorTrailState(actor) {
    const hp = _readActorHp(actor);
    const maxHp = _readActorMaxHp(actor);
    if (typeof hp !== "number" || typeof maxHp !== "number" || maxHp <= 0) return null;
    if (hp <= 0) return null;
    const ratio = hp / maxHp;
    if (ratio < 0.25) return TRAIL_STATE.NEAR_DEATH;
    if (ratio <= 0.50) return TRAIL_STATE.BLOODIED;
    return null;
}

export function _resolveHtmlRoot(html) {
    if (!html) return null;
    if (typeof HTMLElement !== "undefined" && html instanceof HTMLElement) return html;
    return html[0] ?? html;
}
