/**
 * FlightAndDecalBaker: renders in-flight droplets/slices/shrapnel each frame
 * and bakes landed particle/slice batches into the scene decal RenderTextures.
 */

import {
    MAX_STAMPS_PER_SCENE,
    MAX_ACTIVE_SHORE_RUNOFFS
} from "../../data/constants.mjs";
import {
    enforceTokenBoundary,
    createWaterPlumeSpec,
    createShoreRunoffSpec
} from "../../models/SplatterParticle.mjs";
import {
    ensureGraphicsCompat,
    drawGroundSmearGfx,
    drawBluntCraterPuddleGfx,
    drawShrapnelShardGfx,
    drawGrowingSliceGfx
} from "../SplatterRenderer.mjs";
import { createSeededRng } from "../../utils/prng.mjs";
import {
    splatterState,
    _activeParticles,
    _activeSlices,
    _activeShoreRunoffs,
    _now,
    _renderToTexture,
    _enqueueWaterPlume,
    _enqueueShoreRunoff
} from "./SplatterLayerState.mjs";

export function _renderFlightLayer() {
    const _flightLayer = splatterState.flightLayer;
    const _flightPoolLayer = splatterState.flightPoolLayer;
    if (!_flightLayer || _flightLayer.destroyed || ("geometry" in _flightLayer && !_flightLayer.geometry)) return;
    ensureGraphicsCompat(_flightLayer);
    _flightLayer.clear();
    if (_flightPoolLayer && !_flightPoolLayer.destroyed && (!("geometry" in _flightPoolLayer) || _flightPoolLayer.geometry)) {
        ensureGraphicsCompat(_flightPoolLayer);
        _flightPoolLayer.clear();
        _flightLayer._poolGfx = _flightPoolLayer;
    }

    // 1. Render growing floor slices, exit jets, or animated impact puddles & smears
    for (const s of _activeSlices) {
        const prog = s.currentProgress ?? 0;
        if (prog <= 0) continue;
        const clampedP = Math.min(1, prog);

        if (s.animKind === "puddle") {
            const ox = s.originX ?? s.x;
            const oy = s.originY ?? s.y;
            if (clampedP < 0.50) {
                const tf = clampedP / 0.50;
                const gx = ox + (s.x - ox) * tf;
                const gy = oy + (s.y - oy) * tf;
                const arcZ = Math.sin(tf * Math.PI) * Math.min(28, 10 + s.r * 2.1);
                const globR = Math.max(1.8, s.r * (0.42 + 0.16 * Math.sin(tf * Math.PI)));
                _flightLayer.beginFill(0x000000, 0.24);
                _flightLayer.drawCircle(gx, gy, globR * 0.72);
                _flightLayer.endFill();
                _flightLayer.beginFill(s.palette?.primary ?? 0x7A0912, 0.95);
                _flightLayer.drawCircle(gx, gy - arcZ * 0.85, globR);
                _flightLayer.endFill();
                if (s.palette?.bright) {
                    _flightLayer.beginFill(s.palette.bright, 0.82);
                    _flightLayer.drawCircle(gx, gy - arcZ * 0.85 - globR * 0.15, globR * 0.50);
                    _flightLayer.endFill();
                }
            } else {
                const ts = (clampedP - 0.50) / 0.50;
                const ease = 1 - Math.pow(1 - ts, 2.2);
                drawBluntCraterPuddleGfx(
                    _flightLayer,
                    s.x,
                    s.y,
                    s.r * (0.30 + 0.70 * ease),
                    s.angle,
                    s.palette,
                    createSeededRng(s.seed || 101)
                );
            }
            continue;
        }

        if (s.animKind === "smear") {
            const ox = s.originX ?? s.x;
            const oy = s.originY ?? s.y;
            const smearColor = s.palette?.primary ?? s.color ?? 0x7A0912;
            if (clampedP < 0.50) {
                const tf = clampedP / 0.50;
                const gx = ox + (s.x - ox) * tf;
                const gy = oy + (s.y - oy) * tf;
                const arcZ = Math.sin(tf * Math.PI) * 14;
                const dropR = Math.max(1.3, s.headR * 1.15);
                _flightLayer.beginFill(0x000000, 0.22);
                _flightLayer.drawCircle(gx, gy, dropR * 0.70);
                _flightLayer.endFill();
                _flightLayer.beginFill(smearColor, 0.95);
                _flightLayer.drawCircle(gx, gy - arcZ * 0.85, dropR);
                _flightLayer.endFill();
            } else {
                const ts = (clampedP - 0.50) / 0.50;
                const ease = 1 - Math.pow(1 - ts, 2.0);
                drawGroundSmearGfx(
                    _flightLayer,
                    s.x,
                    s.y,
                    s.headR,
                    (s.smearDist || 0) * ease,
                    s.angle,
                    smearColor,
                    1.0,
                    false
                );
            }
            continue;
        }

        drawGrowingSliceGfx(_flightLayer, s, clampedP, 0, 0);
    }

    // 2. Render airborne droplets (with vertical arc & velocity teardrop tail), ground-skid smears, or shrapnel
    for (const p of _activeParticles) {
        if (p.life < 0) continue;

        if (p.phase === "smearing") {
            const progress = Math.min(1, p.smearStep / Math.max(1, p.smearMaxSteps));
            const easeOut = 1 - Math.pow(1 - progress, 2);
            const currDist = p.fullSmear * easeOut;
            const smearColor = p.palette?.primary ?? p.color ?? p.tint;
            drawGroundSmearGfx(_flightLayer, p.touchdownX, p.touchdownY, p.size, currDist, p.moveAngle, smearColor, 1.0, false);

            const tipX = p.touchdownX + Math.cos(p.moveAngle) * currDist;
            const tipY = p.touchdownY + Math.sin(p.moveAngle) * currDist;
            const tipR = Math.max(0.45, p.size * (1.05 - progress * 0.78));
            _flightLayer.beginFill(p.palette?.bright ?? smearColor, 0.90);
            _flightLayer.drawCircle(tipX, tipY, tipR);
            _flightLayer.endFill();
            continue;
        }

        const z = typeof p.z === "number" ? Math.max(0, p.z) : 0;
        const zScale = 1 + z * 0.038;
        const r = Math.max(1.35, p.size * 1.28 * zScale);
        const airY = p.y - z * 0.85;

        if (p.isShrapnel) {
            if (z > 0.8) {
                _flightLayer.beginFill(0x000000, 0.26);
                _flightLayer.drawCircle(p.x, p.y, Math.max(0.8, p.size * 0.78));
                _flightLayer.endFill();
            }
            drawShrapnelShardGfx(_flightLayer, p.x, airY, r, p.rot || 0, p.poly, p.color ?? p.tint, p.palette, p.alpha ?? 0.96, true);
            continue;
        }

        // Ground shadow directly beneath the airborne droplet at (p.x, p.y)
        if (z > 0.8) {
            const shadowAlpha = Math.max(0.10, Math.min(0.32, 0.30 - z * 0.004));
            _flightLayer.beginFill(0x000000, shadowAlpha);
            _flightLayer.drawCircle(p.x, p.y, Math.max(0.75, p.size * 0.75));
            _flightLayer.endFill();
        }

        // Velocity-aligned airborne teardrop tail so fast flight trajectories read clearly
        const screenVx = p.vx || 0;
        const screenVy = (p.vy || 0) - (p.vz || 0) * 0.85;
        const screenSpeed = Math.hypot(screenVx, screenVy);
        const dropColor = p.color ?? p.tint;
        const dropAlpha = p.alpha ?? 0.95;

        if (screenSpeed > 0.35) {
            const ux = screenVx / screenSpeed;
            const uy = screenVy / screenSpeed;
            const nx = -uy;
            const ny = ux;
            const tailLen = Math.min(r * 4.4, Math.max(r * 1.7, screenSpeed * 2.4));
            const tailX = p.x - ux * tailLen;
            const tailY = airY - uy * tailLen;

            _flightLayer.beginFill(dropColor, dropAlpha * 0.88);
            _flightLayer.moveTo(p.x + nx * r * 0.88, airY + ny * r * 0.88);
            _flightLayer.lineTo(tailX, tailY);
            _flightLayer.lineTo(p.x - nx * r * 0.88, airY - ny * r * 0.88);
            _flightLayer.closePath();
            _flightLayer.endFill();
        }

        _flightLayer.beginFill(dropColor, dropAlpha);
        _flightLayer.drawCircle(p.x, airY, r);
        _flightLayer.endFill();

        if (p.palette?.bright) {
            _flightLayer.beginFill(p.palette.bright, 0.85);
            _flightLayer.drawCircle(p.x, airY - r * 0.15, r * 0.52);
            _flightLayer.endFill();
        }
    }
}

export function _stampDecalBatch(particles, slices = [], now = _now()) {
    if (!splatterState.renderTexture || !canvas?.app?.renderer) return;

    const dryParticles = [];

    for (const p of particles) {
        if (!p.isShrapnel && p.landedInWater && p.waterQuery) {
            enforceTokenBoundary(p);
            const plume = createWaterPlumeSpec({
                kind: "droplet",
                x: p.touchdownX ?? p.x,
                y: p.touchdownY ?? p.y,
                r: p.size,
                smearLen: p.fullSmear || 0,
                angle: p.moveAngle ?? Math.atan2(p.vy, p.vx),
                waterQuery: p.waterQuery,
                palette: p.palette,
                color: p.color ?? p.tint
            });
            _enqueueWaterPlume(plume, now);
            continue;
        }

        if (!p.isShrapnel && p.landedInSwash && p.waterQuery) {
            enforceTokenBoundary(p);
            const tx = p.touchdownX ?? p.x;
            const ty = p.touchdownY ?? p.y;
            const moveAngle = p.moveAngle ?? Math.atan2(p.vy, p.vx);
            const onWaterLip = (p.waterQuery.signedDist ?? 0) >= -6.5;
            if (onWaterLip) {
                const runSpec = createShoreRunoffSpec({
                    x: tx,
                    y: ty,
                    r: p.size,
                    angle: moveAngle,
                    waterQuery: p.waterQuery,
                    palette: p.palette,
                    color: p.color ?? p.tint,
                    delayMs: 0,
                    swashStain: {
                        kind: "smear",
                        x: tx,
                        y: ty,
                        r: p.size,
                        smearDist: p.fullSmear || 0,
                        angle: moveAngle
                    }
                });
                if (runSpec) _enqueueShoreRunoff(runSpec, now);
                continue;
            }
            if (p.size >= 1.25 && _activeShoreRunoffs.length < MAX_ACTIVE_SHORE_RUNOFFS) {
                const runSpec = createShoreRunoffSpec({
                    x: tx,
                    y: ty,
                    r: p.size,
                    angle: moveAngle,
                    waterQuery: p.waterQuery,
                    palette: p.palette,
                    color: p.color ?? p.tint,
                    delayMs: 0
                });
                if (runSpec) _enqueueShoreRunoff(runSpec, now);
            }
        }

        if (!p.isShrapnel && p.landedInRunoff && p.waterQuery && p.size >= 1.25 && _activeShoreRunoffs.length < MAX_ACTIVE_SHORE_RUNOFFS) {
            const tx = p.touchdownX ?? p.x;
            const ty = p.touchdownY ?? p.y;
            const runSpec = createShoreRunoffSpec({
                x: tx,
                y: ty,
                r: p.size,
                angle: p.moveAngle ?? Math.atan2(p.vy, p.vx),
                waterQuery: p.waterQuery,
                palette: p.palette,
                color: p.color ?? p.tint,
                delayMs: 80
            });
            if (runSpec) _enqueueShoreRunoff(runSpec, now);
        }

        dryParticles.push(p);
    }

    if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) return;
    if (!slices.length && !dryParticles.length) return;

    const renderer = canvas.app.renderer;
    const gfx = new PIXI.Graphics();
    const poolGfx = new PIXI.Graphics();
    gfx._poolGfx = poolGfx;
    let drawn = 0;
    const ox = splatterState.rtOrigin.x;
    const oy = splatterState.rtOrigin.y;

    for (const s of slices) {
        if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) break;
        if (s.animKind === "puddle") {
            drawBluntCraterPuddleGfx(
                gfx,
                s.x - ox,
                s.y - oy,
                s.r,
                s.angle,
                s.palette,
                createSeededRng(s.seed || 101)
            );
        } else if (s.animKind === "smear") {
            drawGroundSmearGfx(
                gfx,
                s.x - ox,
                s.y - oy,
                s.headR,
                s.smearDist,
                s.angle,
                s.palette?.primary ?? s.color,
                1.0,
                s.withBeads,
                null,
                createSeededRng(s.seed || 202)
            );
        } else {
            drawGrowingSliceGfx(gfx, s, 1.0, ox, oy);
        }
        splatterState.stampCount++;
        drawn++;
    }

    for (const p of dryParticles) {
        if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) break;
        _drawLandedParticleToGfx(gfx, p);
        splatterState.stampCount++;
        drawn++;
    }

    if (drawn > 0) {
        _renderToTexture(renderer, gfx, splatterState.renderTexture, false);
        if (splatterState.poolRenderTexture) {
            _renderToTexture(renderer, poolGfx, splatterState.poolRenderTexture, false);
        }
    }
    poolGfx.destroy();
    gfx.destroy();
}

export function _drawLandedParticleToGfx(gfx, p, rng = Math.random) {
    enforceTokenBoundary(p, rng);
    const ox = splatterState.rtOrigin.x;
    const oy = splatterState.rtOrigin.y;

    if (p.isShrapnel) {
        const rx = p.x - ox;
        const ry = p.y - oy;
        drawShrapnelShardGfx(gfx, rx, ry, p.size, p.rot || 0, p.poly, p.color ?? p.tint, p.palette, p.alpha ?? 0.96, false, rng);
        return;
    }

    const tx = (p.touchdownX ?? p.x) - ox;
    const ty = (p.touchdownY ?? p.y) - oy;
    const moveAngle = p.moveAngle ?? Math.atan2(p.vy, p.vx);
    const fullSmear = p.fullSmear ?? 0;
    const smearColor = p.palette?.primary ?? p.color ?? p.tint;

    drawGroundSmearGfx(gfx, tx, ty, p.size, fullSmear, moveAngle, smearColor, 1.0, fullSmear > p.size * 1.4, null, rng);
}

export function _bakeImmediateSpecs(specs, rng = Math.random) {
    if (!splatterState.renderTexture || !canvas?.app?.renderer) return;
    const gfx = new PIXI.Graphics();
    const poolGfx = new PIXI.Graphics();
    gfx._poolGfx = poolGfx;
    const drawn = _drawSpecsToGfx(gfx, specs, rng);
    if (drawn > 0) {
        _renderToTexture(canvas.app.renderer, gfx, splatterState.renderTexture, false);
        if (splatterState.poolRenderTexture) {
            _renderToTexture(canvas.app.renderer, poolGfx, splatterState.poolRenderTexture, false);
        }
    }
    poolGfx.destroy();
    gfx.destroy();
}

export function _drawSpecsToGfx(gfx, specs, rng = Math.random) {
    let drawn = 0;
    const ox = splatterState.rtOrigin.x;
    const oy = splatterState.rtOrigin.y;

    if (Array.isArray(specs.immediatePuddles)) {
        for (const pud of specs.immediatePuddles) {
            if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) break;
            const pudRng = pud.seed ? createSeededRng(pud.seed) : rng;
            drawBluntCraterPuddleGfx(gfx, pud.x - ox, pud.y - oy, pud.r, pud.angle, pud.palette, pudRng);
            splatterState.stampCount++;
            drawn++;
        }
    }

    if (Array.isArray(specs.immediateSmears)) {
        for (const sm of specs.immediateSmears) {
            if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) break;
            const smRng = sm.seed ? createSeededRng(sm.seed) : rng;
            drawGroundSmearGfx(
                gfx,
                sm.x - ox,
                sm.y - oy,
                sm.headR,
                sm.smearDist,
                sm.angle,
                sm.palette?.primary ?? sm.color,
                1.0,
                sm.withBeads,
                null,
                smRng
            );
            splatterState.stampCount++;
            drawn++;
        }
    }

    if (Array.isArray(specs.immediateShards)) {
        for (const sh of specs.immediateShards) {
            if (splatterState.stampCount >= MAX_STAMPS_PER_SCENE) break;
            drawShrapnelShardGfx(
                gfx,
                sh.x - ox,
                sh.y - oy,
                sh.radius,
                sh.rot,
                sh.poly,
                sh.color,
                sh.palette,
                sh.alpha,
                false,
                rng
            );
            splatterState.stampCount++;
            drawn++;
        }
    }

    return drawn;
}
