/**
 * BloodOverrideAuditService: manages world-level creature blood palette overrides,
 * Token/Prototype override scanning across world actors and scene tokens, and reset actions.
 */

import { MODULE_ID, SETTINGS, FLAGS } from "../data/constants.mjs";
import {
    PALETTES,
    CREATURE_BLOOD_ARCHETYPES,
    normalizeHexColor,
    getWorldPaletteOverrides,
    readTokenBloodOverride,
    resolvePalette
} from "../data/SplatterProfiles.mjs";
import { syncAllSceneTokenWounds } from "./ActorWoundService.mjs";

export const TOKEN_BLOOD_CHOICES = [
    { value: "", label: "Auto (By Creature)" },
    { value: "humanoid", label: "Humanoid & Beast" },
    { value: "fiend", label: "Fiend & Fleshy Undead" },
    { value: "celestial", label: "Celestial" },
    { value: "ooze", label: "Ooze & Slime" },
    { value: "aberration", label: "Aberration" },
    { value: "plant", label: "Plant & Fungus" },
    { value: "construct", label: "Construct & Stone (Dry)" },
    { value: "skeleton", label: "Skeleton & Bone (Dry)" },
    { value: "customFluid", label: "Custom fluid color" },
    { value: "customDry", label: "Custom shrapnel color" },
    { value: "none", label: "Bloodless (Off)" }
];

const _CHOICE_LABELS = Object.fromEntries(TOKEN_BLOOD_CHOICES.map(c => [c.value, c.label]));

/**
 * Convert a 24-bit integer color to `#rrggbb`.
 * @param {number} intVal
 * @param {string} [fallback="#9e1322"]
 * @returns {string}
 */
export function intToHexColor(intVal, fallback = "#9e1322") {
    return normalizeHexColor(intVal, fallback);
}

/**
 * Describe a token blood override mode & color for display badges and swatches.
 * @param {string} mode
 * @param {string|null} [color=null]
 * @returns {{label: string, swatchHex: string|null, material: "fluid"|"dry"|"none", isBloodless: boolean}}
 */
export function describeBloodOverride(mode, color = null) {
    if (mode === "none") {
        return {
            label: _CHOICE_LABELS.none,
            swatchHex: null,
            material: "none",
            isBloodless: true
        };
    }
    if (mode === "customFluid") {
        const hex = normalizeHexColor(color, "#9e1322");
        return {
            label: `${_CHOICE_LABELS.customFluid} (${hex})`,
            swatchHex: hex,
            material: "fluid",
            isBloodless: false
        };
    }
    if (mode === "customDry") {
        const hex = normalizeHexColor(color, "#94a3b8");
        return {
            label: `${_CHOICE_LABELS.customDry} (${hex})`,
            swatchHex: hex,
            material: "dry",
            isBloodless: false
        };
    }
    const palette = resolvePalette(mode);
    const arch = CREATURE_BLOOD_ARCHETYPES.find(a => a.key === mode);
    const swatchInt = palette.material === "dry"
        ? (palette.dryKind === "skeleton" ? (palette.bright ?? palette.primary) : palette.primary)
        : palette.primary;
    return {
        label: _CHOICE_LABELS[mode] || arch?.label || mode,
        swatchHex: intToHexColor(swatchInt, arch?.defaultHex || "#9e1322"),
        material: palette.material || "fluid",
        isBloodless: false
    };
}

/**
 * Build the view model for the 8 configurable creature blood archetypes.
 * @returns {Array<Object>}
 */
export function buildCreaturePaletteRows() {
    const overrides = getWorldPaletteOverrides();
    return CREATURE_BLOOD_ARCHETYPES.map(arch => {
        const ovr = overrides[arch.key] ?? {};
        const muted = ovr.muted === true;
        const colorHex = normalizeHexColor(ovr.color, arch.defaultHex);
        const isCustomized = Boolean(ovr.color && ovr.color.toLowerCase() !== arch.defaultHex.toLowerCase()) || muted;
        const palette = resolvePalette(arch.key);
        const swatches = [
            intToHexColor(palette.dark, arch.defaultHex),
            intToHexColor(palette.primary, arch.defaultHex),
            intToHexColor(palette.mid, arch.defaultHex),
            intToHexColor(palette.bright, arch.defaultHex)
        ];
        return {
            key: arch.key,
            label: arch.label,
            subtitle: arch.subtitle,
            material: arch.material,
            materialLabel: arch.material === "dry" ? "Dry shrapnel" : "Fluid",
            defaultHex: arch.defaultHex,
            colorHex,
            muted,
            enabled: !muted,
            isCustomized,
            swatches
        };
    });
}

function _iterateCollection(col) {
    if (!col) return [];
    if (Array.isArray(col)) return col;
    if (typeof col.values === "function") return Array.from(col.values());
    if (Array.isArray(col.contents)) return col.contents;
    return [];
}

function _findInCollection(col, id) {
    if (!col || !id) return null;
    if (typeof col.get === "function") {
        const found = col.get(id);
        if (found) return found;
    }
    for (const item of _iterateCollection(col)) {
        if ((item?.id ?? item?._id) === id) return item;
    }
    return null;
}

/**
 * Scan all World Actor prototype tokens and placed Scene tokens for explicit
 * Bloodshed blood/debris overrides.
 * @param {Object} [opts]
 * @param {string} [opts.query=""]
 * @returns {{items: Array<Object>, totalCount: number}}
 */
export function scanWorldBloodOverrides({ query = "" } = {}) {
    const allItems = [];
    const protoByActorId = new Map();

    // 1. World Actor Prototype Tokens
    for (const actor of _iterateCollection(globalThis.game?.actors)) {
        const proto = actor?.prototypeToken;
        if (!proto) continue;
        const ovr = readTokenBloodOverride(proto, null, { fallbackToPrototype: false });
        if (!ovr.explicit) continue;
        if (actor.id) protoByActorId.set(actor.id, ovr);
        const desc = describeBloodOverride(ovr.mode, ovr.color);
        allItems.push({
            id: `actor:${actor.id}`,
            kind: "actor",
            actorId: actor.id,
            sceneId: null,
            tokenId: null,
            uuid: actor.uuid ?? null,
            name: actor.name || proto.name || "Actor",
            img: proto.texture?.src || actor.img || "icons/svg/mystery-man.svg",
            scopeLabel: "Prototype token",
            sceneName: null,
            isCurrentScene: false,
            mode: ovr.mode,
            color: ovr.color,
            ...desc
        });
    }

    // 2. Scene Placed Tokens across all scenes (active scene + stored scenes)
    const activeSceneId = globalThis.canvas?.scene?.id ?? null;
    const seenSceneIds = new Set();
    const scenes = [];
    if (globalThis.canvas?.scene) {
        if (globalThis.canvas.scene.id) seenSceneIds.add(globalThis.canvas.scene.id);
        scenes.push(globalThis.canvas.scene);
    }
    for (const scene of _iterateCollection(globalThis.game?.scenes)) {
        if (scene?.id && seenSceneIds.has(scene.id)) continue;
        if (scene?.id) seenSceneIds.add(scene.id);
        scenes.push(scene);
    }

    for (const scene of scenes) {
        const isCurrentScene = Boolean(activeSceneId && scene?.id === activeSceneId);
        const sceneName = scene?.name || "Scene";
        for (const tokenDoc of _iterateCollection(scene?.tokens)) {
            const ovr = readTokenBloodOverride(tokenDoc, null, { fallbackToPrototype: false });
            if (!ovr.explicit) continue;

            const actorId = tokenDoc.actorId ?? tokenDoc.actor?.id ?? null;
            const protoOvr = (tokenDoc.actorLink !== false && actorId) ? protoByActorId.get(actorId) : null;
            const matchesPrototype = Boolean(
                protoOvr
                && protoOvr.mode === ovr.mode
                && (protoOvr.color ?? null) === (ovr.color ?? null)
            );

            const tokId = tokenDoc.id ?? tokenDoc._id;
            const desc = describeBloodOverride(ovr.mode, ovr.color);
            allItems.push({
                id: `token:${scene?.id ?? "scene"}:${tokId}`,
                kind: "token",
                actorId,
                sceneId: scene?.id ?? null,
                tokenId: tokId,
                uuid: tokenDoc.uuid ?? null,
                name: tokenDoc.name || tokenDoc.actor?.name || "Token",
                img: tokenDoc.texture?.src || tokenDoc.actor?.img || "icons/svg/mystery-man.svg",
                scopeLabel: matchesPrototype ? `${sceneName} (From Prototype)` : sceneName,
                sceneName,
                isCurrentScene,
                mode: ovr.mode,
                color: ovr.color,
                ...desc
            });
        }
    }

    allItems.sort((a, b) => {
        if (a.isCurrentScene !== b.isCurrentScene) return a.isCurrentScene ? -1 : 1;
        if (a.kind !== b.kind) return a.kind === "actor" ? -1 : 1;
        return a.name.localeCompare(b.name);
    });

    const totalCount = allItems.length;
    const q = String(query ?? "").trim().toLowerCase();
    const items = q
        ? allItems.filter(it =>
            it.name.toLowerCase().includes(q)
            || it.scopeLabel.toLowerCase().includes(q)
            || it.label.toLowerCase().includes(q)
        )
        : allItems;

    return { items, totalCount };
}

function _refreshActiveSceneTokenVisuals() {
    try {
        const tm = globalThis.game?.settings?.get?.(MODULE_ID, SETTINGS.TOKEN_MARKS_ENABLED);
        const mb = globalThis.game?.settings?.get?.(MODULE_ID, SETTINGS.MORE_BLOOD_ENABLED);
        syncAllSceneTokenWounds({
            enableTokenMarks: tm !== false,
            moreBlood: Boolean(mb)
        });
    } catch {}
}

/**
 * Remove explicit blood override flags from a World Actor prototype token or Scene token.
 * @param {{kind: "actor"|"token", actorId?: string|null, sceneId?: string|null, tokenId?: string|null}} target
 * @returns {Promise<boolean>}
 */
export async function clearBloodOverrideByTarget(target) {
    if (!target) return false;

    if (target.kind === "actor" && target.actorId) {
        const actor = _findInCollection(globalThis.game?.actors, target.actorId);
        if (!actor) return false;
        if (typeof actor.update === "function") {
            await actor.update({
                [`prototypeToken.flags.${MODULE_ID}.-=${FLAGS.BLOOD_OVERRIDE}`]: null,
                [`prototypeToken.flags.${MODULE_ID}.-=${FLAGS.BLOOD_COLOR}`]: null,
                [`prototypeToken.flags.${MODULE_ID}.-=${FLAGS.NO_SPLATTER}`]: null
            });
        }
        const protoFlags = actor.prototypeToken?.flags?.[MODULE_ID];
        if (protoFlags) {
            delete protoFlags[FLAGS.BLOOD_OVERRIDE];
            delete protoFlags[FLAGS.BLOOD_COLOR];
            delete protoFlags[FLAGS.NO_SPLATTER];
        }
        if (typeof actor.prototypeToken?.unsetFlag === "function") {
            try { await actor.prototypeToken.unsetFlag(MODULE_ID, FLAGS.BLOOD_OVERRIDE); } catch {}
            try { await actor.prototypeToken.unsetFlag(MODULE_ID, FLAGS.BLOOD_COLOR); } catch {}
            try { await actor.prototypeToken.unsetFlag(MODULE_ID, FLAGS.NO_SPLATTER); } catch {}
        }
        _refreshActiveSceneTokenVisuals();
        return true;
    }

    if (target.kind === "token" && target.tokenId) {
        let scene = null;
        if (target.sceneId && globalThis.canvas?.scene?.id === target.sceneId) {
            scene = globalThis.canvas.scene;
        } else if (target.sceneId) {
            scene = _findInCollection(globalThis.game?.scenes, target.sceneId);
        } else {
            scene = globalThis.canvas?.scene ?? null;
        }
        const tokenDoc = _findInCollection(scene?.tokens, target.tokenId)
            ?? globalThis.canvas?.tokens?.get?.(target.tokenId)?.document
            ?? null;
        if (!tokenDoc) return false;

        if (typeof tokenDoc.unsetFlag === "function") {
            try { await tokenDoc.unsetFlag(MODULE_ID, FLAGS.BLOOD_OVERRIDE); } catch {}
            try { await tokenDoc.unsetFlag(MODULE_ID, FLAGS.BLOOD_COLOR); } catch {}
            try { await tokenDoc.unsetFlag(MODULE_ID, FLAGS.NO_SPLATTER); } catch {}
        }
        const docFlags = tokenDoc.flags?.[MODULE_ID];
        if (docFlags) {
            delete docFlags[FLAGS.BLOOD_OVERRIDE];
            delete docFlags[FLAGS.BLOOD_COLOR];
            delete docFlags[FLAGS.NO_SPLATTER];
        }
        _refreshActiveSceneTokenVisuals();
        return true;
    }

    return false;
}

/**
 * Remove all explicit blood overrides across World Actor prototypes and Scene tokens.
 * @returns {Promise<number>}
 */
export async function clearAllWorldBloodOverrides() {
    const { items } = scanWorldBloodOverrides();
    let cleared = 0;
    for (const item of items) {
        if (await clearBloodOverrideByTarget(item)) cleared++;
    }
    return cleared;
}

/**
 * Update a creature archetype's world blood color or enabled state.
 * @param {string} archetypeKey
 * @param {{color?: string, muted?: boolean}} patch
 */
export async function setArchetypePaletteOverride(archetypeKey, patch = {}) {
    if (!(archetypeKey in PALETTES)) return;
    const arch = CREATURE_BLOOD_ARCHETYPES.find(a => a.key === archetypeKey);
    const current = { ...getWorldPaletteOverrides() };
    const existing = { ...(current[archetypeKey] ?? {}) };

    if (patch.color !== undefined) {
        const norm = normalizeHexColor(patch.color, arch?.defaultHex || "#9e1322");
        if (arch && norm === arch.defaultHex.toLowerCase()) {
            delete existing.color;
        } else {
            existing.color = norm;
        }
    }

    if (patch.muted !== undefined) {
        if (patch.muted) existing.muted = true;
        else delete existing.muted;
    }

    if (!existing.color && !existing.muted) {
        delete current[archetypeKey];
    } else {
        current[archetypeKey] = existing;
    }

    await globalThis.game?.settings?.set?.(MODULE_ID, SETTINGS.BLOOD_PALETTE_OVERRIDES, current);
    _refreshActiveSceneTokenVisuals();
}

/**
 * Reset a single creature archetype back to its default palette & enabled state.
 * @param {string} archetypeKey
 */
export async function resetArchetypePaletteOverride(archetypeKey) {
    const current = { ...getWorldPaletteOverrides() };
    if (!(archetypeKey in current)) return;
    delete current[archetypeKey];
    await globalThis.game?.settings?.set?.(MODULE_ID, SETTINGS.BLOOD_PALETTE_OVERRIDES, current);
    _refreshActiveSceneTokenVisuals();
}

/**
 * Reset all creature blood archetype overrides back to defaults.
 */
export async function resetAllArchetypePaletteOverrides() {
    await globalThis.game?.settings?.set?.(MODULE_ID, SETTINGS.BLOOD_PALETTE_OVERRIDES, {});
    _refreshActiveSceneTokenVisuals();
}
