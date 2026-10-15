/**
 * SplatterRenderer: pure PIXI.Graphics drawing primitives for v2 fluid ground smears,
 * 0.10s growing manga slices, blunt crater puddles, dry 3D shrapnel shards, and token wounds/scars.
 */

import {
    PALETTES,
    pickPaletteTone,
    resolveHitWeight
} from "../data/SplatterProfiles.mjs";
import {
    createShrapnelPolygon,
    buildGrowingSliceSpec
} from "../models/SplatterParticle.mjs";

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
    gfx.beginFill(color, alpha);
    gfx.drawCircle(x, y, headR);
    gfx.endFill();

    if (smearDist > headR * 0.65) {
        const perp = angle + Math.PI / 2;
        const tipX = x + Math.cos(angle) * smearDist;
        const tipY = y + Math.sin(angle) * smearDist;
        const midDist = smearDist * 0.55;
        const midW = headR * 0.42;
        const mx = x + Math.cos(angle) * midDist;
        const my = y + Math.sin(angle) * midDist;

        gfx.beginFill(color, alpha);
        gfx.moveTo(x + Math.cos(perp) * headR * 0.92, y + Math.sin(perp) * headR * 0.92);
        gfx.lineTo(mx + Math.cos(perp) * midW, my + Math.sin(perp) * midW);
        gfx.lineTo(tipX, tipY);
        gfx.lineTo(mx - Math.cos(perp) * midW, my - Math.sin(perp) * midW);
        gfx.lineTo(x - Math.cos(perp) * headR * 0.92, y - Math.sin(perp) * headR * 0.92);
        gfx.closePath();
        gfx.endFill();

        const tipR = Math.max(0.35, headR * 0.16);
        gfx.beginFill(color, alpha);
        gfx.drawCircle(tipX, tipY, tipR);
        gfx.endFill();

        if (withBeads && smearDist > 4.5) {
            if (Array.isArray(preBeads)) {
                for (const b of preBeads) {
                    const bx = tipX + Math.cos(angle) * b.distOffset + Math.cos(perp) * b.latOffset;
                    const by = tipY + Math.sin(angle) * b.distOffset + Math.sin(perp) * b.latOffset;
                    gfx.beginFill(color, alpha);
                    gfx.drawCircle(bx, by, b.r);
                    gfx.endFill();
                }
            } else {
                const beads = smearDist > 12 ? 2 : 1;
                for (let b = 0; b < beads; b++) {
                    const bDist = smearDist + (1.5 + b * 2.2) + rng() * 2.0;
                    const bJitter = (rng() - 0.5) * 1.1;
                    const bx = x + Math.cos(angle) * bDist + Math.cos(perp) * bJitter;
                    const by = y + Math.sin(angle) * bDist + Math.sin(perp) * bJitter;
                    const br = Math.max(0.45, headR * (0.28 - b * 0.08));
                    gfx.beginFill(color, alpha);
                    gfx.drawCircle(bx, by, br);
                    gfx.endFill();
                }
            }
        }
    }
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
    const subLobes = 5 + Math.floor(rng() * 3);
    for (let i = 0; i < subLobes; i++) {
        const la = angle + (rng() - 0.5) * Math.PI * 1.6;
        const ld = i === 0 ? 0 : r * (0.3 + rng() * 0.55);
        const lr = i === 0 ? r : r * (0.4 + rng() * 0.45);
        const lx = x + Math.cos(la) * ld;
        const ly = y + Math.sin(la) * ld;
        const lobeColor = i === 0
            ? palette.primary
            : (i % 2 === 1 ? palette.mid : palette.primary);

        gfx.beginFill(lobeColor, 0.90);
        gfx.drawCircle(lx, ly, lr);
        gfx.endFill();
    }
    gfx.beginFill(palette.dark, 0.78);
    gfx.drawCircle(x, y, r * 0.48);
    gfx.endFill();

    const fingers = 5 + Math.floor(rng() * 4);
    for (let d = 0; d < fingers; d++) {
        const da = angle + (rng() - 0.5) * Math.PI * 1.5;
        const dist = r * (0.8 + rng() * 0.55);
        const dx = x + Math.cos(da) * dist;
        const dy = y + Math.sin(da) * dist;
        const dr = Math.max(0.85, r * (0.14 + rng() * 0.16));
        drawGroundSmearGfx(gfx, dx, dy, dr, dr * (1.8 + rng() * 1.4), da, pickPaletteTone(palette, rng), 0.84, true, null, rng);
    }
}

/**
 * Draw a discrete angular 3D solid shrapnel shard or bone splinter (with world-space drop shadow
 * and internal 3D bevel facet) onto a PIXI.Graphics instance.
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

    // 1. World-space angular drop shadow on floor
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

    // 2. Primary solid fragment body
    gfx.beginFill(color, alpha);
    for (let i = 0; i < pts.length; i++) {
        const rx = x + pts[i].x * cos - pts[i].y * sin;
        const ry = y + pts[i].x * sin + pts[i].y * cos;
        if (i === 0) gfx.moveTo(rx, ry);
        else gfx.lineTo(rx, ry);
    }
    gfx.closePath();
    gfx.endFill();

    // 3. Internal 3D bevel facet plane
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

    // 1. Metallic/bone rim glint along upper edge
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

    // 2. Dark recessed gouge core tapered to sharp points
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
    const pts = sliceSpec.spinePts;
    if (!pts || pts.length < 2) return;

    const total = pts.length - 1;
    const clampedP = Math.max(0.02, Math.min(1.0, progress));
    const exactIdx = clampedP * total;
    const maxIdx = Math.max(1, Math.min(total, Math.floor(exactIdx)));
    const frac = exactIdx - Math.floor(exactIdx);

    const pA = pts[maxIdx - 1];
    const pB = pts[maxIdx];
    const tipX = (pA.x + (pB.x - pA.x) * frac) - offsetX;
    const tipY = (pA.y + (pB.y - pA.y) * frac) - offsetY;

    // 1. Dark base under-stroke
    gfx.beginFill(sliceSpec.palette.dark, 0.88);
    gfx.moveTo(pts[0].lx - offsetX, pts[0].ly - offsetY);
    for (let i = 1; i < maxIdx; i++) {
        const frontTaper = clampedP < 1 ? Math.min(1, (clampedP - pts[i].t) * 6.0) : 1.0;
        const w = pts[i].w * Math.max(0.1, frontTaper);
        gfx.lineTo((pts[i].x + pts[i].nx * w) - offsetX, (pts[i].y + pts[i].ny * w) - offsetY);
    }
    gfx.lineTo(tipX, tipY);
    for (let i = maxIdx - 1; i >= 0; i--) {
        const frontTaper = clampedP < 1 ? Math.min(1, (clampedP - pts[i].t) * 6.0) : 1.0;
        const w = pts[i].w * Math.max(0.1, frontTaper);
        gfx.lineTo((pts[i].x - pts[i].nx * w) - offsetX, (pts[i].y - pts[i].ny * w) - offsetY);
    }
    gfx.closePath();
    gfx.endFill();

    // 2. Primary arterial crimson core
    gfx.beginFill(sliceSpec.palette.primary, 0.94);
    gfx.moveTo(pts[0].x - offsetX, pts[0].y - offsetY);
    for (let i = 1; i < maxIdx; i++) {
        const frontTaper = clampedP < 1 ? Math.min(1, (clampedP - pts[i].t) * 6.0) : 1.0;
        const w = pts[i].w * Math.max(0.1, frontTaper);
        gfx.lineTo((pts[i].x + pts[i].nx * w * 0.85) - offsetX, (pts[i].y + pts[i].ny * w * 0.85) - offsetY);
    }
    gfx.lineTo(tipX, tipY);
    for (let i = maxIdx - 1; i >= 1; i--) {
        const frontTaper = clampedP < 1 ? Math.min(1, (clampedP - pts[i].t) * 6.0) : 1.0;
        const w = pts[i].w * Math.max(0.1, frontTaper);
        gfx.lineTo((pts[i].x - pts[i].nx * w * 0.55) - offsetX, (pts[i].y - pts[i].ny * w * 0.55) - offsetY);
    }
    gfx.closePath();
    gfx.endFill();

    // 3. Accompanying splatter dots & smears along `t`
    if (Array.isArray(sliceSpec.satellites)) {
        for (const sat of sliceSpec.satellites) {
            if (sat.t > clampedP) continue;
            const localP = clampedP >= 1 ? 1.0 : Math.min(1, (clampedP - sat.t) / Math.max(0.12, 1 - sat.t));

            if (sat.kind === "dot") {
                gfx.beginFill(sat.color, sat.alpha);
                gfx.drawCircle(sat.x - offsetX, sat.y - offsetY, sat.r * (0.5 + 0.5 * localP));
                gfx.endFill();
            } else if (sat.kind === "smear") {
                drawGroundSmearGfx(
                    gfx,
                    sat.x - offsetX,
                    sat.y - offsetY,
                    sat.headR,
                    sat.smearLen * localP,
                    sat.angle,
                    sat.color,
                    sat.alpha,
                    localP > 0.75,
                    sat.preBeads
                );
            }
        }
    }
}

/**
 * Draw token wounds/flecks (fluid creatures) OR battle scratches/fractures (dry constructs & skeletons)
 * onto a token's local overlay PIXI.Graphics centered at `(cx, cy)`.
 * @param {PIXI.Graphics} gfx
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 */
export function drawTokenOverlayMarksGfx(gfx, opts, rng = Math.random) {
    ensureGraphicsCompat(gfx);
    const {
        cx, cy,
        tokenRadius = 36,
        angle = 0,
        weapon = "slashing",
        weightCfg = resolveHitWeight(opts),
        palette = PALETTES.humanoid,
        swingParity = 1,
        swingTheta = 0.75
    } = opts;

    const impactAngle = angle + Math.PI;

    // DRY CREATURES (Constructs & Skeletons): Jagged scratches, star-cracks, and shatter fissures
    if (palette.material === "dry") {
        const numChips = Math.max(1, Math.round(weightCfg.fleckCount * 0.55));

        if (weapon === "slashing") {
            const scratchCount = weightCfg.isGraze ? 1 : Math.max(1, weightCfg.sliceCount);
            for (let s = 0; s < scratchCount; s++) {
                const cutAngle = angle + swingParity * swingTheta + (rng() - 0.5) * 0.35;
                const perp = cutAngle + Math.PI / 2;
                const latFrac = weightCfg.isGraze
                    ? swingParity * (0.35 + rng() * 0.30)
                    : ((rng() - 0.5) * 0.96 + swingParity * 0.10 * s);
                const flankShift = tokenRadius * Math.max(-0.58, Math.min(0.58, latFrac));
                const alongShift = tokenRadius * (rng() - 0.5) * 0.42;
                const halfLen = tokenRadius * (weightCfg.isGraze
                    ? (0.16 + rng() * 0.10)
                    : Math.min(0.60, (0.20 + rng() * 0.24) + weightCfg.mult * 0.10));

                const midX = cx + Math.cos(perp) * flankShift + Math.cos(cutAngle) * alongShift;
                const midY = cy + Math.sin(perp) * flankShift + Math.sin(cutAngle) * alongShift;
                const sx = midX - Math.cos(cutAngle) * halfLen;
                const sy = midY - Math.sin(cutAngle) * halfLen;
                const ex = midX + Math.cos(cutAngle) * halfLen;
                const ey = midY + Math.sin(cutAngle) * halfLen;

                drawTokenScratchLineGfx(gfx, sx, sy, ex, ey, weightCfg.isGraze ? 0.95 : (1.1 + rng() * 0.5 + weightCfg.mult * 0.55), palette, rng);
            }
        } else if (weapon === "piercing") {
            const hitAngle = impactAngle + (rng() - 0.5) * 1.15;
            const dist = tokenRadius * (weightCfg.isGraze ? (0.58 + rng() * 0.20) : (0.14 + rng() * 0.50));
            const px = cx + Math.cos(hitAngle) * dist;
            const py = cy + Math.sin(hitAngle) * dist;
            const pitR = weightCfg.isGraze ? 1.5 : (1.8 + rng() * 0.7 + weightCfg.mult * 0.9);

            drawShrapnelShardGfx(gfx, px, py, pitR, rng() * Math.PI * 2, null, palette.dark, palette, 0.96, true, rng);
            const rays = weightCfg.isGraze ? 2 : (3 + Math.min(4, Math.round(weightCfg.mult * 2)));
            for (let r = 0; r < rays; r++) {
                const ra = (r / rays) * Math.PI * 2 + (rng() - 0.5) * 0.55;
                const rLen = tokenRadius * (weightCfg.isGraze ? 0.15 : (0.16 + rng() * 0.24));
                drawTokenScratchLineGfx(gfx, px, py, px + Math.cos(ra) * rLen, py + Math.sin(ra) * rLen, 0.95, palette, rng);
            }
        } else {
            const hitAngle = impactAngle + (rng() - 0.5) * 1.10;
            const dist = tokenRadius * (0.20 + rng() * 0.46);
            const px = cx + Math.cos(hitAngle) * dist;
            const py = cy + Math.sin(hitAngle) * dist;
            const branches = weightCfg.isGraze ? 2 : (3 + Math.min(4, Math.round(weightCfg.mult * 2.0)));
            for (let b = 0; b < branches; b++) {
                const ba = angle + (rng() - 0.5) * 1.5;
                const bLen = tokenRadius * (weightCfg.isGraze ? 0.18 : (0.22 + rng() * 0.30));
                const bend = (rng() - 0.5) * 0.45;
                const mx = px + Math.cos(ba + bend) * (bLen * 0.52);
                const my = py + Math.sin(ba + bend) * (bLen * 0.52);
                const ex = px + Math.cos(ba) * bLen;
                const ey = py + Math.sin(ba) * bLen;
                drawTokenScratchLineGfx(gfx, px, py, mx, my, 1.15, palette, rng);
                drawTokenScratchLineGfx(gfx, mx, my, ex, ey, 0.85, palette, rng);
            }
        }

        for (let i = 0; i < numChips; i++) {
            const baseA = (rng() < 0.65 ? impactAngle : angle) + (rng() - 0.5) * (weightCfg.isGraze ? 0.55 : Math.PI * 1.25);
            const radialFrac = weightCfg.isGraze
                ? (0.72 + rng() * 0.18)
                : (0.22 + Math.pow(rng(), 0.75) * 0.62);
            const dist = tokenRadius * radialFrac;
            const fx = cx + Math.cos(baseA) * dist;
            const fy = cy + Math.sin(baseA) * dist;
            const chipR = (0.85 + rng() * 1.2) * Math.pow(Math.max(0.35, weightCfg.mult), 0.2);

            if (rng() < 0.5) {
                const sa = angle + (rng() - 0.5) * 1.2;
                const sLen = chipR * (1.8 + rng() * 1.5);
                drawTokenScratchLineGfx(gfx, fx - Math.cos(sa) * sLen, fy - Math.sin(sa) * sLen, fx + Math.cos(sa) * sLen, fy + Math.sin(sa) * sLen, 0.75, palette, rng);
            } else {
                drawShrapnelShardGfx(gfx, fx, fy, chipR, rng() * Math.PI * 2, null, pickPaletteTone(palette, rng), palette, 0.92, true, rng);
            }
        }
        return;
    }

    // FLUID CREATURES: Wound cut/puncture/bruise + blood flecks across token interior
    const numFlecks = Math.max(1, Math.round(weightCfg.fleckCount));

    if (!weightCfg.isGraze) {
        if (weapon === "slashing") {
            const cutAngle = angle + swingParity * swingTheta + (rng() - 0.5) * 0.25;
            const perp = cutAngle + Math.PI / 2;
            const latFrac = (rng() - 0.5) * 0.88 + swingParity * 0.08;
            const flankShift = tokenRadius * Math.max(-0.55, Math.min(0.55, latFrac));
            const alongShift = tokenRadius * (rng() - 0.5) * 0.38;
            const halfLen = tokenRadius * Math.min(0.60, (0.22 + rng() * 0.20) + weightCfg.mult * 0.12);

            const midX = cx + Math.cos(perp) * flankShift + Math.cos(cutAngle) * alongShift;
            const midY = cy + Math.sin(perp) * flankShift + Math.sin(cutAngle) * alongShift;
            const sx = midX - Math.cos(cutAngle) * halfLen;
            const sy = midY - Math.sin(cutAngle) * halfLen;
            const ex = midX + Math.cos(cutAngle) * halfLen;
            const ey = midY + Math.sin(cutAngle) * halfLen;
            const archSign = rng() < 0.75 ? swingParity : -swingParity;
            const bx = (sx + ex) * 0.5 + Math.cos(perp) * (archSign * halfLen * (0.08 + rng() * 0.16));
            const by = (sy + ey) * 0.5 + Math.sin(perp) * (archSign * halfLen * (0.08 + rng() * 0.16));

            const cutSpec = buildGrowingSliceSpec({
                sx, sy, cx: bx, cy: by, ex, ey,
                maxHalfWidth: (1.2 + rng() * 0.6) + weightCfg.mult * 1.15,
                palette,
                mistSide: swingParity,
                includeMist: false,
                mistDensity: 0
            }, rng);
            drawGrowingSliceGfx(gfx, cutSpec, 1.0, 0, 0);
        } else if (weapon === "piercing") {
            const hitAngle = impactAngle + (rng() - 0.5) * 1.15;
            const dist = tokenRadius * (0.15 + rng() * 0.50);
            const px = cx + Math.cos(hitAngle) * dist;
            const py = cy + Math.sin(hitAngle) * dist;
            const pr = (1.5 + rng() * 0.6) + weightCfg.mult * 1.35;
            const dripAngle = Math.PI / 2 + (rng() - 0.5) * 0.55;

            drawGroundSmearGfx(gfx, px, py, pr, pr * (1.8 + rng() * 1.6), dripAngle, palette.primary, 0.9, true, null, rng);
        } else {
            const hitAngle = impactAngle + (rng() - 0.5) * 1.15;
            const dist = tokenRadius * (0.22 + rng() * 0.46);
            const px = cx + Math.cos(hitAngle) * dist;
            const py = cy + Math.sin(hitAngle) * dist;
            drawBluntCraterPuddleGfx(gfx, px, py, (1.8 + rng() * 0.8) + weightCfg.mult * 1.6, hitAngle, palette, rng);
        }
    }

    for (let i = 0; i < numFlecks; i++) {
        const baseA = (rng() < 0.6 ? impactAngle : angle) + (rng() - 0.5) * (weightCfg.isGraze ? 0.55 : Math.PI * 1.25);
        const radialFrac = weightCfg.isGraze
            ? (0.68 + rng() * 0.22)
            : (0.16 + Math.pow(rng(), 0.75) * 0.68);
        const dist = tokenRadius * radialFrac;
        const fx = cx + Math.cos(baseA) * dist;
        const fy = cy + Math.sin(baseA) * dist;

        const isMicro = rng() < 0.55;
        const r = isMicro
            ? (0.65 + rng() * 1.2)
            : (1.1 + rng() * 1.7) * Math.pow(Math.max(0.3, weightCfg.mult), 0.25);

        if (isMicro) {
            gfx.beginFill(pickPaletteTone(palette, rng), 0.78 + rng() * 0.2);
            gfx.drawCircle(fx, fy, r);
            gfx.endFill();
        } else {
            drawGroundSmearGfx(gfx, fx, fy, r, r * (1.8 + rng() * 1.4), angle + (rng() - 0.5) * 0.5, pickPaletteTone(palette, rng), 0.84, false, null, rng);
        }
    }
}
