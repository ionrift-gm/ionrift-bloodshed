import {
    evaluateWaterPlumeAtProgress,
    evaluateShoreSeepageAtProgress,
    evaluateShoreSeepageLinks
} from "../../models/WaterlinePlume.mjs";
import {
    ensureGraphicsCompat,
    shiftBloodTone,
    drawSoftPoolBlob
} from "../SplatterRenderer.mjs";

const RIVULET_POOL_SPACING = 12;

/**
 * Render an in-water blood plume/ribbon onto the transient water graphics layer at `progress` in [0, 1].
 * @param {PIXI.Graphics} gfx
 * @param {Object} plume
 * @param {number} [progress=0.25]
 * @param {number} [offsetX=0]
 * @param {number} [offsetY=0]
 */
export function drawWaterPlumeGfx(gfx, plume, progress = 0.25, offsetX = 0, offsetY = 0) {
    if (!gfx || !plume) return;
    ensureGraphicsCompat(gfx);

    const state = evaluateWaterPlumeAtProgress(plume, progress);
    const { points, coreAlpha, haloAlpha, ringProgress, ringAlpha } = state;
    if (!points.length || (coreAlpha <= 0.004 && haloAlpha <= 0.004)) return;

    const baseColor = plume.palette?.primary ?? plume.color ?? 0x7A0912;
    const brightColor = plume.palette?.bright ?? shiftBloodTone(baseColor, 1.24);
    const darkColor = plume.palette?.dark ?? shiftBloodTone(baseColor, 0.42);

    if (ringProgress < 1.0 && ringAlpha > 0.008) {
        const p0 = points[0];
        const rx = p0.x - offsetX;
        const ry = p0.y - offsetY;
        const outerR = Math.max(1.8, p0.r * (0.95 + ringProgress * 2.25));
        gfx.beginFill(brightColor, ringAlpha * 0.55);
        gfx.drawCircle(rx, ry, outerR);
        gfx.endFill();
    }

    if (haloAlpha > 0.005) {
        for (let i = 0; i < points.length; i++) {
            const pt = points[i];
            const nodeAlpha = haloAlpha * (0.58 - 0.18 * pt.s);
            if (nodeAlpha <= 0.004) continue;
            const px = pt.x - offsetX;
            const py = pt.y - offsetY;

            gfx.beginFill(brightColor, nodeAlpha * 0.48);
            gfx.drawCircle(px, py, pt.haloR * 1.18);
            gfx.endFill();

            gfx.beginFill(baseColor, nodeAlpha * 0.76);
            gfx.drawCircle(px, py, pt.haloR * 0.78);
            gfx.endFill();

            if (i > 0) {
                const prev = points[i - 1];
                const midX = (prev.x + pt.x) * 0.5 - offsetX;
                const midY = (prev.y + pt.y) * 0.5 - offsetY;
                gfx.beginFill(baseColor, nodeAlpha * 0.52);
                gfx.drawCircle(midX, midY, (prev.haloR + pt.haloR) * 0.46);
                gfx.endFill();
            }
        }
    }

    if (coreAlpha > 0.006) {
        for (let i = 0; i < points.length; i++) {
            const pt = points[i];
            const nodeWeight = Math.pow(Math.max(0, 1.0 - pt.s * 0.58), 1.25);
            const cAlpha = coreAlpha * nodeWeight;
            if (cAlpha <= 0.005) continue;
            const px = pt.x - offsetX;
            const py = pt.y - offsetY;

            gfx.beginFill(baseColor, cAlpha * 0.74);
            gfx.drawCircle(px, py, pt.r * 1.06);
            gfx.endFill();

            if (i > 0 && i <= 2) {
                const prev = points[i - 1];
                const midX = (prev.x + pt.x) * 0.5 - offsetX;
                const midY = (prev.y + pt.y) * 0.5 - offsetY;
                gfx.beginFill(baseColor, cAlpha * 0.62);
                gfx.drawCircle(midX, midY, (prev.r + pt.r) * 0.48);
                gfx.endFill();
            }

            if (pt.r >= 1.15 && i <= Math.ceil(points.length * 0.50)) {
                gfx.beginFill(darkColor, cAlpha * 0.48);
                gfx.drawCircle(px, py, pt.r * 0.50);
                gfx.endFill();
            }
        }
    }
}

/**
 * Position and width of a rivulet's advancing head at creep progress `creepP` in [0, 1].
 * @param {Array<{x: number, y: number, w: number}>} pts
 * @param {number} creepP
 * @returns {{x: number, y: number, w: number}}
 */
export function interpolateRivuletHead(pts, creepP) {
    const head = Math.max(0, Math.min(1, creepP)) * (pts.length - 1);
    const idx = Math.min(pts.length - 2, Math.floor(head));
    const a = pts[idx];
    const b = pts[idx + 1];
    const f = head - idx;
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, w: a.w + (b.w - a.w) * f };
}

/**
 * Render shoreline bank runoff rivulets, wave-lap swash zone stain erosion, and the
 * fed waterline contact plume onto the transient water graphics layer at `progress` in [0, 1].
 * @param {PIXI.Graphics} gfx
 * @param {Object} runoff
 * @param {number} [progress=0.25]
 * @param {number} [offsetX=0]
 * @param {number} [offsetY=0]
 */
export function drawShoreRunoffGfx(gfx, runoff, progress = 0.25, offsetX = 0, offsetY = 0) {
    if (!gfx || !runoff) return;
    ensureGraphicsCompat(gfx);

    const clampedP = Math.max(0, Math.min(1, progress));
    if (clampedP >= 1.0) return;

    const baseColor = runoff.palette?.primary ?? runoff.color ?? 0x7A0912;
    const darkColor = runoff.palette?.dark ?? shiftBloodTone(baseColor, 0.38);
    const brightColor = runoff.palette?.bright ?? shiftBloodTone(baseColor, 1.20);
    const normX = runoff.shoreNormal?.x ?? 1;
    const normY = runoff.shoreNormal?.y ?? 0;

    if (runoff.swashStain) {
        const st = runoff.swashStain;
        const washFade = Math.pow(1 - clampedP, 1.45);
        const waveCycle = Math.sin(clampedP * Math.PI * 7.0);
        const backwashPull = Math.max(0, -waveCycle) * (3.5 + clampedP * 11.0);
        const sx = (st.x + normX * (clampedP * 4.5 + backwashPull * 0.45)) - offsetX;
        const sy = (st.y + normY * (clampedP * 4.5 + backwashPull * 0.45)) - offsetY;
        const spread = 1.0 + clampedP * 0.85;
        const coreAlpha = washFade * 0.78;
        const haloAlpha = Math.pow(1 - clampedP, 1.15) * 0.26 * (0.7 + 0.3 * Math.abs(waveCycle));

        if (haloAlpha > 0.008) {
            const haloR = Math.max(2.2, (st.r || 2.4) * spread * 1.45);
            gfx.beginFill(brightColor, haloAlpha);
            gfx.drawCircle(sx, sy, haloR);
            gfx.endFill();

            if (backwashPull > 0.4) {
                const bx = sx + normX * (backwashPull * 0.85);
                const by = sy + normY * (backwashPull * 0.85);
                gfx.beginFill(baseColor, haloAlpha * 0.85);
                gfx.drawCircle(bx, by, haloR * 0.72);
                gfx.endFill();
            }
        }

        if (coreAlpha > 0.01) {
            const coreR = Math.max(0.9, (st.r || 2.0) * (1.0 + clampedP * 0.28));
            gfx.beginFill(baseColor, coreAlpha);
            gfx.drawCircle(sx, sy, coreR);
            gfx.endFill();

            if ((st.smearDist || 0) > coreR * 0.7) {
                const smearLen = st.smearDist * (1.0 - clampedP * 0.35);
                const tipX = sx + Math.cos(st.angle || 0) * smearLen + normX * (clampedP * 3.0);
                const tipY = sy + Math.sin(st.angle || 0) * smearLen + normY * (clampedP * 3.0);
                gfx.beginFill(baseColor, coreAlpha * 0.82);
                gfx.drawCircle((sx + tipX) * 0.5, (sy + tipY) * 0.5, coreR * 0.66);
                gfx.drawCircle(tipX, tipY, coreR * 0.42);
                gfx.endFill();
            }
        }
    }

    const creepFrac = runoff.creepFrac || 0.045;
    if (Array.isArray(runoff.rivulets)) {
        const rawCreep = Math.min(1.0, clampedP / creepFrac);
        const creepP = 1 - Math.pow(1 - rawCreep, 1.35);
        const swashWashP = Math.max(0, (clampedP - creepFrac) / Math.max(0.01, 1 - creepFrac));
        const swashAlpha = Math.pow(1 - swashWashP, 1.45) * 0.84;

        for (const riv of runoff.rivulets) {
            const pts = riv.pts;
            if (!Array.isArray(pts) || pts.length < 2) continue;

            const head = creepP * (pts.length - 1);
            const lastFull = Math.min(pts.length - 1, Math.floor(head));
            for (let i = 0; i <= lastFull; i++) {
                const pt = pts[i];
                if (runoff.dryBankBaked && !pt.inSwash) continue;

                const segAlpha = pt.inSwash ? swashAlpha : 0.96;
                if (segAlpha <= 0.01) continue;

                const px = pt.x - offsetX;
                const py = pt.y - offsetY;
                const w = Math.max(0.45, pt.w * (pt.inSwash ? (1 + swashWashP * 0.45) : 1.0));

                gfx.beginFill(baseColor, segAlpha);
                gfx.drawCircle(px, py, w);
                gfx.endFill();

                if (i > 0) {
                    const prev = pts[i - 1];
                    const mx = (prev.x + pt.x) * 0.5 - offsetX;
                    const my = (prev.y + pt.y) * 0.5 - offsetY;
                    gfx.beginFill(baseColor, segAlpha * 0.92);
                    gfx.drawCircle(mx, my, (prev.w + w) * 0.48);
                    gfx.endFill();
                }
            }

            if (creepP < 1.0 && lastFull < pts.length - 1) {
                const tip = interpolateRivuletHead(pts, creepP);
                gfx.beginFill(darkColor, 0.90);
                gfx.drawCircle(tip.x - offsetX, tip.y - offsetY, Math.max(0.65, tip.w * 1.18));
                gfx.endFill();
            }
        }
    }

    if (runoff.contactPlume && clampedP >= creepFrac) {
        const plumeP = Math.min(1.0, (clampedP - creepFrac) / Math.max(0.01, 1 - creepFrac));
        drawWaterPlumeGfx(gfx, runoff.contactPlume, plumeP, offsetX, offsetY);
    }
}

/**
 * Permanently stamp the upper dry-bank portion (`signedDist < -swashMargin * 0.78`) of a
 * shoreline runoff rivulet onto the scene decal RenderTexture.
 * @param {PIXI.Graphics} gfx
 * @param {Object} runoff
 * @param {number} [offsetX=0]
 * @param {number} [offsetY=0]
 * @returns {number} Number of dry rivulet strokes drawn
 */
export function drawUpperBankDryRunoffGfx(gfx, runoff, offsetX = 0, offsetY = 0) {
    if (!gfx || !runoff || !Array.isArray(runoff.rivulets)) return 0;
    ensureGraphicsCompat(gfx);
    const pool = gfx._poolGfx ? ensureGraphicsCompat(gfx._poolGfx) : gfx;
    const baseColor = runoff.palette?.primary ?? runoff.color ?? 0x7A0912;
    const poolColor = shiftBloodTone(baseColor, 0.26);
    let drawn = 0;

    for (const riv of runoff.rivulets) {
        const dryPts = riv.dryPts;
        if (!Array.isArray(dryPts) || dryPts.length < 2) continue;

        let sincePool = Infinity;
        for (let i = 0; i < dryPts.length; i++) {
            const pt = dryPts[i];
            const px = pt.x - offsetX;
            const py = pt.y - offsetY;
            const w = Math.max(0.45, pt.w);

            gfx.beginFill(baseColor, 1.0);
            gfx.drawCircle(px, py, w);
            gfx.endFill();

            if (i > 0) {
                const prev = dryPts[i - 1];
                const mx = (prev.x + pt.x) * 0.5 - offsetX;
                const my = (prev.y + pt.y) * 0.5 - offsetY;
                gfx.beginFill(baseColor, 1.0);
                gfx.drawCircle(mx, my, (prev.w + w) * 0.48);
                gfx.endFill();
            }

            if (i > 0) sincePool += Math.hypot(pt.x - dryPts[i - 1].x, pt.y - dryPts[i - 1].y);
            if (w >= 0.85 && sincePool >= RIVULET_POOL_SPACING) {
                drawSoftPoolBlob(pool, px, py, w * 0.9, poolColor, 0.038);
                sincePool = 0;
            }
        }
        drawn++;
    }

    return drawn;
}

/**
 * Render a persistent shoreline blood seepage connection onto the water graphics layer.
 * @param {PIXI.Graphics} gfx
 * @param {Object} seepage
 * @param {number} [progress=0.25]
 * @param {number} [elapsedMs]
 * @param {number} [offsetX=0]
 * @param {number} [offsetY=0]
 */
export function drawShoreSeepageGfx(gfx, seepage, progress = 0.25, elapsedMs = undefined, offsetX = 0, offsetY = 0) {
    if (!gfx || !seepage) return;
    ensureGraphicsCompat(gfx);

    const state = evaluateShoreSeepageAtProgress(seepage, progress, elapsedMs);
    if (!state || state.envelope <= 0.004) return;

    const baseColor = seepage.palette?.primary ?? 0x7A0912;
    const darkColor = seepage.palette?.dark ?? shiftBloodTone(baseColor, 0.38);
    const brightColor = seepage.palette?.bright ?? shiftBloodTone(baseColor, 1.18);

    const men = state.meniscus;
    if (men && men.haloAlpha > 0.005) {
        if (Array.isArray(men.lobes) && men.lobes.length > 0) {
            for (let m = 0; m < men.lobes.length; m++) {
                const ml = men.lobes[m];
                const lx = ml.x - offsetX;
                const ly = ml.y - offsetY;
                if (ml.haloAlpha > 0.004) {
                    gfx.beginFill(brightColor, ml.haloAlpha * 0.72);
                    gfx.drawCircle(lx, ly, ml.haloR);
                    gfx.endFill();
                }
                if (ml.coreAlpha > 0.005) {
                    gfx.beginFill(baseColor, ml.coreAlpha * 0.84);
                    gfx.drawCircle(lx, ly, ml.r);
                    gfx.endFill();
                }
            }
        } else {
            const mx = men.x - offsetX;
            const my = men.y - offsetY;
            const dx = seepage.driftX ?? seepage.shoreNormalX ?? 1;
            const dy = seepage.driftY ?? seepage.shoreNormalY ?? 0;
            const tx = seepage.downBankTangX ?? -dy;
            const ty = seepage.downBankTangY ?? dx;

            for (const lobe of [-0.55, 0.0, 0.60]) {
                const outStep = (1.0 - Math.abs(lobe) * 0.45) * (men.rx * 0.65);
                const lx = mx + tx * (men.ry * lobe * 0.65) + dx * outStep;
                const ly = my + ty * (men.ry * lobe * 0.65) + dy * outStep;
                const rFactor = 1.0 - Math.abs(lobe) * 0.25;

                gfx.beginFill(brightColor, men.haloAlpha * 0.72 * rFactor);
                gfx.drawCircle(lx, ly, men.ry * 1.85 * rFactor);
                gfx.endFill();

                gfx.beginFill(baseColor, men.coreAlpha * 0.84 * rFactor);
                gfx.drawCircle(lx, ly, men.ry * 1.02 * rFactor);
                gfx.endFill();
            }
        }
    }

    const poolLobes = state.amalgamatedPool || [];
    for (let pIdx = 0; pIdx < poolLobes.length; pIdx++) {
        const lobe = poolLobes[pIdx];
        if (!lobe || (lobe.haloAlpha <= 0.003 && lobe.coreAlpha <= 0.003)) continue;
        const lx = lobe.x - offsetX;
        const ly = lobe.y - offsetY;

        if (lobe.haloAlpha > 0.003) {
            gfx.beginFill(brightColor, lobe.haloAlpha * 0.85);
            gfx.drawCircle(lx, ly, lobe.r * 1.38);
            gfx.endFill();
        }
        if (lobe.coreAlpha > 0.003) {
            gfx.beginFill(baseColor, lobe.coreAlpha);
            gfx.drawCircle(lx, ly, lobe.r * 0.92);
            gfx.endFill();
        }
    }

    const wisps = state.wisps || [];
    for (let wIdx = 0; wIdx < wisps.length; wIdx++) {
        const wisp = wisps[wIdx];
        const pts = wisp.points || [];
        if (pts.length < 2 || wisp.wispAlpha <= 0.006) continue;

        for (let i = 0; i < pts.length; i += 2) {
            const pt = pts[i];
            const hAlpha = pt.haloAlpha ?? (pt.alpha * 0.20);
            if (hAlpha <= 0.004) continue;
            const px = pt.x - offsetX;
            const py = pt.y - offsetY;

            gfx.beginFill(brightColor, hAlpha * 0.46);
            gfx.drawCircle(px, py, pt.haloR * 1.18);
            gfx.endFill();

            gfx.beginFill(wisp.color, hAlpha * 0.72);
            gfx.drawCircle(px, py, pt.haloR * 0.76);
            gfx.endFill();
        }

        for (let i = 0; i < pts.length; i++) {
            const pt = pts[i];
            const cAlpha = pt.coreAlpha ?? (pt.alpha * 0.56);
            if (cAlpha <= 0.006) continue;
            const px = pt.x - offsetX;
            const py = pt.y - offsetY;

            gfx.beginFill(i <= 2 ? darkColor : wisp.color, cAlpha);
            gfx.drawCircle(px, py, pt.coreR);
            gfx.endFill();

            if (i > 0) {
                const prev = pts[i - 1];
                const midX = (prev.x + pt.x) * 0.5 - offsetX;
                const midY = (prev.y + pt.y) * 0.5 - offsetY;
                gfx.beginFill(wisp.color, cAlpha * 0.85);
                gfx.drawCircle(midX, midY, (prev.coreR + pt.coreR) * 0.48);
                gfx.endFill();
            }
        }
    }
}

/**
 * Render littoral shoreline ribbons and shared downstream confluence clouds linking
 * neighboring active shoreline seepages into an interconnected blood wash.
 * @param {PIXI.Graphics} gfx
 * @param {Array<Object>} links
 * @param {number} [offsetX=0]
 * @param {number} [offsetY=0]
 */
export function drawShoreSeepageLinksGfx(gfx, links, offsetX = 0, offsetY = 0) {
    if (!gfx || !Array.isArray(links) || !links.length) return;
    ensureGraphicsCompat(gfx);

    for (let i = 0; i < links.length; i++) {
        const link = links[i];
        const baseColor = link.palette?.primary ?? 0x7A0912;
        const brightColor = link.palette?.bright ?? shiftBloodTone(baseColor, 1.18);

        const shoreNodes = link.shoreNodes || [];
        for (let s = 0; s < shoreNodes.length; s++) {
            const sn = shoreNodes[s];
            if (sn.alpha <= 0.005) continue;
            const sx = sn.x - offsetX;
            const sy = sn.y - offsetY;
            gfx.beginFill(brightColor, sn.alpha * 0.45);
            gfx.drawCircle(sx, sy, sn.r * 1.65);
            gfx.endFill();

            gfx.beginFill(baseColor, sn.alpha * 0.78);
            gfx.drawCircle(sx, sy, sn.r * 0.95);
            gfx.endFill();
        }

        const wakeLobes = link.wakeLobes || [];
        for (let w = 0; w < wakeLobes.length; w++) {
            const wl = wakeLobes[w];
            const wx = wl.x - offsetX;
            const wy = wl.y - offsetY;
            if (wl.haloAlpha > 0.003) {
                gfx.beginFill(brightColor, wl.haloAlpha * 0.85);
                gfx.drawCircle(wx, wy, wl.r * 1.35);
                gfx.endFill();
            }
            if (wl.coreAlpha > 0.003) {
                gfx.beginFill(baseColor, wl.coreAlpha);
                gfx.drawCircle(wx, wy, wl.r * 0.90);
                gfx.endFill();
            }
        }
    }
}

export { evaluateShoreSeepageLinks };
