import { preserveTurns } from './history.js';
import { canProject, projectText } from './anthropic.js';
import {
    AnchorStore,
    CachePolicyError,
    MARKER,
    MAX_BREAKPOINTS,
    SHORT_MARKER,
    countCacheControls,
    hashCanonical,
    planCacheBreaks,
    preprocessAutomaticCacheBreaks,
} from './cache-policy.js';

export const DEFAULTS = Object.freeze({
    enabled: true,
    fixedRandom: true,
    mode: 'auto',
    strategy: 'adaptive',
    ttl: 'auto',
    reserve: 1,
    routeKey: true,
    gptBreakpoints: false,
    keepTurns: false,
    developer: true,
});

const SUPPORT = new Set(['custom', 'openai', 'openrouter', 'claude', 'deepseek']);
const MODES = ['auto', 'claude', 'gpt', 'implicit', 'manual'];
const STRATEGIES = ['adaptive', 'rolling', 'single'];
const TTL = ['auto', '5m', '1h', 'manual'];
const MAX_SCOPES = 24;
const MAX_AGE = 60 * 60 * 1000;
const TEXT_ROLES = new Set(['user', 'assistant', 'system', 'developer']);
const BACKGROUND = new Set(['quiet', 'impersonate']);
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const hasMarker = text => typeof text === 'string' && (text.includes(MARKER) || text.includes(SHORT_MARKER));
const includesMarker = m => TEXT_ROLES.has(m?.role) && (hasMarker(m.content)
    || (Array.isArray(m.content) && m.content.some(b => b?.type === 'text' && hasMarker(b.text))));

/**
 * Read only documented settings. Unknown fields in the host's storage are left alone.
 * @param {object} [raw] Stored extension settings
 * @returns {typeof DEFAULTS} Normalized values
 */
export function optionsFor(raw = {}) {
    const input = isObject(raw) ? raw : {};
    return {
        enabled: input.enabled !== false,
        fixedRandom: input.fixedRandom !== false,
        mode: MODES.includes(input.mode) ? input.mode : DEFAULTS.mode,
        strategy: STRATEGIES.includes(input.strategy) ? input.strategy : DEFAULTS.strategy,
        ttl: TTL.includes(input.ttl) ? input.ttl : DEFAULTS.ttl,
        reserve: Number.isInteger(input.reserve) && input.reserve >= 0 && input.reserve <= 5 ? input.reserve : DEFAULTS.reserve,
        routeKey: input.routeKey !== false,
        gptBreakpoints: input.gptBreakpoints === true,
        keepTurns: input.keepTurns === true,
        developer: input.developer !== false,
    };
}

/**
 * Resolve the wire format before applying model-specific settings.
 * @param {object} data SillyTavern Chat Completion request
 * @param {object} options Extension settings
 * @returns {string} Applicable cache policy
 */
export function policyFor(data, options) {
    const source = data?.chat_completion_source;
    if (!options.enabled || !SUPPORT.has(source) || !Array.isArray(data.messages) || !data.messages.length) return 'off';
    if (['custom', 'openai', 'openrouter'].includes(source) && /^gpt/i.test(String(data.model || '').split('/').pop())) return 'gpt';
    if (source === 'claude') return 'native';
    if (source === 'deepseek') return 'implicit';
    const name = String(data.model || '').toLowerCase().split('/').pop();
    if (source === 'custom' && options.mode !== 'auto') return options.mode;
    if (source !== 'openai' && /^(?:anthropic[.:])?claude(?:$|[-_.:0-9])/.test(name)) return 'claude';
    if (/^(?:gpt[-_.]?[45-9]|o[134](?:$|[-_.]))/.test(name)) return 'gpt';
    if (/^deepseek(?:$|[-_.:])/.test(name)) return 'implicit';
    return 'off';
}

/** @param {string} model Model name @returns {boolean} Whether explicit Responses breakpoints are supported */
export function supportsGptBreakpoints(model) {
    const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(String(model).split('/').pop());
    return !!version && (Number(version[1]) >= 6 || (Number(version[1]) === 5 && Number(version[2]) >= 6));
}

function cacheControl(ttl) {
    return ttl === '1h' || ttl === '5m' ? { type: 'ephemeral', ttl } : { type: 'ephemeral' };
}

function removeMarkers(text) {
    return text.replaceAll(MARKER, '').replaceAll(SHORT_MARKER, '');
}

// Clean reserved markers from text only. Never process tool arguments, images, names or schemas.
function cleanMessages(messages) {
    return messages.flatMap(m => {
        if (!includesMarker(m)) return [m];
        const content = typeof m.content === 'string'
            ? removeMarkers(m.content)
            : m.content.flatMap(b => {
                if (b?.type !== 'text' || !hasMarker(b.text)) return [b];
                const text = removeMarkers(b.text);
                return text.trim() || b.cache_control ? [{ ...b, text }] : [];
            });
        const empty = typeof content === 'string' ? !content.trim() : !content.length;
        return empty && !m.tool_calls && !m.function_call && !m.cache_control ? [] : [{ ...m, content }];
    });
}

/** @param {object} data Chat Completion fields @returns {object} Parsed host parameters */
export function bodyParameters(data) {
    const custom = data.chat_completion_source === 'custom';
    const raw = custom ? data.custom_include_body : data.additional_parameters?.include_body;
    const exclude = custom ? data.custom_exclude_body : data.additional_parameters?.exclude_body;
    let invalid = false;
    const parse = text => {
        try {
            if (!text?.trim()) return null;
            return globalThis.SillyTavern.libs.yaml.parse(text, { maxAliasCount: 50 });
        } catch {
            // Match Tavern's independent parsing of the include and exclude fields.
            invalid = true;
            return null;
        }
    };
    const inc = parse(raw);
    const items = (Array.isArray(inc) ? inc : [inc]).filter(isObject);
    const exc = parse(exclude);
    const removed = new Set(Array.isArray(exc) ? exc : isObject(exc) ? Object.keys(exc) : [exc]);
    return {
        custom, items, invalid,
        removed: [...removed],
        model: items.findLast(obj => Object.hasOwn(obj, 'model'))?.model,
        has: key => items.some(obj => Object.hasOwn(obj, key)) || removed.has(key),
    };
}

function bodyPatch(data, params, additions) {
    // Both supported host versions accept YAML lists of mappings. The user's fields win.
    const include = JSON.stringify([additions, ...params.items]);
    return params.custom
        ? { custom_include_body: include }
        : { additional_parameters: { ...data.additional_parameters, include_body: include } };
}

function scopeKey(data, identity, policy) {
    return hashCanonical([
        identity.salt, identity.chat, identity.avatar, identity.group, identity.provider,
        data.chat_completion_source, data.custom_url || data.reverse_proxy || '', data.model, policy,
        BACKGROUND.has(data.type) ? data.type : 'chat',
    ]);
}

function lastTextIndex(message) {
    if (!TEXT_ROLES.has(message?.role) || message.tool_calls || message.function_call) return -1;
    if (typeof message.content === 'string') return message.content.trim() ? 0 : -1;
    if (!Array.isArray(message.content)) return -1;
    return message.content.findLastIndex(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim());
}

function setPoint(message, control) {
    const i = lastTextIndex(message);
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [...message.content];
    content[i] = { ...content[i], cache_control: control };
    return { ...message, content };
}

function profiles(messages, tools) {
    const fingerprints = messages.map(m => hashCanonical(m));
    const lengths = messages.map(m => typeof m.content === 'string' ? m.content.length
        : Array.isArray(m.content) ? m.content.reduce((n, b) => n + (b?.type === 'text' ? b.text?.length || 0 : 0), 0) : 0);
    return { fingerprints, lengths, tools: hashCanonical(tools || []) };
}

function compare(current, last) {
    if (!last) return null;
    let length = 0;
    let count = 0;
    if (last.tools === current.tools) {
        for (const [i, id] of current.fingerprints.entries()) {
            if (last.fingerprints[i] !== id) break;
            length += current.lengths[i];
            count++;
        }
    }
    const total = current.lengths.reduce((a, n) => a + n, 0);
    return { count, chars: length, total, fraction: total ? length / total : null };
}

// Newest assistant turns frequently contain transient wrappers or regex substitutions.
// Keep a previous boundary only while its entire prefix matches the last completed turn.
function choosePoints(messages, previous, match, reserve) {
    const usable = [];
    const assistant = [];
    let system = -1;
    let leading = true;
    for (let i = 0; i < messages.length; ++i) {
        const m = messages[i];
        if (m.role !== 'system' && m.role !== 'developer') leading = false;
        if (lastTextIndex(m) < 0) continue;
        usable.push(i);
        if (leading) system = i;
        if (m.role === 'assistant') assistant.push(i);
    }
    const points = new Set();
    const add = i => {
        if (i !== undefined && i >= 0 && points.size < MAX_BREAKPOINTS) points.add(i);
    };
    const before = limit => usable.findLast(i => i < limit);
    add(system);
    const cutoff = reserve && assistant.length ? assistant[Math.max(0, assistant.length - reserve)] : messages.length;
    const stable = before(cutoff);
    add(stable);
    if (match?.count) {
        add(previous.points.findLast(i => i < match.count && i <= stable));
        add(before(Math.min(match.count, cutoff)));
    }
    // Long histories benefit from a fallback if an earlier message is edited.
    if (stable > system + 18) add(before(stable - 16));
    if (typeof stable === 'number') add(before(stable - 1));
    if (!points.size) add(usable.at(-1));
    return [...points].sort((a, b) => a - b);
}

function explicitPlan(body, options, scope, store, marked) {
    const manualTTL = options.ttl === 'manual';
    const policy = {
        fixedHeadBreakpointCount: 1,
        cacheAnchorMode: options.strategy === 'adaptive' ? 'off' : options.strategy,
        cacheAnchorIntervalBlocks: 3,
    };
    const normalized = marked ? body : preprocessAutomaticCacheBreaks(body, { mode: 'auto', protocol: 'openai' }).body;
    const plan = planCacheBreaks(normalized, {
        protocol: 'openai',
        policy, store, scope: { channelId: scope, model: body.model, cacheTtl: options.ttl },
        cacheControl: cacheControl(options.ttl),
        cacheControlForCandidate: manualTTL && marked ? (_, kind) => cacheControl(kind === 'short' ? '5m' : '1h') : undefined,
        ignoreLastAnchorCount: marked ? 0 : options.reserve,
    });
    return plan;
}

/**
 * A bounded in-memory history. Formatted text is retained only with keepTurns enabled.
 * @returns {{prepare: Function, clear: Function}} Stages a patch and returns a one-shot commit callback
 */
export function createEngine() {
    const previous = new Map();
    const store = new AnchorStore({ maxContexts: MAX_SCOPES });
    let generation = 0;
    let sequence = 0;
    const nowExpired = record => Date.now() - record.time >= MAX_AGE;
    const clear = () => {
        previous.clear();
        store.clear();
        generation++;
    };
    function prepare(data, config, identity = {}) {
        const options = optionsFor(config);
        if (!data || !options.enabled || !SUPPORT.has(data.chat_completion_source)) return null;
        const params = bodyParameters(data);
        if (typeof params.model === 'string' && params.model.trim()) data = { ...data, model: params.model };
        const policy = policyFor(data, options);
        if (policy === 'off') return null;
        const scope = scopeKey(data, identity, policy);
        const marked = data.messages.some(includesMarker);
        const body = { model: data.model, messages: data.messages, tools: data.tools };
        const now = Date.now();
        const saved = previous.get(scope);
        const last = saved && now - saved.time < MAX_AGE ? saved : null;
        const patch = {};
        const retained = policy === 'gpt' && options.keepTurns && !marked && !params.has('messages')
            && !data.tools?.length && data.type === 'normal'
            ? preserveTurns(data.messages, identity, last?.history) : null;
        if (retained?.retained) {
            patch.messages = retained.messages;
            data = { ...data, messages: patch.messages };
        }
        const current = profiles(data.messages, data.tools);
        const match = compare(current, last);
        let points = [];
        let statePlan;
        let action = 'automatic';
        const custom = data.chat_completion_source === 'custom';
        const collision = params.has('messages') || (params.has('model') && typeof params.model !== 'string');
        const existing = Boolean(data.cache_control || params.has('cache_control') || countCacheControls(body)
            || data.messages.some(m => m?.cache_control));
        const merge = custom && !!data.custom_prompt_post_processing;
        const project = policy === 'native' && !params.invalid && !identity.legacy && !params.has('system') && canProject(data);
        if (collision) {
            action = 'override';
        } else if (existing) {
            action = 'existing';
        } else if ((policy === 'native' && !project) || (merge && policy === 'claude')) {
            if (params.invalid) action = 'invalid';
            else if (identity.legacy && !custom) action = 'legacy';
            else {
                Object.assign(patch, bodyPatch(data, params, { cache_control: cacheControl(options.ttl) }));
                action = 'top';
            }
        } else if (project || policy === 'claude' || policy === 'manual') {
            if (marked || (options.strategy !== 'adaptive' && policy !== 'manual')) {
                try {
                    statePlan = explicitPlan(body, options, scope, store, marked);
                    patch.messages = statePlan.body.messages;
                    points = patch.messages.flatMap((m, i) => Array.isArray(m.content) && m.content.some(b => b.cache_control) ? [i] : []);
                    action = marked ? 'marked' : options.strategy;
                } catch (e) {
                    if (!(e instanceof CachePolicyError)) throw e;
                    action = 'conflict';
                }
            } else if (policy !== 'manual') {
                points = choosePoints(data.messages, last, match, options.reserve);
                const control = cacheControl(options.ttl);
                if (points.length) {
                    const messages = data.messages.slice();
                    for (const i of points) messages[i] = setPoint(messages[i], { ...control });
                    patch.messages = messages;
                    action = 'adaptive';
                }
            } else action = 'unmarked';
        } else if (policy === 'gpt' && options.routeKey) {
            if (params.invalid) action = 'invalid';
            else if (params.has('prompt_cache_key') || data.prompt_cache_key) action = 'existing';
            else if (identity.legacy && !custom) action = 'legacy';
            else {
                Object.assign(patch, bodyPatch(data, params, { prompt_cache_key: 'stpc-' + scope.slice(0, 40) }));
                action = 'key';
            }
        }
        if (project && patch.messages) {
            const projected = projectText(patch.messages, data.use_sysprompt);
            delete patch.messages;
            if (projected && points.length) {
                Object.assign(patch, bodyPatch(data, params, projected));
            } else {
                action = 'unmarked';
                points = [];
            }
        }
        // An implicit cache write ends on the most recent eligible user message.
        // In Tavern the latest exchange may be reformatted on the next turn.
        // Retain matching earlier boundaries and re-submit them on every request.
        if (policy === 'gpt' && options.gptBreakpoints && !collision && !marked
            && !params.has('prompt_cache_options') && supportsGptBreakpoints(data.model)) {
            const eligible = data.messages.map((m, i) =>
                ['user', 'developer', 'system'].includes(m.role) && lastTextIndex(m) >= 0 ? i : -1).filter(i => i >= 0);
            const selections = choosePoints(data.messages, last, match, options.reserve);
            points = [...new Set(selections.map(x => eligible.findLast(i => i <= x)).filter(i => i !== undefined))];
            if (points.length) action = 'gptPoints';
        }
        if (data.stream && custom && policy !== 'gpt' && !params.invalid && !params.has('stream_options')
            && !params.removed.includes('stream_options.include_usage') && !collision) {
            const additions = { stream_options: { include_usage: true } };
            if (patch.custom_include_body) additions.cache_control = cacheControl(options.ttl);
            Object.assign(patch, bodyPatch(data, params, additions));
        }
        if (marked && !patch.messages && !collision) {
            const clean = cleanMessages(data.messages);
            if (clean.length) patch.messages = clean;
        }
        const serial = ++sequence;
        const token = generation;
        const next = { history: retained?.history, fingerprints: current.fingerprints, tools: current.tools, points, serial, time: now };
        const result = { developer: options.developer && /^gpt-(?:[5-9]|[1-9]\d+)(?:\.|-|$)/i.test(String(data.model).split('/').pop()), retained: retained?.retained || 0, model: data.model, policy, action, points, match, count: data.messages.length, marked, yamlInvalid: params.invalid };
        // Do not retain the planned request (or its text) while waiting for the stream.
        // Keep malformed YAML intact for the settings warning. A Responses
        // request can still use a chat key without overwriting the user's text.
        if (policy === 'gpt' && options.routeKey && params.invalid && !collision && !params.has('prompt_cache_key')) {
            result.fallbackKey = data.prompt_cache_key || 'stpc-' + scope.slice(0, 40);
        }
        return { patch, result, commit: commitOnce(scope, next, token, statePlan?._statePlan) };
    }
    function commitOnce(scope, next, token, legacy) {
        let done = false;
        return () => {
            if (done || generation !== token || (previous.get(scope)?.serial ?? -1) > next.serial) return false;
            done = true;
            if (legacy) store._commit(legacy);
            previous.delete(scope);
            for (const [key, record] of previous) {
                // Never keep rendered turns for inactive chats or connections.
                if (record.history) record.history = null;
                if (nowExpired(record)) previous.delete(key);
            }
            previous.set(scope, next);
            if (previous.size > MAX_SCOPES) previous.delete(previous.keys().next().value);
            return true;
        };
    }
    return { prepare, clear };
}
