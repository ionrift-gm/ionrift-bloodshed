/**
 * StrikeExecutionHelper: resolves strike vectors, schedules Dice So Nice grace execution,
 * spawns directional bursts/shakes/wounds, and handles rest and Treat Wounds recovery hooks.
 */

import {
    resolveSplatterTint,
    resolveCreatureType,
    resolveBiologyKey,
    resolveHitWeight,
    resolveVisualTokenRadius
} from "../../data/SplatterProfiles.mjs";
import {
    resolveAttackAngle,
    rollSlashSwingTheta
} from "../../models/SplatterParticle.mjs";
import {
    spawnSplatter,
    shouldTokenSplatter,
    resolveTokenRotationDeg
} from "../SplatterService.mjs";
import {
    recordActorWound,
    cleanActorWounds
} from "../ActorWoundService.mjs";
import { shakeToken } from "../TokenShakeService.mjs";
import {
    isScreenImpactEnabled,
    queueStrikeScreenImpact
} from "../ScreenImpactService.mjs";
import {
    isNearDeathSensoryEnabled,
    evaluateActorSensoryTransition
} from "../NearDeathSensoryService.mjs";
import { createSeededRng } from "../../utils/prng.mjs";
import {
    _isEnabled,
    _isTokenMarksEnabled,
    _isMoreBloodEnabled,
    _isTokenShakeEnabled,
    _scaleMode,
    _intensityMultiplier,
    _resolveTokenLevelId,
    _resolveTokenElevation,
    _deriveStrikeSeed,
    _findTokenForActor,
    _resolveAttacker,
    _getTokenDimensions,
    _getTokenCenter,
    _normalizeWeaponShape,
    _extractDamageType,
    _readActorMaxHp
} from "./CombatStrikeResolver.mjs";
import {
    recordTokenStrikeBleed,
    staunchBleedForActorOrToken
} from "./TokenBleedTracker.mjs";
import { _beginLethalOverlayHold } from "./TokenDeathEffectsHelper.mjs";
import {
    _appliedHistorySeeds,
    _ensureDsnObserver,
    _isDiceSoNiceActive,
    _scheduleTokenStrikeWithGrace,
    _scheduleDelayedTokenStrike,
    consumePendingTokenImpactDelayMs,
    _appendSceneHistory
} from "./SceneStrikePersistence.mjs";

/** @type {number} Alternating slash parity (+1 / -1) */
let _swingParity = 1;

export async function triggerTokenStrike(actor, targetToken, damageAmount, newHp, explicitDamageType, explicitAttacker, options, hitKey = null) {
    _ensureDsnObserver();
    const initialCenter = _getTokenCenter(targetToken);
    let angle;
    const attackerToken = explicitAttacker
        ? _findTokenForActor(explicitAttacker)
        : _resolveAttacker(actor, targetToken, options);

    if (attackerToken) {
        const ac = _getTokenCenter(attackerToken);
        angle = resolveAttackAngle(ac.x, ac.y, initialCenter.x, initialCenter.y);
    }

    const damageType = explicitDamageType || _extractDamageType(options, attackerToken);
    const weapon = _normalizeWeaponShape(damageType);

    const seed = _deriveStrikeSeed(actor, targetToken, damageAmount, newHp, options, hitKey);
    const rng = createSeededRng(seed);
    if (typeof angle !== "number") {
        angle = rng() * Math.PI * 2;
    }

    _swingParity = rng() < 0.5 ? 1 : -1;
    const swingParity = _swingParity;
    const swingTheta = rollSlashSwingTheta(rng);

    const creatureType = resolveCreatureType(actor);
    const bioKey = resolveBiologyKey(actor, targetToken);
    const maxHp = _readActorMaxHp(actor);
    const isLethal = typeof newHp === "number" && newHp <= 0 && damageAmount > 0;
    const weightKey = isLethal
        ? "critical"
        : resolveHitWeight({ damageAmount, maxHp, intensity: _intensityMultiplier() }).key;

    if (_isEnabled() && shouldTokenSplatter(targetToken) && bioKey !== "incorporeal") {
        recordTokenStrikeBleed(targetToken.id, { weightKey, newHp, seed });
    }

    const lethalOverlayHold = (isLethal && _isEnabled() && shouldTokenSplatter(targetToken))
        ? _beginLethalOverlayHold(targetToken)
        : null;

    const animImpactDelayMs = options?._bloodshedImmediate
        ? 0
        : consumePendingTokenImpactDelayMs(targetToken);

    const strikeContext = {
        actor,
        targetToken,
        attackerToken,
        damageAmount,
        newHp,
        maxHp,
        damageType,
        weapon,
        angle,
        swingParity,
        swingTheta,
        creatureType,
        bioKey,
        weightKey,
        seed,
        lethalOverlayHold,
        animImpactDelayMs,
        options
    };

    if (options?._bloodshedImmediate) {
        await executeTokenStrike(strikeContext);
        return;
    }

    if (!_isDiceSoNiceActive()) {
        if (animImpactDelayMs > 0) {
            await _scheduleDelayedTokenStrike(strikeContext, executeTokenStrike, animImpactDelayMs);
            return;
        }
        await executeTokenStrike(strikeContext);
        return;
    }

    await _scheduleTokenStrikeWithGrace(strikeContext, executeTokenStrike);
}

export async function executeTokenStrike({
    actor,
    targetToken,
    attackerToken,
    damageAmount,
    newHp,
    maxHp,
    damageType,
    weapon,
    angle,
    swingParity,
    swingTheta,
    creatureType,
    bioKey,
    weightKey,
    seed,
    lethalOverlayHold,
    options
}) {
    if (!targetToken || targetToken.destroyed || targetToken._destroyed) return;
    lethalOverlayHold?.notifyStrikeExecuted?.();
    const center = _getTokenCenter(targetToken);

    if (_isTokenShakeEnabled()) {
        shakeToken(targetToken, {
            attackerToken,
            angle: attackerToken ? angle : undefined,
            damageAmount,
            maxHp,
            weight: weightKey,
            scaleMode: _scaleMode()
        });
    }

    if (isScreenImpactEnabled()) {
        queueStrikeScreenImpact({
            actor,
            targetToken,
            damageAmount,
            newHp,
            maxHp,
            weightKey,
            scaleMode: _scaleMode(),
            options
        });
    }

    if (isNearDeathSensoryEnabled()) {
        const prevHp = (typeof newHp === "number" && typeof damageAmount === "number")
            ? newHp + damageAmount
            : null;
        evaluateActorSensoryTransition(actor, targetToken, prevHp, newHp, maxHp);
    }

    if (!_isEnabled() || !shouldTokenSplatter(targetToken)) return;

    if (targetToken?.id && bioKey !== "incorporeal") {
        recordTokenStrikeBleed(targetToken.id, { weightKey, newHp, seed });
    }

    const { w: tokenW, h: tokenH } = _getTokenDimensions(targetToken);
    const tokenRadius = resolveVisualTokenRadius(targetToken, actor, tokenW, tokenH);
    const tokenLevelId = _resolveTokenLevelId(targetToken);
    const tokenElevation = _resolveTokenElevation(targetToken);
    const activeLevelId = globalThis.canvas?.level?.id ?? null;
    const isOnViewedLevel = !activeLevelId || !tokenLevelId || tokenLevelId === activeLevelId;

    const eventRecord = {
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
        ...(tokenLevelId ? { lvl: tokenLevelId } : {}),
        seed
    };

    _appliedHistorySeeds.add(seed);

    if (isOnViewedLevel) {
        spawnSplatter({
            x: eventRecord.x,
            y: eventRecord.y,
            tokenW,
            tokenH,
            tokenRadius: eventRecord.r,
            token: targetToken,
            tokenId: targetToken.id,
            actor,
            biology: bioKey,
            angle: eventRecord.a,
            type: damageType,
            weapon,
            weight: weightKey,
            damageAmount,
            maxHp,
            scaleMode: _scaleMode(),
            moreBlood: _isMoreBloodEnabled(),
            intensity: _intensityMultiplier(),
            tint: resolveSplatterTint(damageType, creatureType),
            enableTokenMarks: _isTokenMarksEnabled(),
            swingParity,
            swingTheta: eventRecord.st,
            elevation: tokenElevation,
            seed
        });
    }

    const tokenRotRad = (resolveTokenRotationDeg(targetToken) * Math.PI) / 180;
    recordActorWound(actor, targetToken, {
        a: Number((eventRecord.a - tokenRotRad).toFixed(3)),
        w: weapon,
        wt: weightKey,
        bio: bioKey,
        sp: swingParity,
        st: eventRecord.st,
        seed
    });

    await _appendSceneHistory(eventRecord);
}

export function handleRespiteResolution(eventData) {
    const restType = eventData?.restType === "short" ? "short" : "long";
    const opts = {
        enableTokenMarks: _isTokenMarksEnabled(),
        moreBlood: _isMoreBloodEnabled()
    };
    const partyMembers = globalThis.game?.ionrift?.library?.party?.getMembers?.() ?? [];
    const seen = new Set();
    for (const actor of partyMembers) {
        if (!actor?.id || seen.has(actor.id)) continue;
        seen.add(actor.id);
        staunchBleedForActorOrToken(actor);
        cleanActorWounds(actor, restType, opts);
    }
    const placeables = globalThis.canvas?.tokens?.placeables;
    if (Array.isArray(placeables)) {
        for (const token of placeables) {
            const actor = token?.actor;
            if (!actor?.id || seen.has(actor.id) || token?.document?.actorLink === false) continue;
            seen.add(actor.id);
            staunchBleedForActorOrToken(actor, token);
            cleanActorWounds(actor, restType, opts);
        }
    }
}

export function handlePf2eTreatWoundsMessage(msg) {
    if (!msg) return;
    const rawOpts = msg.flags?.pf2e?.context?.options;
    const optList = Array.isArray(rawOpts)
        ? rawOpts
        : (rawOpts instanceof Set ? [...rawOpts] : []);
    const flavorStr = String(msg.flavor ?? "");
    const isTreatWounds = optList.some(o => String(o).includes("action:treat-wounds"))
        || /\btreat\s+wounds\b/i.test(flavorStr);
    if (!isTreatWounds) return;

    const outcome = msg.flags?.pf2e?.context?.outcome;
    if (outcome === "failure" || outcome === "criticalFailure") return;
    const dcMatch = flavorStr.match(/\bDC\s*(\d+)/i);
    const rollTotal = msg.rolls?.[0]?.total;
    if (dcMatch && typeof rollTotal === "number" && rollTotal < Number(dcMatch[1])) return;

    let actor = null;
    const targetActorUuid = msg.flags?.pf2e?.context?.target?.actor;
    if (typeof targetActorUuid === "string" && globalThis.game?.actors?.get) {
        const targetId = targetActorUuid.split(".").pop();
        actor = globalThis.game.actors.get(targetId) ?? null;
    }
    if (!actor && globalThis.game?.actors) {
        const parenMatch = flavorStr.match(/treat\s+wounds\s*\(\s*([^,)]+)/i);
        if (parenMatch) {
            const patientName = parenMatch[1].trim().toLowerCase();
            actor = globalThis.game.actors.find?.(a => a.name?.toLowerCase() === patientName || a.name?.toLowerCase()?.startsWith(patientName)) ?? null;
        }
    }
    if (!actor) {
        actor = msg.actor
            ?? msg.speakerActor
            ?? (msg.speaker?.actor ? globalThis.game?.actors?.get?.(msg.speaker.actor) : null);
    }
    if (actor) {
        staunchBleedForActorOrToken(actor);
        cleanActorWounds(actor, "short", {
            enableTokenMarks: _isTokenMarksEnabled(),
            moreBlood: _isMoreBloodEnabled()
        });
    }
}
