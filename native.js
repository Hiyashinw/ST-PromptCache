import { responsesUrl } from './responses.js';

const DIRECT = { openai: 'api_key_openai', openrouter: 'api_key_openrouter' };

export class ConnectionError extends Error {}

// Use the ID already selected in Tavern. Never read a key value, or change the selection.
function selectedId(entries, id) {
    if (id != null && (typeof id !== 'string' || !id)) throw new ConnectionError('connection');
    if (entries == null || entries === false || (Array.isArray(entries) && !entries.length)) {
        if (id != null) throw new ConnectionError('connection');
        return null;
    }
    if (!Array.isArray(entries)) throw new ConnectionError('connection');
    const selected = entries.find(entry => id == null ? entry.active : entry.id === id);
    if (typeof selected?.id !== 'string' || !selected.id) throw new ConnectionError('connection');
    return selected.id;
}

// Both v1 metadata objects contain only primitive properties. Tavern can
// normalize the property order while capturing the connection.
function sameFields(actual, saved) {
    return actual && saved && Object.keys(actual).length === Object.keys(saved).length
        && Object.keys(saved).every(key => Object.hasOwn(actual, key) && actual[key] === saved[key]);
}

function customAuth(data, settings, state, target) {
    const saved = settings.custom_provider_state;
    if (saved && saved.version !== 1) throw new ConnectionError('connection');
    const active = saved?.active;
    const input = data.custom_auth;
    if (!active) {
        if (input !== undefined) throw new ConnectionError('changed');
        const id = selectedId(state.api_key_custom, data.secret_id);
        return { version: 1, auth: { mode: 'bearer', required: false }, credential: { mode: 'legacy-custom', id } };
    }

    const { auth, credential } = active;
    if (input?.version !== 1 || data.secret_id != null
        || !sameFields(input.auth, auth) || !sameFields(input.credential, credential)) {
        throw new ConnectionError('changed');
    }
    if (credential.mode === 'reference') {
        // A managed key must already be approved for this exact API root. The
        // per-request URL may only select Responses inside that root.
        const url = new URL(settings.custom_url);
        const root = url.href.replace(/\/+$/, '');
        const base = root === url.origin ? root + '/v1' : root;
        const endpoint = /\/responses$/i.test(base) ? base : base + '/responses';
        if (credential.endpoint !== root || target !== endpoint + '#') {
            throw new ConnectionError('connection');
        }
        return { version: 1, auth, credential: { ...credential, endpoint: target } };
    }
    if (!['legacy-custom', 'none'].includes(credential.mode)) throw new ConnectionError('connection');
    return { version: 1, auth, credential };
}

/**
 * Construct one native Chat Completion request. SillyTavern appends
 * /chat/completions verbatim. With the path already complete, a trailing #
 * keeps that suffix in the fragment, which is never sent over HTTP.
 * This only changes the transient request, never a saved URL or profile.
 * @param {object} data Original generation
 * @param {object} body Responses payload
 * @param {object} connection Current settings and key selection metadata
 * @returns {object} Native generation data
 */
export function nativeGeneration(data, body, { settings, modern, state }) {
    const source = data.chat_completion_source;
    if (!settings || settings.chat_completion_source !== source
        || (source === 'custom' && data.custom_url !== settings.custom_url)
        || (source === 'openai' && (data.reverse_proxy || '') !== (settings.reverse_proxy || ''))) {
        throw new ConnectionError('changed');
    }
    let target;
    try { target = responsesUrl(data) + '#'; } catch { throw new ConnectionError('url'); }

    // Ask the server for the raw response, even for JSON. The inner stream
    // flag is applied last by Tavern and controls the actual provider format.
    const request = { model: body.model, stream: true, messages: [] };
    const include = JSON.stringify(body);
    const exclude = JSON.stringify(Object.hasOwn(body, 'user') ? ['messages'] : ['messages', 'user']);
    if (source === 'openai' && data.reverse_proxy) {
        if (!modern) throw new ConnectionError('custom');
        if ((data.proxy_password || '') !== (settings.proxy_password || '')) throw new ConnectionError('changed');
        return {
            ...request, chat_completion_source: 'openai', reverse_proxy: target,
            proxy_password: data.proxy_password,
            additional_parameters: { include_body: include, exclude_body: exclude },
        };
    }

    Object.assign(request, {
        chat_completion_source: 'custom', custom_url: target,
        custom_include_body: include, custom_exclude_body: exclude,
    });
    if (!modern) {
        if (source !== 'custom' || data.custom_auth || settings.custom_provider_state?.active) throw new ConnectionError('custom');
        if (data.secret_id != null && (typeof data.secret_id !== 'string' || !data.secret_id)) throw new ConnectionError('connection');
        if (data.secret_id != null) request.secret_id = data.secret_id;
        return request;
    }
    if (source === 'custom') {
        request.custom_auth = customAuth(data, settings, state, target);
    } else {
        if (!Object.hasOwn(DIRECT, source)) throw new ConnectionError('connection');
        const key = DIRECT[source];
        const id = selectedId(state[key], data.secret_id);
        if (!id) throw new ConnectionError('connection');
        request.custom_auth = {
            version: 1, auth: { mode: 'bearer', required: true },
            credential: { mode: 'reference', key, id, endpoint: target },
        };
    }
    return request;
}

/** Read the live metadata once per generation, including after a key rotation. */
export async function activeConnection() {
    const version = globalThis.SillyTavern.getContext().customProviders?.apiVersion;
    if (version !== undefined && version !== 1) throw new ConnectionError('connection');
    const modern = version === 1;
    const state = modern ? (await import('/scripts/secrets.js')).secret_state : null;
    return { settings: globalThis.SillyTavern.getContext().chatCompletionSettings, modern, state };
}
