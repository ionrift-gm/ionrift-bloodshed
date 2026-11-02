/**
 * WaterlinePlume: spatial water-zone indexing (`ionrift-waterline` regions & meshes),
 * signed shoreline distance/normal queries, shoreline bank runoff rivulet generators,
 * and exaggerated-timeline water plume advection & wave wash-out models.
 */

import {
    RIVULET_SAMPLE_SPACING,
    createWaterPlumeSpec,
    evaluateWaterPlumeAtProgress,
    createShoreRunoffSpec
} from "./waterline/WaterPlumeSpec.mjs";
import {
    createShoreSeepageSpec,
    createTokenWaterLeakSpec,
    evaluateShoreSeepageAtProgress,
    evaluateShoreSeepageLinks
} from "./waterline/ShoreSeepageSpec.mjs";

export {
    RIVULET_SAMPLE_SPACING,
    createWaterPlumeSpec,
    evaluateWaterPlumeAtProgress,
    createShoreRunoffSpec,
    createShoreSeepageSpec,
    createTokenWaterLeakSpec,
    evaluateShoreSeepageAtProgress,
    evaluateShoreSeepageLinks
};

const WATER_BEHAVIOR_TYPE = "ionrift-waterline.waterFX";
const MAX_SHORE_QUERY_MARGIN = 84;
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
 * live shader uniforms (`uFlowAngle`, `uSpeed`) of its `ionrift-waterline` region.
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
