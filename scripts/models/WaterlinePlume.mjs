/**
 * WaterlinePlume: spatial water-zone indexing (`ionrift-waterline` regions & meshes),
 * signed shoreline distance/normal queries, shoreline bank runoff rivulet generators,
 * and exaggerated-timeline water plume advection & wave wash-out models.
 */

import {
    WATER_PLUME_DURATION_MS,
    SHORE_RUNOFF_DURATION_MS,
    SHORE_SEEPAGE_DURATION_MS
} from "../data/constants.mjs";
import {
    PALETTES,
    pickPaletteTone
} from "../data/SplatterProfiles.mjs";

const WATER_BEHAVIOR_TYPE = "ionrift-waterline.waterFX";
const MAX_SHORE_QUERY_MARGIN = 84;
/** Max scene-px gap between rivulet samples; the renderer draws each sample plus a midpoint, so this keeps the narrowest trickle continuous. */
export const RIVULET_SAMPLE_SPACING = 1.5;
/** How far up the bank (scene px, beyond the swash band) landed blood still trickles into water. Kept tight so trickles start near the edge rather than leaping from mid-floor. */
const RUNOFF_MARGIN_PAD = 10;
const RUNOFF_MARGIN_MIN = 20;
const RUNOFF_MARGIN_MAX = 48;

const ARCHETYPE_DEFAULTS = {
    river:  { speed: 1.25, swashSurge: 18, shoreWaves: 0.45, flowAngle: 90 },
    ocean:  { speed: 0.85, swashSurge: 28, shoreWaves: 0.75, flowAngle: 45 },
    coast:  { speed: 0.85, swashSurge: 28, shoreWaves: 0.70, flowAngle: 270 },
    lake:   { speed: 0.38, swashSurge: 16, shoreWaves: 0.35, flowAngle: 0 },
    pond:   { speed: 0.30, swashSurge: 10, shoreWaves: 0.20, flowAngle: 30 },
    puddle: { speed: 0.20, swashSurge: 8,  shoreWaves: 0.10, flowAngle: 0 }
};

const PRESET_DEFAULTS = {
    ocean_choppy:   { speed: 0.85, swashSurge: 28, shoreWaves: 0.15, flowAngle: 45 },
    ocean_swell:    { speed: 0.70, swashSurge: 26, shoreWaves: 0.12, flowAngle: 30 },
    ocean_storm:    { speed: 1.20, swashSurge: 42, shoreWaves: 0.25, flowAngle: 60 },
    ocean_calm:     { speed: 0.45, swashSurge: 20, shoreWaves: 0.05, flowAngle: 45 },
    coast:          { speed: 0.85, swashSurge: 34, shoreWaves: 0.55, flowAngle: 270 },
    coast_gentle:   { speed: 0.55, swashSurge: 20, shoreWaves: 0.30, flowAngle: 270 },
    bay_chop:       { speed: 0.90, swashSurge: 18, shoreWaves: 0.30, flowAngle: 120 },
    coast_crashing: { speed: 1.15, swashSurge: 46, shoreWaves: 0.85, flowAngle: 270 },
    lake:           { speed: 0.28, swashSurge: 14, shoreWaves: 0.12, flowAngle: 0 },
    lake_windswept: { speed: 0.65, swashSurge: 22, shoreWaves: 0.35, flowAngle: 60 },
    deep:           { speed: 0.45, swashSurge: 16, shoreWaves: 0.20, flowAngle: 45 },
    river:          { speed: 1.25, swashSurge: 16, shoreWaves: 0.20, flowAngle: 90 },
    torrent:        { speed: 1.85, swashSurge: 26, shoreWaves: 0.50, flowAngle: 90 },
    river_forest:   { speed: 0.95, swashSurge: 10, shoreWaves: 0.12, flowAngle: 90 },
    canal:          { speed: 0.55, swashSurge: 6,  shoreWaves: 0.04, flowAngle: 90 },
    pond_woodland:  { speed: 0.35, swashSurge: 8,  shoreWaves: 0.08, flowAngle: 30 },
    pond_hotspring: { speed: 0.45, swashSurge: 9,  shoreWaves: 0.06, flowAngle: 90 },
    cistern:        { speed: 0.25, swashSurge: 4,  shoreWaves: 0.06, flowAngle: 0 },
    swamp:          { speed: 0.30, swashSurge: 8,  shoreWaves: 0.05, flowAngle: 180 },
    puddle_rain:    { speed: 0.85, swashSurge: 8,  shoreWaves: 0.06, flowAngle: 0 },
    puddle_mud:     { speed: 0.50, swashSurge: 6,  shoreWaves: 0.02, flowAngle: 0 },
    puddle_slime:   { speed: 0.65, swashSurge: 8,  shoreWaves: 0.04, flowAngle: 0 },
    puddle_blood:   { speed: 0.55, swashSurge: 8,  shoreWaves: 0.03, flowAngle: 0 },
    puddle:         { speed: 0.85, swashSurge: 8,  shoreWaves: 0.06, flowAngle: 0 }
};

/**
 * Ray-casting point-in-polygon check on a flat `[x0, y0, x1, y1, ...]` coordinate array.
 * @param {number} px
 * @param {number} py
 * @param {Array<number>|Float32Array} flatPts
 * @returns {boolean}
 */
export function isPointInFlatPolygon(px, py, flatPts) {
    if (!flatPts || flatPts.length < 6) return false;
    const n = Math.floor(flatPts.length / 2);
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = flatPts[i * 2];
        const yi = flatPts[i * 2 + 1];
        const xj = flatPts[j * 2];
        const yj = flatPts[j * 2 + 1];
        const intersect = ((yi > py) !== (yj > py))
            && (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-9) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

/**
 * Convert a Foundry Region shape (polygon, rectangle, ellipse/circle) into flat `[x0, y0, ...]` points.
 * @param {Object} shape
 * @returns {Array<number>|null}
 */
function _shapeToFlatPoints(shape) {
    if (!shape) return null;
    const shapeType = shape.type ?? shape.constructor?.name ?? "";

    if (shapeType === "polygon" || shapeType === "PolygonShapeData") {
        const pts = shape.points ?? shape.coordinates ?? [];
        if (pts.length >= 6) return Array.from(pts);
    }

    if (shapeType === "rectangle" || shapeType === "RectangleShapeData") {
        const x = Number(shape.x ?? 0);
        const y = Number(shape.y ?? 0);
        const w = Number(shape.width ?? 0);
        const h = Number(shape.height ?? 0);
        if (w > 0 && h > 0) {
            return [x, y, x + w, y, x + w, y + h, x, y + h];
        }
    }

    if (
        shapeType === "ellipse"
        || shapeType === "circle"
        || shapeType === "EllipseShapeData"
        || shapeType === "CircleShapeData"
    ) {
        const rx = Number(shape.radiusX ?? shape.radius ?? 0);
        const ry = Number(shape.radiusY ?? shape.radius ?? 0);
        const cx = Number(shape.x ?? 0) + rx;
        const cy = Number(shape.y ?? 0) + ry;
        if (rx > 0 && ry > 0) {
            const pts = [];
            for (let i = 0; i < 24; i++) {
                const a = (i / 24) * Math.PI * 2;
                pts.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
            }
            return pts;
        }
    }

    if (Array.isArray(shape.points) && shape.points.length >= 6) {
        return Array.from(shape.points);
    }
    return null;
}

/**
 * Build pre-normalized boundary segments for a polygon ring, orienting `(inwardNx, inwardNy)`
 * so it always points into the water body (inside for outer rings, outside for island holes).
 * @param {Array<number>} rawPts
 * @param {boolean} [isHole=false]
 * @returns {{points: Array<number>, bounds: {minX: number, minY: number, maxX: number, maxY: number}, segments: Array<Object>}|null}
 */
function _buildRingGeometry(rawPts, isHole = false) {
    if (!rawPts || rawPts.length < 6) return null;
    let pts = Array.from(rawPts);
    let n = Math.floor(pts.length / 2);
    if (n > 2 && Math.hypot(pts[0] - pts[(n - 1) * 2], pts[1] - pts[(n - 1) * 2 + 1]) < 0.05) {
        pts = pts.slice(0, (n - 1) * 2);
        n = Math.floor(pts.length / 2);
    }
    if (n < 3) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
        const x = pts[i * 2];
        const y = pts[i * 2 + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    }

    const segments = [];
    for (let i = 0; i < n; i++) {
        const next = (i + 1) % n;
        const x1 = pts[i * 2];
        const y1 = pts[i * 2 + 1];
        const x2 = pts[next * 2];
        const y2 = pts[next * 2 + 1];
        const dx = x2 - x1;
        const dy = y2 - y1;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) continue;

        const ux = dx / len;
        const uy = dy / len;
        const midX = (x1 + x2) * 0.5;
        const midY = (y1 + y2) * 0.5;

        // Candidate normal (-uy, ux); orient so it points into water
        let nx = -uy;
        let ny = ux;
        const testInside = isPointInFlatPolygon(midX + nx * 0.5, midY + ny * 0.5, pts);
        const wantInside = !isHole;
        if (testInside !== wantInside) {
            nx = -nx;
            ny = -ny;
        }

        segments.push({
            x1, y1, x2, y2,
            dx, dy, len,
            ux, uy,
            inwardNx: nx,
            inwardNy: ny
        });
    }

    if (!segments.length) return null;
    return {
        points: pts,
        bounds: { minX, minY, maxX, maxY },
        segments
    };
}

/**
 * Infer water archetype from preset key or config.
 * @param {Object} sys
 * @returns {string}
 */
function _resolveArchetype(sys = {}) {
    if (typeof sys.archetype === "string" && sys.archetype in ARCHETYPE_DEFAULTS) {
        return sys.archetype;
    }
    const wt = String(sys.waterType ?? "").toLowerCase();
    if (wt.includes("ocean") || wt.includes("abyssal")) return "ocean";
    if (wt.includes("coast") || wt.includes("bay")) return "coast";
    if (wt.includes("lake") || wt.includes("deep")) return "lake";
    if (wt.includes("pond") || wt.includes("cistern") || wt.includes("swamp")) return "pond";
    if (wt.includes("puddle")) return "puddle";
    return "river";
}

/**
 * Extract active water zones (polygons, holes, flow vectors, swash reach, and shoreline segments)
 * from `ionrift-waterline` regions on the scene or explicit zone descriptors.
 * @param {{minX: number, minY: number, maxX: number, maxY: number}} [bounds]
 * @param {Array<Object>|Iterable<Object>} [rawRegions]
 * @returns {Array<Object>}
 */
export function collectSceneWaterZones(bounds, rawRegions) {
    const source = rawRegions
        ?? globalThis.canvas?.scene?.regions?.contents
        ?? globalThis.canvas?.scene?.regions
        ?? [];
    const list = Array.isArray(source)
        ? source
        : (source && typeof source[Symbol.iterator] === "function" ? Array.from(source) : []);
    if (!list.length) return [];

    const zones = [];
    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const doc = item?.document ?? item;
        if (!doc) continue;

        // 1. Direct pre-built water zone object (used in tests or direct API calls)
        if (Array.isArray(doc.rings) && typeof doc.swashMargin === "number") {
            zones.push(doc);
            continue;
        }

        let waterConfig = null;
        let outerRingsRaw = [];
        let holeRingsRaw = [];

        if (Array.isArray(doc.points) && doc.points.length >= 6) {
            waterConfig = doc;
            outerRingsRaw.push(doc.points);
            if (Array.isArray(doc.holes)) {
                holeRingsRaw.push(...doc.holes);
            }
        } else {
            const behaviors = doc.behaviors?.contents
                ?? (Array.isArray(doc.behaviors) ? doc.behaviors : []);
            for (const b of behaviors) {
                if (b && !b.disabled && b.type === WATER_BEHAVIOR_TYPE) {
                    waterConfig = b.system ?? {};
                    break;
                }
            }
            if (!waterConfig && doc.flags?.["ionrift-waterline"]?.configured) {
                waterConfig = doc.flags["ionrift-waterline"];
            }
            if (!waterConfig && doc.flags?.["ionrift-cartographer"]?.survey?.kind === "water") {
                waterConfig = {};
            }
            if (!waterConfig) continue;

            const shapes = doc.shapes?.contents ?? (Array.isArray(doc.shapes) ? doc.shapes : []);
            for (const shape of shapes) {
                const pts = _shapeToFlatPoints(shape);
                if (!pts) continue;
                if (shape.hole) holeRingsRaw.push(pts);
                else outerRingsRaw.push(pts);
            }
            if (!holeRingsRaw.length && Array.isArray(doc.flags?.["ionrift-waterline"]?.holes)) {
                for (const h of doc.flags["ionrift-waterline"].holes) {
                    if (Array.isArray(h) && h.length >= 6) holeRingsRaw.push(h);
                }
            }
        }

        if (!outerRingsRaw.length) continue;

        const archetype = _resolveArchetype(waterConfig);
        const waterTypeKey = String(waterConfig.waterType ?? "").toLowerCase();
        const presetDefaults = PRESET_DEFAULTS[waterTypeKey] || null;
        const defaults = presetDefaults || ARCHETYPE_DEFAULTS[archetype] || ARCHETYPE_DEFAULTS.river;

        // Read live shader uniforms from WaterManager (game.ionrift.waterManager or globalThis.WaterManager) if active on canvas.
        // Note: WaterMesh stores its PIXI.Mesh at `liveMesh.mesh` and its private shader at `liveMesh.mesh.shader`.
        const waterMgr = globalThis.game?.ionrift?.waterManager ?? globalThis.WaterManager ?? null;
        const liveMesh = doc.id
            ? waterMgr?.getMeshesForRegion?.(doc.id)?.[0]
            : null;
        const liveU = liveMesh?.mesh?.shader?.uniforms
            ?? liveMesh?.shader?.uniforms
            ?? liveMesh?.uniforms
            ?? null;

        const flowAngleRad = typeof liveU?.uFlowAngle === "number"
            ? liveU.uFlowAngle
            : (typeof waterConfig.flowAngleRad === "number"
                ? waterConfig.flowAngleRad
                : ((Number(waterConfig.flowAngle ?? defaults.flowAngle) || 0) * Math.PI) / 180);
        const speed = Number(liveU?.uSpeed ?? waterConfig.flowSpeed ?? waterConfig.speed ?? defaults.speed) || 0.6;
        const swashSurge = Number(liveU?.uSwashSurge ?? waterConfig.swashSurge ?? defaults.swashSurge) || 20;
        const shoreWaves = Number(liveU?.uShoreWaves ?? waterConfig.shoreWaves ?? waterConfig.foamIntensity ?? defaults.shoreWaves) || 0.45;

        const swashMargin = Math.max(16, Math.min(44, swashSurge * 1.05));
        const runoffMargin = Math.max(RUNOFF_MARGIN_MIN, Math.min(RUNOFF_MARGIN_MAX, swashMargin + RUNOFF_MARGIN_PAD));

        let bottomElev = -Infinity;
        let topElev = Infinity;
        if (typeof doc.elevation === "number") {
            bottomElev = doc.elevation;
            topElev = doc.elevation;
        } else if (doc.elevation && typeof doc.elevation === "object") {
            bottomElev = doc.elevation.bottom ?? -Infinity;
            topElev = doc.elevation.top ?? Infinity;
        }

        const holeRings = holeRingsRaw.map(h => _buildRingGeometry(h, true)).filter(Boolean);
        const rings = [];

        for (const rawOuter of outerRingsRaw) {
            const outerGeom = _buildRingGeometry(rawOuter, false);
            if (!outerGeom) continue;

            if (bounds) {
                const pad = runoffMargin + 24;
                if (
                    outerGeom.bounds.maxX + pad < bounds.minX
                    || outerGeom.bounds.minX - pad > bounds.maxX
                    || outerGeom.bounds.maxY + pad < bounds.minY
                    || outerGeom.bounds.minY - pad > bounds.maxY
                ) {
                    continue;
                }
            }

            const matchedHoles = holeRings.filter(h =>
                isPointInFlatPolygon(h.points[0], h.points[1], outerGeom.points)
            );
            rings.push({
                ...outerGeom,
                holes: matchedHoles
            });
        }

        if (!rings.length) continue;

        zones.push({
            id: doc.id ?? `water-zone-${i}`,
            archetype,
            flowAngle: flowAngleRad,
            flowAngleRad,
            flowX: Math.cos(flowAngleRad),
            flowY: Math.sin(flowAngleRad),
            speed,
            flowSpeed: speed,
            swashSurge,
            shoreWaves,
            swashMargin,
            runoffMargin,
            elevation: { bottom: bottomElev, top: topElev },
            rings
        });
    }

    return zones;
}

/**
 * Decompose a zone's global flow unit vector `(flowX, flowY)` against the local shoreline normal
 * `(shoreNormalX, shoreNormalY)` (pointing from the dry bank into the water) and signed distance.
 *
 * - When global flow points away from the shore (`flowIntoWater > 0`), preserves the full outward
 *   flow into the water body without pulling blood back toward the bank.
 * - When global flow is parallel to the shore (`flowIntoWater ≈ 0`), injects an outward eddy/diffusion
 *   component (`offshoreFloor`) so shoreline blood trails visibly out into the water channel instead
 *   of hugging the bank wall.
 * - When global flow angles obliquely toward the shore (`flowIntoWater < 0`), deflects the blocked
 *   normal velocity along `downBankTang` while still billowing outward into the water body.
 *
 * @param {number} flowX
 * @param {number} flowY
 * @param {number} shoreNormalX
 * @param {number} shoreNormalY
 * @param {number} [signedDist=10]
 * @returns {{shoreTangentX: number, shoreTangentY: number, downBankTangX: number, downBankTangY: number, driftX: number, driftY: number, driftAngle: number}}
 */
export function computeLocalWaterDrift(flowX, flowY, shoreNormalX, shoreNormalY, signedDist = 10) {
    const shoreTangentX = -shoreNormalY;
    const shoreTangentY = shoreNormalX;
    const dotTang = flowX * shoreTangentX + flowY * shoreTangentY;
    const tangSign = Math.abs(dotTang) > 0.04 ? Math.sign(dotTang) : 1;
    const downBankTangX = shoreTangentX * tangSign;
    const downBankTangY = shoreTangentY * tangSign;

    const flowIntoWater = flowX * shoreNormalX + flowY * shoreNormalY;
    const flowAlongBank = Math.abs(dotTang);
    const nearShoreFactor = Math.max(0, 1 - Math.max(0, signedDist) / 90);

    let effectiveNormalComp;
    let effectiveTangComp;
    if (flowIntoWater >= 0) {
        const offshoreFloor = 0.36 * nearShoreFactor;
        effectiveNormalComp = Math.max(flowIntoWater, offshoreFloor + flowIntoWater * 0.65);
        effectiveTangComp = flowAlongBank;
    } else {
        effectiveNormalComp = flowIntoWater * Math.pow(1 - nearShoreFactor, 2.5) + 0.34 * nearShoreFactor;
        effectiveTangComp = Math.max(flowAlongBank, Math.abs(flowIntoWater) * 0.85 * nearShoreFactor);
    }

    const rawDriftX = downBankTangX * effectiveTangComp + shoreNormalX * effectiveNormalComp;
    const rawDriftY = downBankTangY * effectiveTangComp + shoreNormalY * effectiveNormalComp;
    const driftLen = Math.hypot(rawDriftX, rawDriftY) || 1;
    const driftX = rawDriftX / driftLen;
    const driftY = rawDriftY / driftLen;

    return {
        shoreTangentX,
        shoreTangentY,
        downBankTangX,
        downBankTangY,
        driftX,
        driftY,
        driftAngle: Math.atan2(driftY, driftX)
    };
}

/**
 * Dynamically synchronize an active water plume, shoreline runoff, or shoreline seepage with the
 * live shader uniforms (`uFlowAngle`, `uSpeed`) of its `ionrift-waterline` region so changing
 * Flow Direction in the Waterline UI immediately steers existing blood trails on the canvas.
 * @param {Object} effect
 */
export function syncWaterEffectFlow(effect) {
    if (!effect || !effect.zoneId) return;
    const waterMgr = globalThis.game?.ionrift?.waterManager ?? globalThis.WaterManager ?? null;
    const liveMesh = waterMgr?.getMeshesForRegion?.(effect.zoneId)?.[0];
    const liveU = liveMesh?.mesh?.shader?.uniforms
        ?? liveMesh?.shader?.uniforms
        ?? liveMesh?.uniforms
        ?? null;
    if (!liveU || typeof liveU.uFlowAngle !== "number") return;

    const nx = effect.shoreNormalX ?? effect.shoreNormal?.x ?? 1;
    const ny = effect.shoreNormalY ?? effect.shoreNormal?.y ?? 0;
    const local = computeLocalWaterDrift(
        Math.cos(liveU.uFlowAngle),
        Math.sin(liveU.uFlowAngle),
        nx,
        ny,
        effect.signedDist ?? 8
    );

    effect.driftX = local.driftX;
    effect.driftY = local.driftY;
    effect.downBankTangX = local.downBankTangX;
    effect.downBankTangY = local.downBankTangY;
    if (effect.downBankTang) {
        effect.downBankTang.x = local.downBankTangX;
        effect.downBankTang.y = local.downBankTangY;
    }
    if (typeof liveU.uSpeed === "number" && Number.isFinite(liveU.uSpeed)) {
        const rawSpeed = Math.max(0.08, Math.min(2.2, liveU.uSpeed));
        const propSpeed = 0.14 + 0.86 * rawSpeed;
        effect.speed = rawSpeed;
        if (effect.animKind === "waterPlume") {
            const mult = effect.archetype === "river" ? 1.12 : (effect.archetype === "ocean" || effect.archetype === "coast" ? 0.95 : 0.68);
            effect.maxDriftPx = (18 + 38 * propSpeed) * mult;
        } else if (effect.animKind === "shoreSeepage") {
            if (effect.isTokenLeak) {
                const sev = Math.max(0.12, Math.min(1, Number(effect.damageSeverity ?? 0.5)));
                effect.reachPx = (16 + 28 * sev) * (0.75 + 0.45 * propSpeed);
            } else {
                effect.reachPx = 22 + propSpeed * 24;
            }
            effect.cycleDurationMs = Math.round(28000 / Math.max(0.28, Math.pow(propSpeed, 0.68)));
        }
    }
    if (effect.contactPlume) {
        effect.contactPlume.driftX = local.driftX;
        effect.contactPlume.driftY = local.driftY;
    }
}

/**
 * Query signed shoreline distance, shore normal, bank tangent, and local current velocity at `(x, y)`.
 * - `signedDist > 0`: point is inside water (`signedDist` px from shoreline into water).
 * - `signedDist <= 0`: point is on land (`-signedDist` px inland from shoreline).
 * - `shoreNormal`: unit vector pointing from the bank into the water (down the bank slope).
 * @param {number} x
 * @param {number} y
 * @param {Array<Object>} [waterZones=[]]
 * @param {number|null} [elevation=null]
 * @returns {Object|null}
 */
export function queryWaterAt(x, y, waterZones = [], elevation = null) {
    if (!Array.isArray(waterZones) || !waterZones.length) return null;

    let bestResult = null;
    let bestSignedDist = -Infinity;

    for (let zIdx = 0; zIdx < waterZones.length; zIdx++) {
        const zone = waterZones[zIdx];
        if (!zone?.rings?.length) continue;

        if (typeof elevation === "number" && Number.isFinite(elevation) && zone.elevation) {
            const minEl = zone.elevation.bottom ?? -Infinity;
            const maxEl = zone.elevation.top ?? Infinity;
            if (elevation < minEl - 1 || elevation > maxEl + 1) continue;
        }

        const margin = Math.max(MAX_SHORE_QUERY_MARGIN, (zone.runoffMargin || 54) + 18);

        for (let rIdx = 0; rIdx < zone.rings.length; rIdx++) {
            const ring = zone.rings[rIdx];
            const b = ring.bounds;
            if (
                x < b.minX - margin
                || x > b.maxX + margin
                || y < b.minY - margin
                || y > b.maxY + margin
            ) {
                continue;
            }

            const inOuter = isPointInFlatPolygon(x, y, ring.points);
            const inHole = Boolean(
                inOuter
                && ring.holes?.length
                && ring.holes.some(h => isPointInFlatPolygon(x, y, h.points))
            );
            const inWater = inOuter && !inHole;

            let minDistSq = Infinity;
            let closestSeg = null;
            let shoreX = x;
            let shoreY = y;

            const checkSegments = (segs) => {
                for (let s = 0; s < segs.length; s++) {
                    const seg = segs[s];
                    const vx = x - seg.x1;
                    const vy = y - seg.y1;
                    const proj = Math.max(0, Math.min(seg.len, vx * seg.ux + vy * seg.uy));
                    const qx = seg.x1 + seg.ux * proj;
                    const qy = seg.y1 + seg.uy * proj;
                    const d2 = (x - qx) * (x - qx) + (y - qy) * (y - qy);
                    if (d2 < minDistSq) {
                        minDistSq = d2;
                        closestSeg = seg;
                        shoreX = qx;
                        shoreY = qy;
                    }
                }
            };

            checkSegments(ring.segments);
            if (ring.holes?.length) {
                for (let h = 0; h < ring.holes.length; h++) {
                    checkSegments(ring.holes[h].segments);
                }
            }

            if (!closestSeg) continue;
            const shoreDist = Math.sqrt(minDistSq);
            if (!inWater && shoreDist > margin) continue;

            const signedDist = inWater ? shoreDist : -shoreDist;
            if (signedDist <= bestSignedDist) continue;

            // Compute smooth inward shore normal (pointing from dry bank into water)
            let shoreNormalX = closestSeg.inwardNx;
            let shoreNormalY = closestSeg.inwardNy;
            if (shoreDist > 0.75) {
                const toWaterX = inWater ? (x - shoreX) / shoreDist : (shoreX - x) / shoreDist;
                const toWaterY = inWater ? (y - shoreY) / shoreDist : (shoreY - y) / shoreDist;
                const dotSeg = toWaterX * closestSeg.inwardNx + toWaterY * closestSeg.inwardNy;
                if (dotSeg > 0.15) {
                    const mx = toWaterX * 0.65 + closestSeg.inwardNx * 0.35;
                    const my = toWaterY * 0.65 + closestSeg.inwardNy * 0.35;
                    const mLen = Math.hypot(mx, my) || 1;
                    shoreNormalX = mx / mLen;
                    shoreNormalY = my / mLen;
                }
            }

            const localDrift = computeLocalWaterDrift(
                zone.flowX,
                zone.flowY,
                shoreNormalX,
                shoreNormalY,
                signedDist
            );
            const {
                shoreTangentX,
                shoreTangentY,
                downBankTangX,
                downBankTangY,
                driftX,
                driftY,
                driftAngle
            } = localDrift;

            bestSignedDist = signedDist;
            bestResult = {
                inWater,
                inSwashZone: !inWater && (-signedDist <= zone.swashMargin),
                inRunoffZone: !inWater && (-signedDist <= zone.runoffMargin),
                signedDist,
                shoreDist,
                shoreX,
                shoreY,
                shoreNormalX,
                shoreNormalY,
                shoreNormal: { x: shoreNormalX, y: shoreNormalY },
                shoreNormalAngle: Math.atan2(shoreNormalY, shoreNormalX),
                shoreTangentX,
                shoreTangentY,
                downBankTangX,
                downBankTangY,
                downBankTang: { x: downBankTangX, y: downBankTangY },
                driftX,
                driftY,
                driftAngle,
                speed: zone.speed,
                swashSurge: zone.swashSurge,
                swashMargin: zone.swashMargin,
                runoffMargin: zone.runoffMargin,
                archetype: zone.archetype,
                zoneId: zone.id,
                zone
            };
        }
    }

    return bestResult;
}

/**
 * Create an exaggerated-timeline in-water blood plume specification (`slice`, `crater`, or `droplet`)
 * that blooms on impact, streaks/curls with the water current, and gradually washes away over ~30-50s.
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {Object}
 */
export function createWaterPlumeSpec(opts, rng = Math.random) {
    const {
        kind = "droplet",
        x = 0,
        y = 0,
        r: optR,
        radius: optRadius,
        angle = 0,
        spinePts = null,
        palette = PALETTES.humanoid,
        waterQuery = null,
        isContactPlume = false,
        delayMs = 0,
        durationMs: explicitDuration
    } = opts;
    const radius = Number(optRadius ?? optR ?? 3.2) || 3.2;

    const wq = waterQuery || {
        inWater: true,
        signedDist: 24,
        shoreX: x - 24,
        shoreY: y,
        shoreNormalX: 1,
        shoreNormalY: 0,
        downBankTangX: 0,
        downBankTangY: 1,
        driftX: Math.cos(angle),
        driftY: Math.sin(angle),
        speed: 0.65,
        swashSurge: 20,
        archetype: "river"
    };

    const rawSpeed = Math.max(0.08, Math.min(2.2, Number(wq.speed || 0.65)));
    const proportionalSpeed = 0.14 + 0.86 * rawSpeed;
    const baseDuration = explicitDuration
        ?? Math.round(WATER_PLUME_DURATION_MS * (0.90 + rng() * 0.26) / Math.pow(Math.max(0.30, proportionalSpeed), 0.25));

    // Proportional subsurface drift distance: moves noticeably slower than 1:1 surface wave speed
    // while remaining clearly indicative of water flow direction and speed
    const archetypeDriftMult = wq.archetype === "river"
        ? 1.12
        : (wq.archetype === "ocean" || wq.archetype === "coast" ? 0.95 : 0.68);
    const maxDriftPx = (18 + 38 * proportionalSpeed) * archetypeDriftMult * (0.90 + rng() * 0.22);

    const nodes = [];
    if (kind === "slice" && Array.isArray(spinePts) && spinePts.length >= 2) {
        const stride = Math.max(1, Math.floor(spinePts.length / 10));
        for (let i = 0; i < spinePts.length; i += stride) {
            const pt = spinePts[i];
            const frac = i / Math.max(1, spinePts.length - 1);
            nodes.push({
                x: pt.x,
                y: pt.y,
                originX: pt.x,
                originY: pt.y,
                r: Math.max(2.2, (pt.w || radius) * (1.42 + 0.38 * Math.sin(frac * Math.PI))),
                streamRank: frac * 0.55,
                mobility: 0.42 + frac * 0.58 + (rng() - 0.5) * 0.12,
                curlAmp: (4.2 + rng() * 5.5) * (0.65 + frac * 0.45),
                curlPhase: frac * Math.PI * 2.0 + rng() * 1.4,
                shorePull: Math.max(0, 1 - (pt.signedDist ?? wq.signedDist) / 68) * (12.0 + frac * 8.0),
                color: i % 3 === 0 ? palette.dark : pickPaletteTone(palette, rng)
            });
        }
        const lastPt = spinePts[spinePts.length - 1];
        if (nodes.length < 2 || Math.hypot(nodes[nodes.length - 1].x - lastPt.x, nodes[nodes.length - 1].y - lastPt.y) > 2) {
            nodes.push({
                x: lastPt.x,
                y: lastPt.y,
                originX: lastPt.x,
                originY: lastPt.y,
                r: Math.max(1.8, (lastPt.w || radius) * 1.15),
                streamRank: 0.55,
                mobility: 0.95,
                curlAmp: 5.5 + rng() * 3.8,
                curlPhase: Math.PI * 2.0 + rng() * 1.2,
                shorePull: 11.0,
                color: palette.primary
            });
        }
        // Short leading confluence lobes that cluster and merge into a soft pool rather than a long thin stripe,
        // using a deterministic local PRNG so upstream burst particle RNG state is unaffected
        const slashDirX = Math.cos(angle) * 0.22 + wq.driftX * 0.78 + wq.shoreNormalX * 0.20;
        const slashDirY = Math.sin(angle) * 0.22 + wq.driftY * 0.78 + wq.shoreNormalY * 0.20;
        const sLen = Math.hypot(slashDirX, slashDirY) || 1;
        const leadUx = slashDirX / sLen;
        const leadUy = slashDirY / sLen;
        const perpUx = -leadUy;
        const perpUy = leadUx;
        let wakeSeed = (Math.floor(Math.abs(lastPt.x * 31 + lastPt.y * 17)) % 2147483646) + 1;
        const wakeRng = () => {
            wakeSeed = (wakeSeed * 48271) % 2147483647;
            return (wakeSeed - 1) / 2147483646;
        };
        const wakeCount = 3;
        for (let wIdx = 1; wIdx <= wakeCount; wIdx++) {
            const wf = wIdx / wakeCount;
            const stepDist = wIdx * Math.max(2.6, radius * 1.05);
            const latSpread = ((wIdx % 2 === 0 ? 1 : -1) * (1 - wf * 0.45) * Math.max(2.0, radius * 0.65));
            nodes.push({
                x: lastPt.x + leadUx * stepDist + perpUx * latSpread,
                y: lastPt.y + leadUy * stepDist + perpUy * latSpread,
                originX: lastPt.x,
                originY: lastPt.y,
                r: Math.max(1.8, (lastPt.w || radius) * (1.28 - wf * 0.25)),
                streamRank: 0.55 + wf * 0.30,
                mobility: 0.78 + wf * 0.38,
                curlAmp: 4.5 + wf * 4.8 + wakeRng() * 3.0,
                curlPhase: Math.PI * (1.2 + wf * 1.1) + wakeRng() * 1.2,
                shorePull: Math.max(0, 1 - (wq.signedDist || 12) / 68) * (12.0 + wf * 8.0),
                color: wIdx === wakeCount ? palette.bright : pickPaletteTone(palette, wakeRng)
            });
        }
    } else if (kind === "crater") {
        const count = 8;
        for (let i = 0; i < count; i++) {
            const frac = i / (count - 1);
            const lobeA = angle + (frac - 0.5) * Math.PI * 1.1 + (rng() - 0.5) * 0.30;
            const lobeD = i === 0 ? 0 : radius * (0.28 + rng() * 0.55);
            const flowLead = frac * radius * 1.10;
            nodes.push({
                x: x + Math.cos(lobeA) * lobeD + wq.driftX * flowLead,
                y: y + Math.sin(lobeA) * lobeD + wq.driftY * flowLead,
                originX: x,
                originY: y,
                r: Math.max(2.6, radius * (1.35 - frac * 0.34 + rng() * 0.20)),
                streamRank: frac * 0.80,
                mobility: 0.32 + frac * 0.82,
                curlAmp: 3.8 + frac * 6.0 + rng() * 2.8,
                curlPhase: i * 1.15 + rng() * 1.2,
                shorePull: Math.max(0, 1 - (wq.signedDist || 20) / 68) * (12.0 + frac * 8.0),
                color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
            });
        }
    } else {
        // Droplet / wading step plume: short feeder stretch that quickly groups into a wider diffused pool
        const nodeCount = 5;
        const entryStep = Math.max(2.2, radius * 1.05);
        const entryDirX = Math.cos(angle) * 0.22 + wq.driftX * 0.78 + wq.shoreNormalX * 0.20;
        const entryDirY = Math.sin(angle) * 0.22 + wq.driftY * 0.78 + wq.shoreNormalY * 0.20;
        const eLen = Math.hypot(entryDirX, entryDirY) || 1;
        const ux = entryDirX / eLen;
        const uy = entryDirY / eLen;
        const px = -uy;
        const py = ux;

        for (let i = 0; i < nodeCount; i++) {
            const frac = i / (nodeCount - 1);
            const lat = i === 0 ? 0 : ((i % 2 === 0 ? 1 : -1) * Math.sin(frac * Math.PI) * Math.max(1.8, radius * 0.65));
            nodes.push({
                x: x + ux * (i * entryStep * 0.78) + px * lat,
                y: y + uy * (i * entryStep * 0.78) + py * lat,
                originX: x,
                originY: y,
                r: Math.max(1.8, radius * (1.36 - frac * 0.24)),
                streamRank: frac * 0.78,
                mobility: 0.30 + frac * 0.82,
                curlAmp: (2.8 + frac * 5.2) * (0.8 + rng() * 0.4),
                curlPhase: frac * Math.PI * 1.6 + rng() * Math.PI,
                shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (11.0 + frac * 8.0),
                color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
            });
        }
    }

    return {
        animKind: "waterPlume",
        plumeKind: kind,
        isContactPlume: Boolean(isContactPlume),
        zoneId: wq.zoneId ?? wq.zone?.id ?? null,
        archetype: wq.archetype ?? "river",
        x,
        y,
        radius,
        palette,
        nodes,
        driftX: wq.driftX,
        driftY: wq.driftY,
        shoreNormalX: wq.shoreNormalX,
        shoreNormalY: wq.shoreNormalY,
        downBankTangX: wq.downBankTangX,
        downBankTangY: wq.downBankTangY,
        shoreX: wq.shoreX,
        shoreY: wq.shoreY,
        signedDist: wq.signedDist,
        speed: rawSpeed,
        maxDriftPx,
        curlFreq: (0.42 + 0.52 * proportionalSpeed) * (0.85 + rng() * 0.30),
        waveCycles: (0.90 + 1.25 * proportionalSpeed) * (0.85 + rng() * 0.30),
        swashAmp: Math.min(10, (wq.swashSurge || 18) * 0.30),
        hasImpactRing: radius >= 2.2,
        delayMs,
        durationMs: baseDuration
    };
}

/**
 * Evaluate the advected world positions, diffused radii, and wash-out opacity of a water plume
 * at normalized `progress` in `[0, 1]`.
 * @param {Object} plume
 * @param {number} progress
 * @returns {{alpha: number, haloAlpha: number, coreAlpha: number, points: Array<{x: number, y: number, s: number, r: number, haloR: number, color: number}>, ringRadius: number, ringAlpha: number}}
 */
export function evaluateWaterPlumeAtProgress(plume, progress) {
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    const isContact = Boolean(plume.isContactPlume);

    // Direct water impacts start immediately visible at touchdown (no vanish-to-zero and regrow),
    // while rivulet-fed contact plumes ramp in smoothly as the trickle enters the water
    const bloomEnv = isContact
        ? Math.min(1, (p + 0.002) / 0.022)
        : (0.86 + 0.14 * Math.min(1, p / 0.008));
    const washRemain = p < 0.32
        ? 1.0
        : Math.pow(Math.max(0, 1 - (p - 0.32) / 0.68), 1.48);
    const alpha = bloomEnv * washRemain;

    // Viscous, steady subsurface advection curve (never shrinks below 1.0x on direct impact)
    const driftProgress = Math.pow(p, 0.88);
    const radiusScale = isContact
        ? (0.84 + 0.16 * bloomEnv) * (1.0 + 1.35 * Math.pow(p, 0.78))
        : (1.0 + 1.55 * Math.pow(p, 0.78));
    const spreadEnv = plume.plumeKind === "slice"
        ? (0.55 + 0.45 * Math.min(1, Math.pow(p / 0.025, 0.70)))
        : (0.35 + 0.65 * Math.min(1, Math.pow(p / 0.035, 0.65)));

    const perpX = -plume.driftY;
    const perpY = plume.driftX;
    const waveSlosh = Math.sin(p * Math.PI * 2 * (plume.waveCycles || 2)) * (plume.swashAmp || 4) * Math.min(1, p * 3);

    const points = [];
    const nodes = plume.nodes || [];
    const lastIdx = Math.max(1, nodes.length - 1);
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const sNorm = i / lastIdx;
        const rank = n.streamRank ?? sNorm;
        const streamStretch = (rank - 0.15) * (plume.radius || 3.2) * 1.45 * Math.pow(p, 0.72);
        const travel = plume.maxDriftPx * driftProgress * (n.mobility ?? 1.0) + streamStretch;
        const curl = Math.sin(p * Math.PI * (plume.curlFreq || 0.8) * 2 + (n.curlPhase || 0))
            * (n.curlAmp || 4.5)
            * Math.pow(p, 0.70);
        const offshorePull = (n.shorePull || 0) * Math.pow(p, 0.82) + waveSlosh * 0.32;

        const ox = n.originX ?? n.x;
        const oy = n.originY ?? n.y;
        const baseX = ox + (n.x - ox) * spreadEnv;
        const baseY = oy + (n.y - oy) * spreadEnv;

        let nx = baseX + plume.driftX * travel + perpX * curl + plume.shoreNormalX * offshorePull;
        let ny = baseY + plume.driftY * travel + perpY * curl + plume.shoreNormalY * offshorePull;

        // Keep water plume nodes on the water side of the shoreline
        if (typeof plume.shoreX === "number" && typeof plume.shoreY === "number") {
            const relX = nx - plume.shoreX;
            const relY = ny - plume.shoreY;
            const projShore = relX * plume.shoreNormalX + relY * plume.shoreNormalY;
            if (projShore < 3.5) {
                const push = 3.5 - projShore;
                nx += plume.shoreNormalX * push;
                ny += plume.shoreNormalY * push;
            }
        }

        const rScaled = n.r * radiusScale;
        points.push({
            x: nx,
            y: ny,
            s: sNorm,
            r: rScaled,
            haloR: rScaled * (2.55 + p * 1.15),
            color: n.color ?? plume.palette?.primary ?? 0x7A0912
        });
    }

    // Subtle expanding crimson surface-tension ring during the initial ~3.5s entry
    const ringProgress = Math.min(1, p / 0.09);
    const ringRadius = plume.hasImpactRing && ringProgress < 1
        ? plume.radius * (1.2 + 3.4 * Math.pow(ringProgress, 0.65))
        : 0;
    const ringAlpha = ringRadius > 0
        ? (1 - ringProgress) * 0.34 * bloomEnv
        : 0;

    return {
        alpha,
        coreAlpha: 0.56 * alpha * Math.pow(Math.max(0, 1 - p * 0.58), 1.3),
        haloAlpha: 0.24 * alpha,
        points,
        ringProgress,
        ringRadius,
        ringAlpha
    };
}

/**
 * Create a shoreline bank runoff & swash wave-washing specification for blood that lands
 * on the bank near the waterline (`-runoffMargin <= signedDist <= 0`).
 *
 * Over an exaggerated ~30-45s timeline:
 * 1. Thin crimson rivulets creep down the bank slope (`shoreNormal`) from `(x, y)` to `(shoreX, shoreY)`.
 * 2. Upon touching the waterline, the rivulet feeds a drifting shoreline blood plume that streaks downstream
 *    and establishes a persistent shoreline seepage connection (`seepageSpec`).
 * 3. Lapping waves over the swash zone (`-swashMargin .. 0`) pull backwash blood tongues into the water
 *    and gradually wash the wet shoreline stain clean while leaving any upper dry-bank trickle baked.
 *
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {Object|null}
 */
export function createShoreRunoffSpec(opts, rng = Math.random) {
    const {
        x,
        y,
        r: optR,
        radius: optRadius,
        palette = PALETTES.humanoid,
        waterQuery,
        swashStain = null,
        delayMs = 0,
        durationMs: explicitDuration
    } = opts;
    const radius = Number(optRadius ?? optR ?? 2.8) || 2.8;

    if (!waterQuery || waterQuery.inWater) return null;
    const bankDist = Math.max(1.5, -waterQuery.signedDist);
    if (bankDist > (waterQuery.runoffMargin || 64)) return null;

    const nx = waterQuery.shoreNormalX;
    const ny = waterQuery.shoreNormalY;
    const tx = waterQuery.downBankTangX;
    const ty = waterQuery.downBankTangY;

    // Build 1-2 meandering rivulet paths from (x, y) down the bank slope to the shoreline
    const rivuletCount = radius >= 3.6 && bankDist <= 42 ? 2 : 1;
    const rivulets = [];
    const tangFlowAlign = Math.abs((waterQuery.driftX || 0) * tx + (waterQuery.driftY || 0) * ty);

    for (let rIdx = 0; rIdx < rivuletCount; rIdx++) {
        const startLat = rIdx === 0 ? 0 : ((rng() < 0.5 ? -1 : 1) * Math.min(8, radius * 0.9));
        const sx = x + tx * startLat;
        const sy = y + ty * startLat;
        const totalLen = bankDist + 5.0 + rng() * 4.0;
        const segSteps = Math.max(8, Math.min(72, Math.ceil(totalLen / RIVULET_SAMPLE_SPACING)));
        const pts = [];
        const dryPts = [];
        const phase = rng() * Math.PI * 2;
        const driftTang = (0.12 + 0.35 * tangFlowAlign + rng() * 0.16) * bankDist;

        for (let s = 0; s <= segSteps; s++) {
            const t = s / segSteps;
            const along = totalLen * t;
            const meander = Math.sin(t * Math.PI * 1.8 + phase) * Math.min(3.5, bankDist * 0.12) * Math.sin(t * Math.PI);
            const tangShift = driftTang * Math.pow(t, 1.35) + meander;
            const px = sx + nx * along + tx * tangShift;
            const py = sy + ny * along + ty * tangShift;
            const localSignedDist = waterQuery.signedDist + along;
            const inSwash = localSignedDist > -(waterQuery.swashMargin * 0.78);
            const w = Math.max(0.55, Math.min(2.1, radius * 0.36) * (1.0 - t * 0.38 + 0.18 * Math.sin(t * Math.PI)));

            const ptObj = { x: px, y: py, w, t, signedDist: localSignedDist, inSwash };
            pts.push(ptObj);

            // Points above the active wave swash line remain permanently dried on the upper stone bank
            if (!inSwash) {
                dryPts.push(ptObj);
            }
        }

        const entryPt = pts[pts.length - 1];
        rivulets.push({
            pts,
            dryPts,
            entryX: entryPt.x,
            entryY: entryPt.y,
            headR: Math.max(0.85, Math.min(2.2, radius * 0.42)),
            staggerFrac: rIdx * 0.04
        });
    }

    const durationMs = explicitDuration
        ?? Math.round(SHORE_RUNOFF_DURATION_MS * (0.90 + rng() * 0.25));
    const creepFrac = 0.045;
    const arrivalDelayMs = delayMs + Math.round(durationMs * creepFrac);

    const primaryEntry = rivulets[0];
    const contactPlume = createWaterPlumeSpec({
        kind: "droplet",
        x: primaryEntry.entryX + nx * 4.0,
        y: primaryEntry.entryY + ny * 4.0,
        radius: Math.max(1.8, radius * 0.72),
        angle: Math.atan2(ny * 0.38 + waterQuery.driftY * 0.62, nx * 0.38 + waterQuery.driftX * 0.62),
        palette,
        isContactPlume: true,
        waterQuery: {
            ...waterQuery,
            inWater: true,
            signedDist: 6.0
        }
    }, rng);

    const seepageSpec = createShoreSeepageSpec({
        shoreX: primaryEntry.entryX - nx * 2.0,
        shoreY: primaryEntry.entryY - ny * 2.0,
        radius: Math.max(2.6, radius * 0.88),
        palette,
        waterQuery,
        delayMs: arrivalDelayMs
    }, rng);

    return {
        animKind: "shoreRunoff",
        zoneId: waterQuery.zoneId ?? waterQuery.zone?.id ?? null,
        x,
        y,
        radius,
        palette,
        rivulets,
        contactPlume,
        seepageSpec,
        swashStain,
        creepFrac,
        shoreNormalX: nx,
        shoreNormalY: ny,
        shoreNormal: { x: nx, y: ny },
        downBankTangX: tx,
        downBankTangY: ty,
        downBankTang: { x: tx, y: ty },
        driftX: waterQuery.driftX,
        driftY: waterQuery.driftY,
        swashMargin: waterQuery.swashMargin,
        signedDist: waterQuery.signedDist,
        waveCycles: 4 + Math.floor(rng() * 3),
        dryBankBaked: false,
        delayMs,
        durationMs
    };
}

/**
 * Create a persistent shoreline blood seepage specification at a shoreline blood connection
 * `(shoreX, shoreY)` where permanent dry-land blood meets the water's edge.
 *
 * Instead of cutting blood off harshly at the shoreline polygon boundary, each shoreline
 * connection maintains a soft feathered crimson meniscus cushion at the water's edge and
 * continuously seeps slow crimson wisps out into the water along the water's flow direction
 * (`driftX, driftY`), gradually dispersing to `alpha = 0` downstream.
 *
 * @param {Object} opts
 * @param {() => number} [rng=Math.random]
 * @returns {Object|null}
 */
export function createShoreSeepageSpec(opts, parentRng = Math.random) {
    let subSeed = Math.floor(parentRng() * 2147483646) + 1;
    const rng = () => {
        subSeed = (subSeed * 48271) % 2147483647;
        return (subSeed - 1) / 2147483646;
    };
    const {
        shoreX,
        shoreY,
        x,
        y,
        r: optR,
        radius: optRadius,
        palette = PALETTES.humanoid,
        waterQuery,
        delayMs = 450,
        durationMs: explicitDuration
    } = opts;

    if (!waterQuery) return null;
    const sx = typeof shoreX === "number" ? shoreX : (waterQuery.shoreX ?? x ?? 0);
    const sy = typeof shoreY === "number" ? shoreY : (waterQuery.shoreY ?? y ?? 0);
    const radius = Math.max(2.8, Math.min(11.5, Number(optRadius ?? optR ?? 4.0) || 4.0));

    const nx = waterQuery.shoreNormalX ?? 1;
    const ny = waterQuery.shoreNormalY ?? 0;
    const tx = waterQuery.downBankTangX ?? -ny;
    const ty = waterQuery.downBankTangY ?? nx;
    const driftX = waterQuery.driftX ?? tx;
    const driftY = waterQuery.driftY ?? ty;
    const rawSpeed = Math.max(0.08, Math.min(2.2, Number(waterQuery.speed || 0.65)));
    const proportionalSpeed = 0.14 + 0.86 * rawSpeed;

    // Short feeder reach into an amalgamated pool and slow, viscous cycle period (~24s–48s per cycle)
    const reachPx = (22 + proportionalSpeed * 24) * (0.90 + rng() * 0.20);
    const cycleDurationMs = Math.round((28000 / Math.max(0.28, Math.pow(proportionalSpeed, 0.68))) * (0.92 + rng() * 0.16));

    const wisps = [];
    const wispCount = 4;
    for (let i = 0; i < wispCount; i++) {
        const tangOffset = (i - 1.5) * Math.min(6.5, radius * 0.82) + (rng() - 0.5) * 2.4;
        wisps.push({
            phaseOffset: i / wispCount,
            tangOffset,
            reachScale: 0.86 + (i === 1 || i === 2 ? 0.22 : 0.06) + rng() * 0.14,
            curlAmp: 2.2 + rng() * 3.0,
            curlSign: i % 2 === 0 ? 1 : -1,
            seedPhase: rng() * Math.PI * 2,
            widthScale: 0.90 + (i === 1 ? 0.24 : 0.12),
            color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
        });
    }

    const durationMs = explicitDuration ?? SHORE_SEEPAGE_DURATION_MS;

    return {
        animKind: "shoreSeepage",
        isTokenLeak: false,
        zoneId: waterQuery.zoneId ?? waterQuery.zone?.id ?? null,
        shoreX: sx,
        shoreY: sy,
        bankX: sx - nx * 2.0,
        bankY: sy - ny * 2.0,
        signedDist: 6,
        radius,
        palette,
        shoreNormalX: nx,
        shoreNormalY: ny,
        downBankTangX: tx,
        downBankTangY: ty,
        driftX,
        driftY,
        speed: rawSpeed,
        reachPx,
        cycleDurationMs,
        wisps,
        delayMs,
        durationMs
    };
}

/**
 * Create a persistent in-water blood leak specification for a damaged token standing in water,
 * scaled proportionally to the token's `damageSeverity` in `[0, 1]`.
 *
 * Short crimson tributaries emerge from beneath the token's submerged downstream rim and quickly
 * converge into a soft, faded amalgamated pool drifting with the water current.
 *
 * @param {Object} opts
 * @param {() => number} [parentRng=Math.random]
 * @returns {Object|null}
 */
export function createTokenWaterLeakSpec(opts, parentRng = Math.random) {
    let subSeed = Math.floor(parentRng() * 2147483646) + 1;
    const rng = () => {
        subSeed = (subSeed * 48271) % 2147483647;
        return (subSeed - 1) / 2147483646;
    };
    const {
        tokenId = null,
        x = 0,
        y = 0,
        tokenRadius = 36,
        damageSeverity = 0.45,
        palette = PALETTES.humanoid,
        waterQuery,
        delayMs = 120,
        durationMs: explicitDuration
    } = opts;

    if (!waterQuery) return null;
    const sev = Math.max(0.12, Math.min(1.0, Number(damageSeverity) || 0.35));
    const tokR = Math.max(16, Number(tokenRadius) || 36);
    const radius = Math.max(2.6, Math.min(11.5, (tokR * 0.115) * (0.55 + 0.95 * sev)));

    const nx = waterQuery.shoreNormalX ?? 1;
    const ny = waterQuery.shoreNormalY ?? 0;
    const tx = waterQuery.downBankTangX ?? -ny;
    const ty = waterQuery.downBankTangY ?? nx;
    const driftX = waterQuery.driftX ?? tx;
    const driftY = waterQuery.driftY ?? ty;
    const rawSpeed = Math.max(0.08, Math.min(2.2, Number(waterQuery.speed || 0.65)));
    const proportionalSpeed = 0.14 + 0.86 * rawSpeed;

    const reachPx = (16 + 28 * sev) * (0.75 + 0.45 * proportionalSpeed) * (0.92 + rng() * 0.16);
    const cycleDurationMs = Math.round((26000 / Math.max(0.28, Math.pow(proportionalSpeed, 0.68))) * (0.92 + rng() * 0.16));

    const wispCount = Math.max(2, Math.min(5, Math.round(2 + sev * 3)));
    const wisps = [];
    const lateralSpan = tokR * (0.28 + 0.24 * sev);
    for (let i = 0; i < wispCount; i++) {
        const normIdx = wispCount > 1 ? (i / (wispCount - 1)) - 0.5 : 0;
        const tangOffset = normIdx * lateralSpan * 2 + (rng() - 0.5) * 3.0;
        wisps.push({
            phaseOffset: i / wispCount,
            tangOffset,
            reachScale: 0.84 + (1 - Math.abs(normIdx)) * 0.26 + rng() * 0.12,
            curlAmp: 2.0 + rng() * 2.8,
            curlSign: i % 2 === 0 ? 1 : -1,
            seedPhase: rng() * Math.PI * 2,
            widthScale: 0.88 + (1 - Math.abs(normIdx)) * 0.24,
            color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
        });
    }

    const durationMs = explicitDuration ?? SHORE_SEEPAGE_DURATION_MS;

    return {
        animKind: "shoreSeepage",
        isTokenLeak: true,
        tokenId,
        zoneId: waterQuery.zoneId ?? waterQuery.zone?.id ?? null,
        x,
        y,
        shoreX: x,
        shoreY: y,
        bankX: x,
        bankY: y,
        tokenRadius: tokR,
        damageSeverity: sev,
        fadeMultiplier: 1.0,
        signedDist: Math.max(12, waterQuery.signedDist ?? 24),
        radius,
        palette,
        shoreNormalX: nx,
        shoreNormalY: ny,
        downBankTangX: tx,
        downBankTangY: ty,
        driftX,
        driftY,
        speed: rawSpeed,
        reachPx,
        cycleDurationMs,
        wisps,
        delayMs,
        durationMs
    };
}

/**
 * Evaluate the continuous shoreline or damaged-token seepage state (contact cushion, short converging
 * tributary stretches, and faded amalgamated downstream pool) at a given `progress` in `[0, 1]` or `elapsedMs`.
 *
 * @param {Object} seepage
 * @param {number} progress - Normalized `[0, 1]` across `seepage.durationMs`
 * @param {number} [elapsedMs] - Optional explicit elapsed milliseconds
 * @returns {{envelope: number, meniscus: {x: number, y: number, rx: number, ry: number, angle: number, coreAlpha: number, haloAlpha: number}, amalgamatedPool: Array<{x: number, y: number, r: number, coreAlpha: number, haloAlpha: number}>, wisps: Array<{wispAlpha: number, color: number, points: Array<{x: number, y: number, s: number, coreR: number, haloR: number, alpha: number, coreAlpha: number, haloAlpha: number}>}>}}
 */
export function evaluateShoreSeepageAtProgress(seepage, progress, elapsedMs) {
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    const totalMs = seepage.durationMs || SHORE_SEEPAGE_DURATION_MS;
    const tMs = typeof elapsedMs === "number" ? Math.max(0, elapsedMs) : (p * totalMs);

    // Smoothly ramp in over the first ~2.2s, then hold steady across the long encounter window
    // before gently tapering out over the final 10% of its 40-minute duration
    const rampIn = Math.min(1, tMs / 2200);
    const lateFade = p < 0.90 ? 1.0 : Math.pow(Math.max(0, 1 - (p - 0.90) / 0.10), 1.4);
    const isTokenLeak = Boolean(seepage.isTokenLeak);
    const sev = isTokenLeak ? Math.max(0.10, Math.min(1.0, Number(seepage.damageSeverity ?? 0.5))) : 1.0;
    const severityAlphaScale = isTokenLeak ? (0.34 + 0.66 * Math.pow(sev, 0.78)) : 1.0;
    const fadeMult = Math.max(0, Math.min(1, Number(seepage.fadeMultiplier ?? 1.0)));
    const envelope = rampIn * lateFade * severityAlphaScale * fadeMult;

    const nx = seepage.shoreNormalX ?? 1;
    const ny = seepage.shoreNormalY ?? 0;
    const tx = seepage.downBankTangX ?? -ny;
    const ty = seepage.downBankTangY ?? nx;
    const dx = seepage.driftX ?? tx;
    const dy = seepage.driftY ?? ty;
    const perpX = -dy;
    const perpY = dx;

    const cycleMs = Math.max(8000, seepage.cycleDurationMs || 28000);
    const breath = 0.92 + 0.08 * Math.sin((tMs / Math.max(6000, cycleMs * 0.45)) * Math.PI * 2);

    const anchorX = isTokenLeak
        ? ((seepage.x ?? seepage.shoreX) + dx * ((seepage.tokenRadius || 36) * 0.62))
        : (seepage.shoreX + nx * 2.5 + dx * (seepage.radius * 0.45));
    const anchorY = isTokenLeak
        ? ((seepage.y ?? seepage.shoreY) + dy * ((seepage.tokenRadius || 36) * 0.62))
        : (seepage.shoreY + ny * 2.5 + dy * (seepage.radius * 0.45));

    // Orient meniscus cushion from the bank or token rim outward along the water drift direction
    const meniscus = {
        x: anchorX,
        y: anchorY,
        rx: seepage.radius * (isTokenLeak ? (2.15 + 0.65 * sev) : 1.95) * breath,
        ry: seepage.radius * (isTokenLeak ? (1.25 + 0.45 * sev) : 1.08) * breath,
        angle: Math.atan2(dy, dx),
        coreAlpha: 0.42 * envelope,
        haloAlpha: 0.22 * envelope
    };

    const evaluatedWisps = [];
    const wisps = seepage.wisps || [];
    const spineSteps = 14;
    const reachRamp = isTokenLeak ? 1.0 : (0.28 + 0.72 * Math.pow(rampIn, 0.72));
    const baseReach = (seepage.reachPx || 38) * reachRamp;

    for (let wIdx = 0; wIdx < wisps.length; wIdx++) {
        const w = wisps[wIdx];
        const tau = ((tMs / cycleMs) + (w.phaseOffset || 0)) % 1.0;
        const cyclePulse = Math.sin(tau * Math.PI);
        const wispAlpha = (0.54 + 0.46 * Math.pow(cyclePulse, 0.70)) * envelope;

        // Short steady reach with gentle breathing so tributaries converge into a compact pool
        const wispReach = baseReach * (w.reachScale || 1.0) * (0.84 + 0.16 * cyclePulse);
        const baseR = Math.max(1.6, seepage.radius * 0.58 * (w.widthScale || 1.0));

        const pts = [];
        for (let sIdx = 0; sIdx < spineSteps; sIdx++) {
            const s = sIdx / (spineSteps - 1);
            // Tributaries start separated at the bank/rim (s = 0) and converge inward into a shared
            // confluence by s ≈ 0.45 (~10–16px out) so they merge into a single amalgamated pool
            const convergence = Math.pow(Math.max(0, 1 - s * 1.65), 1.45);
            const latOffset = (w.tangOffset || 0) * convergence;

            const curl = Math.sin(s * Math.PI * 1.65 - tau * Math.PI * 2 + (w.seedPhase || 0))
                * (w.curlAmp || 2.5)
                * (w.curlSign || 1)
                * Math.pow(s, 0.75)
                * (1 - s * 0.42);

            let px;
            let py;
            if (isTokenLeak) {
                const rimOriginX = (seepage.x ?? seepage.shoreX) + dx * ((seepage.tokenRadius || 36) * 0.60) + perpX * latOffset;
                const rimOriginY = (seepage.y ?? seepage.shoreY) + dy * ((seepage.tokenRadius || 36) * 0.60) + perpY * latOffset;
                const downstream = (2.8 + Math.pow(s, 0.82) * wispReach) * (0.88 + 0.12 * cyclePulse);
                px = rimOriginX + dx * downstream + perpX * curl;
                py = rimOriginY + dy * downstream + perpY * curl;
            } else {
                const originX = seepage.bankX + tx * latOffset;
                const originY = seepage.bankY + ty * latOffset;
                const offshore = (3.0 + Math.pow(s, 0.65) * (13.0 + seepage.radius * 1.35)) * (0.88 + 0.12 * cyclePulse);
                const downstream = Math.pow(s, 0.85) * wispReach;
                px = originX + nx * offshore + dx * downstream + perpX * curl;
                py = originY + ny * offshore + dy * downstream + perpY * curl;
            }

            // Sharp tributary core fades out early (by s ≈ 0.48) while the soft halo widens into the amalgamated pool
            const dispersionFade = Math.pow(Math.max(0, 1 - s), 1.15);
            const coreFade = Math.pow(Math.max(0, 1 - s / 0.48), 1.65);
            const coreR = Math.max(0.65, baseR * (1.0 - s * 0.52));
            const haloR = baseR * (2.10 + Math.pow(s, 0.72) * 4.40);

            const ptAlpha = wispAlpha * dispersionFade;
            pts.push({
                x: px,
                y: py,
                s,
                coreR,
                haloR,
                alpha: ptAlpha,
                coreAlpha: ptAlpha * 0.56 * coreFade,
                haloAlpha: ptAlpha * 0.20 * (0.65 + 0.50 * Math.sin(s * Math.PI))
            });
        }

        evaluatedWisps.push({
            wispAlpha,
            color: w.color ?? seepage.palette?.primary ?? 0x7A0912,
            points: pts
        });
    }

    // Broad, faded amalgamated subsurface pool where the short tributary stretches converge and disperse
    const amalgamatedPool = [];
    const poolFracs = [0.34, 0.54, 0.74];
    for (let i = 0; i < poolFracs.length; i++) {
        const pf = poolFracs[i];
        const poolSlide = 0.90 + 0.10 * Math.sin((tMs / cycleMs) * Math.PI * 2 - i * 0.9);
        const sway = Math.sin((tMs / cycleMs) * Math.PI * 2 + i * 1.4) * seepage.radius * 0.45;
        let poolX;
        let poolY;
        if (isTokenLeak) {
            const dist = ((seepage.tokenRadius || 36) * 0.65) + Math.pow(pf, 0.82) * baseReach * poolSlide;
            poolX = (seepage.x ?? seepage.shoreX) + dx * dist + perpX * sway;
            poolY = (seepage.y ?? seepage.shoreY) + dy * dist + perpY * sway;
        } else {
            const offshore = (3.0 + Math.pow(pf, 0.65) * (13.0 + seepage.radius * 1.35)) * poolSlide;
            const downstream = Math.pow(pf, 0.85) * baseReach * poolSlide;
            poolX = seepage.bankX + nx * offshore + dx * downstream + perpX * sway;
            poolY = seepage.bankY + ny * offshore + dy * downstream + perpY * sway;
        }
        const fade = Math.pow(1 - pf * 0.78, 1.25);
        amalgamatedPool.push({
            x: poolX,
            y: poolY,
            r: seepage.radius * (2.65 + i * 0.75) * breath,
            coreAlpha: 0.13 * envelope * fade,
            haloAlpha: 0.085 * envelope * fade
        });
    }

    return {
        envelope,
        meniscus,
        amalgamatedPool,
        wisps: evaluatedWisps
    };
}
