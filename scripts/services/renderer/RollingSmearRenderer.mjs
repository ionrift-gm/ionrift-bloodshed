/**
 * RollingSmearRenderer: draws rolling smear specs onto PIXI.Graphics from their stations only.
 * `drawRollingSmearSliceGfx` draws stations and drops with `s` in `(fromS, toS]`.
 */

import {
    ensureGraphicsCompat,
    shiftBloodTone,
    drawSoftPoolBlob
} from "../SplatterRenderer.mjs";

function _quad(gfx, a, b, wa, wb, offA, offB, ox, oy, color, alpha) {
    const ax = a.x + a.nx * offA;
    const ay = a.y + a.ny * offA;
    const bx = b.x + b.nx * offB;
    const by = b.y + b.ny * offB;
    gfx.beginFill(color, alpha);
    gfx.moveTo(ax + a.nx * wa - ox, ay + a.ny * wa - oy);
    gfx.lineTo(bx + b.nx * wb - ox, by + b.ny * wb - oy);
    gfx.lineTo(bx - b.nx * wb - ox, by - b.ny * wb - oy);
    gfx.lineTo(ax - a.nx * wa - ox, ay - a.ny * wa - oy);
    gfx.closePath();
    gfx.endFill();
}

/** Quad with separate left (+normal) and right half-widths. */
function _quadLR(gfx, a, b, aL, aR, bL, bR, ox, oy, color, alpha) {
    gfx.beginFill(color, alpha);
    gfx.moveTo(a.x + a.nx * aL - ox, a.y + a.ny * aL - oy);
    gfx.lineTo(b.x + b.nx * bL - ox, b.y + b.ny * bL - oy);
    gfx.lineTo(b.x - b.nx * bR - ox, b.y - b.ny * bR - oy);
    gfx.lineTo(a.x - a.nx * aR - ox, a.y - a.ny * aR - oy);
    gfx.closePath();
    gfx.endFill();
}

/**
 * Half-disc flush with a station's edge, bulging along `dir` (+1 ahead, -1 behind).
 * Rounds full-width ends where a spot is clipped by a move boundary, so a carried spot
 * meets the previous move's end without a square seam. No overlap with the quad, so no alpha doubling.
 */
function _capLR(gfx, st, dir, left, right, ox, oy, color, alpha) {
    const tx = st.ny * dir;
    const ty = -st.nx * dir;
    const depth = (left + right) * 0.5;
    const steps = 8;
    gfx.beginFill(color, alpha);
    gfx.moveTo(st.x + st.nx * left - ox, st.y + st.ny * left - oy);
    for (let k = 1; k < steps; k++) {
        const t = (k / steps) * Math.PI;
        const side = Math.cos(t);
        const lat = side >= 0 ? left * side : right * side;
        const fwd = Math.sin(t) * depth;
        gfx.lineTo(st.x + st.nx * lat + tx * fwd - ox, st.y + st.ny * lat + ty * fwd - oy);
    }
    gfx.lineTo(st.x - st.nx * right - ox, st.y - st.ny * right - oy);
    gfx.closePath();
    gfx.endFill();
}

const CAP_MIN_W = 0.8;

function _drawDrop(gfx, d, ox, oy, color) {
    const cos = Math.cos(d.ang || 0);
    const sin = Math.sin(d.ang || 0);
    const steps = 8;
    gfx.beginFill(color, d.a);
    for (let k = 0; k < steps; k++) {
        const t = (k / steps) * Math.PI * 2;
        const ex = Math.cos(t) * d.r * (d.e || 1);
        const ey = Math.sin(t) * d.r;
        const px = d.x + ex * cos - ey * sin - ox;
        const py = d.y + ex * sin + ey * cos - oy;
        if (k === 0) gfx.moveTo(px, py);
        else gfx.lineTo(px, py);
    }
    gfx.closePath();
    gfx.endFill();
}

function _toneColor(tone, palette) {
    if (tone === "dark") return palette.dark ?? palette.primary;
    if (tone === "mid") return palette.mid ?? palette.primary;
    return palette.primary;
}

/**
 * Station pairs of every smear that fall in `(fromS, toS]`.
 */
function _collectSegments(smearSpec, fromS, toS) {
    const out = [];
    for (const spot of smearSpec.spots ?? []) {
        if (spot.igniteS > toS || spot.endS <= fromS) continue;
        const st = spot.stations;
        if (!Array.isArray(st) || st.length < 2) continue;
        for (let i = 1; i < st.length; i++) {
            const b = st[i];
            if (b.s <= fromS) continue;
            if (b.s > toS) break;
            const a = st[i - 1];
            if (a.wet || b.wet) continue;
            out.push({ spot, a, b, i, first: i === 1, last: i === st.length - 1 });
        }
    }
    return out;
}

/**
 * Paint the part of every smear between path distance `fromS` (exclusive) and `toS` (inclusive).
 * @param {PIXI.Graphics} gfx
 * @param {Object} smearSpec
 * @param {number} fromS  Use a negative value to include the start of every smear.
 * @param {number} toS
 * @param {number} [offsetX=0]
 * @param {number} [offsetY=0]
 * @returns {number} Number of segments drawn
 */
export function drawRollingSmearSliceGfx(gfx, smearSpec, fromS, toS, offsetX = 0, offsetY = 0) {
    if (!smearSpec || toS <= fromS) return 0;
    ensureGraphicsCompat(gfx);
    const pool = gfx._poolGfx ? ensureGraphicsCompat(gfx._poolGfx) : gfx;
    const palette = smearSpec.palette ?? {};
    const primary = palette.primary ?? 0x7A0912;
    const dark = palette.dark ?? shiftBloodTone(primary, -0.3);
    const poolColor = shiftBloodTone(primary, 0.22);

    const segments = _collectSegments(smearSpec, fromS, toS);

    // Two-step soft border under the body: dark halo, then a light body-colour wash
    const L = (st) => st.wl ?? st.w;
    const R = (st) => st.wr ?? st.w;
    const caps = (seg, widthMul, widthAdd, color, alpha) => {
        if (seg.first && seg.a.w >= CAP_MIN_W) {
            _capLR(gfx, seg.a, -1, L(seg.a) * widthMul + widthAdd, R(seg.a) * widthMul + widthAdd, offsetX, offsetY, color, alpha);
        }
        if (seg.last && seg.b.w >= CAP_MIN_W) {
            _capLR(gfx, seg.b, 1, L(seg.b) * widthMul + widthAdd, R(seg.b) * widthMul + widthAdd, offsetX, offsetY, color, alpha);
        }
    };

    for (const seg of segments) {
        const { a, b } = seg;
        const k = Math.min(1, Math.max(a.a, b.a) * 1.5);
        if (k * 0.12 > 0.01) {
            _quadLR(gfx, a, b, L(a) * 1.34 + 1, R(a) * 1.34 + 1, L(b) * 1.34 + 1, R(b) * 1.34 + 1, offsetX, offsetY, dark, 0.12 * k);
            caps(seg, 1.34, 1, dark, 0.12 * k);
        }
    }
    for (const seg of segments) {
        const { spot, a, b } = seg;
        const alpha = Math.min(a.a, b.a) * 0.4;
        if (alpha > 0.01) {
            _quadLR(gfx, a, b, L(a) * 1.15, R(a) * 1.15, L(b) * 1.15, R(b) * 1.15, offsetX, offsetY, _toneColor(spot.tone, palette), alpha);
            caps(seg, 1.15, 0, _toneColor(spot.tone, palette), alpha);
        }
    }

    for (const seg of segments) {
        const { spot, a, b } = seg;
        const alpha = Math.min(a.a, b.a);
        if (alpha > 0.02) {
            _quadLR(gfx, a, b, L(a), R(a), L(b), R(b), offsetX, offsetY, _toneColor(spot.tone, palette), alpha);
            caps(seg, 1, 0, _toneColor(spot.tone, palette), alpha);
        }
    }

    for (const spot of smearSpec.spots ?? []) {
        for (const d of spot.drops ?? []) {
            if (d.s <= fromS || d.s > toS) continue;
            _drawDrop(gfx, d, offsetX, offsetY, _toneColor(d.tone, palette));
        }
    }

    for (const { spot, a, b } of segments) {
        for (const lane of spot.lanes ?? []) {
            if (b.u > lane.dropU) continue;
            const fade = b.u > lane.dropU - 0.12 ? Math.max(0.2, (lane.dropU - b.u) / 0.12) : 1.0;
            const startFade = Math.min(1, Math.max(a.a, b.a) * 1.4);
            _quad(
                gfx, a, b,
                Math.max(0.3, a.w * lane.wf), Math.max(0.3, b.w * lane.wf),
                a.w * lane.off, b.w * lane.off,
                offsetX, offsetY,
                _toneColor(lane.tone, palette),
                lane.alpha * fade * startFade
            );
        }
    }

    for (const { a, b, i } of segments) {
        if (i % 4 === 0 && b.a > 0.3) {
            drawSoftPoolBlob(pool, b.x - offsetX, b.y - offsetY, b.w * 0.9, poolColor, 0.04);
        }
    }

    let drawn = segments.length;

    const restPool = smearSpec.restPool;
    if (restPool && restPool.s > fromS && restPool.s <= toS) {
        const cos = Math.cos(restPool.angle || 0);
        const sin = Math.sin(restPool.angle || 0);
        const steps = 14;
        gfx.beginFill(primary, 0.9);
        for (let k = 0; k < steps; k++) {
            const t = (k / steps) * Math.PI * 2;
            const ex = Math.cos(t) * restPool.r * 1.25;
            const ey = Math.sin(t) * restPool.r * 0.85;
            const px = restPool.x + ex * cos - ey * sin - offsetX;
            const py = restPool.y + ex * sin + ey * cos - offsetY;
            if (k === 0) gfx.moveTo(px, py);
            else gfx.lineTo(px, py);
        }
        gfx.closePath();
        gfx.endFill();
        drawSoftPoolBlob(pool, restPool.x - offsetX, restPool.y - offsetY, restPool.r, poolColor, 0.06);
        drawn++;
    }

    return drawn;
}

/**
 * Paint a whole smear (history restore and previews).
 * @param {PIXI.Graphics} gfx
 * @param {Object} smearSpec
 * @param {number} [offsetX=0]
 * @param {number} [offsetY=0]
 * @returns {number}
 */
export function drawRollingSmearGfx(gfx, smearSpec, offsetX = 0, offsetY = 0) {
    if (!smearSpec) return 0;
    return drawRollingSmearSliceGfx(gfx, smearSpec, -1, Infinity, offsetX, offsetY);
}
