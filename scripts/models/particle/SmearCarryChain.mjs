/**
 * SmearCarryChain: rebuilds smear carry during in-order history replay. Entries store `cc: 1`;
 * legacy entries with an inline `bs` carry replay from it.
 */

/**
 * @param {Object} ev  Trail history entry
 * @param {Map<string, Object|null>} carryByToken
 * @returns {Object|null}
 */
export function resolveReplaySmearCarry(ev, carryByToken) {
    if (!ev) return null;
    if (ev.bs && typeof ev.bs === "object") return ev.bs;
    if (!ev.cc || !ev.tokId) return null;
    return carryByToken.get(ev.tokId) ?? null;
}

/**
 * @param {Object} ev
 * @param {Map<string, Object|null>} carryByToken
 * @param {Object|null} carryOut
 */
export function storeReplaySmearCarry(ev, carryByToken, carryOut) {
    if (!ev?.tokId) return;
    if (carryOut) carryByToken.set(ev.tokId, carryOut);
    else carryByToken.delete(ev.tokId);
}
