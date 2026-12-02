import {
    PALETTES,
    pickPaletteTone,
    resolveHitWeight,
    resolveBulkProfile
} from "../../data/SplatterProfiles.mjs";
import { buildGrowingSliceSpec } from "../../models/SplatterParticle.mjs";
import {
    ensureGraphicsCompat,
    shiftBloodTone,
    drawSoftPoolBlob,
    drawGroundSmearGfx,
    drawBluntCraterPuddleGfx,
    drawShrapnelShardGfx,
    drawTokenScratchLineGfx,
    drawGrowingSliceGfx,
    resolveVisibleTokenPoint,
    drawDriedTokenStainGfx
} from "../SplatterRenderer.mjs";

/**
 * Draw token wounds/flecks (fluid creatures) OR battle scratches/fractures (dry constructs & skeletons)
 * onto a token's local overlay PIXI.Graphics centered at `(cx, cy)`.
 * @param {PIXI.Graphics} gfx
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 */
export function drawTokenOverlayMarksGfx(gfx, opts, rng = Math.random) {
    ensureGraphicsCompat(gfx);
    if (opts?.dried) {
        return drawDriedTokenStainGfx(gfx, opts, rng);
    }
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
    const bulk = resolveBulkProfile(tokenRadius);
    const bs = bulk.sizeMult;
    const numFlecks = Math.max(1, Math.round(weightCfg.fleckCount * volumeMult * bulk.countMult));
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

            const cutHalfW = ((2.35 + rng() * 0.85) + weightCfg.mult * 1.85) * bs;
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

            const slashDripCount = Math.max(2, Math.round(Math.min(5, Math.max(3, Math.round(3 + weightCfg.mult * 1.2 + (rng() - 0.3)))) * bulk.countMult));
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
                const dripR = Math.max(0.78, (0.85 + rng() * 0.55) * (0.72 + 0.35 * localProfile)) * bs;
                const lenScale = 0.76 + rng() * 0.62;
                const staggerMs = Math.round(rng() * 140);
                addDripCandidate(wx, wy + cutHalfW * localProfile * 0.32, dripR, staggerMs, lenScale);
            }
        }
    } else if (weapon === "piercing") {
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
            const pr = ((3.0 + rng() * 0.85) + weightCfg.mult * 1.95) * bs;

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

            const toCenterAngle = Math.atan2(anchorCy - py, anchorCx - px);
            const angleDiff = Math.atan2(Math.sin(toCenterAngle - angle), Math.cos(toCenterAngle - angle));
            const spurtAngle = angle + angleDiff * 0.35 + (rng() - 0.5) * 0.28;
            const spurtPerp = spurtAngle + Math.PI / 2;
            const jetLen = tokenRadius * Math.min(0.86, (0.46 + rng() * 0.18) + weightCfg.mult * 0.16);
            const jetHalfW = ((2.25 + rng() * 0.75) + weightCfg.mult * 1.65) * bs;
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

            drawSoftPoolBlob(pool, px, py, pr * 1.08, poolColor, 0.065);

            woundAnchor = {
                kind: "piercing",
                x: px, y: py, r: pr,
                sx: px, sy: py, bx: jBx, by: jBy, ex: jEx, ey: jEy,
                spurtAngle, spurtPerp, jetHalfW, jetLen
            };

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
            const br = ((4.2 + rng() * 1.1) + weightCfg.mult * 2.25) * bs;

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
                const armHalfW = ((1.85 + rng() * 0.65) + weightCfg.mult * 1.25) * bs;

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

                const bt = 0.76;
                const binv = 1 - bt;
                const bulbX = binv * binv * px + 2 * binv * bt * aBx + bt * bt * aEx;
                const bulbY = binv * binv * py + 2 * binv * bt * aBy + bt * bt * aEy;
                armTips.push({ x: bulbX, y: bulbY, r: armHalfW * 0.85, len: armLen });
            }

            drawBluntCraterPuddleGfx(gfx, px, py, br, hitAngle, palette, rng);

            woundAnchor = { kind: "bludgeoning", x: px, y: py, r: br, hitAngle, armTips };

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

    let satelliteDripsSpawned = 0;
    const maxSatelliteDrips = weightCfg.isGraze ? 1 : (weightCfg.mult >= 1.0 ? 3 : 2);
    const weightScale = Math.pow(Math.max(0.35, weightCfg.mult), 0.24);
    const placedSpots = [];

    for (let i = 0; i < numFlecks; i++) {
        let rawFx;
        let rawFy;
        let distFactor = 0.5;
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

        const isMicro = distFactor > 0.58 || rng() < 0.44;
        const proximityScale = Math.max(0.55, 1.12 - distFactor * 0.48);
        const r = (isMicro
            ? (0.68 + rng() * 0.90) * proximityScale
            : (1.15 + rng() * 1.40) * weightScale * proximityScale) * bs;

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
            gfx.beginFill(baseColor, 1.0);
            gfx.drawCircle(fx, fy, r);
            const lobeA = rng() * Math.PI * 2;
            gfx.drawCircle(fx + Math.cos(lobeA) * r * 0.42, fy + Math.sin(lobeA) * r * 0.42, r * (0.58 + rng() * 0.22));
            gfx.endFill();

            drawSoftPoolBlob(pool, fx, fy, r, poolColor, 0.048);

            if (satelliteDripsSpawned < maxSatelliteDrips && distFactor < 0.55 && r >= 1.22 * bs && rng() < 0.55) {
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
