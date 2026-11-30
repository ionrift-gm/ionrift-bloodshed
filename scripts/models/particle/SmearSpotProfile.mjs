/**
 * SmearSpotProfile: randomised shape for one smear spot, its stations and its edge drops.
 */

import { queryWaterAt } from "../WaterlinePlume.mjs";
import { constrainPointAgainstWalls } from "../SplatterParticle.mjs";

const STATION_SPACING_PX = 3;
const NORMAL_SMOOTH_PX = 10;
const LEAD_BLEND_PX = 18;
const LANE_TONES = ["primary", "mid", "dark"];

const r3 = (v) => Number(v.toFixed(3));

function pickLateral(prevLat, spread, rng) {
    let lat = (rng() * 2 - 1) * spread;
    const minGap = 0.38 * spread;
    if (typeof prevLat === "number" && Math.abs(lat - prevLat) < minGap) {
        const dir = lat >= prevLat ? 1 : -1;
        lat = prevLat + dir * (minGap + rng() * 0.25 * spread);
        if (Math.abs(lat) > spread) lat = prevLat - dir * (minGap + rng() * 0.25 * spread);
    }
    return Math.max(-spread, Math.min(spread, lat));
}

/**
 * @param {Object} ctx  { isDrag, tokenRadius, scaleMult, moreBlood, lateralSpread, lateralSpan }
 * @param {number} bleed
 * @param {number|null} prevLat
 * @param {() => number} rng
 * @param {Object} [overrides]
 * @returns {Object}
 */
export function createSpotProfile(ctx, bleed, prevLat, rng, overrides = {}) {
    const { isDrag, tokenRadius, scaleMult, moreBlood, lateralSpread, lateralSpan } = ctx;
    const budgetMul = 0.45 + Math.pow(rng(), 0.85) * 1.25;
    const baseBudget = isDrag ? (60 + bleed * 120) : (26 + bleed * 80);
    const budgetPx = Math.max(14, baseBudget * budgetMul * scaleMult * (overrides.budgetScale ?? 1));

    const latNorm = typeof overrides.latNorm === "number" ? overrides.latNorm : pickLateral(prevLat, lateralSpread, rng);
    const w0 = tokenRadius
        * (isDrag ? (0.17 + bleed * 0.2) : (0.085 + bleed * 0.14))
        * (isDrag ? 0.55 + rng() * 0.8 : 0.7 + rng() * 0.6)
        * (moreBlood ? 1.15 : 1.0)
        * (overrides.widthScale ?? 1);

    const hasSwell = rng() < 0.35;
    const laneCount = (isDrag ? 3 : 2) + Math.floor(rng() * 3);
    const lanes = [];
    for (let l = 0; l < laneCount; l++) {
        const off = (rng() * 2 - 1) * 0.75;
        const outer = Math.abs(off) > 0.45;
        lanes.push({
            off: r3(off),
            wf: r3(outer ? 0.1 + rng() * 0.12 : 0.16 + rng() * 0.18),
            tone: outer ? "dark" : LANE_TONES[Math.floor(rng() * LANE_TONES.length)],
            alpha: r3(0.5 + rng() * 0.4),
            dropU: r3(0.6 + rng() * 0.4)
        });
    }

    return {
        budgetPx: r3(budgetPx),
        latNorm: r3(latNorm),
        lateralSpan: r3(lateralSpan),
        w0: r3(w0),
        taperExp: r3(0.6 + rng() * 0.8),
        igniteLen: r3(0.04 + rng() * 0.14),
        cap: rng() < (isDrag ? 0.45 : 0.25) ? r3(0.55 + rng() * 0.4) : 0,
        swellAt: hasSwell ? r3(0.15 + rng() * 0.45) : 0,
        swellAmt: hasSwell ? r3(0.2 + rng() * 0.4) : 0,
        swellW: hasSwell ? r3(0.08 + rng() * 0.12) : 0,
        driftAmp: r3((rng() - 0.5) * (isDrag ? 0.7 : 0.5)),
        migrate: r3((rng() - 0.5) * (isDrag ? 0.7 : 0.3)),
        edgeAmp: r3(0.06 + rng() * 0.12),
        edgeF1: r3(0.05 + rng() * 0.07),
        edgeF2: r3(0.17 + rng() * 0.16),
        edgePhL: r3(rng() * Math.PI * 2),
        edgePhR: r3(rng() * Math.PI * 2),
        dropRate: r3((isDrag ? 0.03 : 0.018) * (0.5 + rng())),
        driftFreq: r3(0.5 + rng() * 1.5),
        ragPhase: r3(rng() * Math.PI * 2),
        ragF1: r3(0.03 + rng() * 0.08),
        ragF2: r3(0.11 + rng() * 0.14),
        ragAmp: r3(0.05 + rng() * 0.12),
        dryStart: r3(0.6 + rng() * 0.25),
        tone: rng() < 0.7 ? "primary" : "mid",
        lanes
    };
}

/**
 * Distance from this spot's start to the next. Heavy wounds overlap; light wounds leave gaps.
 */
export function rollNextSpotOffset(isDrag, bleed, budgetPx, rng) {
    // Drag: hand over mid-taper, occasionally doubled up
    if (isDrag) return Math.max(8, budgetPx * (rng() < 0.18 ? 0.2 + rng() * 0.15 : 0.5 + rng() * 0.4));
    let frac;
    if (bleed >= 0.55) frac = 0.55 + rng() * 0.5;
    else if (bleed >= 0.3) frac = 0.85 + rng() * 0.65;
    else frac = 1.3 + rng() * 1.1;
    const roll = rng();
    if (roll < 0.12) frac *= 1.8;
    else if (roll < 0.22) frac *= 0.45;
    return Math.max(8, budgetPx * frac);
}

const smooth = (k) => k * k * (3 - 2 * k);

/**
 * Stations for a spot ignited at `igniteS` (negative when carried over), clipped to `0..limit`.
 * `env.finishS` tapers the spot to a point before that distance.
 */
export function buildSpotStations(profile, igniteS, limit, sampler, env) {
    const { walls, waterZones, elevation, leadDir = null, finishS = null } = env;
    const budget = profile.budgetPx;
    const sFrom = Math.max(0, igniteS);
    const sTo = Math.min(limit, igniteS + budget);
    const stations = [];
    if (sTo - sFrom < 1) return stations;

    let finishLen = 0;
    if (typeof finishS === "number" && igniteS + budget > finishS) {
        finishLen = Math.min(Math.max(0, finishS - igniteS), Math.max(14, Math.min(64, profile.w0 * 4, budget * 0.6)));
    }

    const lsStart = sFrom - igniteS;
    const lsEnd = sTo - igniteS;
    // Normal smoothing window scales with width
    const smoothPx = Math.max(NORMAL_SMOOTH_PX, Math.min(42, profile.w0 * 1.3 + Math.abs(profile.latNorm * profile.lateralSpan) * 0.5));
    const headLen = profile.cap > 0 ? Math.max(3, profile.w0 * profile.cap * 1.1) : 0;
    const edgeAmp = profile.edgeAmp ?? 0;
    const migrate = profile.migrate ?? 0;
    const localDists = [lsStart];
    for (let d = Math.floor(lsStart / STATION_SPACING_PX + 1) * STATION_SPACING_PX; d < lsEnd - 0.5; d += STATION_SPACING_PX) {
        localDists.push(d);
    }
    localDists.push(lsEnd);

    for (const ls of localDists) {
        const u = ls / budget;
        const s = igniteS + ls;
        const base = sampler.evalAt(s);
        // Tangent averaged across the smoothing window
        const behind = sampler.evalAt(Math.max(0, s - smoothPx));
        const ahead = sampler.evalAt(Math.min(sampler.totalLen, s + smoothPx));
        let tx = ahead.x - behind.x;
        let ty = ahead.y - behind.y;
        const tl = Math.hypot(tx, ty);
        if (tl > 0.5) { tx /= tl; ty /= tl; } else { tx = base.ux; ty = base.uy; }
        // Ease in from the previous move's end direction
        if (leadDir && s < LEAD_BLEND_PX) {
            const e = smooth(s / LEAD_BLEND_PX);
            tx = leadDir.x * (1 - e) + tx * e;
            ty = leadDir.y * (1 - e) + ty * e;
            const bl = Math.hypot(tx, ty) || 1;
            tx /= bl;
            ty /= bl;
        }
        const nx = -ty;
        const ny = tx;
        // Lateral offset: base + linear migration + drift + jitter
        const lat = profile.lateralSpan * (profile.latNorm + migrate * u + Math.sin(u * Math.PI * profile.driftFreq) * profile.driftAmp)
            + Math.sin(ls * 0.045 + profile.ragPhase) * 1.6;
        const rawX = base.x + nx * lat;
        const rawY = base.y + ny * lat;
        const pt = walls.length ? constrainPointAgainstWalls(base.x, base.y, rawX, rawY, 6.0, walls) : { x: rawX, y: rawY };

        // Start shape: semicircular width head, or a thin ramp-in
        let ignite;
        let rampIn = 1.0;
        if (headLen > 0) {
            const x = Math.min(1, ls / headLen);
            ignite = Math.sqrt(Math.max(0, 1 - (1 - x) ** 2));
        } else {
            rampIn = u >= profile.igniteLen ? 1.0 : Math.sin((u / profile.igniteLen) * Math.PI * 0.5);
            ignite = 0.15 + 0.85 * rampIn;
        }
        let finish = 1.0;
        if (finishLen > 0) finish = smooth(Math.max(0, Math.min(1, (finishS - s) / finishLen)));

        const taper = Math.pow(Math.max(0, 1 - u), profile.taperExp);
        const swell = profile.swellAmt > 0
            ? 1 + profile.swellAmt * Math.exp(-(((u - profile.swellAt) / profile.swellW) ** 2))
            : 1;
        const rag = 1 + profile.ragAmp * Math.sin(ls * profile.ragF1 + profile.ragPhase)
            - profile.ragAmp * 0.6 * Math.cos(ls * profile.ragF2 - profile.ragPhase);
        const w = Math.max(0.3, profile.w0 * ignite * taper * swell * rag * finish);

        // Independent left and right edge noise
        const nL = Math.sin(ls * (profile.edgeF1 ?? 0) + (profile.edgePhL ?? 0)) * 0.6 + Math.sin(ls * (profile.edgeF2 ?? 0) + (profile.edgePhL ?? 0) * 1.7) * 0.4;
        const nR = Math.sin(ls * (profile.edgeF1 ?? 0) * 1.13 + (profile.edgePhR ?? 0)) * 0.6 + Math.sin(ls * (profile.edgeF2 ?? 0) * 0.87 + (profile.edgePhR ?? 0) * 1.3) * 0.4;
        const wl = Math.max(0.3, w * (1 + edgeAmp * nL));
        const wr = Math.max(0.3, w * (1 + edgeAmp * nR));

        const dry = u < profile.dryStart ? 1 : Math.max(0, 1 - (u - profile.dryStart) / Math.max(0.05, 0.95 - profile.dryStart));
        const wet = waterZones.length > 0 && Boolean(queryWaterAt(pt.x, pt.y, waterZones, elevation)?.inWater);

        stations.push({
            s: Number(s.toFixed(2)),
            u: r3(u),
            x: pt.x,
            y: pt.y,
            nx: r3(nx),
            ny: r3(ny),
            w: Number(w.toFixed(2)),
            wl: Number(wl.toFixed(2)),
            wr: Number(wr.toFixed(2)),
            a: r3(dry * (0.35 + 0.65 * rampIn) * (0.4 + 0.6 * finish)),
            wet
        });
    }
    return stations;
}

/**
 * Drops just outside a spot's edges, keyed by path distance.
 */
export function buildSpotDrops(profile, stations, rng) {
    const drops = [];
    const rate = profile.dropRate ?? 0;
    if (rate <= 0 || stations.length < 2) return drops;
    const sizeK = Math.max(0.6, Math.min(1.6, profile.w0 / 10));
    for (let i = 1; i < stations.length && drops.length < 24; i++) {
        const st = stations[i];
        if (st.wet || st.u < 0.06 || st.u > 0.92 || st.a < 0.25) continue;
        const step = st.s - stations[i - 1].s;
        if (rng() > rate * step) continue;
        const count = rng() < 0.25 ? 2 : 1;
        const side = rng() < 0.5 ? -1 : 1;
        for (let c = 0; c < count; c++) {
            const edge = side > 0 ? st.wl : st.wr;
            const off = side * (edge * (0.9 + rng() * 0.7) + rng() * 4);
            const along = (rng() - 0.5) * 6;
            const tx = st.ny;
            const ty = -st.nx;
            const r = (0.8 + rng() * 1.8) * sizeK * (c ? 0.6 : 1);
            drops.push({
                s: st.s,
                x: Number((st.x + st.nx * off + tx * along).toFixed(2)),
                y: Number((st.y + st.ny * off + ty * along).toFixed(2)),
                r: Number(r.toFixed(2)),
                e: r3(1 + rng() * 1.3),
                ang: r3(Math.atan2(ty, tx) + (rng() - 0.5) * 0.6),
                a: r3((0.7 + rng() * 0.25) * Math.min(1, st.a * 1.2)),
                tone: rng() < 0.3 ? "dark" : "primary"
            });
        }
    }
    return drops;
}
