// Install this file directly in SillyTavern/plugins/. No separate listener.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';

export const info = {
    id: 'st-prompt-cache',
    name: 'ST Prompt Cache',
    description: 'Send GPT Responses using the signed-in user’s active chat connection.',
};

function endpoint(root) {
    const url = new URL(root);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash
        || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) throw Error('Invalid API root');
    const path = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses)$/i, '');
    url.pathname = (path || '/v1') + '/responses';
    return url.href;
}

/** Resolve from saved settings, never from a caller-supplied destination or vault category. */
export function resolveConnection(settings, request, vault) {
    const source = settings.chat_completion_source;
    if (request.source !== source) throw Error('Connection changed');
    const custom = source === 'custom';
    const proxy = source === 'openai' && settings.reverse_proxy;
    const root = custom ? settings.custom_url : source === 'openrouter'
        ? 'https://openrouter.ai/api/v1' : proxy || 'https://api.openai.com/v1';
    if (!['openai', 'openrouter', 'custom'].includes(source) || request.url !== endpoint(root)) throw Error('Wrong destination');
    const state = custom && settings.custom_provider_state;
    if (state && state.version !== 1) throw Error('Unknown connection');
    const active = state?.active;
    const auth = active ? { version: 1, auth: active.auth, credential: active.credential } : undefined;
    if (!isDeepStrictEqual(request.custom_auth, auth)) throw Error('Credential selection changed');
    if (auth) {
        const resolved = vault.resolve({ custom_url: root, custom_auth: auth });
        if (!resolved || endpoint(resolved.endpoint) !== request.url) throw Error('Invalid binding');
        return resolved.headers;
    }
    if (request.secret_id !== undefined && request.secret_id !== null
        && (typeof request.secret_id !== 'string' || !request.secret_id)) throw Error('Invalid key ID');
    const key = proxy ? settings.proxy_password : vault.read(source, request.secret_id);
    if (!key && (request.secret_id || (!custom && !proxy))) throw Error('Missing credential');
    return key ? { Authorization: 'Bearer ' + key } : {};
}

export async function init(router) {
    const { readSecret, SECRET_KEYS } = await import('../src/endpoints/secrets.js');
    const { SETTINGS_FILE } = await import('../src/constants.js');
    const { default: fetch } = await import('node-fetch');
    const categories = { custom: SECRET_KEYS.CUSTOM, openai: SECRET_KEYS.OPENAI, openrouter: SECRET_KEYS.OPENROUTER };
    router.post('/responses', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const directories = req.user?.directories;
        const input = req.body;
        const body = input?.body;
        if (!directories || typeof body?.model !== 'string' || !/^gpt/i.test(body.model.split('/').pop())
            || !Array.isArray(body.input) || body.store !== false) return res.sendStatus(400);
        let authHeaders;
        try {
            const saved = JSON.parse(await readFile(join(directories.root, SETTINGS_FILE), 'utf8'));
            const settings = saved.oai_settings ?? saved;
            const resolver = settings.chat_completion_source === 'custom' && settings.custom_provider_state?.active
                ? (await import('../src/custom-auth.js')).resolveCustomAuth : undefined;
            authHeaders = resolveConnection(settings, input, {
                read: (source, id) => readSecret(directories, categories[source], id),
                resolve: data => resolver(directories, data),
            });
        } catch {
            return res.status(409).json({ error: 'Check the active SillyTavern connection.' });
        }
        const controller = new AbortController();
        const abort = () => controller.abort();
        const timer = setTimeout(abort, 300000);
        res.once('close', abort);
        try {
            const upstream = await fetch(input.url, {
                method: 'POST', redirect: 'error', signal: controller.signal,
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                body: JSON.stringify(body),
            });
            if (!upstream.ok) {
                upstream.body?.destroy();
                return res.status(502).set('X-STPC-Status', String(upstream.status)).end();
            }
            const type = upstream.headers.get('content-type') || '';
            res.type(type.includes('text/event-stream') ? 'text/event-stream' : 'application/json');
            await pipeline(upstream.body, res);
        } catch {
            if (res.destroyed) return;
            if (res.headersSent) return res.destroy();
            res.sendStatus(502);
        } finally {
            clearTimeout(timer);
            res.off('close', abort);
        }
    });
}
