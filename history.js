import { hashCanonical } from './cache-policy.js';

const MAX_TURNS = 8;
const MAX_CHARACTERS = 24576;

/**
 * Optionally keep the last submitted rendering of an unchanged turn. Only a
 * strictly appended chat qualifies. Edited history, swipes, an earlier system
 * change or a different preset immediately invalidate all retained renderings.
 * @param {object[]} messages Current Chat Completion messages
 * @param {object} context Snapshot of the live chat's source information
 * @param {object} previous Last committed short history
 * @returns {object} Projected messages and a bounded, transient next snapshot
 */
export function preserveTurns(messages, context, previous) {
    const rows = context.rows;
    const untouched = { messages, history: null, retained: 0 };
    if (!Array.isArray(rows) || !rows.length || messages.length < 4) return untouched;
    const rawEnd = rows.findLastIndex(row => row.is_user && !row.is_system);
    const last = messages.findLastIndex(m => m.role === 'user');
    if (rawEnd < 1 || last < 2 || messages[last - 1].role !== 'assistant') return untouched;
    if (messages.slice(last + 1).some(m => m.role !== 'system')) return untouched;
    const pair = messages.slice(last - 1, last + 1);
    if (pair.some(m => typeof m.content !== 'string' || !m.content.trim() || m.tool_calls || m.content.length > MAX_CHARACTERS)) return untouched;
    const fingerprint = end => hashCanonical([context.preset, rows.slice(0, end + 1).map(r =>
        [r.name, r.is_user, r.is_system, r.mes, r.swipe_id, r.send_date])]);
    let retained = [];
    const copy = messages.slice();
    if (previous && rawEnd === previous.rawEnd + 2 && last === previous.last + 2
        && previous.input === fingerprint(previous.rawEnd)
        && previous.head === hashCanonical(messages.slice(0, previous.turns[0].index))) {
        const reusable = previous.turns.every(turn => turn.pair.every((entry, offset) => {
            const current = messages[turn.index + offset];
            return current.role === entry.role && typeof current.content === 'string' && current.content.trim()
                && !current.tool_calls && !current.cache_control && current.name === entry.name
                && Math.abs(current.content.length - entry.content.length) <= 1024;
        }));
        if (reusable) {
            retained = previous.turns;
            for (const turn of retained) {
                turn.pair.forEach((entry, offset) => {
                    const i = turn.index + offset;
                    copy[i] = { ...copy[i], content: entry.content };
                });
            }
        }
    }
    const turns = [...retained, { index: last - 1, pair: pair.map(({ name, role, content }) => ({ name, role, content })) }].slice(-MAX_TURNS);
    return {
        messages: copy,
        retained: retained.length,
        history: { turns, last, rawEnd, head: hashCanonical(messages.slice(0, turns[0].index)), input: fingerprint(rawEnd) },
    };
}
