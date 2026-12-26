import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveConnection } from '../server/st-prompt-cache.mjs';
import { responsesUrl } from '../responses.js';

const custom = { chat_completion_source: 'custom', custom_url: 'https://example.org/path/v1' };
const request = settings => ({ source: settings.chat_completion_source, url: responsesUrl(settings) });
const current = request(custom);

test('no second key store, key input, or key extraction from the host', () => {
    for (const file of ['index.js', 'transport.js', 'settings.html', 'server/st-prompt-cache.mjs']) {
        const code = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
        assert.doesNotMatch(code, /providerRequests|createKeyButton|\/api\/secrets|secrets\.json|type="password"|data-field="provider"/);
    }
});

test('legacy custom follows key rotations and honors a specific selection', () => {
    let active = 'a';
    const vault = { read: (category, id) => category + '-' + (id ?? active) };
    assert.deepEqual(resolveConnection(custom, current, vault), { Authorization: 'Bearer custom-a' });
    active = 'b';
    assert.deepEqual(resolveConnection(custom, current, vault), { Authorization: 'Bearer custom-b' });
    assert.deepEqual(resolveConnection(custom, { ...current, secret_id: 'c' }, vault), { Authorization: 'Bearer custom-c' });
    assert.throws(() => resolveConnection(custom, { ...current, secret_id: 'gone' }, { read: () => '' }));
    assert.deepEqual(resolveConnection(custom, current, { read: () => '' }), {});
});

test('managed custom uses the core resolver and never falls back to an active key', () => {
    const active = {
        auth: { mode: 'header', name: 'x-api-key', required: true },
        credential: { mode: 'reference', key: 'api_key_custom', endpoint: custom.custom_url, id: 'ref' },
    };
    const settings = { ...custom, custom_provider_state: { version: 1, active } };
    const input = { ...current, custom_auth: { version: 1, ...active } };
    const vault = { resolve: data => {
        assert.deepEqual(data, { custom_url: custom.custom_url, custom_auth: input.custom_auth });
        return { endpoint: custom.custom_url, headers: { 'x-api-key': 'selected' } };
    } };
    assert.deepEqual(resolveConnection(settings, input, vault), { 'x-api-key': 'selected' });
    assert.throws(() => resolveConnection(settings, current, vault));
    const changed = structuredClone(input);
    changed.custom_auth.credential.id = 'wrong';
    assert.throws(() => resolveConnection(settings, changed, vault));
    assert.throws(() => resolveConnection(settings, input, { resolve: () => { throw Error('unbound'); }, read: () => 'bad' }));
    assert.throws(() => resolveConnection(custom, input, vault));
});

test('OpenAI and OpenRouter credentials stay on their respective endpoints', () => {
    for (const source of ['openai', 'openrouter']) {
        const settings = { chat_completion_source: source };
        const vault = { read: key => key };
        assert.deepEqual(resolveConnection(settings, request(settings), vault), { Authorization: 'Bearer ' + source });
        assert.throws(() => resolveConnection(settings, { ...current, source }, vault));
        assert.throws(() => resolveConnection(settings, request(settings), { read: () => '' }));
    }
});

test('OpenAI proxy uses saved proxy credentials only and OpenRouter ignores stale proxy settings', () => {
    const settings = { chat_completion_source: 'openai', reverse_proxy: 'https://proxy.example/v1', proxy_password: 'stored' };
    const input = { ...request(settings), proxy_password: 'injected' };
    assert.deepEqual(resolveConnection(settings, input, {}), { Authorization: 'Bearer stored' });
    assert.deepEqual(resolveConnection({ ...settings, proxy_password: '' }, input, {}), {});
    assert.equal(responsesUrl({ ...settings, chat_completion_source: 'openrouter' }), 'https://openrouter.ai/api/v1/responses');
});

test('source and endpoint checks precede vault lookups', () => {
    let count = 0;
    const vault = { read: () => ++count };
    for (const url of ['https://example.org/v1/responses', 'https://other.example/path/v1/responses', current.url + '?a=1']) {
        assert.throws(() => resolveConnection(custom, { ...current, url }, vault));
    }
    assert.throws(() => resolveConnection(custom, { ...current, source: 'openai' }, vault));
    for (const custom_url of ['http://external.example', 'https://name@example.org', 'https://example.org/?a=1']) {
        assert.throws(() => resolveConnection({ ...custom, custom_url }, current, vault));
    }
    assert.equal(count, 0);
});
