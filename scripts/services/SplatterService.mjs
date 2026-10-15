/**
 * SplatterService: manages scene RenderTexture decal stamping, in-flight particle rendering,
 * and token splatter eligibility.
 */

import {
    MODULE_ID,
    FLAGS,
    MAX_STAMPS_PER_SCENE,
    MAX_ACTIVE_PARTICLES
} from "../data/constants.mjs";
import { BLOODLESS_TYPES, resolveCreatureType } from "../data/SplatterProfiles.mjs";
import {
    createSplatterBurstParticles,
    stepParticle,
    enforceTokenBoundary
} from "../models/SplatterParticle.mjs";

/** @type {PIXI.RenderTexture|null} Accumulated decal surface */
let _renderTexture = null;

/** @type {PIXI.Sprite|null} Displays the RenderTexture on canvas */
let _decalSprite = null;

/** @type {PIXI.Graphics|null} Redrawn each frame for in-flight particles */
let _flightLayer = null;

/** @type {{x: number, y: number}} RenderTexture origin offset (scene top-left) */
let _rtOrigin = { x: 0, y: 0 };

/** @type {Array<import("../models/SplatterParticle.mjs").SplatterParticle>} Active in-flight particles */
const _activeParticles = [];

/** @type {number} Running count of stamps in the current scene */
let _stampCount = 0;

let _tickerBound = false;

/**
 * Check whether a token is eligible to produce splatter decals.
 * Respects per-token suppression flags and bloodless creature biology.
 * @param {Token|TokenDocument} tokenOrDoc
 * @returns {boolean}
 */
export function shouldTokenSplatter(tokenOrDoc) {
    const doc = tokenOrDoc?.document ?? tokenOrDoc;
    if (!doc) return false;
    if (doc.getFlag?.(MODULE_ID, FLAGS.NO_SPLATTER)) return false;

    const actor = tokenOrDoc?.actor ?? doc?.actor;
    const creatureType = resolveCreatureType(actor);
    if (creatureType && BLOODLESS_TYPES.has(creatureType)) return false;

    return true;
}

/**
 * Spawn a splatter burst at the given position.
 * @param {Object} opts
 */
export function spawnSplatter(opts) {
    if (!opts || typeof opts.x !== "number" || typeof opts.y !== "number") return;
    if (_stampCount >= MAX_STAMPS_PER_SCENE) return;

    if (!_renderTexture || _decalSprite?.destroyed || !_decalSprite?.parent) {
        destroySplatter();
        _initLayers();
    }
    if (!_renderTexture) return;

    const remainingParticleBudget = Math.max(0, MAX_ACTIVE_PARTICLES - _activeParticles.length);
    const remainingStampBudget = Math.max(0, MAX_STAMPS_PER_SCENE - _stampCount);
    const maxCount = Math.min(remainingParticleBudget, remainingStampBudget);
    if (maxCount <= 0) return;

    const burst = createSplatterBurstParticles(opts, maxCount);
    if (!burst.length) return;

    _activeParticles.push(...burst);
    if (!_tickerBound) _bindTicker();
}

/**
 * Clear all decals by wiping the RenderTexture.
 */
export function clearDecals() {
    if (_renderTexture && canvas?.app?.renderer) {
        const empty = new PIXI.Graphics();
        canvas.app.renderer.render(empty, {
            renderTexture: _renderTexture,
            clear: true
        });
        empty.destroy();
    }
    _stampCount = 0;
}

/**
 * Full teardown: particles + decals + layers.
 */
export function destroySplatter() {
    _activeParticles.length = 0;
    _stampCount = 0;
    if (_flightLayer) {
        _flightLayer.clear();
        _flightLayer.parent?.removeChild(_flightLayer);
        _flightLayer.destroy();
        _flightLayer = null;
    }
    if (_decalSprite) {
        _decalSprite.parent?.removeChild(_decalSprite);
        _decalSprite.destroy();
        _decalSprite = null;
    }
    if (_renderTexture) {
        _renderTexture.destroy(true);
        _renderTexture = null;
    }
    _unbindTicker();
}

/**
 * @returns {number} Current scene decal stamp count
 */
export function getStampCount() {
    return _stampCount;
}

/**
 * @returns {number} Active in-flight particle count
 */
export function getActiveParticleCount() {
    return _activeParticles.length;
}

// ---- Ticker & Rendering -------------------------------------------------------

function _bindTicker() {
    if (_tickerBound || !canvas?.app?.ticker) return;
    canvas.app.ticker.add(_tick);
    _tickerBound = true;
}

function _unbindTicker() {
    if (!_tickerBound) return;
    canvas?.app?.ticker?.remove(_tick);
    _tickerBound = false;
}

function _tick() {
    if (!_activeParticles.length) {
        if (_flightLayer) _flightLayer.clear();
        _unbindTicker();
        return;
    }

    const landed = [];

    for (let i = _activeParticles.length - 1; i >= 0; i--) {
        const p = _activeParticles[i];
        if (stepParticle(p)) {
            landed.push(p);
            _activeParticles.splice(i, 1);
        }
    }

    if (landed.length > 0) {
        _stampDecalBatch(landed);
    }

    _renderFlightParticles();
}

function _renderFlightParticles() {
    if (!_flightLayer) return;
    _flightLayer.clear();

    for (const p of _activeParticles) {
        if (p.life < 0) continue;

        const fadeIn = Math.min(1, p.life / 4);
        const fadeOut = Math.max(0, 1 - (p.life / p.maxLife));
        const alpha = fadeIn * fadeOut * 0.85;
        if (alpha < 0.01) continue;

        const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
        const moveAngle = Math.atan2(p.vy, p.vx);

        const stretch = Math.min(speed * 2.5, p.size * 4);
        const headR = p.size * 0.7;

        if (stretch > headR * 1.5) {
            _flightLayer.beginFill(p.tint, alpha);
            _flightLayer.drawCircle(p.x, p.y, headR);
            _flightLayer.endFill();

            const tailX = p.x - Math.cos(moveAngle) * stretch;
            const tailY = p.y - Math.sin(moveAngle) * stretch;
            const perpX = Math.cos(moveAngle + Math.PI / 2);
            const perpY = Math.sin(moveAngle + Math.PI / 2);

            _flightLayer.beginFill(p.tint, alpha * 0.6);
            _flightLayer.moveTo(p.x + perpX * headR * 0.6, p.y + perpY * headR * 0.6);
            _flightLayer.lineTo(tailX, tailY);
            _flightLayer.lineTo(p.x - perpX * headR * 0.6, p.y - perpY * headR * 0.6);
            _flightLayer.closePath();
            _flightLayer.endFill();
        } else {
            _flightLayer.beginFill(p.tint, alpha);
            _flightLayer.drawCircle(p.x, p.y, headR);
            _flightLayer.endFill();
        }
    }
}

function _stampDecalBatch(particles) {
    if (!_renderTexture || !canvas?.app?.renderer) return;
    if (_stampCount >= MAX_STAMPS_PER_SCENE) return;

    const renderer = canvas.app.renderer;
    const gfx = new PIXI.Graphics();
    let drawn = 0;

    for (const p of particles) {
        if (_stampCount >= MAX_STAMPS_PER_SCENE) break;

        enforceTokenBoundary(p);

        const rx = p.x - _rtOrigin.x;
        const ry = p.y - _rtOrigin.y;

        const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
        const moveAngle = Math.atan2(p.vy, p.vx);
        const alpha = 0.55 + Math.random() * 0.35;

        _drawImpactMark(gfx, rx, ry, p.size, p.tint, alpha);

        if (speed > 0.3) {
            _drawMomentumStreak(gfx, rx, ry, p.size, speed, moveAngle, p.tint, alpha);
        }

        _stampCount++;
        drawn++;
    }

    if (drawn > 0) {
        renderer.render(gfx, { renderTexture: _renderTexture, clear: false });
    }
    gfx.destroy();
}

function _drawImpactMark(gfx, x, y, size, tint, alpha) {
    gfx.beginFill(tint, alpha);
    const rx = size * (0.7 + Math.random() * 0.6);
    const ry = size * (0.6 + Math.random() * 0.6);
    gfx.drawEllipse(x, y, rx, ry);
    gfx.endFill();

    const lobes = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < lobes; i++) {
        const a = Math.random() * Math.PI * 2;
        const dist = size * (0.5 + Math.random() * 0.8);
        const r = size * (0.2 + Math.random() * 0.35);
        gfx.beginFill(tint, alpha * (0.6 + Math.random() * 0.3));
        gfx.drawCircle(x + Math.cos(a) * dist, y + Math.sin(a) * dist, r);
        gfx.endFill();
    }
}

function _drawMomentumStreak(gfx, x, y, size, speed, angle, tint, alpha) {
    const streakLen = size * 1.5 + speed * 4;
    const headWidth = size * 0.7;

    const perpX = Math.cos(angle + Math.PI / 2);
    const perpY = Math.sin(angle + Math.PI / 2);
    const tipX = x + Math.cos(angle) * streakLen;
    const tipY = y + Math.sin(angle) * streakLen;

    gfx.beginFill(tint, alpha * 0.7);
    gfx.moveTo(x + perpX * headWidth, y + perpY * headWidth);
    gfx.lineTo(tipX, tipY);
    gfx.lineTo(x - perpX * headWidth, y - perpY * headWidth);
    gfx.closePath();
    gfx.endFill();

    if (speed > 1 && Math.random() > 0.4) {
        const tendrilAngle = angle + (Math.random() - 0.5) * 0.6;
        const tendrilLen = streakLen * (0.4 + Math.random() * 0.4);
        const tendrilWidth = headWidth * 0.3;
        const tendrilTipX = x + Math.cos(tendrilAngle) * tendrilLen;
        const tendrilTipY = y + Math.sin(tendrilAngle) * tendrilLen;
        const tpx = Math.cos(tendrilAngle + Math.PI / 2);
        const tpy = Math.sin(tendrilAngle + Math.PI / 2);

        gfx.beginFill(tint, alpha * 0.5);
        gfx.moveTo(x + tpx * tendrilWidth, y + tpy * tendrilWidth);
        gfx.lineTo(tendrilTipX, tendrilTipY);
        gfx.lineTo(x - tpx * tendrilWidth, y - tpy * tendrilWidth);
        gfx.closePath();
        gfx.endFill();
    }

    const dropCount = Math.floor(speed * 0.5) + 1;
    for (let i = 0; i < dropCount; i++) {
        const ahead = streakLen + size * (1 + Math.random() * 3);
        const drift = (Math.random() - 0.5) * size * 2;
        const dropX = x + Math.cos(angle) * ahead + perpX * drift;
        const dropY = y + Math.sin(angle) * ahead + perpY * drift;
        const dropR = size * (0.1 + Math.random() * 0.2);
        gfx.beginFill(tint, alpha * (0.4 + Math.random() * 0.3));
        gfx.drawCircle(dropX, dropY, dropR);
        gfx.endFill();
    }
}

function _initLayers() {
    if (_renderTexture) return;

    const dims = canvas?.dimensions;
    if (!dims) return;

    _rtOrigin = { x: dims.sceneX ?? 0, y: dims.sceneY ?? 0 };
    const rtW = dims.sceneWidth ?? dims.width ?? 4000;
    const rtH = dims.sceneHeight ?? dims.height ?? 3000;

    _renderTexture = PIXI.RenderTexture.create({
        width: rtW,
        height: rtH,
        resolution: 1
    });

    _decalSprite = new PIXI.Sprite(_renderTexture);
    _decalSprite.name = "ionrift-bloodshed-decals";
    _decalSprite.position.set(_rtOrigin.x, _rtOrigin.y);
    _decalSprite.eventMode = "none";

    // PrimaryCanvasGroup sorts children by elevation and sortLayer (TILES = 300, TOKENS = 500).
    // Placing decals at sortLayer 350 keeps stains above floor tiles and beneath token meshes.
    _decalSprite.elevation = 0;
    _decalSprite.sortLayer = 350;
    _decalSprite.sort = 999999;
    _decalSprite.zIndex = 0;

    _flightLayer = new PIXI.Graphics();
    _flightLayer.name = "ionrift-bloodshed-flight";
    _flightLayer.eventMode = "none";
    _flightLayer.elevation = 0;
    _flightLayer.sortLayer = 700;
    _flightLayer.sort = 0;
    _flightLayer.zIndex = 100;

    const parent = canvas.primary ?? canvas.stage;
    if (!parent) return;

    const tokenLayer = canvas.tokens;
    if (tokenLayer && parent === canvas.stage && typeof parent.getChildIndex === "function") {
        const idx = parent.getChildIndex(tokenLayer);
        parent.addChildAt(_decalSprite, Math.max(0, idx));
        parent.addChild(_flightLayer);
    } else {
        parent.addChildAt?.(_decalSprite, 0) ?? parent.addChild(_decalSprite);
        parent.addChild(_flightLayer);
        if (typeof parent.sortChildren === "function") parent.sortChildren();
    }
}
