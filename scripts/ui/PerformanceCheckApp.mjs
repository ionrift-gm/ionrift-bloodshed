/**
 * Settings menu action: run a short frame check on this screen and show the result.
 */

import {
    runFrameCheck,
    collectBloodshedDiagnostics,
    FRAME_CHECK_IDLE_MS,
    FRAME_CHECK_EFFECTS_MS
} from "../services/PerformanceDiagnostics.mjs";

const BaseMenuApp = globalThis.foundry?.applications?.api?.ApplicationV2
    ?? globalThis.FormApplication
    ?? class {};

let _running = false;

function _escape(text) {
    return String(text ?? "").replace(/[&<>"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[ch]));
}

function _row(label, value) {
    return `<tr><td>${_escape(label)}</td><td>${_escape(value)}</td></tr>`;
}

/**
 * @param {object} check  runFrameCheck() result
 * @param {object} snapshot  collectBloodshedDiagnostics() result
 * @returns {string}
 */
export function renderPerformanceReportHtml(check, snapshot) {
    const fmt = (s) => `${s.fps} fps, typical ${s.p50} ms, worst 5% ${s.p95} ms, ${s.longFrames} long`;
    const floor = snapshot.floorLayer ?? {};
    const scene = snapshot.scene ?? {};
    const rows = [
        _row("No effects", fmt(check.idle)),
        _row("Effects playing", fmt(check.effects)),
        _row("Effects Quality", snapshot.performanceMode === "reduced" ? "Reduced" : "Full"),
        _row("Scene size", scene.width ? `${scene.width} x ${scene.height}` : "No scene"),
        _row("Floor stain memory", floor.ready ? `${floor.gpuMemoryMb} MB (${floor.texture})` : "Not created yet"),
        _row("Stored strikes", `${snapshot.history?.events ?? 0} (${snapshot.history?.approxKb ?? 0} KB)`),
        _row("Graphics", snapshot.renderer?.gpu ?? "Unknown")
    ].join("");

    return `
        <style>
            .ionrift-bloodshed-perf-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
            .ionrift-bloodshed-perf-table td { padding: 3px 6px; border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
            .ionrift-bloodshed-perf-table td:first-child { color: #94a3b8; white-space: nowrap; }
            .ionrift-bloodshed-perf-verdict { font-weight: 600; }
            .ionrift-bloodshed-perf-verdict[data-level="heavy"] { color: #f87171; }
            .ionrift-bloodshed-perf-verdict[data-level="minor"] { color: #fbbf24; }
            .ionrift-bloodshed-perf-note { font-size: 0.75rem; color: #94a3b8; }
        </style>
        <div class="ionrift-bloodshed-perf">
            <p class="ionrift-bloodshed-perf-verdict" data-level="${_escape(check.verdict?.level)}">${_escape(check.verdict?.text)}</p>
            <table class="ionrift-bloodshed-perf-table">${rows}</table>
            <p class="ionrift-bloodshed-perf-note">Bug reports sent by the GM include this summary for the GM's screen.</p>
        </div>`;
}

export class PerformanceCheckApp extends BaseMenuApp {
    async render() {
        if (_running) return this;
        _running = true;
        const seconds = Math.round((FRAME_CHECK_IDLE_MS + FRAME_CHECK_EFFECTS_MS) / 1000);
        globalThis.ui?.notifications?.info?.(`Checking frame times for about ${seconds} seconds. Test effects will play on this screen only.`);
        try {
            const check = await runFrameCheck();
            const snapshot = collectBloodshedDiagnostics();
            await _showReport(check, snapshot);
        } finally {
            _running = false;
        }
        return this;
    }
}

async function _showReport(check, snapshot) {
    const html = renderPerformanceReportHtml(check, snapshot);
    const reportText = JSON.stringify({ frameCheck: check, snapshot }, null, 2);
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (!DialogV2?.wait) {
        globalThis.ui?.notifications?.info?.(check.verdict?.text ?? "Performance check finished.");
        return;
    }
    await DialogV2.wait({
        window: { title: "Bloodshed Performance Check", icon: "fas fa-gauge-high" },
        classes: ["ionrift-window", "ionrift-bloodshed-perf-dialog"],
        position: { width: 480 },
        content: html,
        rejectClose: false,
        buttons: [
            {
                action: "copy",
                label: "Copy Report",
                icon: "fas fa-copy",
                callback: async () => {
                    try {
                        await navigator.clipboard.writeText(reportText);
                        globalThis.ui?.notifications?.info?.("Performance report copied.");
                    } catch {
                        globalThis.ui?.notifications?.warn?.("Could not copy the report on this browser.");
                    }
                }
            },
            { action: "close", label: "Close", icon: "fas fa-check", default: true }
        ]
    });
}
