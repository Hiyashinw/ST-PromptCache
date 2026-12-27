import { readEvents, responseBody, adaptResponse } from './responses.js';
import { activeConnection, ConnectionError, nativeGeneration } from './native.js';
import { bodyParameters } from './engine.js';
import { summarizeUsage } from './usage.js';

const DESTINATION = '/api/backends/chat-completions/generate';
const TAG = '_stpcTransport';
const MAX_PENDING = 32;

/**
 * Decide on the final model, including a provider namespace such as openai/gpt-4.1.
 * @param {string} model Final model name
 * @returns {boolean} Whether to use Responses
 */
export function isGpt(model) {
    return /^gpt/i.test(String(model || '').split('/').pop());
}

async function observe(response, update) {
    if (!response.ok || !response.body) return;
    const copy = response.clone();
    const usage = {};
    const type = copy.headers.get('content-type') || '';
    if (type.includes('json')) {
        Object.assign(usage, (await copy.json()).usage);
    } else {
        for await (const event of readEvents(copy.body)) {
            Object.assign(usage, event.message?.usage, event.usage);
        }
    }
    const totals = summarizeUsage(usage);
    if (totals) update(totals);
}

function isDestination(resource, root) {
    if (typeof resource !== 'string' && !(resource instanceof URL)) return false;
    try {
        const target = new URL(resource, root);
        return target.origin === root.origin && target.pathname === DESTINATION;
    } catch {
        return false;
    }
}

/**
 * Bridge only requests explicitly tagged by CHAT_COMPLETION_SETTINGS_READY.
 * The host provides the credential-bound, streaming transport but has no
 * per-generation endpoint selector. Preserve the existing fetch chain.
 * @param {object} host Browser window
 * @param {Function} explain Translate a local error code
 * @param {Function} [connection] Current native connection metadata
 * @returns {{tag: Function, close: Function}} Per-request registration and teardown
 */
export function installTransport(host, explain, connection = activeConnection) {
    const original = host.fetch;
    const tickets = new Map();
    let active = true;
    function tag(data, result, update) {
        if (!active) return;
        const id = Array.from(host.crypto.getRandomValues(new Uint32Array(4))).join('-');
        tickets.set(id, {
            model: result.model, points: result.points, developer: result.developer, fallbackKey: result.fallbackKey, update,
            source: data.chat_completion_source, endpoint: data.custom_url || data.reverse_proxy,
            binding: JSON.stringify([data.secret_id, data.custom_auth]), created: Date.now(),
        });
        if (tickets.size > MAX_PENDING) tickets.delete(tickets.keys().next().value);
        data[TAG] = id;
    }
    async function dispatch(resource, init) {
        const passthrough = () => original.call(this, resource, init);
        if (!active || init?.method?.toUpperCase() !== 'POST'
            || typeof init.body !== 'string' || !isDestination(resource, host.location)
            || !init.body.includes('"' + TAG + '"')) return passthrough();
        let data;
        try { data = JSON.parse(init.body); } catch { return passthrough(); }
        if (!data || !Object.hasOwn(data, TAG)) return passthrough();
        const fail = code => Response.json({ error: { message: explain(code) } }, { status: 400 });
        const ticket = tickets.get(data[TAG]);
        if (!ticket) return fail('changed');
        tickets.delete(data[TAG]);
        delete data[TAG];
        const update = stats => { if (active) ticket.update(stats); };
        const params = bodyParameters(data);
        const model = params.model || data.model;
        if (model !== ticket.model || data.chat_completion_source !== ticket.source
            || (data.custom_url || data.reverse_proxy) !== ticket.endpoint) return fail('changed');
        if (isGpt(model) && ['custom', 'openai', 'openrouter'].includes(data.chat_completion_source)) {
            if (ticket.binding !== JSON.stringify([data.secret_id, data.custom_auth])) return fail('changed');
            if (Date.now() - ticket.created > 120000) return fail('changed');
            if (data.n > 1) return fail('multiple');
            try {
                const body = responseBody(data, { ...params, model, points: ticket.points, developer: ticket.developer });
                if (ticket.fallbackKey && !params.has('prompt_cache_key')) body.prompt_cache_key = ticket.fallbackKey;
                const request = nativeGeneration(data, body, await connection());
                if (!active) return fail('changed');
                init.signal?.throwIfAborted();
                const response = await original.call(this, resource, {
                    ...init, redirect: 'error', body: JSON.stringify(request),
                });
                return await adaptResponse(response, body, usage => {
                    const counts = summarizeUsage(usage, { missingIsZero: true });
                    if (counts) update(counts);
                });
            } catch (error) {
                if (error.name === 'AbortError' || init.signal?.aborted) throw error;
                if (error instanceof ConnectionError) return fail(error.message);
                return fail('responses');
            }
        }
        const response = await original.call(this, resource, { ...init, body: JSON.stringify(data) });
        observe(response, update).catch(error => {
            if (error.name !== 'AbortError') console.debug('[ST Prompt Cache] Usage unavailable.');
        });
        return response;
    }
    host.fetch = dispatch;
    return {
        tag,
        close() {
            active = false;
            tickets.clear();
            if (host.fetch === dispatch) host.fetch = original;
        },
    };
}
