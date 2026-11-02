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
        smearLen = 0,
        angle = 0,
        spinePts = null,
        palette = PALETTES.humanoid,
        waterQuery = null,
        isContactPlume = false,
        opacityScale = 1.0,
        dispersionScale = 1.0,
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

    // Proportional subsurface drift distance with wide per-plume variation in length and angle skew
    const archetypeDriftMult = wq.archetype === "river"
        ? 1.12
        : (wq.archetype === "ocean" || wq.archetype === "coast" ? 0.95 : 0.68);
    const maxDriftPx = (16 + 40 * proportionalSpeed) * archetypeDriftMult * (0.52 + Math.pow(rng(), 0.9) * 1.25);
    const driftSkew = (rng() - 0.5) * (kind === "wade" || kind === "droplet" ? 0.68 : 0.46);
    const cosSkew = Math.cos(driftSkew);
    const sinSkew = Math.sin(driftSkew);
    const plumeDriftX = wq.driftX * cosSkew - wq.driftY * sinSkew;
    const plumeDriftY = wq.driftX * sinSkew + wq.driftY * cosSkew;

    let plumeProfile = kind;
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
                r: Math.max(1.8, (pt.w || radius) * (1.15 + 0.55 * Math.sin(frac * Math.PI) + (rng() - 0.5) * 0.35)),
                streamRank: frac * (0.45 + rng() * 0.35),
                mobility: 0.34 + frac * 0.68 + (rng() - 0.5) * 0.24,
                curlAmp: (3.2 + rng() * 7.5) * (0.55 + frac * 0.65),
                curlPhase: frac * Math.PI * 2.0 + rng() * 2.2,
                shorePull: Math.max(0, 1 - (pt.signedDist ?? wq.signedDist) / 68) * (8.0 + frac * 12.0 * (0.6 + rng() * 0.8)),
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
                r: Math.max(1.6, (lastPt.w || radius) * (0.95 + rng() * 0.35)),
                streamRank: 0.55,
                mobility: 0.85 + rng() * 0.30,
                curlAmp: 4.5 + rng() * 5.8,
                curlPhase: Math.PI * 2.0 + rng() * 1.8,
                shorePull: 9.0 + rng() * 6.0,
                color: palette.primary
            });
        }
        // Leading confluence lobes using a deterministic local PRNG so upstream burst particle RNG state is unaffected
        const slashDirX = Math.cos(angle) * 0.22 + plumeDriftX * 0.78 + wq.shoreNormalX * 0.20;
        const slashDirY = Math.sin(angle) * 0.22 + plumeDriftY * 0.78 + wq.shoreNormalY * 0.20;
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
            const stepDist = wIdx * Math.max(2.2, radius * (0.75 + wakeRng() * 0.65));
            const latSpread = ((wIdx % 2 === 0 ? 1 : -1) * (0.4 + wakeRng() * 0.9) * Math.max(1.8, radius * 0.75));
            nodes.push({
                x: lastPt.x + leadUx * stepDist + perpUx * latSpread,
                y: lastPt.y + leadUy * stepDist + perpUy * latSpread,
                originX: lastPt.x,
                originY: lastPt.y,
                r: Math.max(1.4, (lastPt.w || radius) * (1.15 - wf * 0.42 + (wakeRng() - 0.5) * 0.22)),
                streamRank: 0.50 + wf * 0.42,
                mobility: 0.68 + wf * 0.52,
                curlAmp: 3.8 + wf * 6.2 + wakeRng() * 4.0,
                curlPhase: Math.PI * (1.0 + wf * 1.3) + wakeRng() * 1.8,
                shorePull: Math.max(0, 1 - (wq.signedDist || 12) / 68) * (9.0 + wf * 10.0),
                color: wIdx === wakeCount ? palette.bright : pickPaletteTone(palette, wakeRng)
            });
        }
    } else if (kind === "crater") {
        const count = 6 + Math.floor(rng() * 4);
        for (let i = 0; i < count; i++) {
            const frac = i / Math.max(1, count - 1);
            const lobeA = angle + (frac - 0.5) * Math.PI * 1.25 + (rng() - 0.5) * 0.48;
            const lobeD = i === 0 ? 0 : radius * (0.22 + rng() * 0.75);
            const flowLead = frac * radius * (0.75 + rng() * 0.85);
            nodes.push({
                x: x + Math.cos(lobeA) * lobeD + plumeDriftX * flowLead,
                y: y + Math.sin(lobeA) * lobeD + plumeDriftY * flowLead,
                originX: x,
                originY: y,
                r: Math.max(2.0, radius * (1.32 - frac * 0.52 + rng() * 0.28)),
                streamRank: frac * (0.65 + rng() * 0.35),
                mobility: 0.26 + frac * (0.65 + rng() * 0.45),
                curlAmp: 3.2 + frac * 7.2 + rng() * 3.8,
                curlPhase: i * 1.25 + rng() * 1.8,
                shorePull: Math.max(0, 1 - (wq.signedDist || 20) / 68) * (8.0 + frac * 11.0),
                color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
            });
        }
    } else {
        // Droplet / wading step / puddle plume: 4 distinct morphological profiles ("bead", "comma",
        // "ribbon", "scatter") seeded from both rng() and spatial coordinates so every droplet has a
        // unique silhouette, node count, curl direction, and spread rather than a uniform tadpole
        const coordMix = Math.abs(Math.imul(Math.round(x * 19), 73856093) ^ Math.imul(Math.round(y * 19), 19349663));
        let pSeed = ((Math.floor(rng() * 2147483645) + 1) ^ (coordMix % 2147483645)) % 2147483646;
        if (pSeed <= 0) pSeed += 2147483645;
        const pRng = () => {
            pSeed = (pSeed * 48271) % 2147483647;
            return (pSeed - 1) / 2147483646;
        };

        const profRoll = pRng();
        if (kind === "wade" || smearLen >= 13) {
            plumeProfile = profRoll < 0.46 ? "ribbon" : (profRoll < 0.76 ? "comma" : "scatter");
        } else if (kind === "puddle") {
            plumeProfile = profRoll < 0.54 ? "scatter" : (profRoll < 0.80 ? "comma" : "ribbon");
        } else if (radius <= 1.45) {
            plumeProfile = profRoll < 0.52 ? "bead" : (profRoll < 0.82 ? "comma" : "scatter");
        } else {
            plumeProfile = profRoll < 0.26
                ? "bead"
                : (profRoll < 0.54 ? "comma" : (profRoll < 0.78 ? "ribbon" : "scatter"));
        }

        const entryBlend = 0.22 + pRng() * 0.42;
        const entryDirX = Math.cos(angle) * entryBlend + plumeDriftX * (1 - entryBlend) + wq.shoreNormalX * (0.08 + pRng() * 0.24);
        const entryDirY = Math.sin(angle) * entryBlend + plumeDriftY * (1 - entryBlend) + wq.shoreNormalY * (0.08 + pRng() * 0.24);
        const eLen = Math.hypot(entryDirX, entryDirY) || 1;
        const ux = entryDirX / eLen;
        const uy = entryDirY / eLen;
        const px = -uy;
        const py = ux;

        if (plumeProfile === "bead") {
            const nodeCount = radius < 1.25 ? 2 : (2 + Math.floor(pRng() * 2));
            const step = Math.max(0.75, radius * (0.28 + pRng() * 0.42));
            for (let i = 0; i < nodeCount; i++) {
                const frac = i / Math.max(1, nodeCount - 1);
                const lobeAngle = angle + (pRng() - 0.5) * Math.PI * 1.4;
                const d = i === 0 ? 0 : step * (0.65 + pRng() * 0.75);
                nodes.push({
                    x: x + Math.cos(lobeAngle) * d + ux * (frac * step * 0.45),
                    y: y + Math.sin(lobeAngle) * d + uy * (frac * step * 0.45),
                    originX: x,
                    originY: y,
                    r: Math.max(0.70, radius * (0.82 + pRng() * 0.44 - frac * 0.22)),
                    streamRank: frac * (0.28 + pRng() * 0.25),
                    mobility: 0.22 + frac * 0.38 + pRng() * 0.22,
                    curlAmp: (1.2 + pRng() * 2.8) * (0.6 + frac * 0.5),
                    curlPhase: pRng() * Math.PI * 2,
                    shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (5.5 + frac * 6.0),
                    color: i === 0 ? pickPaletteTone(palette, pRng) : palette.dark
                });
            }
        } else if (plumeProfile === "comma") {
            const nodeCount = 3 + Math.floor(pRng() * 3);
            const curveSign = pRng() < 0.5 ? -1 : 1;
            const totalTurn = curveSign * (0.65 + pRng() * 1.05);
            const baseReach = Math.max(radius * 1.8, Math.min(24, (smearLen || radius * 2.8) * (0.55 + pRng() * 0.55)));
            const baseHeading = Math.atan2(uy, ux) + (pRng() - 0.5) * 0.45;
            let cx = x;
            let cy = y;
            for (let i = 0; i < nodeCount; i++) {
                const frac = i / Math.max(1, nodeCount - 1);
                if (i > 0) {
                    const segLen = (baseReach / Math.max(1, nodeCount - 1)) * (0.72 + pRng() * 0.52);
                    const theta = baseHeading + totalTurn * Math.pow(frac, 0.85);
                    cx += Math.cos(theta) * segLen;
                    cy += Math.sin(theta) * segLen;
                }
                const swell = i === 1 ? 1.18 : (1.12 - frac * 0.52);
                nodes.push({
                    x: cx,
                    y: cy,
                    originX: x,
                    originY: y,
                    r: Math.max(0.80, radius * (swell + (pRng() - 0.5) * 0.26)),
                    streamRank: frac * (0.58 + pRng() * 0.35),
                    mobility: 0.24 + frac * (0.62 + pRng() * 0.42),
                    curlAmp: (2.4 + frac * 5.8) * (0.65 + pRng() * 0.70),
                    curlPhase: frac * Math.PI * 1.6 + pRng() * Math.PI * 2,
                    shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (6.5 + frac * 9.5),
                    color: i === 0 ? palette.dark : pickPaletteTone(palette, pRng)
                });
            }
        } else if (plumeProfile === "ribbon") {
            const nodeCount = 4 + Math.floor(pRng() * 4);
            const totalLen = Math.max(radius * 2.5, Math.min(34, (smearLen || radius * 3.8) * (0.68 + pRng() * 0.68)));
            const waveSign = pRng() < 0.5 ? -1 : 1;
            const waveFreq = 1.15 + pRng() * 1.25;
            const waveAmp = Math.max(1.4, radius * (0.55 + pRng() * 0.95));
            for (let i = 0; i < nodeCount; i++) {
                const frac = i / Math.max(1, nodeCount - 1);
                const along = Math.pow(frac, 0.92) * totalLen;
                const lat = waveSign * Math.sin(frac * Math.PI * waveFreq) * waveAmp + (pRng() - 0.5) * radius * 0.55;
                const beadMod = 0.74 + 0.42 * Math.sin(frac * Math.PI * 2.2 + pRng() * 2.0);
                nodes.push({
                    x: x + ux * along + px * lat,
                    y: y + uy * along + py * lat,
                    originX: x,
                    originY: y,
                    r: Math.max(0.75, radius * (1.16 - frac * 0.48) * beadMod),
                    streamRank: frac * (0.72 + pRng() * 0.35),
                    mobility: 0.20 + frac * (0.75 + pRng() * 0.45),
                    curlAmp: (2.6 + frac * 6.8) * (0.65 + pRng() * 0.75),
                    curlPhase: frac * Math.PI * 2.1 + pRng() * Math.PI * 2,
                    shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (7.0 + frac * 11.0),
                    color: i % 2 === 0 ? pickPaletteTone(palette, pRng) : palette.dark
                });
            }
        } else {
            // "scatter": ragged burst / forked sub-lobes that fan out and drift apart
            const nodeCount = 3 + Math.floor(pRng() * 4);
            const baseHeading = Math.atan2(uy, ux);
            for (let i = 0; i < nodeCount; i++) {
                const frac = i / Math.max(1, nodeCount - 1);
                const splayAngle = baseHeading + (pRng() - 0.5) * Math.PI * 1.35;
                const dist = i === 0
                    ? radius * (pRng() * 0.35)
                    : (radius * (0.65 + pRng() * 1.85) + (smearLen || 0) * 0.24 * pRng());
                nodes.push({
                    x: x + Math.cos(splayAngle) * dist,
                    y: y + Math.sin(splayAngle) * dist,
                    originX: x,
                    originY: y,
                    r: Math.max(0.75, radius * (i === 0 ? (0.95 + pRng() * 0.42) : (0.48 + pRng() * 0.68))),
                    streamRank: frac * (0.55 + pRng() * 0.45),
                    mobility: 0.24 + pRng() * 0.82,
                    curlAmp: 2.0 + pRng() * 6.2,
                    curlPhase: pRng() * Math.PI * 2,
                    shorePull: Math.max(0, 1 - (wq.signedDist || 18) / 64) * (6.0 + pRng() * 9.5),
                    color: i === 0 ? palette.dark : pickPaletteTone(palette, pRng)
                });
            }
        }
    }

    return {
        animKind: "waterPlume",
        plumeKind: kind,
        plumeProfile,
        isContactPlume: Boolean(isContactPlume),
        zoneId: wq.zoneId ?? wq.zone?.id ?? null,
        archetype: wq.archetype ?? "river",
        x,
        y,
        radius,
        palette,
        nodes,
        driftX: plumeDriftX,
        driftY: plumeDriftY,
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
        hasImpactRing: !isContactPlume && radius >= 2.2 && (kind === "crater" || ((Math.round(Math.abs(x * 7 + y * 13)) % 3) !== 0)),
        opacityScale: Math.max(0.08, Math.min(1.5, Number(opacityScale) || 1.0)),
        dispersionScale: Math.max(0.18, Math.min(1.5, Number(dispersionScale) || 1.0)),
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
    const opScale = Math.max(0.08, Math.min(1.5, Number(plume.opacityScale ?? 1.0)));
    const dispScale = Math.max(0.18, Math.min(1.5, Number(plume.dispersionScale ?? 1.0)));

    // Direct ballistic water impacts start visible at touchdown (matching the landing airborne droplet),
    // while wading trail drops, washed-off drops, and rivulet-fed contact plumes tween smoothly up from 0
    // in both opacity and radius over ~1.5s so they never pop into existence
    const tweenIn = Math.min(1, p / 0.042);
    const bloomEnv = isContact
        ? Math.pow(tweenIn, 1.15)
        : (0.86 + 0.14 * Math.min(1, p / 0.008));
    const washRemain = p < 0.32
        ? 1.0
        : Math.pow(Math.max(0, 1 - (p - 0.32) / 0.68), 1.48);
    const alpha = bloomEnv * washRemain * opScale;

    // Tween radius and node spread smoothly up from 0 for wading/washed-off contact plumes
    const driftProgress = Math.pow(p, 0.88);
    const radiusScale = isContact
        ? (Math.pow(tweenIn, 0.72) * (1.0 + 1.35 * dispScale * Math.pow(p, 0.78)))
        : (1.0 + 1.55 * dispScale * Math.pow(p, 0.78));
    const spreadEnv = isContact
        ? Math.pow(tweenIn, 0.78)
        : (plume.plumeKind === "slice"
            ? (0.55 + 0.45 * Math.min(1, Math.pow(p / 0.025, 0.70)))
            : (0.35 + 0.65 * Math.min(1, Math.pow(p / 0.035, 0.65))));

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
        const haloMult = (1.65 + 0.90 * dispScale) + p * (1.15 * dispScale);
        points.push({
            x: nx,
            y: ny,
            s: sNorm,
            r: rScaled,
            haloR: rScaled * haloMult,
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
    const creepFrac = 0.036 + rng() * 0.024;
    const arrivalDelayMs = delayMs + Math.round(durationMs * creepFrac);

    const primaryEntry = rivulets[0];
    const contactPlume = createWaterPlumeSpec({
        kind: "droplet",
        x: primaryEntry.entryX + nx * (3.0 + rng() * 3.0),
        y: primaryEntry.entryY + ny * (3.0 + rng() * 3.0),
        radius: Math.max(1.4, radius * (0.48 + rng() * 0.45)),
        angle: Math.atan2(ny * 0.38 + waterQuery.driftY * 0.62, nx * 0.38 + waterQuery.driftX * 0.62) + (rng() - 0.5) * 0.45,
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
        radius: Math.max(1.5, radius * (0.55 + rng() * 0.85)),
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

    // Mix shoreline coordinates into the PRNG seed so adjacent points along a shoreline
    // always produce distinct shape profiles, lengths, widths, and curl directions
    const coordHash = Math.abs(Math.imul(Math.round(sx * 13), 73856093) ^ Math.imul(Math.round(sy * 13), 19349663));
    let subSeed = ((Math.floor(parentRng() * 2147483645) + 1) ^ (coordHash % 2147483645)) % 2147483646;
    if (subSeed <= 0) subSeed += 2147483645;
    const rng = () => {
        subSeed = (subSeed * 48271) % 2147483647;
        return (subSeed - 1) / 2147483646;
    };

    const rawRadius = Number(optRadius ?? optR ?? 3.4) || 3.4;
    const sizeVariance = 0.58 + Math.pow(rng(), 1.15) * 1.12;
    const radius = Math.max(1.5, Math.min(11.5, rawRadius * sizeVariance));

    const nx = waterQuery.shoreNormalX ?? 1;
    const ny = waterQuery.shoreNormalY ?? 0;
    const tx = waterQuery.downBankTangX ?? -ny;
    const ty = waterQuery.downBankTangY ?? nx;
    const driftX = waterQuery.driftX ?? tx;
    const driftY = waterQuery.driftY ?? ty;
    const rawSpeed = Math.max(0.08, Math.min(2.2, Number(waterQuery.speed || 0.65)));
    const proportionalSpeed = 0.14 + 0.86 * rawSpeed;

    // Pick one of 4 organic shoreline seepage archetypes so neighboring trails never look rubber-stamped
    const profileRoll = rng();
    const profileKind = profileRoll < 0.28
        ? "tendril"
        : (profileRoll < 0.54 ? "forked" : (profileRoll < 0.80 ? "billow" : "littoral"));

    let reachMult = 1.0;
    let offshoreMult = 1.0;
    let spreadMult = 1.0;
    if (profileKind === "tendril") {
        reachMult = 1.38 + rng() * 0.85;
        offshoreMult = 0.78 + rng() * 0.52;
        spreadMult = 0.52 + rng() * 0.38;
    } else if (profileKind === "forked") {
        reachMult = 0.92 + rng() * 0.72;
        offshoreMult = 0.88 + rng() * 0.68;
        spreadMult = 1.30 + rng() * 0.65;
    } else if (profileKind === "billow") {
        reachMult = 0.76 + rng() * 0.68;
        offshoreMult = 1.10 + rng() * 0.75;
        spreadMult = 1.12 + rng() * 0.55;
    } else {
        // "littoral": hugs the shoreline bank with a wide lateral smear and shorter downstream tail
        reachMult = 0.56 + rng() * 0.44;
        offshoreMult = 0.62 + rng() * 0.38;
        spreadMult = 1.50 + rng() * 0.70;
    }

    const volumeReachScale = 0.74 + Math.min(1.45, radius / 3.4) * 0.44;
    const reachPx = Math.max(19, (20 + proportionalSpeed * 26) * reachMult * volumeReachScale);
    const offshoreReachPx = Math.max(13.5, (11.5 + radius * 1.45) * offshoreMult);
    const cycleDurationMs = Math.round((26000 / Math.max(0.28, Math.pow(proportionalSpeed, 0.68))) * (0.76 + rng() * 0.48));
    const bankX = sx - nx * 2.0;
    const bankY = sy - ny * 2.0;

    // Irregular shoreline meniscus blotches along the bank (replaces the uniform 3-dot neck pattern)
    const meniscusLobeCount = 3 + Math.floor(rng() * 3);
    const meniscusLobes = [];
    const bankSpan = radius * (1.25 + spreadMult * 0.75);
    for (let m = 0; m < meniscusLobeCount; m++) {
        const mf = meniscusLobeCount > 1 ? (m / (meniscusLobeCount - 1)) - 0.5 : 0;
        meniscusLobes.push({
            originX: sx,
            originY: sy,
            tangOffset: mf * bankSpan * 1.85 + (rng() - 0.5) * radius * 0.65,
            outOffset: (0.4 + rng() * 1.1) * radius * 0.55,
            rScale: (0.52 + rng() * 0.78) * (1.0 - Math.abs(mf) * 0.28),
            aspect: 1.15 + rng() * 0.65,
            birthOffsetMs: 0
        });
    }

    const wisps = [];
    const wispCount = 4;
    // Randomize which wisp is the dominant long tendril vs shorter secondary tongues
    const dominantIdx = Math.floor(rng() * wispCount);
    const seepageSkew = (rng() - 0.5) * 8.5 * spreadMult;
    for (let i = 0; i < wispCount; i++) {
        const normIdx = (i - 1.5);
        const tangOffset = normIdx * Math.min(8.5, radius * 0.78 * spreadMult) + (rng() - 0.5) * 3.2;
        const isDominant = i === dominantIdx;
        // Instead of collapsing all wisps to latOffset = 0 (which made every trail a symmetrical bottle),
        // let wisps diverge, fork, or skew asymmetrically into the current
        const endTangOffset = profileKind === "forked"
            ? (normIdx * radius * (1.6 + rng() * 1.2) + seepageSkew)
            : (seepageSkew + (rng() - 0.5) * radius * 2.2 * spreadMult);
        wisps.push({
            originBankX: bankX,
            originBankY: bankY,
            birthOffsetMs: 0,
            phaseOffset: (i / wispCount + rng() * 0.18) % 1.0,
            tangOffset,
            endTangOffset,
            reachScale: isDominant
                ? (1.18 + rng() * 0.42)
                : (0.64 + rng() * 0.52),
            offshoreScale: 0.78 + rng() * 0.58,
            curlAmp: (2.4 + rng() * 5.2) * (profileKind === "tendril" ? 1.25 : 1.0),
            meanderFreq: 1.15 + rng() * 1.25,
            curlSign: (i % 2 === 0 ? 1 : -1) * (rng() < 0.25 ? -1 : 1),
            seedPhase: rng() * Math.PI * 2,
            widthScale: isDominant ? (0.95 + rng() * 0.38) : (0.58 + rng() * 0.46),
            color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
        });
    }

    // Irregular, asymmetrically scattered eddy lobes that taper downstream (replaces the 3-circle bowling-pin bulb)
    const poolLobeCount = 3 + Math.floor(rng() * 3);
    const poolLobes = [];
    for (let i = 0; i < poolLobeCount; i++) {
        const pf = 0.22 + (i / Math.max(1, poolLobeCount - 1)) * (0.42 + rng() * 0.22);
        // Taper radius as pf increases so the cloud is broadest near the bank/mid-eddy and narrows downstream
        const taper = 1.0 - (pf - 0.22) * 0.62;
        poolLobes.push({
            frac: pf,
            latOffset: seepageSkew * pf + (rng() - 0.5) * radius * 2.4 * spreadMult,
            offshoreScale: 0.68 + rng() * 0.64,
            rScale: Math.max(1.15, (1.85 + rng() * 1.15) * taper),
            phaseOffset: rng() * Math.PI * 2
        });
    }

    const durationMs = explicitDuration ?? SHORE_SEEPAGE_DURATION_MS;

    return {
        animKind: "shoreSeepage",
        isTokenLeak: false,
        profileKind,
        zoneId: waterQuery.zoneId ?? waterQuery.zone?.id ?? null,
        shoreX: sx,
        shoreY: sy,
        bankX,
        bankY,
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
        offshoreReachPx,
        spreadMult,
        cycleDurationMs,
        meniscusLobes,
        poolLobes,
        wisps,
        confluencePullX: 0,
        confluencePullY: 0,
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
    const coordHash = Math.abs(Math.imul(Math.round(x * 11), 73856093) ^ Math.imul(Math.round(y * 11), 19349663));
    let subSeed = ((Math.floor(parentRng() * 2147483645) + 1) ^ (coordHash % 2147483645)) % 2147483646;
    if (subSeed <= 0) subSeed += 2147483645;
    const rng = () => {
        subSeed = (subSeed * 48271) % 2147483647;
        return (subSeed - 1) / 2147483646;
    };

    const sev = Math.max(0.12, Math.min(1.0, Number(damageSeverity) || 0.35));
    const tokR = Math.max(16, Number(tokenRadius) || 36);
    const radius = Math.max(2.2, Math.min(11.5, (tokR * 0.115) * (0.55 + 0.95 * sev)));

    const nx = waterQuery.shoreNormalX ?? 1;
    const ny = waterQuery.shoreNormalY ?? 0;
    const tx = waterQuery.downBankTangX ?? -ny;
    const ty = waterQuery.downBankTangY ?? nx;
    const driftX = waterQuery.driftX ?? tx;
    const driftY = waterQuery.driftY ?? ty;
    const rawSpeed = Math.max(0.08, Math.min(2.2, Number(waterQuery.speed || 0.65)));
    const proportionalSpeed = 0.14 + 0.86 * rawSpeed;

    const reachPx = (16 + 28 * sev) * (0.75 + 0.45 * proportionalSpeed) * (0.85 + rng() * 0.38);
    const cycleDurationMs = Math.round((26000 / Math.max(0.28, Math.pow(proportionalSpeed, 0.68))) * (0.84 + rng() * 0.32));

    const wispCount = Math.max(2, Math.min(5, Math.round(2 + sev * 3)));
    const wisps = [];
    const lateralSpan = tokR * (0.24 + 0.22 * sev);
    const leakSkew = (rng() - 0.5) * radius * 2.2;
    for (let i = 0; i < wispCount; i++) {
        const normIdx = wispCount > 1 ? (i / (wispCount - 1)) - 0.5 : 0;
        const tangOffset = normIdx * lateralSpan * 2 + (rng() - 0.5) * 3.2;
        const endTangOffset = leakSkew + normIdx * lateralSpan * (1.2 + rng() * 1.4) + (rng() - 0.5) * 5.0;
        wisps.push({
            phaseOffset: (i / wispCount + rng() * 0.16) % 1.0,
            tangOffset,
            endTangOffset,
            reachScale: 0.68 + rng() * 0.68,
            curlAmp: 2.2 + rng() * 4.2,
            meanderFreq: 1.15 + rng() * 1.15,
            curlSign: i % 2 === 0 ? 1 : -1,
            seedPhase: rng() * Math.PI * 2,
            widthScale: 0.72 + (1 - Math.abs(normIdx)) * 0.38 + (rng() - 0.5) * 0.18,
            color: i === 0 ? palette.dark : pickPaletteTone(palette, rng)
        });
    }

    const poolLobes = [];
    const poolLobeCount = 3 + Math.floor(rng() * 2);
    for (let i = 0; i < poolLobeCount; i++) {
        const pf = 0.20 + (i / Math.max(1, poolLobeCount - 1)) * (0.45 + rng() * 0.18);
        const taper = 1.0 - (pf - 0.20) * 0.58;
        poolLobes.push({
            frac: pf,
            latOffset: leakSkew * pf + (rng() - 0.5) * radius * 2.2,
            offshoreScale: 0.8 + rng() * 0.4,
            rScale: Math.max(1.15, (1.85 + rng() * 0.95) * taper),
            phaseOffset: rng() * Math.PI * 2
        });
    }

    const durationMs = explicitDuration ?? SHORE_SEEPAGE_DURATION_MS;

    return {
        animKind: "shoreSeepage",
        isTokenLeak: true,
        detached: false,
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
        poolLobes,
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
        ? ((seepage.x ?? seepage.shoreX) + dx * ((seepage.tokenRadius || 36) * 0.36))
        : (seepage.shoreX + nx * 2.5 + dx * (seepage.radius * 0.45));
    const anchorY = isTokenLeak
        ? ((seepage.y ?? seepage.shoreY) + dy * ((seepage.tokenRadius || 36) * 0.36))
        : (seepage.shoreY + ny * 2.5 + dy * (seepage.radius * 0.45));

    // Evaluate irregular shoreline meniscus blotches (including any grafted lobes from merged trickles)
    const evaluatedMeniscusLobes = [];
    if (Array.isArray(seepage.meniscusLobes) && seepage.meniscusLobes.length > 0 && !isTokenLeak) {
        for (let m = 0; m < seepage.meniscusLobes.length; m++) {
            const ml = seepage.meniscusLobes[m];
            const localElapsed = Math.max(0, tMs - (ml.birthOffsetMs || 0));
            const localRamp = ml.birthOffsetMs > 0 ? Math.min(1, localElapsed / 2200) : rampIn;
            if (localRamp <= 0.005) continue;
            const localEnv = localRamp * lateFade * fadeMult;
            const ox = typeof ml.originX === "number" ? ml.originX : seepage.shoreX;
            const oy = typeof ml.originY === "number" ? ml.originY : seepage.shoreY;
            const outStep = ml.outOffset ?? (seepage.radius * 0.45);
            const tangStep = ml.tangOffset || 0;
            const baseR = Math.max(1.1, seepage.radius * (ml.rScale || 0.85) * breath);
            evaluatedMeniscusLobes.push({
                x: ox + nx * 2.2 + tx * tangStep + dx * outStep,
                y: oy + ny * 2.2 + ty * tangStep + dy * outStep,
                r: baseR,
                haloR: baseR * (ml.aspect || 1.45) * 1.35,
                coreAlpha: 0.38 * localEnv,
                haloAlpha: 0.20 * localEnv
            });
        }
    }

    const sizeRamp = Math.pow(rampIn, 0.68);
    // Orient meniscus cushion from the bank or token rim outward along the water drift direction
    const meniscus = {
        x: anchorX,
        y: anchorY,
        rx: seepage.radius * (isTokenLeak ? (2.15 + 0.65 * sev) : 1.95) * breath * sizeRamp,
        ry: seepage.radius * (isTokenLeak ? (1.25 + 0.45 * sev) : 1.08) * breath * sizeRamp,
        angle: Math.atan2(dy, dx),
        coreAlpha: 0.40 * envelope,
        haloAlpha: 0.20 * envelope,
        lobes: evaluatedMeniscusLobes
    };

    const evaluatedWisps = [];
    const wisps = seepage.wisps || [];
    const spineSteps = 14;
    const reachRamp = Math.pow(rampIn, 0.72);
    const baseReach = (seepage.reachPx || 38) * reachRamp;
    const baseOffshoreReach = (seepage.offshoreReachPx || (13.0 + seepage.radius * 1.35)) * reachRamp;
    const pullX = seepage.confluencePullX || 0;
    const pullY = seepage.confluencePullY || 0;

    for (let wIdx = 0; wIdx < wisps.length; wIdx++) {
        const w = wisps[wIdx];
        const wispElapsed = Math.max(0, tMs - (w.birthOffsetMs || 0));
        const wispRamp = (w.birthOffsetMs || 0) > 0 ? Math.min(1, wispElapsed / 2200) : rampIn;
        if (wispRamp <= 0.004) continue;
        const wispEnv = wispRamp * lateFade * severityAlphaScale * fadeMult;

        const tau = ((tMs / cycleMs) + (w.phaseOffset || 0)) % 1.0;
        const cyclePulse = Math.sin(tau * Math.PI);
        const wispAlpha = (0.52 + 0.48 * Math.pow(cyclePulse, 0.70)) * wispEnv;

        const localReachRamp = Math.pow(wispRamp, 0.72);
        const localSizeRamp = Math.pow(wispRamp, 0.68);
        const wispReach = (seepage.reachPx || 38) * localReachRamp * (w.reachScale || 1.0) * (0.84 + 0.16 * cyclePulse);
        const wispOffshore = baseOffshoreReach * (w.offshoreScale || 1.0) * (0.88 + 0.12 * cyclePulse);
        const baseR = Math.max(0.25, seepage.radius * 0.54 * (w.widthScale || 1.0) * localSizeRamp);
        const wBankX = typeof w.originBankX === "number" ? w.originBankX : seepage.bankX;
        const wBankY = typeof w.originBankY === "number" ? w.originBankY : seepage.bankY;

        const pts = [];
        for (let sIdx = 0; sIdx < spineSteps; sIdx++) {
            const s = sIdx / (spineSteps - 1);
            // Interpolate from bank tangOffset (s = 0) toward divergent/skewed endTangOffset (s = 1)
            // so tendrils fan, fork, or curve organically instead of pinching into a uniform bottle
            const startBlend = Math.pow(Math.max(0, 1 - s * 1.35), 1.35);
            const endLat = w.endTangOffset ?? 0;
            const latOffset = (w.tangOffset || 0) * startBlend + endLat * Math.pow(s, 0.85) * (1 - startBlend * 0.5);

            const mFreq = w.meanderFreq || 1.65;
            const curl = Math.sin(s * Math.PI * mFreq - tau * Math.PI * 2 + (w.seedPhase || 0))
                * (w.curlAmp || 3.2)
                * (w.curlSign || 1)
                * Math.pow(s, 0.72);

            // Neighboring seepages gently attract each other's mid/far wakes so adjacent trails link up
            const confluenceWeight = Math.pow(s, 1.15) * (1 - s * 0.25);

            let px;
            let py;
            if (isTokenLeak) {
                const rimOriginX = (seepage.x ?? seepage.shoreX) + dx * ((seepage.tokenRadius || 36) * 0.34) + perpX * latOffset;
                const rimOriginY = (seepage.y ?? seepage.shoreY) + dy * ((seepage.tokenRadius || 36) * 0.34) + perpY * latOffset;
                const downstream = (2.4 + Math.pow(s, 0.82) * wispReach) * (0.88 + 0.12 * cyclePulse);
                px = rimOriginX + dx * downstream + perpX * curl + pullX * confluenceWeight;
                py = rimOriginY + dy * downstream + perpY * curl + pullY * confluenceWeight;
            } else {
                const originX = wBankX + tx * latOffset;
                const originY = wBankY + ty * latOffset;
                const offshore = 3.0 + Math.pow(s, 0.65) * wispOffshore;
                const downstream = Math.pow(s, 0.85) * wispReach;
                px = originX + nx * offshore + dx * downstream + perpX * curl + pullX * confluenceWeight;
                py = originY + ny * offshore + dy * downstream + perpY * curl + pullY * confluenceWeight;
            }

            // Sharp tributary core fades out by s ≈ 0.48 while the diffused halo widens and tapers out
            const dispersionFade = Math.pow(Math.max(0, 1 - s), 1.15);
            const coreFade = Math.pow(Math.max(0, 1 - s / 0.48), 1.65);
            const coreR = Math.max(0.55, baseR * (1.0 - s * 0.56));
            const haloR = baseR * (1.85 + Math.pow(s, 0.72) * 3.85);

            const ptAlpha = wispAlpha * dispersionFade;
            pts.push({
                x: px,
                y: py,
                s,
                coreR,
                haloR,
                alpha: ptAlpha,
                coreAlpha: ptAlpha * 0.54 * coreFade,
                haloAlpha: ptAlpha * 0.19 * (0.68 + 0.42 * Math.sin(s * Math.PI))
            });
        }

        evaluatedWisps.push({
            wispAlpha,
            color: w.color ?? seepage.palette?.primary ?? 0x7A0912,
            points: pts
        });
    }

    // Irregular, asymmetrically scattered subsurface eddy lobes (broadest near the bank/mid-eddy, tapering downstream)
    const amalgamatedPool = [];
    const poolSpecs = Array.isArray(seepage.poolLobes) && seepage.poolLobes.length >= 3
        ? seepage.poolLobes
        : [
            { frac: 0.28, latOffset: 0, offshoreScale: 0.9, rScale: 2.35, phaseOffset: 0 },
            { frac: 0.48, latOffset: seepage.radius * 0.4, offshoreScale: 1.0, rScale: 2.05, phaseOffset: 1.2 },
            { frac: 0.68, latOffset: -seepage.radius * 0.35, offshoreScale: 0.95, rScale: 1.65, phaseOffset: 2.4 }
        ];
    for (let i = 0; i < poolSpecs.length; i++) {
        const ps = poolSpecs[i];
        const pf = ps.frac;
        const poolSlide = 0.88 + 0.12 * Math.sin((tMs / cycleMs) * Math.PI * 2 - (ps.phaseOffset || i * 0.9));
        const sway = Math.sin((tMs / cycleMs) * Math.PI * 2 + (ps.phaseOffset || i * 1.4)) * seepage.radius * 0.55 + (ps.latOffset || 0);
        const confluenceShift = Math.pow(pf, 1.05);
        let poolX;
        let poolY;
        if (isTokenLeak) {
            const dist = ((seepage.tokenRadius || 36) * 0.38) + Math.pow(pf, 0.82) * baseReach * poolSlide;
            poolX = (seepage.x ?? seepage.shoreX) + dx * dist + perpX * sway + pullX * confluenceShift;
            poolY = (seepage.y ?? seepage.shoreY) + dy * dist + perpY * sway + pullY * confluenceShift;
        } else {
            const offshore = (3.0 + Math.pow(pf, 0.65) * baseOffshoreReach * (ps.offshoreScale || 1.0)) * poolSlide;
            const downstream = Math.pow(pf, 0.85) * baseReach * poolSlide;
            poolX = seepage.bankX + nx * offshore + dx * downstream + perpX * sway + pullX * confluenceShift;
            poolY = seepage.bankY + ny * offshore + dy * downstream + perpY * sway + pullY * confluenceShift;
        }
        const fade = Math.pow(Math.max(0.08, 1 - pf * 0.82), 1.30);
        amalgamatedPool.push({
            x: poolX,
            y: poolY,
            r: seepage.radius * (ps.rScale || 2.1) * breath * sizeRamp,
            coreAlpha: 0.12 * envelope * fade,
            haloAlpha: 0.08 * envelope * fade
        });
    }

    return {
        envelope,
        meniscus,
        amalgamatedPool,
        wisps: evaluatedWisps
    };
}

/**
 * Compute mutual wake attraction vectors (`confluencePullX`, `confluencePullY`) and littoral/downstream
 * linking bridges between neighboring active shoreline seepages so adjacent blood trails merge into
 * a continuous, interconnected shoreline wash rather than sitting in isolated parallel lanes.
 *
 * @param {Array<Object>} seepages
 * @returns {Array<{shoreNodes: Array<{x: number, y: number, r: number, alpha: number}>, wakeLobes: Array<{x: number, y: number, r: number, coreAlpha: number, haloAlpha: number}>, palette: Object}>}
 */
export function evaluateShoreSeepageLinks(seepages) {
    if (!Array.isArray(seepages) || seepages.length < 2) {
        if (Array.isArray(seepages) && seepages.length === 1 && seepages[0]) {
            seepages[0].confluencePullX = 0;
            seepages[0].confluencePullY = 0;
        }
        return [];
    }

    for (let i = 0; i < seepages.length; i++) {
        const sp = seepages[i];
        if (sp) {
            sp.confluencePullX = 0;
            sp.confluencePullY = 0;
        }
    }

    const links = [];
    const maxLinkDist = 118;

    for (let i = 0; i < seepages.length; i++) {
        const a = seepages[i];
        if (!a || a.isTokenLeak || (a.currentProgress ?? 0) <= 0 || (a.currentProgress ?? 0) >= 1) continue;
        const envA = Math.min(1, (a.elapsedMs ?? 2200) / 2200) * Math.max(0, Math.min(1, a.fadeMultiplier ?? 1));
        if (envA <= 0.02) continue;

        for (let j = i + 1; j < seepages.length; j++) {
            const b = seepages[j];
            if (!b || b.isTokenLeak || (b.currentProgress ?? 0) <= 0 || (b.currentProgress ?? 0) >= 1) continue;
            if (a.zoneId && b.zoneId && a.zoneId !== b.zoneId) continue;

            const dxShore = b.shoreX - a.shoreX;
            const dyShore = b.shoreY - a.shoreY;
            const dist = Math.hypot(dxShore, dyShore);
            if (dist < 4 || dist > maxLinkDist) continue;

            const envB = Math.min(1, (b.elapsedMs ?? 2200) / 2200) * Math.max(0, Math.min(1, b.fadeMultiplier ?? 1));
            if (envB <= 0.02) continue;

            const prox = Math.pow(1 - dist / maxLinkDist, 1.15);
            const sharedEnv = Math.min(envA, envB) * prox;
            if (sharedEnv <= 0.02) continue;

            // Pull each seepage's downstream wake toward its neighbor so adjacent trails curve into a shared eddy
            const pullStrength = Math.min(18, dist * 0.24 * prox);
            const ux = dxShore / dist;
            const uy = dyShore / dist;
            a.confluencePullX = (a.confluencePullX || 0) + ux * pullStrength;
            a.confluencePullY = (a.confluencePullY || 0) + uy * pullStrength;
            b.confluencePullX = (b.confluencePullX || 0) - ux * pullStrength;
            b.confluencePullY = (b.confluencePullY || 0) - uy * pullStrength;

            const nx = (a.shoreNormalX ?? 1) * 0.5 + (b.shoreNormalX ?? 1) * 0.5;
            const ny = (a.shoreNormalY ?? 0) * 0.5 + (b.shoreNormalY ?? 0) * 0.5;
            const driftX = (a.driftX ?? 1) * 0.5 + (b.driftX ?? 1) * 0.5;
            const driftY = (a.driftY ?? 0) * 0.5 + (b.driftY ?? 0) * 0.5;
            const avgR = ((a.radius || 3.2) + (b.radius || 3.2)) * 0.5;
            const avgReach = ((a.reachPx || 32) + (b.reachPx || 32)) * 0.5;
            const avgOffshore = ((a.offshoreReachPx || 16) + (b.offshoreReachPx || 16)) * 0.5;

            // 1. Littoral shoreline ribbon nodes connecting A and B along the water's edge
            const shoreNodes = [];
            const steps = Math.max(2, Math.min(5, Math.round(dist / 22)));
            for (let s = 1; s < steps; s++) {
                const t = s / steps;
                const arch = Math.sin(t * Math.PI);
                const waveMeander = Math.sin(t * Math.PI * 2 + (a.shoreX + b.shoreY) * 0.05) * 2.2;
                const sx = a.shoreX + dxShore * t + nx * (2.2 + arch * avgR * 0.45 + waveMeander) + driftX * (arch * avgR * 0.35);
                const sy = a.shoreY + dyShore * t + ny * (2.2 + arch * avgR * 0.45 + waveMeander) + driftY * (arch * avgR * 0.35);
                const rNode = Math.max(1.2, avgR * (0.48 + 0.38 * arch));
                shoreNodes.push({
                    x: sx,
                    y: sy,
                    r: rNode,
                    alpha: sharedEnv * (0.28 + 0.18 * arch)
                });
            }

            // 2. Shared downstream confluence cloud lobes bridging the gap between A's and B's wakes
            const midBankX = (a.bankX + b.bankX) * 0.5;
            const midBankY = (a.bankY + b.bankY) * 0.5;
            const wakeLobes = [];
            for (const wf of [0.24, 0.46]) {
                const wx = midBankX + nx * (2.8 + Math.pow(wf, 0.65) * avgOffshore * 0.85) + driftX * (Math.pow(wf, 0.85) * avgReach * 0.72);
                const wy = midBankY + ny * (2.8 + Math.pow(wf, 0.65) * avgOffshore * 0.85) + driftY * (Math.pow(wf, 0.85) * avgReach * 0.72);
                const wr = Math.max(2.4, avgR * (1.55 - wf * 0.45) + dist * 0.14);
                const fade = 1 - wf * 0.65;
                wakeLobes.push({
                    x: wx,
                    y: wy,
                    r: wr,
                    coreAlpha: 0.095 * sharedEnv * fade,
                    haloAlpha: 0.068 * sharedEnv * fade
                });
            }

            links.push({
                shoreNodes,
                wakeLobes,
                palette: a.palette || b.palette || PALETTES.humanoid
            });
        }
    }

    return links;
}
