/**
 * TokenDeathEffectsHelper: manages token portrait death desaturation (Rec.709),
 * defeated NPC status overlay assurance across PF2e/D&D5e, and lethal strike overlay holds.
 */

import { shouldTokenSplatter } from "../SplatterService.mjs";
import {
    _isEnabled,
    _isDeathDesaturationEnabled,
    _actorKey,
    _findTokenForActor,
    _getTokenDimensions,
    _readActorHp,
    _readActorMaxHp
} from "./CombatStrikeResolver.mjs";
import { peekPendingTokenImpactDelayMs } from "./ControllerStateTracker.mjs";

const LETHAL_OVERLAY_HOLD_MS = 700;
const LETHAL_OVERLAY_FADE_MS = 450;
const DEATH_DESATURATION_AMOUNT = 0.70;

/** @type {Map<string, Set<Function>>} tokenId -> cancel callbacks for deferred impact strikes */
export const _pendingStrikeCancels = new Map();

/** @type {Set<string>} actorKey -> active status-effect mutation lock */
export const _defeatOverlayLocks = new Set();

/** @type {Map<string, Set<ReturnType<typeof setTimeout>>>} actorKey -> pending defeat overlay check timers */
export const _defeatOverlayTimers = new Map();

export function _clearDefeatOverlayTimers(actorKey = null) {
    if (actorKey) {
        const set = _defeatOverlayTimers.get(actorKey);
        if (set) {
            for (const t of set) clearTimeout(t);
            _defeatOverlayTimers.delete(actorKey);
        }
        return;
    }
    for (const set of _defeatOverlayTimers.values()) {
        for (const t of set) clearTimeout(t);
    }
    _defeatOverlayTimers.clear();
}

export function _cancelPendingStrikes(tokenId = null) {
    if (tokenId) {
        const set = _pendingStrikeCancels.get(tokenId);
        if (set) {
            for (const cancel of set) cancel();
            _pendingStrikeCancels.delete(tokenId);
        }
        _clearDefeatOverlayTimers(`token:${tokenId}`);
        return;
    }
    for (const set of _pendingStrikeCancels.values()) {
        for (const cancel of set) cancel();
    }
    _pendingStrikeCancels.clear();
    _clearDefeatOverlayTimers();
}

function _getTokenPortraitDisplayObject(token) {
    if (!token || token.destroyed || token._destroyed) return null;
    if (token.mesh && !token.mesh.destroyed && !token.mesh._destroyed) return token.mesh;
    if (token.icon && !token.icon.destroyed && !token.icon._destroyed) return token.icon;
    return null;
}

function _isTokenDead(token, actorOverride = null) {
    const actor = actorOverride ?? token?.actor;
    if (actor) {
        const hp = _readActorHp(actor);
        if (typeof hp === "number") return hp <= 0;
        const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
        if (actor.statuses?.has?.(defeatedId) || actor.statuses?.has?.("dead") || actor.statuses?.has?.("defeated")) {
            return true;
        }
    }
    if (token?.combatant?.defeated === true) return true;
    return false;
}

export function _isTokenInViewport(token) {
    const wt = globalThis.canvas?.stage?.transform?.worldTransform;
    const screen = globalThis.canvas?.app?.renderer?.screen;
    if (!wt || !screen || !(screen.width > 0) || !(screen.height > 0) || !(wt.a > 0) || !(wt.d > 0)) {
        return true;
    }
    const invX = 1 / wt.a;
    const invY = 1 / wt.d;
    const pad = 250;
    const minX = -wt.tx * invX - pad;
    const minY = -wt.ty * invY - pad;
    const maxX = (screen.width - wt.tx) * invX + pad;
    const maxY = (screen.height - wt.ty) * invY + pad;
    const tx = Number(token?.x) || 0;
    const ty = Number(token?.y) || 0;
    const tw = Number(token?.w ?? token?.width) || 100;
    const th = Number(token?.h ?? token?.height) || 100;
    return (tx + tw >= minX) && (tx <= maxX) && (ty + th >= minY) && (ty <= maxY);
}

export function _syncAllCorpseFiltersViewport() {
    const placeables = globalThis.canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    for (const token of placeables) {
        const target = _getTokenPortraitDisplayObject(token);
        const filter = target?._bloodshedDesatFilter;
        if (filter) {
            filter.enabled = _isTokenInViewport(token);
        }
    }
}

export function _setTokenDeathDesaturation(token, amount) {
    const target = _getTokenPortraitDisplayObject(token);
    if (!target) return;

    const clamped = Math.max(0, Math.min(1, Number(amount) || 0));
    if (clamped <= 0.001) {
        const existingFilter = target._bloodshedDesatFilter;
        if (existingFilter) {
            if (Array.isArray(target.filters)) {
                const next = target.filters.filter(f => f !== existingFilter && !f?._bloodshedDeathDesat);
                target.filters = next.length > 0 ? next : null;
            }
            delete target._bloodshedDesatFilter;
        }
        return;
    }

    let filter = target._bloodshedDesatFilter;
    if (!filter) {
        const FilterClass = globalThis.PIXI?.ColorMatrixFilter ?? globalThis.PIXI?.filters?.ColorMatrixFilter;
        filter = FilterClass ? new FilterClass() : { matrix: new Array(20).fill(0) };
        // Resolution is left to Foundry's default (the render target's). A fixed 1 under display
        // scaling resamples the portrait on a shifting grid, so it wobbles during pans and zooms.
        filter._bloodshedDeathDesat = true;
        target._bloodshedDesatFilter = filter;
    }
    filter.enabled = _isTokenInViewport(token);

    const currFilters = Array.isArray(target.filters)
        ? target.filters
        : (target.filters ? [target.filters] : []);
    if (!currFilters.includes(filter)) {
        target.filters = [...currFilters, filter];
    }

    // Rec.709 luminance blend at (1 - clamped) saturation (0.30 saturation when clamped = 0.70)
    const s = 1 - clamped;
    const inv = clamped;
    const lr = 0.2126 * inv;
    const lg = 0.7152 * inv;
    const lb = 0.0722 * inv;
    const m = [
        lr + s, lg,     lb,     0, 0,
        lr,     lg + s, lb,     0, 0,
        lr,     lg,     lb + s, 0, 0,
        0,      0,      0,      1, 0
    ];

    filter.desaturateAmount = clamped;
    if (filter.matrix && typeof filter.matrix.length === "number") {
        for (let i = 0; i < 20; i++) filter.matrix[i] = m[i];
    } else {
        filter.matrix = m;
    }
    if (filter.uniforms?.m && filter.uniforms.m !== filter.matrix) {
        for (let i = 0; i < 20; i++) filter.uniforms.m[i] = m[i];
    }
}

function _getSharedStatusLocks() {
    return (globalThis.__ionriftActorStatusLocks ??= new Set());
}

function _sharedStatusKey(actor, statusId = "dead") {
    const base = actor?.uuid ?? `${actor?.id ?? "unknown"}:${actor?.token?.id ?? "base"}`;
    return `${base}:${statusId}`;
}

function _onslaughtOwnsNpcDefeatStatus() {
    try {
        if (!globalThis.game?.modules?.get?.("ionrift-onslaught")?.active) return false;
        if (!globalThis.game?.settings?.settings?.has?.("ionrift-onslaught.creatureHealthState")) return false;
        return Boolean(globalThis.game.settings.get("ionrift-onslaught", "creatureHealthState"));
    } catch {
        return false;
    }
}

function _isAuthoritativeMutationClient() {
    const activeGM = game?.users?.activeGM;
    if (activeGM) return game?.user?.id === activeGM.id;
    return Boolean(game?.user?.isGM);
}

function _isEligibleDefeatedNpc(actor, token = null) {
    if (!actor || actor.hasPlayerOwner) return false;
    const type = String(actor.type ?? "").toLowerCase();
    if (!type || ["character", "pc", "player", "party", "group", "loot", "hazard", "vehicle", "familiar"].includes(type)) {
        return false;
    }
    if (token && !shouldTokenSplatter(token)) return false;
    if (game?.system?.id === "pf2e") {
        try {
            const deadAtZero = game.settings?.get?.("pf2e", "automation.actorsDeadAtZero");
            if (deadAtZero === "neither" || deadAtZero === "charactersOnly") return false;
        } catch {}
    }
    const maxHp = _readActorMaxHp(actor);
    if (typeof maxHp !== "number" || maxHp <= 0) return false;
    const hp = _readActorHp(actor);
    if (typeof hp !== "number" || hp > 0) return false;
    if (actor.statuses?.has?.("dying") || actor.statuses?.has?.("unconscious")) return false;
    return true;
}

function _getDefeatedStatusEffects(actor) {
    const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
    const effects = actor?.effects?.contents ?? (Array.isArray(actor?.effects) ? actor.effects : []);
    return effects.filter(e =>
        e && !e.disabled && (
            e.statuses?.has?.(defeatedId)
            || e.statuses?.has?.("dead")
            || e.statuses?.has?.("defeated")
        )
    );
}

function _hasDefeatedOverlay(actor, token = null) {
    const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
    const hasStatus = Boolean(
        actor?.statuses?.has?.(defeatedId)
        || actor?.statuses?.has?.("dead")
        || actor?.statuses?.has?.("defeated")
    );
    if (!hasStatus) return false;

    const matching = _getDefeatedStatusEffects(actor);
    if (matching.length > 0) {
        const hasOverlayFlag = matching.some(e =>
            e?.getFlag?.("core", "overlay") === true || e?.flags?.core?.overlay === true
        );
        if (!hasOverlayFlag) return false;
    }
    return true;
}

async function _ensureDefeatedNpcOverlay(actor, targetToken = null) {
    if (!_isEnabled() || !_isAuthoritativeMutationClient()) return false;
    const resolvedToken = targetToken ?? _findTokenForActor(actor);
    const resolvedActor = resolvedToken?.actor ?? actor;
    if (!_isEligibleDefeatedNpc(resolvedActor, resolvedToken)) return false;

    const key = _actorKey(resolvedActor, resolvedToken);
    const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
    const sharedKey = _sharedStatusKey(resolvedActor, defeatedId);
    const sharedLocks = _getSharedStatusLocks();
    if (_defeatOverlayLocks.has(key) || sharedLocks.has(sharedKey)) return false;
    _defeatOverlayLocks.add(key);
    sharedLocks.add(sharedKey);

    try {
        if (!_isEligibleDefeatedNpc(resolvedActor, resolvedToken)) return false;
        let changed = false;

        if (!_hasDefeatedOverlay(resolvedActor, resolvedToken)) {
            const matching = _getDefeatedStatusEffects(resolvedActor);
            const nonOverlay = matching.find(e =>
                !(e?.getFlag?.("core", "overlay") === true || e?.flags?.core?.overlay === true)
            );
            if (nonOverlay && typeof nonOverlay.update === "function") {
                await nonOverlay.update({ "flags.core.overlay": true });
                changed = true;
            } else if (typeof resolvedActor.toggleStatusEffect === "function") {
                await resolvedActor.toggleStatusEffect(defeatedId, { overlay: true, active: true });
                changed = true;
            }
        }

        const combatant = resolvedToken?.combatant;
        if (combatant && !combatant.defeated && typeof combatant.update === "function") {
            await combatant.update({ defeated: true });
            changed = true;
        }

        if (
            resolvedToken
            && !resolvedToken.destroyed
            && !resolvedToken._destroyed
            && _hasDefeatedOverlay(resolvedActor, resolvedToken)
            && !resolvedToken.effects?.overlay
            && typeof resolvedToken.drawEffects === "function"
        ) {
            await resolvedToken.drawEffects();
        }

        return changed;
    } catch {
        return false;
    } finally {
        sharedLocks.delete(sharedKey);
        _defeatOverlayLocks.delete(key);
    }
}

export function _scheduleDefeatedNpcOverlayAssurance(actor, targetToken = null, options = null) {
    if (!_isEnabled() || !_isAuthoritativeMutationClient()) return;
    if (_onslaughtOwnsNpcDefeatStatus()) return;
    const resolvedToken = targetToken ?? _findTokenForActor(actor);
    const resolvedActor = resolvedToken?.actor ?? actor;
    if (!_isEligibleDefeatedNpc(resolvedActor, resolvedToken)) return;

    const key = _actorKey(resolvedActor, resolvedToken);
    _clearDefeatOverlayTimers(key);

    // When PF2e ActorPF2e#applyDamage is actively processing an undefeated combatant,
    // it awaits actor.update(...) and then calls combatant.toggleDefeated(), which calls
    // actor.toggleStatusEffect("dead", { overlay: true }) WITHOUT active: true.
    // Waiting 260ms avoids racing PF2e's blind toggle while still guaranteeing the overlay
    // is applied well before Bloodshed's 700ms lethal overlay hold begins fading in.
    const pf2eWillToggle = game?.system?.id === "pf2e"
        && options?.damageTaken !== undefined
        && Boolean(resolvedToken?.combatant && !resolvedToken.combatant.isDefeated);

    const impactOffsetMs = options?._bloodshedImmediate ? 0 : peekPendingTokenImpactDelayMs(resolvedToken);
    const baseDelays = pf2eWillToggle ? [260, 620] : [40, 280, 620];
    const delays = baseDelays.map(d => d + impactOffsetMs);
    const timerSet = new Set();
    _defeatOverlayTimers.set(key, timerSet);

    for (const delayMs of delays) {
        const timer = setTimeout(() => {
            timerSet.delete(timer);
            if (timerSet.size === 0) _defeatOverlayTimers.delete(key);
            void _ensureDefeatedNpcOverlay(resolvedActor, resolvedToken);
        }, delayMs);
        timerSet.add(timer);
    }
}

export function _clearDefeatedNpcOverlayOnHeal(actor, targetToken = null, options = null) {
    if (!_isEnabled() || !_isAuthoritativeMutationClient()) return;
    if (_onslaughtOwnsNpcDefeatStatus()) return;
    const resolvedToken = targetToken ?? _findTokenForActor(actor);
    const resolvedActor = resolvedToken?.actor ?? actor;
    if (!resolvedActor || resolvedActor.hasPlayerOwner) return;
    const type = String(resolvedActor.type ?? "").toLowerCase();
    if (!type || ["character", "pc", "player", "party", "group", "loot", "hazard", "vehicle", "familiar"].includes(type)) {
        return;
    }

    const key = _actorKey(resolvedActor, resolvedToken);
    _clearDefeatOverlayTimers(key);

    const pf2eApplyDamageHeal = game?.system?.id === "pf2e"
        && typeof options?.damageTaken === "number"
        && options.damageTaken < 0
        && Boolean(resolvedToken?.combatant?.isDefeated);

    // Yield 260ms for applyDamage -> toggleDefeated, or 80ms on direct sheet/HUD heal
    const delayMs = pf2eApplyDamageHeal ? 260 : (game?.system?.id === "pf2e" ? 80 : 40);
    const timerSet = new Set();
    _defeatOverlayTimers.set(key, timerSet);

    const timer = setTimeout(async () => {
        timerSet.delete(timer);
        if (timerSet.size === 0) _defeatOverlayTimers.delete(key);
        const hp = _readActorHp(resolvedActor);
        if (typeof hp !== "number" || hp <= 0) return;

        const defeatedId = globalThis.CONFIG?.specialStatusEffects?.DEFEATED ?? "dead";
        const sharedKey = _sharedStatusKey(resolvedActor, defeatedId);
        const sharedLocks = _getSharedStatusLocks();
        if (_defeatOverlayLocks.has(key) || sharedLocks.has(sharedKey)) return;

        const hasStatus = Boolean(
            resolvedActor.statuses?.has?.(defeatedId)
            || resolvedActor.statuses?.has?.("dead")
        );
        if (!hasStatus && !resolvedToken?.combatant?.defeated) return;

        _defeatOverlayLocks.add(key);
        sharedLocks.add(sharedKey);
        try {
            const liveHasStatus = Boolean(
                resolvedActor.statuses?.has?.(defeatedId)
                || resolvedActor.statuses?.has?.("dead")
            );
            if (liveHasStatus && typeof resolvedActor.toggleStatusEffect === "function") {
                await resolvedActor.toggleStatusEffect(defeatedId, { overlay: true, active: false });
            }
            if (resolvedToken?.combatant?.defeated && typeof resolvedToken.combatant.update === "function") {
                await resolvedToken.combatant.update({ defeated: false });
            }
        } catch {} finally {
            sharedLocks.delete(sharedKey);
            _defeatOverlayLocks.delete(key);
        }
    }, delayMs);
    timerSet.add(timer);
}

export function _syncTokenDeathDesaturation(token, actorOverride = null) {
    if (!token || token.destroyed || token._destroyed) return;
    if (!_isEnabled() || !shouldTokenSplatter(token)) {
        _setTokenDeathDesaturation(token, 0);
        return;
    }
    const resolvedActor = actorOverride ?? token.actor;
    const dead = _isTokenDead(token, resolvedActor);
    if (!dead) {
        if (typeof token._bloodshedCancelOverlayHold === "function") {
            token._bloodshedCancelOverlayHold();
        }
        _setTokenDeathDesaturation(token, 0);
        return;
    }

    if (_isEligibleDefeatedNpc(resolvedActor, token) && !_hasDefeatedOverlay(resolvedActor, token)) {
        _scheduleDefeatedNpcOverlayAssurance(resolvedActor, token);
    }

    if (!_isDeathDesaturationEnabled()) {
        _setTokenDeathDesaturation(token, 0);
        return;
    }
    // While an active lethal strike transition is animating desaturation, let it drive the ramp
    if (typeof token._bloodshedCancelOverlayHold === "function") return;
    if (peekPendingTokenImpactDelayMs(token) > 0) return;
    _setTokenDeathDesaturation(token, DEATH_DESATURATION_AMOUNT);
}

export function _syncAllTokensDeathDesaturation() {
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    for (const token of placeables) {
        _syncTokenDeathDesaturation(token);
    }
}

export function _clearAllTokensDeathDesaturation() {
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables)) return;
    for (const token of placeables) {
        _setTokenDeathDesaturation(token, 0);
    }
}

export function _beginLethalOverlayHold(targetToken) {
    if (!targetToken || targetToken.destroyed || targetToken._destroyed) return null;

    if (typeof targetToken._bloodshedCancelOverlayHold === "function") {
        targetToken._bloodshedCancelOverlayHold();
    }

    const tokenId = targetToken.id;
    const preHitSet = targetToken._bloodshedPreHitEffects instanceof WeakSet
        ? targetToken._bloodshedPreHitEffects
        : null;
    targetToken._bloodshedPreHitEffects = null;

    const trackedSprites = new Set();
    let strikeStartedAt = null;
    let fadeAssuranceChecked = false;
    let cancelled = false;
    let pollTimer = null;
    let attachedTicker = null;

    const collectTargetSprites = () => {
        const effects = targetToken.effects;
        if (!effects || effects.destroyed || effects._destroyed) return;
        const { w: tokenW } = _getTokenDimensions(targetToken);

        const register = (spr) => {
            if (!spr || spr === effects.bg || spr.destroyed || spr._destroyed) return;
            if (!trackedSprites.has(spr)) {
                const rawAlpha = typeof spr.alpha === "number" && spr.alpha > 0.05 ? spr.alpha : 0.8;
                spr._bloodshedBaseAlpha = spr._bloodshedBaseAlpha ?? rawAlpha;
                trackedSprites.add(spr);
            }
        };

        if (effects.overlay) {
            register(effects.overlay);
        }
        if (Array.isArray(effects.children)) {
            for (const child of effects.children) {
                if (!child || child === effects.bg) continue;
                const isNew = preHitSet ? !preHitSet.has(child) : false;
                const isLargeOverlay = (Number(child.width) || 0) >= tokenW * 0.45;
                if (child === effects.overlay || isNew || isLargeOverlay) {
                    register(child);
                }
            }
        }
    };

    const applyAlphaFactor = (factor) => {
        collectTargetSprites();
        const clamped = Math.max(0, Math.min(1, factor));
        for (const spr of trackedSprites) {
            if (!spr || spr.destroyed || spr._destroyed) continue;
            const baseAlpha = spr._bloodshedBaseAlpha ?? 0.8;
            spr.alpha = baseAlpha * clamped;
        }
    };

    const restoreAll = () => {
        collectTargetSprites();
        for (const spr of trackedSprites) {
            if (!spr || spr.destroyed || spr._destroyed) continue;
            spr.alpha = (typeof spr._bloodshedBaseAlpha === "number" && spr._bloodshedBaseAlpha > 0.05)
                ? spr._bloodshedBaseAlpha
                : 0.8;
            delete spr._bloodshedBaseAlpha;
        }
        if (targetToken?.effects?.overlay && !targetToken.effects.overlay.destroyed) {
            targetToken.effects.overlay.alpha = 0.8;
            delete targetToken.effects.overlay._bloodshedBaseAlpha;
        }
        if (targetToken?.effects && !targetToken.effects.destroyed) {
            targetToken.effects.renderable = true;
        }
        trackedSprites.clear();
    };

    const cleanup = () => {
        if (pollTimer !== null) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        if (attachedTicker) {
            try {
                attachedTicker.remove(tick);
            } catch {}
            attachedTicker = null;
        }
        if (targetToken._bloodshedCancelOverlayHold === cancel) {
            delete targetToken._bloodshedCancelOverlayHold;
        }
        if (tokenId) {
            const set = _pendingStrikeCancels.get(tokenId);
            if (set) {
                set.delete(cancel);
                if (set.size === 0) _pendingStrikeCancels.delete(tokenId);
            }
        }
    };

    const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        cleanup();
        restoreAll();
        if (targetToken && !targetToken.destroyed && !targetToken._destroyed && _isTokenDead(targetToken) && _isEnabled() && shouldTokenSplatter(targetToken)) {
            if (_isDeathDesaturationEnabled()) {
                _setTokenDeathDesaturation(targetToken, DEATH_DESATURATION_AMOUNT);
            } else {
                _setTokenDeathDesaturation(targetToken, 0);
            }
            if (!_onslaughtOwnsNpcDefeatStatus() && _isEligibleDefeatedNpc(targetToken.actor, targetToken) && !_hasDefeatedOverlay(targetToken.actor, targetToken)) {
                void _ensureDefeatedNpcOverlay(targetToken.actor, targetToken);
            }
        } else {
            _setTokenDeathDesaturation(targetToken, 0);
        }
    };

    targetToken._bloodshedCancelOverlayHold = cancel;
    if (tokenId) {
        let set = _pendingStrikeCancels.get(tokenId);
        if (!set) {
            set = new Set();
            _pendingStrikeCancels.set(tokenId, set);
        }
        set.add(cancel);
    }

    applyAlphaFactor(0);
    _setTokenDeathDesaturation(targetToken, 0);

    const totalTransitionMs = LETHAL_OVERLAY_HOLD_MS + LETHAL_OVERLAY_FADE_MS;

    const tick = () => {
        if (cancelled || !targetToken || targetToken.destroyed || targetToken._destroyed) {
            cancel();
            return;
        }
        if (strikeStartedAt === null) {
            applyAlphaFactor(0);
            _setTokenDeathDesaturation(targetToken, 0);
            return;
        }
        const elapsed = Date.now() - strikeStartedAt;
        if (_isDeathDesaturationEnabled()) {
            const desatProgress = Math.max(0, Math.min(1, elapsed / totalTransitionMs));
            const desatSmooth = desatProgress * desatProgress * (3 - 2 * desatProgress);
            _setTokenDeathDesaturation(targetToken, DEATH_DESATURATION_AMOUNT * desatSmooth);
        } else {
            _setTokenDeathDesaturation(targetToken, 0);
        }

        if (elapsed < LETHAL_OVERLAY_HOLD_MS) {
            applyAlphaFactor(0);
            return;
        }
        if (!fadeAssuranceChecked) {
            fadeAssuranceChecked = true;
            if (!_onslaughtOwnsNpcDefeatStatus() && _isEligibleDefeatedNpc(targetToken.actor, targetToken) && !_hasDefeatedOverlay(targetToken.actor, targetToken)) {
                void _ensureDefeatedNpcOverlay(targetToken.actor, targetToken);
            }
        }
        const fadeElapsed = elapsed - LETHAL_OVERLAY_HOLD_MS;
        if (fadeElapsed >= LETHAL_OVERLAY_FADE_MS) {
            cancel();
            return;
        }
        const t = fadeElapsed / LETHAL_OVERLAY_FADE_MS;
        const smooth = t * t * (3 - 2 * t);
        applyAlphaFactor(smooth);
    };

    pollTimer = setInterval(tick, 30);
    const ticker = globalThis.canvas?.app?.ticker;
    if (ticker && typeof ticker.add === "function" && typeof ticker.remove === "function") {
        attachedTicker = ticker;
        ticker.add(tick);
    }

    return {
        notifyStrikeExecuted() {
            if (cancelled) return;
            strikeStartedAt = Date.now();
            applyAlphaFactor(0);
            _setTokenDeathDesaturation(targetToken, 0);
        },
        cancel
    };
}
