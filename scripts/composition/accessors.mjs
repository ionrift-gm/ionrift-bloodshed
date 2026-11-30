import { MODULE_ID } from "../data/constants.mjs";

let _context = null;

export function registerAccessors(context) {
    _context = context;
    if (typeof game !== "undefined") {
        game.ionrift = game.ionrift || {};
        game.ionrift.bloodshed = context;
        const mod = game.modules?.get?.(MODULE_ID);
        if (mod) mod.api = context;
    }
    return context;
}

export function getBloodshedContext() {
    return _context ?? globalThis.game?.ionrift?.bloodshed ?? null;
}

export function getSplatterController() {
    return getBloodshedContext()?.SplatterController ?? null;
}
