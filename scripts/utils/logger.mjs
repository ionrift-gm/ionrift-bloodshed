import { MODULE_LABEL } from "../data/constants.mjs";

const fallback = {
    log() {},
    info() {},
    warn: (...args) => console.warn(`Ionrift ${MODULE_LABEL} |`, ...args),
    error: (...args) => console.error(`Ionrift ${MODULE_LABEL} |`, ...args)
};

let cached = null;

/**
 * Library-backed logger (DEV_PROTOCOLS §3). Resolved lazily because
 * ionrift-library attaches createLogger during its own init.
 */
export function getLogger() {
    if (cached) return cached;
    const created = game?.ionrift?.library?.createLogger?.(MODULE_LABEL);
    if (created) cached = created;
    return created ?? fallback;
}
