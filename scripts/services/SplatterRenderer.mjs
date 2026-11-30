/**
 * SplatterRenderer: pure PIXI.Graphics drawing primitives for v2 fluid ground smears,
 * 0.10s growing manga slices, blunt crater puddles, dry 3D shrapnel shards, and token wounds/scars.
 */

import {
    PALETTES,
    resolveHitWeight
} from "../data/SplatterProfiles.mjs";
import { createShrapnelPolygon } from "../models/SplatterParticle.mjs";
import {
    drawTokenOverlayMarksGfx,
    drawTokenDripGfx
} from "./renderer/TokenOverlayRenderer.mjs";
import {
    drawWaterPlumeGfx,
    interpolateRivuletHead,
    drawShoreRunoffGfx,
    drawUpperBankDryRunoffGfx,
    drawShoreSeepageGfx,
    drawShoreSeepageLinksGfx,
    evaluateShoreSeepageLinks
} from "./renderer/WaterPlumeRenderer.mjs";
import {
    drawRollingSmearGfx,
    drawRollingSmearSliceGfx
} from "./renderer/RollingSmearRenderer.mjs";

export {
    drawTokenOverlayMarksGfx,
    drawTokenDripGfx,
    drawWaterPlumeGfx,
    interpolateRivuletHead,
    drawShoreRunoffGfx,
    drawUpperBankDryRunoffGfx,
    drawShoreSeepageGfx,
    drawShoreSeepageLinksGfx,
    evaluateShoreSeepageLinks,
    drawRollingSmearGfx,
    drawRollingSmearSliceGfx
};

/**
 * Ensure PIXI 7/8 compatibility on a PIXI.Graphics instance so `beginFill`, `drawCircle`,
 * and `endFill` work identically across PIXI v7 (Foundry v11-v13), PIXI v8 (Foundry v14+),
 * and headless test mocks.
 * @param {PIXI.Graphics} gfx
 * @returns {PIXI.Graphics}
 */
export function ensureGraphicsCompat(gfx) {
    if (!gfx || typeof gfx.beginFill === "function") return gfx;
    gfx._ionriftFill = { color: 0xffffff, alpha: 1 };
    gfx.beginFill = function (color = 0xffffff, alpha = 1) {
        this._ionriftFill = { color, alpha };
        return this;
    };
    gfx.drawCircle = function (x, y, r) {
        if (typeof this.circle === "function") this.circle(x, y, r);
        return this;
    };
    gfx.endFill = function () {
        if (typeof this.fill === "function") this.fill(this._ionriftFill);
        return this;
    };
    return gfx;
}

/**
 * Shift a 24-bit RGB hex color darker (`factor < 1`) for coagulated venous pooling
 * or brighter (`factor > 1`) for fresh wet arterial highlights.
 * @param {number} hexColor
 * @param {number} factor
 * @returns {number}
 */
export function shiftBloodTone(hexColor, factor) {
    const c = Number.isFinite(hexColor) ? hexColor : 0x7A0912;
    const lift = factor > 1.0 ? Math.round((factor - 1.0) * 14) : 0;
    const r = Math.max(0, Math.min(255, Math.round(((c >> 16) & 0xFF) * factor) + lift));
    const g = Math.max(0, Math.min(255, Math.round(((c >> 8) & 0xFF) * factor) + Math.round(lift * 0.45)));
    const b = Math.max(0, Math.min(255, Math.round((c & 0xFF) * factor) + Math.round(lift * 0.55)));
    return (r << 16) | (g << 8) | b;
}

/**
 * Compute oxidized, coagulated dried battle-stain tones (`smudgeColor` and `crustColor`)
 * from a creature palette so post-heal marks read as weathered battle grime rather than fresh wounds.
 * @param {Object} [palette=PALETTES.humanoid]
 * @param {number} [rustShift=0.78]
 * @returns {{smudgeColor: number, crustColor: number, baseAlpha: number}}
 */
export function resolveDriedBloodTones(palette = PALETTES.humanoid, rustShift = 0.78) {
    const baseHex = Number.isFinite(palette?.primary) ? palette.primary : 0x9E1322;
    const r0 = (baseHex >> 16) & 0xFF;
    const g0 = (baseHex >> 8) & 0xFF;
    const b0 = baseHex & 0xFF;

    const isRedDominant = r0 > g0 * 1.4 && r0 > b0 * 1.4;
    const targetR = isRedDominant ? 0x42 : 0x2E;
    const targetG = isRedDominant ? 0x1A : 0x22;
    const targetB = isRedDominant ? 0x12 : 0x1C;
    const shift = Math.max(0, Math.min(1, isRedDominant ? rustShift : rustShift * 0.75));

    const sr = Math.max(0, Math.min(255, Math.round(r0 + (targetR - r0) * shift)));
    const sg = Math.max(0, Math.min(255, Math.round(g0 + (targetG - g0) * shift)));
    const sb = Math.max(0, Math.min(255, Math.round(b0 + (targetB - b0) * shift)));
    const smudgeColor = (sr << 16) | (sg << 8) | sb;

    const cr = Math.max(0, sr - 14);
    const cg = Math.max(0, sg - 6);
    const cb = Math.max(0, sb - 5);
    const crustColor = (cr << 16) | (cg << 8) | cb;

    return {
        smudgeColor,
        crustColor,
        baseAlpha: 0.41
    };
}

/**
 * Stamp a soft, multi-step feathered interior pooling gradient onto the pooling Graphics layer.
 * @param {PIXI.Graphics} poolGfx
 * @param {number} x
 * @param {number} y
 * @param {number} r
 * @param {number} poolColor
 * @param {number} [stepAlpha=0.045]
 */
export function drawSoftPoolBlob(poolGfx, x, y, r, poolColor, stepAlpha = 0.045) {
    if (!poolGfx || r < 1.0) return;
    ensureGraphicsCompat(poolGfx);
    const steps = [0.72, 0.54, 0.38, 0.22];
    for (let i = 0; i < steps.length; i++) {
        const sr = r * steps[i];
        if (sr < 0.35) break;
        poolGfx.beginFill(poolColor, stepAlpha);
        poolGfx.drawCircle(x, y, sr);
        poolGfx.endFill();
    }
}

/**
 * Draw a landed fluid drop or tapered ground skid smear onto a PIXI.Graphics instance.
 * @param {PIXI.Graphics} gfx
 * @param {number} x
 * @param {number} y
 * @param {number} headR
 * @param {number} smearDist
 * @param {number} angle
 * @param {number} color
 * @param {number} [alpha=0.9]
 * @param {boolean} [withBeads=true]
 * @param {Array<{distOffset: number, latOffset: number, r: number}>|null} [preBeads=null]
 * @param {() => number} [rng=Math.random]
 */
export function drawGroundSmearGfx(gfx, x, y, headR, smearDist, angle, color, alpha = 0.9, withBeads = true, preBeads = null, rng = Math.random) {
    ensureGraphicsCompat(gfx);
    const pool = gfx._poolGfx ? ensureGraphicsCompat(gfx._poolGfx) : gfx;
    const baseColor = color;
    const baseAlpha = 1.0;
    const poolColor = shiftBloodTone(baseColor, 0.26);

    gfx.beginFill(baseColor, baseAlpha);
    gfx.drawCircle(x, y, headR);
    gfx.endFill();

    if (smearDist > headR * 0.65) {
        const perp = angle + Math.PI / 2;
        const tipX = x + Math.cos(angle) * smearDist;
        const tipY = y + Math.sin(angle) * smearDist;
        const midDist = smearDist * 0.55;
        const midW = headR * 0.52;
        const mx = x + Math.cos(angle) * midDist;
        const my = y + Math.sin(angle) * midDist;
        const tipR = Math.max(0.50, headR * 0.24);

        gfx.beginFill(baseColor, baseAlpha);
        gfx.moveTo(x + Math.cos(perp) * headR * 0.94, y + Math.sin(perp) * headR * 0.94);
        gfx.lineTo(mx + Math.cos(perp) * midW, my + Math.sin(perp) * midW);
        gfx.lineTo(tipX + Math.cos(perp) * tipR, tipY + Math.sin(perp) * tipR);
        gfx.lineTo(tipX - Math.cos(perp) * tipR, tipY - Math.sin(perp) * tipR);
        gfx.lineTo(mx - Math.cos(perp) * midW, my - Math.sin(perp) * midW);
        gfx.lineTo(x - Math.cos(perp) * headR * 0.94, y - Math.sin(perp) * headR * 0.94);
        gfx.closePath();
        gfx.endFill();

        gfx.beginFill(baseColor, baseAlpha);
        gfx.drawCircle(tipX, tipY, tipR);
        gfx.endFill();

        if (headR >= 1.1) {
            drawSoftPoolBlob(pool, mx, my, midW * 0.92, poolColor, 0.036);
        }

        if (withBeads && smearDist > 4.5) {
            if (Array.isArray(preBeads)) {
                for (const b of preBeads) {
                    const bx = tipX + Math.cos(angle) * b.distOffset + Math.cos(perp) * b.latOffset;
                    const by = tipY + Math.sin(angle) * b.distOffset + Math.sin(perp) * b.latOffset;
                    const beadR = Math.min(b.r, Math.max(0.55, headR * 0.28));
                    gfx.beginFill(baseColor, baseAlpha);
                    gfx.drawCircle(bx, by, beadR);
                    gfx.endFill();
                }
            } else {
                const beads = smearDist > 12 ? 2 : 1;
                for (let b = 0; b < beads; b++) {
                    const bDist = smearDist + (1.4 + b * 2.0) + rng() * 1.8;
                    const bJitter = (rng() - 0.5) * 1.0;
                    const bx = x + Math.cos(angle) * bDist + Math.cos(perp) * bJitter;
                    const by = y + Math.sin(angle) * bDist + Math.sin(perp) * bJitter;
                    const br = Math.max(0.45, Math.min(1.1, headR * (0.24 - b * 0.07)));
                    gfx.beginFill(baseColor, baseAlpha);
                    gfx.drawCircle(bx, by, br);
                    gfx.endFill();
                }
            }
        }
    }

    drawSoftPoolBlob(
        pool,
        x + Math.cos(angle) * headR * 0.06,
        y + Math.sin(angle) * headR * 0.06,
        headR,
        poolColor,
        0.045
    );
}

/**
 * Draw a concussive blunt crater puddle with radial finger splashes onto a PIXI.Graphics instance.
 * @param {PIXI.Graphics} gfx
 * @param {number} x
 * @param {number} y
 * @param {number} r
 * @param {number} angle
 * @param {Object} palette
 * @param {() => number} [rng=Math.random]
 */
export function drawBluntCraterPuddleGfx(gfx, x, y, r, angle, palette = PALETTES.humanoid, rng = Math.random) {
    ensureGraphicsCompat(gfx);
    const pool = gfx._poolGfx ? ensureGraphicsCompat(gfx._poolGfx) : gfx;
    const baseColor = palette.primary;
    const poolColor = shiftBloodTone(baseColor, 0.26);

    const fingers = 5 + Math.floor(rng() * 4);
    for (let d = 0; d < fingers; d++) {
        const da = angle + (rng() - 0.5) * Math.PI * 1.5;
        const dist = r * (0.75 + rng() * 0.55);
        const dx = x + Math.cos(da) * dist;
        const dy = y + Math.sin(da) * dist;
        const dr = Math.max(0.85, r * (0.15 + rng() * 0.16));
        drawGroundSmearGfx(gfx, dx, dy, dr, dr * (1.8 + rng() * 1.4), da, baseColor, 1.0, true, null, rng);
    }

    const subLobes = 5 + Math.floor(rng() * 3);
    for (let i = 0; i < subLobes; i++) {
        const la = angle + (rng() - 0.5) * Math.PI * 1.6;
        const ld = i === 0 ? 0 : r * (0.3 + rng() * 0.55);
        const lr = i === 0 ? r : r * (0.42 + rng() * 0.45);
        const lx = x + Math.cos(la) * ld;
        const ly = y + Math.sin(la) * ld;

        gfx.beginFill(baseColor, 1.0);
        gfx.drawCircle(lx, ly, lr);
        gfx.endFill();

        drawSoftPoolBlob(pool, lx, ly, lr, poolColor, 0.045);
    }

    drawSoftPoolBlob(pool, x, y, r * 0.88, poolColor, 0.055);
}

/**
 * Draw a discrete angular 3D solid shrapnel shard or bone splinter onto a PIXI.Graphics instance.
 * @param {PIXI.Graphics} gfx
 * @param {number} x
 * @param {number} y
 * @param {number} radius
 * @param {number} rot
 * @param {Array<{x: number, y: number}>|null} poly
 * @param {number} color
 * @param {Object} palette
 * @param {number} [alpha=0.96]
 * @param {boolean} [isAirborne=false]
 * @param {() => number} [rng=Math.random]
 */
export function drawShrapnelShardGfx(gfx, x, y, radius, rot, poly, color, palette = PALETTES.construct, alpha = 0.96, isAirborne = false, rng = Math.random) {
    ensureGraphicsCompat(gfx);
    const pts = poly || createShrapnelPolygon(radius, palette.dryKind, "chunk", rng);
    if (!pts.length) return;

    const cos = Math.cos(rot);
    const sin = Math.sin(rot);

    if (!isAirborne) {
        const sx = x + 1.2;
        const sy = y + 1.5;
        gfx.beginFill(0x000000, alpha * 0.78);
        for (let i = 0; i < pts.length; i++) {
            const rx = sx + pts[i].x * cos - pts[i].y * sin;
            const ry = sy + pts[i].x * sin + pts[i].y * cos;
            if (i === 0) gfx.moveTo(rx, ry);
            else gfx.lineTo(rx, ry);
        }
        gfx.closePath();
        gfx.endFill();
    }

    gfx.beginFill(color, alpha);
    for (let i = 0; i < pts.length; i++) {
        const rx = x + pts[i].x * cos - pts[i].y * sin;
        const ry = y + pts[i].x * sin + pts[i].y * cos;
        if (i === 0) gfx.moveTo(rx, ry);
        else gfx.lineTo(rx, ry);
    }
    gfx.closePath();
    gfx.endFill();

    if (pts.length >= 3 && radius >= 1.1) {
        const facetColor = palette.dryKind === "skeleton" ? palette.bright : palette.mid;
        const facetAlpha = alpha * (palette.dryKind === "skeleton" ? 0.55 : 0.72);
        const p0x = x + pts[0].x * cos - pts[0].y * sin;
        const p0y = y + pts[0].x * sin + pts[0].y * cos;
        const p1x = x + pts[1].x * cos - pts[1].y * sin;
        const p1y = y + pts[1].x * sin + pts[1].y * cos;
        const p2x = x + (pts[2].x * 0.2) * cos - (pts[2].y * 0.2) * sin;
        const p2y = y + (pts[2].x * 0.2) * sin + (pts[2].y * 0.2) * cos;

        gfx.beginFill(facetColor, facetAlpha);
        gfx.moveTo(p0x, p0y);
        gfx.lineTo(p1x, p1y);
        gfx.lineTo(p2x, p2y);
        gfx.closePath();
        gfx.endFill();
    }
}

/**
 * Draw a jagged structural scratch or bone fracture line onto a token overlay PIXI.Graphics.
 * @param {PIXI.Graphics} gfx
 * @param {number} sx
 * @param {number} sy
 * @param {number} ex
 * @param {number} ey
 * @param {number} maxHalfWidth
 * @param {Object} palette
 * @param {() => number} [rng=Math.random]
 */
export function drawTokenScratchLineGfx(gfx, sx, sy, ex, ey, maxHalfWidth, palette = PALETTES.construct, rng = Math.random) {
    ensureGraphicsCompat(gfx);
    const dx = ex - sx;
    const dy = ey - sy;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;

    const k1x = sx + dx * 0.33 + nx * (rng() - 0.5) * 2.2;
    const k1y = sy + dy * 0.33 + ny * (rng() - 0.5) * 2.2;
    const k2x = sx + dx * 0.67 + nx * (rng() - 0.5) * 2.2;
    const k2y = sy + dy * 0.67 + ny * (rng() - 0.5) * 2.2;

    const glintColor = palette.glint ?? palette.bright;
    gfx.beginFill(glintColor, 0.52);
    gfx.moveTo(sx + nx * 0.4, sy + ny * 0.4);
    gfx.lineTo(k1x + nx * (maxHalfWidth * 0.8 + 0.9), k1y + ny * (maxHalfWidth * 0.8 + 0.9));
    gfx.lineTo(k2x + nx * (maxHalfWidth * 0.8 + 0.9), k2y + ny * (maxHalfWidth * 0.8 + 0.9));
    gfx.lineTo(ex + nx * 0.4, ey + ny * 0.4);
    gfx.lineTo(k2x + nx * (maxHalfWidth * 0.8 + 0.1), k2y + ny * (maxHalfWidth * 0.8 + 0.1));
    gfx.lineTo(k1x + nx * (maxHalfWidth * 0.8 + 0.1), k1y + ny * (maxHalfWidth * 0.8 + 0.1));
    gfx.closePath();
    gfx.endFill();

    gfx.beginFill(palette.dark, 0.96);
    gfx.moveTo(sx, sy);
    gfx.lineTo(k1x + nx * maxHalfWidth * 0.85, k1y + ny * maxHalfWidth * 0.85);
    gfx.lineTo(k2x + nx * maxHalfWidth * 0.95, k2y + ny * maxHalfWidth * 0.95);
    gfx.lineTo(ex, ey);
    gfx.lineTo(k2x - nx * maxHalfWidth * 0.70, k2y - ny * maxHalfWidth * 0.70);
    gfx.lineTo(k1x - nx * maxHalfWidth * 0.65, k1y - ny * maxHalfWidth * 0.65);
    gfx.closePath();
    gfx.endFill();
}

/**
 * Render a growing manga floor slice, piercing exit jet, or trail drag smear at `progress` in [0, 1].
 * @param {PIXI.Graphics} gfx
 * @param {Object} sliceSpec
 * @param {number} [progress=1.0]
 * @param {number} [offsetX=0]
 * @param {number} [offsetY=0]
 */
export function drawGrowingSliceGfx(gfx, sliceSpec, progress = 1.0, offsetX = 0, offsetY = 0) {
    ensureGraphicsCompat(gfx);
    const pool = gfx._poolGfx ? ensureGraphicsCompat(gfx._poolGfx) : gfx;
    const pts = sliceSpec.spinePts;
    if (!pts || pts.length < 2) return;

    const total = pts.length - 1;
    const clampedP = Math.max(0.02, Math.min(1.0, progress));
    const exactIdx = clampedP * total;
    const segIdx = Math.max(0, Math.min(total - 1, Math.floor(exactIdx)));
    const maxIdx = segIdx + 1;
    const frac = exactIdx - segIdx;

    const pA = pts[segIdx];
    const pB = pts[maxIdx];
    const tipX = (pA.x + (pB.x - pA.x) * frac) - offsetX;
    const tipY = (pA.y + (pB.y - pA.y) * frac) - offsetY;
    const isBluntWallTip = Boolean(sliceSpec.wallClipped && !sliceSpec.waterClipped && clampedP >= 0.85);
    const tipW = isBluntWallTip ? (pA.w + (pB.w - pA.w) * frac) : 0;

    const bodyColor = sliceSpec.palette?.primary ?? sliceSpec.color ?? 0x7A0912;
    const poolColor = shiftBloodTone(bodyColor, 0.26);

    if (Array.isArray(sliceSpec.satellites)) {
        for (const sat of sliceSpec.satellites) {
            if (sat.t > clampedP) continue;
            const localP = clampedP >= 1 ? 1.0 : Math.min(1, (clampedP - sat.t) / Math.max(0.12, 1 - sat.t));

            if (sat.kind === "dot") {
                const dr = sat.r * (0.5 + 0.5 * localP);
                const dx = sat.x - offsetX;
                const dy = sat.y - offsetY;
                gfx.beginFill(bodyColor, 1.0);
                gfx.drawCircle(dx, dy, dr);
                gfx.endFill();
                drawSoftPoolBlob(pool, dx, dy, dr, poolColor, 0.042);
            } else if (sat.kind === "smear") {
                drawGroundSmearGfx(
                    gfx,
                    sat.x - offsetX,
                    sat.y - offsetY,
                    sat.headR,
                    sat.smearLen * localP,
                    sat.angle,
                    bodyColor,
                    1.0,
                    localP > 0.75,
                    sat.preBeads
                );
            }
        }
    }

    gfx.beginFill(bodyColor, 1.0);
    gfx.moveTo(pts[0].lx - offsetX, pts[0].ly - offsetY);
    for (let i = 1; i <= segIdx; i++) {
        const frontTaper = (clampedP < 1 && !isBluntWallTip) ? Math.min(1, (clampedP - pts[i].t) * 6.0) : 1.0;
        const w = pts[i].w * Math.max(0.1, frontTaper);
        gfx.lineTo((pts[i].x + pts[i].nx * w) - offsetX, (pts[i].y + pts[i].ny * w) - offsetY);
    }
    if (isBluntWallTip) {
        gfx.lineTo(tipX + pB.nx * tipW, tipY + pB.ny * tipW);
        gfx.lineTo(tipX - pB.nx * tipW, tipY - pB.ny * tipW);
    } else {
        gfx.lineTo(tipX, tipY);
    }
    for (let i = segIdx; i >= 0; i--) {
        const frontTaper = (clampedP < 1 && !isBluntWallTip) ? Math.min(1, (clampedP - pts[i].t) * 6.0) : 1.0;
        const w = pts[i].w * Math.max(0.1, frontTaper);
        gfx.lineTo((pts[i].x - pts[i].nx * w) - offsetX, (pts[i].y - pts[i].ny * w) - offsetY);
    }
    gfx.closePath();
    gfx.endFill();

    const spineBands = [0.66, 0.44, 0.24];
    for (let b = 0; b < spineBands.length; b++) {
        const wf = spineBands[b];
        pool.beginFill(poolColor, 0.052);
        pool.moveTo(pts[0].x - offsetX, pts[0].y - offsetY);
        for (let i = 1; i <= segIdx; i++) {
            const frontTaper = (clampedP < 1 && !isBluntWallTip) ? Math.min(1, (clampedP - pts[i].t) * 6.0) : 1.0;
            const w = pts[i].w * Math.max(0.1, frontTaper) * wf;
            pool.lineTo((pts[i].x + pts[i].nx * w) - offsetX, (pts[i].y + pts[i].ny * w) - offsetY);
        }
        if (isBluntWallTip) {
            pool.lineTo(tipX + pB.nx * tipW * wf, tipY + pB.ny * tipW * wf);
            pool.lineTo(tipX - pB.nx * tipW * wf, tipY - pB.ny * tipW * wf);
        } else {
            pool.lineTo(tipX, tipY);
        }
        for (let i = segIdx; i >= 1; i--) {
            const frontTaper = (clampedP < 1 && !isBluntWallTip) ? Math.min(1, (clampedP - pts[i].t) * 6.0) : 1.0;
            const w = pts[i].w * Math.max(0.1, frontTaper) * wf;
            pool.lineTo((pts[i].x - pts[i].nx * w) - offsetX, (pts[i].y - pts[i].ny * w) - offsetY);
        }
        pool.closePath();
        pool.endFill();
    }

    if (clampedP >= 0.85 && Array.isArray(sliceSpec.shoreMenisci) && sliceSpec.shoreMenisci.length > 0) {
        const menScale = Math.min(1, (clampedP - 0.85) / 0.15);
        for (const m of sliceSpec.shoreMenisci) {
            const mx = m.x - offsetX;
            const my = m.y - offsetY;
            const r = Math.max(1.6, (m.r || 2.4) * menScale);
            const nx = m.nx ?? 1;
            const ny = m.ny ?? 0;
            const tx = m.tx ?? -ny;
            const ty = m.ty ?? nx;

            for (const step of [
                { into: 1.2, tang: 0.0, rad: r * 0.95, alpha: 0.42 },
                { into: 2.8, tang: r * 0.45, rad: r * 0.78, alpha: 0.24 },
                { into: 2.4, tang: -r * 0.35, rad: r * 0.65, alpha: 0.20 },
                { into: 4.6, tang: r * 0.85, rad: r * 0.55, alpha: 0.12 }
            ]) {
                gfx.beginFill(bodyColor, step.alpha);
                gfx.drawCircle(mx + nx * step.into + tx * step.tang, my + ny * step.into + ty * step.tang, step.rad);
                gfx.endFill();
            }
        }
    }
}

/**
 * Snap a proposed token-overlay arrival point `(targetX, targetY)` onto a visible pixel
 * of the token artwork when `isVisiblePixel` is provided.
 * @param {number} targetX
 * @param {number} targetY
 * @param {number} anchorCx
 * @param {number} anchorCy
 * @param {number} tokenRadius
 * @param {((x: number, y: number) => boolean)|null|undefined} isVisiblePixel
 * @param {() => number} [rng=Math.random]
 * @returns {{x: number, y: number, valid: boolean}}
 */
export function resolveVisibleTokenPoint(targetX, targetY, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng = Math.random) {
    if (typeof isVisiblePixel !== "function") {
        return { x: targetX, y: targetY, valid: true };
    }
    if (isVisiblePixel(targetX, targetY)) {
        return { x: targetX, y: targetY, valid: true };
    }

    const dx = anchorCx - targetX;
    const dy = anchorCy - targetY;
    const dist = Math.hypot(dx, dy);
    if (dist > 1) {
        const perpX = -dy / dist;
        const perpY = dx / dist;
        const steps = 10;
        for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            const jitter = (rng() - 0.5) * 3.0 * (1 - t * 0.5);
            const candX = targetX + dx * t + perpX * jitter;
            const candY = targetY + dy * t + perpY * jitter;
            if (isVisiblePixel(candX, candY)) {
                const nudgeT = Math.min(1, t + 0.08);
                const nudgedX = targetX + dx * nudgeT + perpX * jitter;
                const nudgedY = targetY + dy * nudgeT + perpY * jitter;
                if (isVisiblePixel(nudgedX, nudgedY)) {
                    return { x: nudgedX, y: nudgedY, valid: true };
                }
                return { x: candX, y: candY, valid: true };
            }
        }
    }

    const baseAngle = Math.atan2(targetY - anchorCy, targetX - anchorCx);
    for (let k = 0; k < 16; k++) {
        const a = baseAngle + (rng() - 0.5) * Math.PI * 1.6;
        const r = tokenRadius * (0.06 + rng() * 0.58);
        const candX = anchorCx + Math.cos(a) * r;
        const candY = anchorCy + Math.sin(a) * r;
        if (isVisiblePixel(candX, candY)) {
            return { x: candX, y: candY, valid: true };
        }
    }

    if (isVisiblePixel(anchorCx, anchorCy)) {
        return { x: anchorCx, y: anchorCy, valid: true };
    }

    return { x: targetX, y: targetY, valid: false };
}

/**
 * Render oxidized, coagulated post-heal battle grime (`dried: true`) onto a token overlay.
 * @param {PIXI.Graphics} gfx
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {Array}
 */
export function drawDriedTokenStainGfx(gfx, opts, rng = Math.random) {
    ensureGraphicsCompat(gfx);
    const {
        cx, cy,
        tokenRadius = 36,
        angle = 0,
        weightCfg = resolveHitWeight(opts),
        palette = PALETTES.humanoid,
        swingParity = 1,
        swingTheta = 0.75,
        isVisiblePixel = null,
        visibleCx = cx,
        visibleCy = cy,
        hasTransparency = false,
        priorWounds = null,
        moreBlood = false
    } = opts;

    const volumeMult = moreBlood ? 1.65 : 1.0;
    const anchorCx = Number.isFinite(visibleCx) ? visibleCx : cx;
    const anchorCy = Number.isFinite(visibleCy) ? visibleCy : cy;

    if (palette.material === "dry") {
        const cutAngle = angle + swingParity * swingTheta + (rng() - 0.5) * 0.25;
        const perp = cutAngle + Math.PI / 2;
        const flankShift = tokenRadius * (rng() - 0.5) * 0.42;
        const halfLen = tokenRadius * (0.17 + rng() * 0.12);
        const rawMidX = anchorCx + Math.cos(perp) * flankShift;
        const rawMidY = anchorCy + Math.sin(perp) * flankShift;
        const midPt = resolveVisibleTokenPoint(rawMidX, rawMidY, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
        if (midPt.valid) {
            drawTokenScratchLineGfx(
                gfx,
                midPt.x - Math.cos(cutAngle) * halfLen,
                midPt.y - Math.sin(cutAngle) * halfLen,
                midPt.x + Math.cos(cutAngle) * halfLen,
                midPt.y + Math.sin(cutAngle) * halfLen,
                1.02,
                palette,
                rng
            );
        }
        return [];
    }

    const { smudgeColor, crustColor, baseAlpha } = resolveDriedBloodTones(palette, 0.78);
    const edgeBias = 0.68;

    let baseAngle = (angle + Math.PI) + (rng() - 0.5) * 0.90;
    let targetDist;

    if (!hasTransparency) {
        const lowerAngle = (Math.PI * 0.15) + rng() * (Math.PI * 0.70);
        const normBase = Math.atan2(Math.sin(baseAngle), Math.cos(baseAngle));
        const PositiveBase = normBase < 0 ? normBase + Math.PI * 2 : normBase;
        baseAngle = PositiveBase * (1 - edgeBias) + lowerAngle * edgeBias;
        const minFaceClearR = tokenRadius * (0.25 + 0.30 * edgeBias);
        targetDist = minFaceClearR + rng() * Math.max(2, tokenRadius * 0.80 - minFaceClearR);
    } else {
        const minCrownClear = tokenRadius * (0.22 + 0.16 * edgeBias);
        targetDist = minCrownClear + rng() * (tokenRadius * 0.42);
    }

    let rawX = anchorCx + Math.cos(baseAngle) * targetDist;
    let rawY = anchorCy + Math.sin(baseAngle) * targetDist;

    if (Array.isArray(priorWounds) && priorWounds.length > 0) {
        const minSep = tokenRadius * 0.32;
        for (let i = 0; i < priorWounds.length; i++) {
            const pw = priorWounds[i];
            const dx = rawX - pw.x;
            const dy = rawY - pw.y;
            const d = Math.hypot(dx, dy);
            if (d < minSep) {
                const pushA = d > 0.5 ? Math.atan2(dy, dx) : (i * 2.39996 + 0.8);
                rawX += Math.cos(pushA) * (minSep - d + 2.0);
                rawY += Math.sin(pushA) * (minSep - d + 2.0);
            }
        }
    }

    const anchorPt = resolveVisibleTokenPoint(rawX, rawY, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
    if (!anchorPt.valid) return [];
    if (Array.isArray(priorWounds)) {
        priorWounds.push({ x: anchorPt.x, y: anchorPt.y });
    }

    const smudgeLobes = 4 + (weightCfg.mult >= 1.0 ? 1 : 0);
    for (let b = 0; b < smudgeLobes; b++) {
        const ba = baseAngle + (rng() - 0.5) * 1.45;
        const bd = rng() * (tokenRadius * 0.19);
        const lPt = resolveVisibleTokenPoint(
            anchorPt.x + Math.cos(ba) * bd,
            anchorPt.y + Math.sin(ba) * bd,
            anchorCx,
            anchorCy,
            tokenRadius,
            isVisiblePixel,
            rng
        );
        if (!lPt.valid) continue;

        const baseR = (2.5 + rng() * 2.65) * Math.max(0.75, Math.min(1.25, 0.80 + weightCfg.mult * 0.25));
        const lobeAlpha = baseAlpha * (0.41 + rng() * 0.17);

        gfx.beginFill(crustColor, lobeAlpha * 0.72);
        gfx.drawCircle(lPt.x, lPt.y, baseR * 1.32);
        gfx.endFill();

        gfx.beginFill(smudgeColor, lobeAlpha);
        gfx.drawCircle(lPt.x, lPt.y, baseR * 0.86);
        gfx.endFill();
    }

    const dryFleckCount = Math.max(7, Math.round((10 + weightCfg.mult * 5) * volumeMult));
    const faceClearCenterY = cy - tokenRadius * 0.10;
    const clearFaceR = tokenRadius * 0.34 * edgeBias;

    for (let f = 0; f < dryFleckCount; f++) {
        const fa = rng() * Math.PI * 2;
        const fd = 2.2 + Math.pow(rng(), 0.85) * (tokenRadius * 0.34);
        let fx = anchorPt.x + Math.cos(fa) * fd;
        let fy = anchorPt.y + Math.sin(fa) * fd;

        if (!hasTransparency) {
            const dfx = fx - cx;
            const dfy = fy - faceClearCenterY;
            const distFromFace = Math.hypot(dfx, dfy);
            if (distFromFace < clearFaceR && distFromFace > 0.05) {
                fx = cx + (dfx / distFromFace) * clearFaceR;
                fy = faceClearCenterY + (dfy / distFromFace) * clearFaceR;
            }
        }

        const fPt = resolveVisibleTokenPoint(fx, fy, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
        if (!fPt.valid) continue;

        const fr = 0.66 + rng() * 1.26;
        const fleckColor = (f % 2 === 0) ? crustColor : smudgeColor;
        const fleckAlpha = Math.min(0.88, baseAlpha * (0.78 + rng() * 0.34));

        gfx.beginFill(fleckColor, fleckAlpha);
        gfx.drawCircle(fPt.x, fPt.y, fr);
        if (rng() < 0.46) {
            const lobeA = rng() * Math.PI * 2;
            gfx.drawCircle(
                fPt.x + Math.cos(lobeA) * fr * 0.48,
                fPt.y + Math.sin(lobeA) * fr * 0.48,
                fr * 0.65
            );
        }
        gfx.endFill();
    }

    return [];
}
