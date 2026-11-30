/**
 * SensoryOverlayDom: manages the under-UI peripheral blur/vignette DOM elements (`z-index: 5`),
 * viewport camera sway integration, and settings window fade-out during sensory previews.
 */

import { MODULE_ID } from "../../data/constants.mjs";
import { SENSORY_STATE } from "../../models/SensoryEnvelopeModel.mjs";

/** @type {HTMLElement|null} Root overlay element (`#ionrift-bloodshed-periphery`, z-index 5 beneath UI) */
let _overlayEl = null;

/** @type {HTMLElement|null} Peripheral backdrop-filter blur ring element */
let _blurEl = null;

/** @type {HTMLElement|null} Peripheral chromatic fringe and crimson/charcoal vignette element */
let _vignetteEl = null;

function _resolveViewport() {
    return globalThis.game?.ionrift?.library?.viewport ?? null;
}

export function ensureSensoryOverlayElements() {
    if (typeof document === "undefined" || !document.body) return null;

    const styleId = `${MODULE_ID}-sensory-styles`;
    const overlayId = `${MODULE_ID}-periphery`;
    if (document.head && !document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = `
#${overlayId} {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 5;
    overflow: hidden;
    opacity: 0;
    transition: opacity 420ms ease-out;
    will-change: opacity;
}
#${overlayId} .ionrift-periphery-blur {
    position: absolute;
    inset: 0;
    pointer-events: none;
    backdrop-filter: blur(0px) saturate(1) brightness(1);
    -webkit-backdrop-filter: blur(0px) saturate(1) brightness(1);
    mask-image: radial-gradient(ellipse at center, transparent 36%, rgba(0, 0, 0, 0.48) 64%, rgba(0, 0, 0, 0.96) 92%);
    -webkit-mask-image: radial-gradient(ellipse at center, transparent 36%, rgba(0, 0, 0, 0.48) 64%, rgba(0, 0, 0, 0.96) 92%);
    will-change: backdrop-filter;
}
#${overlayId} .ionrift-periphery-vignette {
    position: absolute;
    inset: 0;
    pointer-events: none;
    will-change: background, box-shadow, transform;
}
`;
        document.head.appendChild(style);
    }

    if (!_overlayEl || !_overlayEl.isConnected) {
        _overlayEl = document.getElementById(overlayId);
        if (!_overlayEl) {
            _overlayEl = document.createElement("div");
            _overlayEl.id = overlayId;

            _blurEl = document.createElement("div");
            _blurEl.className = "ionrift-periphery-blur";

            _vignetteEl = document.createElement("div");
            _vignetteEl.className = "ionrift-periphery-vignette";

            _overlayEl.appendChild(_blurEl);
            _overlayEl.appendChild(_vignetteEl);

            const board = document.getElementById("board");
            if (board?.parentNode) {
                board.insertAdjacentElement("afterend", _overlayEl);
            } else {
                document.body.appendChild(_overlayEl);
            }
        } else {
            _blurEl = _overlayEl.querySelector(".ionrift-periphery-blur");
            _vignetteEl = _overlayEl.querySelector(".ionrift-periphery-vignette");
        }
    }

    return _overlayEl;
}

export function applySensoryVisualFrame(env, state, reduced = false) {
    const el = ensureSensoryOverlayElements();
    if (!el) return;

    const isUnconscious = state === SENSORY_STATE.UNCONSCIOUS;
    el.style.opacity = "1";

    if (_blurEl) {
        if (reduced || (env.blurPx <= 0.08 && Math.abs(env.saturation - 1) <= 0.02)) {
            _blurEl.style.backdropFilter = "none";
            _blurEl.style.webkitBackdropFilter = "none";
        } else {
            const filterStr = `blur(${env.blurPx.toFixed(2)}px) saturate(${env.saturation.toFixed(2)}) brightness(${env.brightness.toFixed(2)})`;
            _blurEl.style.backdropFilter = filterStr;
            _blurEl.style.webkitBackdropFilter = filterStr;
        }
    }

    if (_vignetteEl) {
        const vOp = env.vignetteOpacity;
        const beat = env.heartbeat ?? 0;
        const midAlpha = Math.min(0.88, vOp * (0.48 + 0.18 * beat)).toFixed(3);
        const edgeAlpha = Math.min(0.96, vOp * (0.90 + 0.08 * beat)).toFixed(3);
        const innerPct = Math.round(env.vignetteAperturePct ?? (isUnconscious ? 38 : 42));
        const midPct = Math.min(82, innerPct + 31);
        const chroma = env.chromaOffsetPx;

        if (isUnconscious) {
            _vignetteEl.style.background = `radial-gradient(circle at center, transparent ${innerPct}%, rgba(28, 10, 14, ${midAlpha}) ${midPct}%, rgba(12, 4, 6, ${edgeAlpha}) 100%)`;
        } else {
            _vignetteEl.style.background = `radial-gradient(circle at center, transparent ${innerPct}%, rgba(135, 8, 14, ${midAlpha}) ${midPct}%, rgba(185, 6, 12, ${edgeAlpha}) 100%)`;
        }

        if (chroma > 0.25 && !reduced) {
            const cRed = Math.min(0.68, 0.38 * env.acuteEnvelope + 0.28 * beat).toFixed(3);
            const cCyan = Math.min(0.45, 0.24 * env.acuteEnvelope + 0.16 * beat).toFixed(3);
            const glow = Math.min(0.82, 0.46 * vOp + 0.26 * beat).toFixed(3);
            const glowSpread = Math.round(95 + 50 * beat);
            _vignetteEl.style.boxShadow = [
                `inset ${chroma.toFixed(1)}px 0 ${Math.round(28 + chroma * 4)}px rgba(255, 24, 36, ${cRed})`,
                `inset -${chroma.toFixed(1)}px 0 ${Math.round(28 + chroma * 4)}px rgba(0, 210, 255, ${cCyan})`,
                `inset 0 0 ${glowSpread}px rgba(175, 10, 18, ${glow})`
            ].join(", ");
        } else {
            const subtleGlow = (0.32 * vOp).toFixed(3);
            _vignetteEl.style.boxShadow = `inset 0 0 70px rgba(120, 8, 14, ${subtleGlow})`;
        }
    }

    const viewport = _resolveViewport();
    if (viewport?.setSway) {
        if (env.acclimated || reduced) {
            viewport.resetSway();
        } else {
            viewport.setSway({
                x: env.swayX,
                y: env.swayY,
                rotation: env.swayRot,
                scale: env.swayScale
            });
        }
    }
}

export function clearSensoryOverlayDom() {
    const viewport = _resolveViewport();
    if (viewport?.resetSway) {
        viewport.resetSway();
    }

    if (_overlayEl) {
        _overlayEl.style.opacity = "0";
    }
    if (_blurEl) {
        _blurEl.style.backdropFilter = "none";
        _blurEl.style.webkitBackdropFilter = "none";
    }
}

export function fadeWindowForSensoryPreview(appElement, durationMs) {
    if (!appElement?.style) return;
    const prevOpacity = appElement.style.opacity;
    const prevTransition = appElement.style.transition;
    appElement.style.transition = "opacity 180ms ease";
    appElement.style.opacity = "0.18";
    setTimeout(() => {
        appElement.style.opacity = prevOpacity;
        setTimeout(() => {
            appElement.style.transition = prevTransition;
        }, 220);
    }, durationMs);
}
