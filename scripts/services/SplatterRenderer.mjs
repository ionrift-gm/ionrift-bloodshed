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
 * Stamp a soft, multi-step feathered interior pooling gradient onto the pooling Graphics layer.
 * Uses 4 concentric circles inside `[0.22r .. 0.72r]` at low per-step alpha (`~0.045`) and `0`
 * on the outer rim (`0.72r .. 1.00r`) so individual droplets have no visible inner ring while
 * overlapping splatters smoothly accumulate thicker, darker coagulated depth where they pile up.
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
 * Renders a 100% seamless unified outer silhouette (`alpha = 1.0`) so touching splatters fuse
 * into continuous liquid pools with zero sticker edges, while stamping soft feathered interior
 * pooling onto `gfx._poolGfx` so piled-up regions become visibly thicker and darker.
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
    const isBluntWallTip = Boolean(sliceSpec.wallClipped && clampedP >= 0.85);
    const tipW = isBluntWallTip ? (pA.w + (pB.w - pA.w) * frac) : 0;

    const bodyColor = sliceSpec.palette?.primary ?? sliceSpec.color ?? 0x7A0912;
    const poolColor = shiftBloodTone(bodyColor, 0.26);

    // 1. Accompanying splatter dots & smears fused seamlessly in unified base color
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

    // 2. Unified crimson outer silhouette (alpha = 1.0) so crossing slices and splatters fuse seamlessly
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

    // 3. Soft 3-step feathered interior pooling spine along the center of the slice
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
}

/**
 * Snap a proposed token-overlay arrival point `(targetX, targetY)` onto a visible pixel
 * of the token artwork when `isVisiblePixel` is provided (for top-down tokens with transparency).
 * Marches inward along the ray toward the token's visible silhouette centroid `(anchorCx, anchorCy)`
 * so outer flank hits land cleanly on the creature's body instead of floating in empty space.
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
        swingTheta = 0.75,
        isVisiblePixel = null,
        visibleCx = cx,
        visibleCy = cy,
        hasTransparency = false,
        priorWounds = null,
        moreBlood = false
    } = opts;

    const volumeMult = moreBlood ? 2.25 : 1.0;
    const impactAngle = angle + Math.PI;
    const anchorCx = Number.isFinite(visibleCx) ? visibleCx : cx;
    const anchorCy = Number.isFinite(visibleCy) ? visibleCy : cy;

    const separateFromPriorWounds = (wx, wy, minSep = tokenRadius * 0.36) => {
        if (!Array.isArray(priorWounds) || !priorWounds.length) return { x: wx, y: wy };
        let nx = wx;
        let ny = wy;
        for (let pass = 0; pass < 3; pass++) {
            for (let i = 0; i < priorWounds.length; i++) {
                const pw = priorWounds[i];
                const dx = nx - pw.x;
                const dy = ny - pw.y;
                const d = Math.hypot(dx, dy);
                if (d < minSep) {
                    const goldenA = (priorWounds.length * 2.39996) + pass * 1.1;
                    const pushA = d > 0.5 ? Math.atan2(dy, dx) : goldenA;
                    const pushDist = (minSep - d) + 2.5;
                    nx += Math.cos(pushA) * pushDist;
                    ny += Math.sin(pushA) * pushDist;
                    // Keep within a reasonable radius of anchor center
                    const dc = Math.hypot(nx - anchorCx, ny - anchorCy);
                    const maxR = tokenRadius * 0.62;
                    if (dc > maxR) {
                        nx = anchorCx + ((nx - anchorCx) / dc) * maxR;
                        ny = anchorCy + ((ny - anchorCy) / dc) * maxR;
                    }
                }
            }
        }
        return { x: nx, y: ny };
    };

    // DRY CREATURES (Constructs & Skeletons): Jagged scratches, star-cracks, and localized shatter chips
    if (palette.material === "dry") {
        const numChips = Math.max(1, Math.round(weightCfg.fleckCount * 0.55 * volumeMult));
        const dryAnchors = [];

        if (weapon === "slashing") {
            const scratchCount = weightCfg.isGraze ? 1 : Math.max(1, weightCfg.sliceCount);
            for (let s = 0; s < scratchCount; s++) {
                const cutAngle = angle + swingParity * swingTheta + (rng() - 0.5) * 0.30;
                const perp = cutAngle + Math.PI / 2;
                const latFrac = weightCfg.isGraze
                    ? swingParity * (0.32 + rng() * 0.22)
                    : ((rng() - 0.5) * 0.64 + swingParity * 0.10 * s);
                const flankShift = tokenRadius * Math.max(-0.42, Math.min(0.42, latFrac));
                const alongShift = tokenRadius * (rng() - 0.5) * 0.28;
                const halfLen = tokenRadius * (weightCfg.isGraze
                    ? (0.18 + rng() * 0.10)
                    : Math.min(0.64, (0.26 + rng() * 0.20) + weightCfg.mult * 0.12));

                const rawMidX = cx + Math.cos(perp) * flankShift + Math.cos(cutAngle) * alongShift;
                const rawMidY = cy + Math.sin(perp) * flankShift + Math.sin(cutAngle) * alongShift;
                const midPt = resolveVisibleTokenPoint(rawMidX, rawMidY, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
                if (!midPt.valid) continue;

                const sx = midPt.x - Math.cos(cutAngle) * halfLen;
                const sy = midPt.y - Math.sin(cutAngle) * halfLen;
                const ex = midPt.x + Math.cos(cutAngle) * halfLen;
                const ey = midPt.y + Math.sin(cutAngle) * halfLen;
                const scratchW = weightCfg.isGraze ? 1.25 : (1.55 + rng() * 0.65 + weightCfg.mult * 0.85);

                drawTokenScratchLineGfx(gfx, sx, sy, ex, ey, scratchW, palette, rng);
                dryAnchors.push({ kind: "line", sx, sy, ex, ey, cutAngle, perp, halfW: scratchW });
            }
        } else if (weapon === "piercing") {
            const hitAngle = impactAngle + (rng() - 0.5) * 1.10;
            const dist = tokenRadius * (weightCfg.isGraze ? (0.46 + rng() * 0.16) : (0.14 + rng() * 0.42));
            const rawP = separateFromPriorWounds(
                cx + Math.cos(hitAngle) * dist,
                cy + Math.sin(hitAngle) * dist,
                tokenRadius * 0.34
            );
            const pt = resolveVisibleTokenPoint(rawP.x, rawP.y, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
            if (pt.valid) {
                const px = pt.x;
                const py = pt.y;
                if (Array.isArray(priorWounds)) priorWounds.push({ x: px, y: py });
                const pitR = weightCfg.isGraze ? 2.1 : (3.0 + rng() * 0.95 + weightCfg.mult * 1.55);

                drawShrapnelShardGfx(gfx, px, py, pitR, rng() * Math.PI * 2, null, palette.dark, palette, 0.96, true, rng);
                // Primary deep structural breach fissure shooting inward along thrust vector
                const breachAngle = angle + (rng() - 0.5) * 0.35;
                const breachLen = tokenRadius * (weightCfg.isGraze ? 0.24 : Math.min(0.76, (0.38 + rng() * 0.18) + weightCfg.mult * 0.14));
                const bx = px + Math.cos(breachAngle) * breachLen;
                const by = py + Math.sin(breachAngle) * breachLen;
                drawTokenScratchLineGfx(gfx, px, py, bx, by, weightCfg.isGraze ? 1.35 : (1.85 + weightCfg.mult * 0.85), palette, rng);

                const rays = weightCfg.isGraze ? 3 : (4 + Math.min(4, Math.round(weightCfg.mult * 2)));
                for (let r = 0; r < rays; r++) {
                    const ra = (r / rays) * Math.PI * 2 + (rng() - 0.5) * 0.50;
                    const rLen = tokenRadius * (weightCfg.isGraze ? 0.16 : (0.20 + rng() * 0.24));
                    drawTokenScratchLineGfx(gfx, px, py, px + Math.cos(ra) * rLen, py + Math.sin(ra) * rLen, 1.30, palette, rng);
                }
                dryAnchors.push({ kind: "line", sx: px, sy: py, ex: bx, ey: by, cutAngle: breachAngle, perp: breachAngle + Math.PI / 2, halfW: pitR });
            }
        } else {
            const hitAngle = impactAngle + (rng() - 0.5) * 1.10;
            const dist = tokenRadius * (0.12 + rng() * 0.42);
            const rawP = separateFromPriorWounds(
                cx + Math.cos(hitAngle) * dist,
                cy + Math.sin(hitAngle) * dist,
                tokenRadius * 0.36
            );
            const pt = resolveVisibleTokenPoint(rawP.x, rawP.y, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
            if (pt.valid) {
                const px = pt.x;
                const py = pt.y;
                if (Array.isArray(priorWounds)) priorWounds.push({ x: px, y: py });
                const pitR = weightCfg.isGraze ? 2.2 : (3.4 + rng() * 1.0 + weightCfg.mult * 1.75);
                drawShrapnelShardGfx(gfx, px, py, pitR, rng() * Math.PI * 2, null, palette.dark, palette, 0.96, true, rng);
                const branches = weightCfg.isGraze ? 3 : (4 + Math.min(4, Math.round(weightCfg.mult * 2.0)));
                for (let b = 0; b < branches; b++) {
                    const ba = angle + ((b / branches) - 0.5) * Math.PI * 1.65 + (rng() - 0.5) * 0.45;
                    const bLen = tokenRadius * (weightCfg.isGraze ? 0.20 : (0.26 + rng() * 0.26));
                    const bend = (rng() - 0.5) * 0.55;
                    const mx = px + Math.cos(ba + bend) * (bLen * 0.52);
                    const my = py + Math.sin(ba + bend) * (bLen * 0.52);
                    const ex = px + Math.cos(ba) * bLen;
                    const ey = py + Math.sin(ba) * bLen;
                    drawTokenScratchLineGfx(gfx, px, py, mx, my, 1.65 + weightCfg.mult * 0.55, palette, rng);
                    drawTokenScratchLineGfx(gfx, mx, my, ex, ey, 1.15 + weightCfg.mult * 0.35, palette, rng);
                }
                dryAnchors.push({ kind: "point", x: px, y: py, r: pitR });
            }
        }

        for (let i = 0; i < numChips; i++) {
            let rawFx = anchorCx;
            let rawFy = anchorCy;
            let distFactor = 0.5;

            if (dryAnchors.length > 0) {
                const anc = dryAnchors[i % dryAnchors.length];
                if (anc.kind === "line") {
                    const t = 0.10 + rng() * 0.80;
                    const lx = anc.sx + (anc.ex - anc.sx) * t;
                    const ly = anc.sy + (anc.ey - anc.sy) * t;
                    const side = rng() < 0.68 ? swingParity : -swingParity;
                    distFactor = Math.pow(rng(), 0.88);
                    const perpDist = anc.halfW + 2.2 + distFactor * (tokenRadius * 0.28 + anc.halfW * 1.6);
                    rawFx = lx + Math.cos(anc.perp) * side * perpDist + Math.cos(anc.cutAngle) * (rng() - 0.5) * 5.0;
                    rawFy = ly + Math.sin(anc.perp) * side * perpDist + Math.sin(anc.cutAngle) * (rng() - 0.5) * 5.0;
                } else {
                    const ca = angle + (rng() - 0.5) * Math.PI * 1.55;
                    distFactor = Math.pow(rng(), 0.85);
                    const cDist = anc.r + 2.5 + distFactor * (tokenRadius * 0.34 + anc.r * 1.8);
                    rawFx = anc.x + Math.cos(ca) * cDist;
                    rawFy = anc.y + Math.sin(ca) * cDist;
                }
            }

            const chipPt = resolveVisibleTokenPoint(rawFx, rawFy, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
            if (!chipPt.valid) continue;

            const fx = chipPt.x;
            const fy = chipPt.y;
            const chipR = (0.80 + (1 - distFactor * 0.45) * (0.55 + rng() * 0.95)) * Math.pow(Math.max(0.35, weightCfg.mult), 0.2);

            if (rng() < 0.45) {
                const sa = angle + (rng() - 0.5) * 1.1;
                const sLen = chipR * (1.6 + rng() * 1.3);
                drawTokenScratchLineGfx(gfx, fx - Math.cos(sa) * sLen, fy - Math.sin(sa) * sLen, fx + Math.cos(sa) * sLen, fy + Math.sin(sa) * sLen, 0.78, palette, rng);
            } else {
                drawShrapnelShardGfx(gfx, fx, fy, chipR, rng() * Math.PI * 2, null, pickPaletteTone(palette, rng), palette, 0.92, true, rng);
            }
        }
        return [];
    }

    // FLUID CREATURES: Bold feature wound + clustered blood splats & drips anchored around the wound
    const pool = gfx._poolGfx ? ensureGraphicsCompat(gfx._poolGfx) : gfx;
    const baseColor = palette.primary;
    const poolColor = shiftBloodTone(baseColor, 0.26);
    const numFlecks = Math.max(1, Math.round(weightCfg.fleckCount * volumeMult));
    const tokenDrips = [];
    const maskRadius = tokenRadius * (hasTransparency ? 1.04 : 0.92);

    const addDripCandidate = (sx, sy, headR, extraDelayMs = 0, lenScale = 1.0) => {
        const dxCenter = Math.abs(sx - cx);
        const maxCircleY = hasTransparency
            ? (cy + maskRadius)
            : (dxCenter < maskRadius
                ? cy + Math.sqrt(Math.max(0, maskRadius * maskRadius - dxCenter * dxCenter))
                : sy);
        const availDown = Math.max(0, maxCircleY - (sy + headR * 0.25));
        const rawLen = (10.5 + rng() * 8.0) * Math.min(1.35, Math.max(0.80, headR / 1.35)) * lenScale;
        const dripLen = Math.min(rawLen, availDown);
        if (dripLen < 3.2) return;

        tokenDrips.push({
            sx,
            sy: sy + headR * 0.20,
            r: headR,
            dripLen,
            driftX: (rng() - 0.5) * 1.6,
            wobble: (rng() - 0.5) * 0.65,
            phase: rng() * Math.PI * 2,
            color: baseColor,
            palette,
            delayMs: 110 + rng() * 130 + extraDelayMs,
            durationMs: 2700 + rng() * 600
        });
    };

    let woundAnchor = null;

    if (weightCfg.isGraze) {
        const grazeA = impactAngle + swingParity * (0.46 + rng() * 0.24);
        const rawGx = cx + Math.cos(grazeA) * (tokenRadius * 0.52);
        const rawGy = cy + Math.sin(grazeA) * (tokenRadius * 0.52);
        const gPt = resolveVisibleTokenPoint(rawGx, rawGy, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
        if (gPt.valid) {
            const gr = 1.35 + rng() * 0.45;
            drawGroundSmearGfx(gfx, gPt.x, gPt.y, gr, gr * 1.8, angle, baseColor, 1.0, false, null, rng);
            woundAnchor = { kind: "graze", x: gPt.x, y: gPt.y, r: gr, angle };
        }
    } else if (weapon === "slashing") {
        const cutAngle = angle + swingParity * swingTheta + (rng() - 0.5) * 0.28;
        const perp = cutAngle + Math.PI / 2;
        const latFrac = (rng() - 0.5) * 0.88 + swingParity * 0.08;
        const flankShift = tokenRadius * Math.max(-0.52, Math.min(0.52, latFrac));
        const alongShift = tokenRadius * (rng() - 0.5) * 0.38;
        const halfLen = tokenRadius * Math.min(0.68, (0.30 + rng() * 0.16) + weightCfg.mult * 0.14);

        const rawMid = separateFromPriorWounds(
            cx + Math.cos(perp) * flankShift + Math.cos(cutAngle) * alongShift,
            cy + Math.sin(perp) * flankShift + Math.sin(cutAngle) * alongShift,
            tokenRadius * 0.34
        );
        const midPt = resolveVisibleTokenPoint(rawMid.x, rawMid.y, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
        if (midPt.valid) {
            const midX = midPt.x;
            const midY = midPt.y;
            if (Array.isArray(priorWounds)) priorWounds.push({ x: midX, y: midY });
            const sx = midX - Math.cos(cutAngle) * halfLen;
            const sy = midY - Math.sin(cutAngle) * halfLen;
            const ex = midX + Math.cos(cutAngle) * halfLen;
            const ey = midY + Math.sin(cutAngle) * halfLen;
            const archSign = rng() < 0.75 ? swingParity : -swingParity;
            const bx = (sx + ex) * 0.5 + Math.cos(perp) * (archSign * halfLen * (0.08 + rng() * 0.14));
            const by = (sy + ey) * 0.5 + Math.sin(perp) * (archSign * halfLen * (0.08 + rng() * 0.14));

            // Bold, unmistakable feature slash across the token portrait
            const cutHalfW = (2.35 + rng() * 0.85) + weightCfg.mult * 1.85;
            const cutSpec = buildGrowingSliceSpec({
                sx, sy, cx: bx, cy: by, ex, ey,
                maxHalfWidth: cutHalfW,
                envelopeMode: "tokenSlash",
                palette,
                mistSide: swingParity,
                includeMist: false,
                mistDensity: 0
            }, rng);
            drawGrowingSliceGfx(gfx, cutSpec, 1.0, 0, 0);

            // Fused organic blood swell beads along the slash body so the gash looks thick and visceral
            const swellCount = 2 + Math.min(3, Math.round(weightCfg.mult * 1.4));
            for (let sb = 0; sb < swellCount; sb++) {
                const st = 0.20 + (sb + 0.25 + rng() * 0.50) * (0.60 / swellCount);
                const sinv = 1 - st;
                const spx = sinv * sinv * sx + 2 * sinv * st * bx + st * st * ex;
                const spy = sinv * sinv * sy + 2 * sinv * st * by + st * st * ey;
                const localW = cutHalfW * Math.pow(Math.sin(st * Math.PI), 0.50);
                const side = rng() < 0.65 ? swingParity : -swingParity;
                const swellR = Math.max(1.1, localW * (0.62 + rng() * 0.36));
                const bxSwell = spx + Math.cos(perp) * side * localW * 0.38;
                const bySwell = spy + Math.sin(perp) * side * localW * 0.38;
                gfx.beginFill(baseColor, 1.0);
                gfx.drawCircle(bxSwell, bySwell, swellR);
                gfx.endFill();
                drawSoftPoolBlob(pool, bxSwell, bySwell, swellR, poolColor, 0.048);
            }

            woundAnchor = {
                kind: "slash",
                sx, sy, bx, by, ex, ey,
                cutAngle, perp, cutHalfW, halfLen
            };

            // Spawn 3–5 organically spaced drips weeping directly from the bold slash line
            const slashDripCount = Math.min(5, Math.max(3, Math.round(3 + weightCfg.mult * 1.2 + (rng() - 0.3))));
            for (let wd = 0; wd < slashDripCount; wd++) {
                const slotSpan = 0.74 / slashDripCount;
                let wt = Math.max(0.12, Math.min(0.88, 0.13 + (wd + 0.20 + rng() * 0.60) * slotSpan));
                let inv = 1 - wt;
                let wx = inv * inv * sx + 2 * inv * wt * bx + wt * wt * ex;
                let wy = inv * inv * sy + 2 * inv * wt * by + wt * wt * ey;

                if (typeof isVisiblePixel === "function" && !isVisiblePixel(wx, wy)) {
                    wt = 0.5 + (wt - 0.5) * 0.45;
                    inv = 1 - wt;
                    wx = inv * inv * sx + 2 * inv * wt * bx + wt * wt * ex;
                    wy = inv * inv * sy + 2 * inv * wt * by + wt * wt * ey;
                }

                const localProfile = Math.pow(Math.sin(wt * Math.PI), 0.55);
                const dripR = Math.max(0.78, (0.85 + rng() * 0.55) * (0.72 + 0.35 * localProfile));
                const lenScale = 0.76 + rng() * 0.62;
                const staggerMs = Math.round(rng() * 140);
                addDripCandidate(wx, wy + cutHalfW * localProfile * 0.32, dripR, staggerMs, lenScale);
            }
        }
    } else if (weapon === "piercing") {
        // PIERCING FEATURE MARK: Deep jagged star-puncture + long pressurized arterial spurt jet & forked side-spurt
        const hitAngle = impactAngle + (rng() - 0.5) * 1.15;
        const dist = tokenRadius * (0.20 + rng() * 0.38);
        const rawP = separateFromPriorWounds(
            cx + Math.cos(hitAngle) * dist,
            cy + Math.sin(hitAngle) * dist,
            tokenRadius * 0.36
        );
        const pt = resolveVisibleTokenPoint(rawP.x, rawP.y, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
        if (pt.valid) {
            const px = pt.x;
            const py = pt.y;
            if (Array.isArray(priorWounds)) priorWounds.push({ x: px, y: py });
            const pr = (3.0 + rng() * 0.85) + weightCfg.mult * 1.95;

            // 1. Torn 5-spike entry star-collar around the puncture
            const spikes = 5;
            const starRot = rng() * Math.PI * 2;
            gfx.beginFill(baseColor, 1.0);
            for (let k = 0; k < spikes * 2; k++) {
                const sa = starRot + (k / (spikes * 2)) * Math.PI * 2 + (rng() - 0.5) * 0.16;
                const sr = (k % 2 === 0)
                    ? pr * (1.35 + rng() * 0.38)
                    : pr * (0.70 + rng() * 0.18);
                const vx = px + Math.cos(sa) * sr;
                const vy = py + Math.sin(sa) * sr;
                if (k === 0) gfx.moveTo(vx, vy);
                else gfx.lineTo(vx, vy);
            }
            gfx.closePath();
            gfx.endFill();

            // 2. Dominant high-pressure arterial spurt jet shooting across the portrait in the thrust direction
            const toCenterAngle = Math.atan2(anchorCy - py, anchorCx - px);
            const angleDiff = Math.atan2(Math.sin(toCenterAngle - angle), Math.cos(toCenterAngle - angle));
            const spurtAngle = angle + angleDiff * 0.35 + (rng() - 0.5) * 0.28;
            const spurtPerp = spurtAngle + Math.PI / 2;
            const jetLen = tokenRadius * Math.min(0.86, (0.46 + rng() * 0.18) + weightCfg.mult * 0.16);
            const jetHalfW = (2.25 + rng() * 0.75) + weightCfg.mult * 1.65;
            const jEx = px + Math.cos(spurtAngle) * jetLen;
            const jEy = py + Math.sin(spurtAngle) * jetLen;
            const jArch = (rng() - 0.5) * jetLen * 0.14;
            const jBx = (px + jEx) * 0.5 + Math.cos(spurtPerp) * jArch;
            const jBy = (py + jEy) * 0.5 + Math.sin(spurtPerp) * jArch;

            const jetSpec = buildGrowingSliceSpec({
                sx: px, sy: py, cx: jBx, cy: jBy, ex: jEx, ey: jEy,
                maxHalfWidth: jetHalfW,
                envelopeMode: "pierce",
                palette,
                mistSide: 0,
                includeMist: false,
                mistDensity: 0
            }, rng);
            drawGrowingSliceGfx(gfx, jetSpec, 1.0, 0, 0);

            // 3. Forked secondary arterial spurt tongue branching off at an acute angle
            const forkCount = weightCfg.mult >= 1.0 ? 2 : 1;
            for (let fk = 0; fk < forkCount; fk++) {
                const forkSide = fk === 0 ? (rng() < 0.5 ? 1 : -1) : -1;
                const ft = 0.20 + fk * 0.12 + rng() * 0.10;
                const finv = 1 - ft;
                const fsx = finv * finv * px + 2 * finv * ft * jBx + ft * ft * jEx;
                const fsy = finv * finv * py + 2 * finv * ft * jBy + ft * ft * jEy;
                const forkAngle = spurtAngle + forkSide * (0.30 + rng() * 0.24);
                const forkLen = jetLen * (0.46 + rng() * 0.20);
                const fex = fsx + Math.cos(forkAngle) * forkLen;
                const fey = fsy + Math.sin(forkAngle) * forkLen;
                const forkSpec = buildGrowingSliceSpec({
                    sx: fsx, sy: fsy,
                    cx: (fsx + fex) * 0.5, cy: (fsy + fey) * 0.5,
                    ex: fex, ey: fey,
                    maxHalfWidth: jetHalfW * (0.52 + rng() * 0.14),
                    envelopeMode: "pierce",
                    palette,
                    mistSide: forkSide,
                    includeMist: false,
                    mistDensity: 0
                }, rng);
                drawGrowingSliceGfx(gfx, forkSpec, 1.0, 0, 0);
            }

            // 4. Feathered puncture cavity pooling at the entry point
            drawSoftPoolBlob(pool, px, py, pr * 1.08, poolColor, 0.065);

            woundAnchor = {
                kind: "piercing",
                x: px, y: py, r: pr,
                sx: px, sy: py, bx: jBx, by: jBy, ex: jEx, ey: jEy,
                spurtAngle, spurtPerp, jetHalfW, jetLen
            };

            // Weeping drips from both the entry puncture and along the arterial spurt jet
            addDripCandidate(px, py + pr * 0.25, Math.max(0.95, pr * 0.52), 20, 0.95 + rng() * 0.42);
            const jetDrips = 2 + Math.min(2, Math.floor(weightCfg.mult));
            for (let jd = 0; jd < jetDrips; jd++) {
                let jt = 0.24 + (jd + 0.2 + rng() * 0.6) * (0.58 / jetDrips);
                let jinv = 1 - jt;
                let jwx = jinv * jinv * px + 2 * jinv * jt * jBx + jt * jt * jEx;
                let jwy = jinv * jinv * py + 2 * jinv * jt * jBy + jt * jt * jEy;
                if (typeof isVisiblePixel === "function" && !isVisiblePixel(jwx, jwy)) {
                    jt *= 0.45;
                    jinv = 1 - jt;
                    jwx = jinv * jinv * px + 2 * jinv * jt * jBx + jt * jt * jEx;
                    jwy = jinv * jinv * py + 2 * jinv * jt * jBy + jt * jt * jEy;
                }
                const dripR = Math.max(0.75, jetHalfW * (0.36 + rng() * 0.20) * (1 - jt * 0.35));
                addDripCandidate(jwx, jwy, dripR, 55 + jd * 45 + Math.round(rng() * 50), 0.72 + rng() * 0.50);
            }
        }
    } else {
        // BLUDGEONING FEATURE MARK: Massive central crush pool + 4–6 club-tipped radial shockwave splash arms
        const hitAngle = impactAngle + (rng() - 0.5) * 1.15;
        const dist = tokenRadius * (0.10 + rng() * 0.38);
        const rawP = separateFromPriorWounds(
            cx + Math.cos(hitAngle) * dist,
            cy + Math.sin(hitAngle) * dist,
            tokenRadius * 0.38
        );
        const pt = resolveVisibleTokenPoint(rawP.x, rawP.y, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
        if (pt.valid) {
            const px = pt.x;
            const py = pt.y;
            if (Array.isArray(priorWounds)) priorWounds.push({ x: px, y: py });
            const br = (4.2 + rng() * 1.1) + weightCfg.mult * 2.25;

            // 1. 4–6 club-tipped radial shockwave arms bursting outward from the crush center
            const armCount = 4 + Math.min(2, Math.floor(weightCfg.mult * 0.9 + rng() * 0.6));
            const armTips = [];
            for (let aIdx = 0; aIdx < armCount; aIdx++) {
                const isBackSplash = aIdx === armCount - 1;
                const slot = aIdx / Math.max(1, armCount - 1);
                const armAngle = isBackSplash
                    ? (impactAngle + (rng() - 0.5) * 0.95)
                    : (angle + (slot - 0.5) * Math.PI * 1.38 + (rng() - 0.5) * 0.28);
                const armPerp = armAngle + Math.PI / 2;
                const armLen = isBackSplash
                    ? (br * 0.65 + tokenRadius * (0.16 + rng() * 0.12))
                    : (br * 0.75 + tokenRadius * ((0.24 + rng() * 0.16) + weightCfg.mult * 0.10));
                const armHalfW = (1.85 + rng() * 0.65) + weightCfg.mult * 1.25;

                const aEx = px + Math.cos(armAngle) * armLen;
                const aEy = py + Math.sin(armAngle) * armLen;
                const aArch = (rng() - 0.5) * armLen * 0.15;
                const aBx = (px + aEx) * 0.5 + Math.cos(armPerp) * aArch;
                const aBy = (py + aEy) * 0.5 + Math.sin(armPerp) * aArch;

                const armSpec = buildGrowingSliceSpec({
                    sx: px, sy: py, cx: aBx, cy: aBy, ex: aEx, ey: aEy,
                    maxHalfWidth: armHalfW,
                    envelopeMode: "bluntArm",
                    palette,
                    mistSide: 0,
                    includeMist: false,
                    mistDensity: 0
                }, rng);
                drawGrowingSliceGfx(gfx, armSpec, 1.0, 0, 0);

                // Bulbous club center at t = 0.78 for drip attachment
                const bt = 0.76;
                const binv = 1 - bt;
                const bulbX = binv * binv * px + 2 * binv * bt * aBx + bt * bt * aEx;
                const bulbY = binv * binv * py + 2 * binv * bt * aBy + bt * bt * aEy;
                armTips.push({ x: bulbX, y: bulbY, r: armHalfW * 0.85, len: armLen });
            }

            // 2. Heavy irregular central crush hematoma pool over the hub
            drawBluntCraterPuddleGfx(gfx, px, py, br, hitAngle, palette, rng);

            woundAnchor = { kind: "bludgeoning", x: px, y: py, r: br, hitAngle, armTips };

            // 3. Weeping drips from both the central crush hematoma and the swollen radial club tips
            const craterDrips = 2;
            for (let cd = 0; cd < craterDrips; cd++) {
                const ox = (cd - 0.5) * br * (0.55 + rng() * 0.30);
                const candX = px + ox;
                const candY = py + br * 0.25;
                const dripX = (typeof isVisiblePixel === "function" && !isVisiblePixel(candX, candY)) ? px : candX;
                addDripCandidate(dripX, candY, Math.max(0.88, br * (0.30 + rng() * 0.12)), cd * 45 + Math.round(rng() * 50), 0.85 + rng() * 0.50);
            }
            const armDripCount = Math.min(3, armTips.length);
            for (let ad = 0; ad < armDripCount; ad++) {
                const tip = armTips[ad];
                let dX = tip.x;
                let dY = tip.y;
                if (typeof isVisiblePixel === "function" && !isVisiblePixel(dX, dY)) {
                    dX = (px + tip.x) * 0.5;
                    dY = (py + tip.y) * 0.5;
                }
                addDripCandidate(dX, dY, Math.max(0.75, tip.r * 0.46), 65 + ad * 45 + Math.round(rng() * 55), 0.72 + rng() * 0.48);
            }
        }
    }

    // Loosened, stratified spot clustering around the feature wound with anti-stacking separation
    let satelliteDripsSpawned = 0;
    const maxSatelliteDrips = weightCfg.isGraze ? 1 : (weightCfg.mult >= 1.0 ? 3 : 2);
    const weightScale = Math.pow(Math.max(0.35, weightCfg.mult), 0.24);
    const placedSpots = [];

    for (let i = 0; i < numFlecks; i++) {
        let rawFx;
        let rawFy;
        let distFactor = 0.5; // 0 = inner ring around wound, 1 = outer spray reach
        const slotFrac = (i + 0.18 + rng() * 0.64) / Math.max(1, numFlecks);

        if (woundAnchor?.kind === "slash") {
            const isFollowThrough = rng() < 0.25;
            const t = isFollowThrough
                ? (0.76 + rng() * 0.36)
                : (-0.04 + slotFrac * 1.08 + (rng() - 0.5) * 0.14);
            const clampedT = Math.max(0, Math.min(1, t));
            const inv = 1 - clampedT;
            const qx = inv * inv * woundAnchor.sx + 2 * inv * clampedT * woundAnchor.bx + clampedT * clampedT * woundAnchor.ex;
            const qy = inv * inv * woundAnchor.sy + 2 * inv * clampedT * woundAnchor.by + clampedT * clampedT * woundAnchor.ey;

            const tx = 2 * inv * (woundAnchor.bx - woundAnchor.sx) + 2 * clampedT * (woundAnchor.ex - woundAnchor.bx);
            const ty = 2 * inv * (woundAnchor.by - woundAnchor.sy) + 2 * clampedT * (woundAnchor.ey - woundAnchor.by);
            const tLen = Math.hypot(tx, ty) || 1;
            const ux = tx / tLen;
            const uy = ty / tLen;
            const nx = -uy;
            const ny = ux;

            const localW = woundAnchor.cutHalfW * Math.pow(Math.sin(clampedT * Math.PI), 0.50);
            const side = (i % 3 === 0 ? -swingParity : swingParity) * (rng() < 0.85 ? 1 : -1);
            distFactor = Math.pow(rng(), 0.85);
            const maxSpread = isFollowThrough
                ? (tokenRadius * 0.42 + woundAnchor.cutHalfW * 2.2)
                : (tokenRadius * 0.34 + woundAnchor.cutHalfW * 1.8);
            const perpDist = localW + 2.6 + distFactor * maxSpread;
            const alongJitter = isFollowThrough && t > 1.0
                ? (t - 1.0) * woundAnchor.halfLen * 0.85
                : (rng() - 0.5) * (6.5 + distFactor * 8.5);

            rawFx = qx + nx * side * perpDist + ux * alongJitter;
            rawFy = qy + ny * side * perpDist + uy * alongJitter;
        } else if (woundAnchor?.kind === "piercing") {
            const alongJet = rng() < 0.65;
            distFactor = Math.pow(rng(), 0.85);
            if (alongJet && typeof woundAnchor.ex === "number") {
                const jt = Math.max(0, Math.min(1, slotFrac * 1.05 + (rng() - 0.5) * 0.16));
                const jinv = 1 - jt;
                const qx = jinv * jinv * woundAnchor.sx + 2 * jinv * jt * woundAnchor.bx + jt * jt * woundAnchor.ex;
                const qy = jinv * jinv * woundAnchor.sy + 2 * jinv * jt * woundAnchor.by + jt * jt * woundAnchor.ey;
                const side = (i % 2 === 0 ? 1 : -1);
                const perpDist = woundAnchor.jetHalfW + 3.0 + distFactor * (tokenRadius * 0.32 + woundAnchor.jetHalfW * 1.8);
                rawFx = qx + Math.cos(woundAnchor.spurtPerp) * side * perpDist + Math.cos(woundAnchor.spurtAngle) * (rng() - 0.5) * 6.0;
                rawFy = qy + Math.sin(woundAnchor.spurtPerp) * side * perpDist + Math.sin(woundAnchor.spurtAngle) * (rng() - 0.5) * 6.0;
            } else {
                const colA = slotFrac * Math.PI * 2 + (rng() - 0.5) * 0.55;
                const colDist = woundAnchor.r + 3.2 + distFactor * (tokenRadius * 0.34 + woundAnchor.r * 1.6);
                rawFx = woundAnchor.x + Math.cos(colA) * colDist;
                rawFy = woundAnchor.y + Math.sin(colA) * colDist;
            }
        } else if (woundAnchor?.kind === "bludgeoning") {
            const isBurst = rng() < 0.42;
            distFactor = Math.pow(rng(), 0.82);
            const burstA = isBurst
                ? (angle + (rng() - 0.5) * 1.25)
                : (angle + (slotFrac - 0.5) * Math.PI * 1.80 + (rng() - 0.5) * 0.42);
            const maxClusterR = isBurst
                ? (tokenRadius * 0.48 + woundAnchor.r * 1.8)
                : (tokenRadius * 0.36 + woundAnchor.r * 1.4);
            const cDist = woundAnchor.r + 4.2 + distFactor * maxClusterR;
            rawFx = woundAnchor.x + Math.cos(burstA) * cDist;
            rawFy = woundAnchor.y + Math.sin(burstA) * cDist;
        } else if (woundAnchor?.kind === "graze") {
            distFactor = Math.pow(rng(), 0.88);
            const ga = angle + (slotFrac - 0.5) * 1.35 + (rng() - 0.5) * 0.35;
            const gDist = 2.6 + distFactor * (tokenRadius * 0.24 + 5.5);
            rawFx = woundAnchor.x + Math.cos(ga) * gDist;
            rawFy = woundAnchor.y + Math.sin(ga) * gDist;
        } else {
            const baseA = impactAngle + (slotFrac - 0.5) * 1.35;
            distFactor = Math.pow(rng(), 0.88);
            const dist = tokenRadius * (0.16 + distFactor * 0.42);
            rawFx = anchorCx + Math.cos(baseA) * dist;
            rawFy = anchorCy + Math.sin(baseA) * dist;
        }

        // Larger organic blots sit in the inner/mid zone; smaller crisp droplets sit on the outer edge
        const isMicro = distFactor > 0.58 || rng() < 0.44;
        const proximityScale = Math.max(0.55, 1.12 - distFactor * 0.48);
        const r = isMicro
            ? (0.68 + rng() * 0.90) * proximityScale
            : (1.15 + rng() * 1.40) * weightScale * proximityScale;

        // Anti-stacking separation so spots never pile directly on top of each other
        for (let pass = 0; pass < 2; pass++) {
            for (let pIdx = 0; pIdx < placedSpots.length; pIdx++) {
                const prev = placedSpots[pIdx];
                const dx = rawFx - prev.x;
                const dy = rawFy - prev.y;
                const d = Math.hypot(dx, dy);
                const minSep = r + prev.r + 2.2;
                if (d < minSep) {
                    const pushA = d > 0.05 ? Math.atan2(dy, dx) : (i * 2.39996);
                    const pushDist = minSep - d + 0.6;
                    rawFx += Math.cos(pushA) * pushDist;
                    rawFy += Math.sin(pushA) * pushDist;
                }
            }
        }

        const fleckPt = resolveVisibleTokenPoint(rawFx, rawFy, anchorCx, anchorCy, tokenRadius, isVisiblePixel, rng);
        if (!fleckPt.valid) continue;

        let fx = fleckPt.x;
        let fy = fleckPt.y;
        for (let pIdx = 0; pIdx < placedSpots.length; pIdx++) {
            const prev = placedSpots[pIdx];
            const dx = fx - prev.x;
            const dy = fy - prev.y;
            const d = Math.hypot(dx, dy);
            const minSep = r + prev.r + 1.8;
            if (d < minSep) {
                const pushA = d > 0.05 ? Math.atan2(dy, dx) : (i * 2.39996);
                const candX = fx + Math.cos(pushA) * (minSep - d + 0.5);
                const candY = fy + Math.sin(pushA) * (minSep - d + 0.5);
                if (typeof isVisiblePixel !== "function" || isVisiblePixel(candX, candY)) {
                    fx = candX;
                    fy = candY;
                }
            }
        }
        placedSpots.push({ x: fx, y: fy, r });

        if (isMicro) {
            gfx.beginFill(baseColor, 1.0);
            gfx.drawCircle(fx, fy, r);
            gfx.endFill();
            drawSoftPoolBlob(pool, fx, fy, r, poolColor, 0.040);
        } else {
            // Organic multi-lobe blood blot fused seamlessly with soft feathered center pooling
            gfx.beginFill(baseColor, 1.0);
            gfx.drawCircle(fx, fy, r);
            const lobeA = rng() * Math.PI * 2;
            gfx.drawCircle(fx + Math.cos(lobeA) * r * 0.42, fy + Math.sin(lobeA) * r * 0.42, r * (0.58 + rng() * 0.22));
            gfx.endFill();

            drawSoftPoolBlob(pool, fx, fy, r, poolColor, 0.048);

            if (satelliteDripsSpawned < maxSatelliteDrips && distFactor < 0.55 && r >= 1.22 && rng() < 0.55) {
                satelliteDripsSpawned++;
                addDripCandidate(fx, fy, r, 50 + Math.round(rng() * 110), 0.72 + rng() * 0.50);
            }
        }
    }

    if (!opts.animateDrips) {
        for (const drip of tokenDrips) {
            drawTokenDripGfx(gfx, drip, 1.0);
        }
    }

    return tokenDrips;
}

/**
 * Render a single portrait blood drip creeping downward (`+Y`) at eased `progress` in [0, 1].
 * @param {PIXI.Graphics} gfx
 * @param {Object} drip
 * @param {number} [progress=1.0]
 */
export function drawTokenDripGfx(gfx, drip, progress = 1.0) {
    ensureGraphicsCompat(gfx);
    const pool = gfx._poolGfx ? ensureGraphicsCompat(gfx._poolGfx) : gfx;
    const clampedP = Math.max(0, Math.min(1, progress));
    if (clampedP <= 0.01) return;

    const easeP = 1 - Math.pow(1 - clampedP, 1.38);
    const currLen = drip.dripLen * easeP;
    if (currLen < 0.35) return;

    const sx = drip.sx;
    const sy = drip.sy;
    const midP = easeP * 0.52;
    const mx = sx + drip.driftX * midP + Math.sin(midP * Math.PI * 1.4 + drip.phase) * drip.wobble * 0.6;
    const my = sy + currLen * 0.52;
    const tipX = sx + drip.driftX * easeP + Math.sin(easeP * Math.PI * 1.4 + drip.phase) * drip.wobble;
    const tipY = sy + currLen;

    const w0 = Math.max(0.60, drip.r * 0.50);
    const wMid = Math.max(0.42, drip.r * 0.32);
    const wTip = Math.max(0.36, drip.r * 0.25);
    const beadR = Math.max(0.52, drip.r * (0.42 + 0.08 * Math.sin(easeP * Math.PI)));

    const color = drip.palette?.primary ?? drip.color ?? 0x7A0912;
    const poolColor = shiftBloodTone(color, 0.26);

    gfx.beginFill(color, 1.0);
    gfx.moveTo(sx - w0, sy);
    gfx.lineTo(mx - wMid, my);
    gfx.lineTo(tipX - wTip, tipY);
    gfx.lineTo(tipX + wTip, tipY);
    gfx.lineTo(mx + wMid, my);
    gfx.lineTo(sx + w0, sy);
    gfx.closePath();
    gfx.endFill();

    gfx.beginFill(color, 1.0);
    gfx.drawCircle(tipX, tipY, beadR);
    gfx.endFill();

    drawSoftPoolBlob(pool, tipX, tipY, beadR, poolColor, 0.050);
}
