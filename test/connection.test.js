import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { nativeGeneration, ConnectionError } from '../native.js';
import { responseBody, responsesUrl } from '../responses.js';

const custom = { chat_completion_source: 'custom', custom_url: 'https://example.org/path/v1' };
const body = { model: 'gpt-test', stream: false, input: [{ role: 'user', content: 'hello' }], store: false };
const state = { api_key_custom: [{ id: 'a', active: true }, { id: 'b', active: false }] };
const build = (data, settings = data, meta = state) => nativeGeneration(data, body, { settings, modern: true, state: meta });
const legacy = data => nativeGeneration(data, body, { settings: data, modern: false });
const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

function wire(request) {
    const url = new URL((request.custom_url || request.reverse_proxy) + '/chat/completions');
    const included = request.custom_include_body ?? request.additional_parameters.include_body;
    const excluded = request.custom_exclude_body ?? request.additional_parameters.exclude_body;
    const payload = { model: request.model, messages: request.messages, stream: request.stream, ...JSON.parse(included) };
    for (const field of JSON.parse(excluded)) delete payload[field];
    return { url: url.origin + url.pathname + url.search, payload };
}

test('the browser needs no secondary key store, server plugin, or key exposure', () => {
    for (const file of ['index.js', 'transport.js', 'native.js', 'settings.html']) {
        assert.doesNotMatch(read(file), /providerRequests|createKeyButton|\/api\/(?:secrets|plugins)|secrets\.json|type="password"|data-field="provider"|findSecret\b|readSecret\b/);
    }
    for (const file of ['Install-GPT.cmd', 'install-server.mjs', 'server/st-prompt-cache.mjs']) {
        assert.equal(existsSync(new URL('../' + file, import.meta.url)), false);
    }
});

test('native Custom follows the current key and preserves explicit IDs without reading any value', () => {
    const keys = structuredClone(state);
    const [a, b] = keys.api_key_custom;
    for (const entry of [a, b]) Object.defineProperty(entry, 'value', { get() { throw Error('value read'); } });
    const run = data => build(data, custom, keys).custom_auth.credential;
    assert.deepEqual(run(custom), { mode: 'legacy-custom', id: 'a' });
    a.active = false;
    b.active = true;
    assert.equal(run(custom).id, 'b');
    assert.equal(run({ ...custom, secret_id: 'a' }).id, 'a');
    for (const id of ['gone', '', 3]) assert.throws(() => run({ ...custom, secret_id: id }), ConnectionError);
    assert.equal(build(custom, custom, {}).custom_auth.credential.id, null);
    b.active = false;
    assert.throws(() => run(custom), ConnectionError);
});

test('Custom permits only Responses at the selected origin, preserving API prefixes and JSON', () => {
    for (const suffix of ['', '/', '/v1', '/v1/', '/v1/chat/completions', '/v1/responses', '/api/v1/', '/api/v1/responses/']) {
        const data = { ...custom, custom_url: 'https://example.org' + suffix };
        const before = structuredClone(data);
        const wanted = 'https://example.org' + (suffix.startsWith('/api') ? '/api' : '') + '/v1/responses';
        for (const request of [build(data), legacy(data)]) {
            assert.equal(request.stream, true);
            assert.deepEqual(wire(request), { url: wanted, payload: body });
            assert.equal(request.custom_include_headers, undefined);
        }
        assert.deepEqual(data, before);
    }
});

test('managed Custom preserves exact authentication policy and key selection on the same API root', () => {
    const active = {
        auth: { required: true, mode: 'header', name: 'x-api-key' },
        credential: { mode: 'reference', key: 'api_key_custom', endpoint: custom.custom_url, id: 'b' },
    };
    const settings = { ...custom, custom_provider_state: { version: 1, active } };
    const data = { ...custom, custom_auth: { version: 1, ...structuredClone(active) } };
    data.custom_auth.auth = { mode: 'header', name: 'x-api-key', required: true };
    const before = structuredClone({ data, settings });
    const request = build(data, settings);
    assert.deepEqual(request.custom_auth.auth, active.auth);
    assert.deepEqual(request.custom_auth.credential, { ...active.credential, endpoint: request.custom_url });
    assert.equal(wire(request).url, responsesUrl(custom));
    assert.deepEqual({ data, settings }, before);
    assert.throws(() => build(data, custom), ConnectionError);
    assert.throws(() => build(custom, settings), ConnectionError);
    const changed = structuredClone(data);
    changed.custom_auth.credential.id = 'a';
    assert.throws(() => build(changed, settings), ConnectionError);
    for (const custom_url of ['https://elsewhere.org', 'https://example.org/path2/v1', custom.custom_url + '/chat/completions']) {
        assert.throws(() => build({ ...data, custom_url }, { ...settings, custom_url }), ConnectionError);
    }
});

test('managed keyless, captured manual and unbound connections never inherit another key', () => {
    for (const credential of [{ mode: 'none' }, { mode: 'legacy-custom', id: 'a' }, { mode: 'legacy-custom', id: null }, { mode: 'unbound' }]) {
        const active = { auth: { mode: 'bearer', required: false }, credential };
        const settings = { ...custom, custom_provider_state: { version: 1, active } };
        const input = { ...custom, custom_auth: { version: 1, ...active } };
        if (credential.mode === 'unbound') assert.throws(() => build(input, settings), ConnectionError);
        else assert.deepEqual(build(input, settings).custom_auth.credential, credential);
    }
});

test('OpenAI and OpenRouter select their own key and fixed origin, including with stale unrelated settings', () => {
    for (const [source, url] of [['openai', 'https://api.openai.com/v1/responses'], ['openrouter', 'https://openrouter.ai/api/v1/responses']]) {
        const request = { chat_completion_source: source, custom_url: custom.custom_url };
        if (source === 'openrouter') request.reverse_proxy = 'https://stale.invalid';
        const key = 'api_key_' + source;
        const generation = build(request, request, { ...state, [key]: [{ id: 'selected', active: true }] });
        assert.deepEqual(wire(generation), { url, payload: body });
        assert.equal(generation.custom_auth.credential.key, key);
        assert.equal(generation.custom_auth.credential.id, 'selected');
        assert.equal(generation.custom_auth.credential.endpoint, generation.custom_url);
        assert.throws(() => build(request), ConnectionError);
        assert.throws(() => legacy(request), /custom/);
    }
});

test('the existing OpenAI reverse proxy uses its own native password field only', () => {
    const settings = { chat_completion_source: 'openai', reverse_proxy: 'https://proxy.example/api/v1', proxy_password: 'demo' };
    const request = build(settings);
    assert.equal(request.chat_completion_source, 'openai');
    assert.equal(request.proxy_password, 'demo');
    assert(!request.custom_auth);
    assert.deepEqual(wire(request), { url: 'https://proxy.example/api/v1/responses', payload: body });
    assert.throws(() => build({ ...settings, proxy_password: 'different' }, settings), ConnectionError);
    assert.throws(() => build({ ...settings, reverse_proxy: 'https://unrelated.example/v1' }, settings), ConnectionError);
    assert.throws(() => legacy(settings), /custom/);
});

test('changes of source or endpoint and unsafe roots are rejected before metadata lookup', () => {
    const guarded = { get api_key_custom() { throw Error('unexpected metadata lookup'); } };
    for (const url of ['https://example.org/v1', 'https://other.example/path/v1', custom.custom_url + '?a=1']) {
        assert.throws(() => build({ ...custom, custom_url: url }, custom, guarded), ConnectionError);
    }
    assert.throws(() => build({ ...custom, chat_completion_source: 'openai' }, custom, guarded), ConnectionError);
    for (const custom_url of ['http://external.example', 'https://name@example.org', 'https://example.org/?a=1', 'https://example.org/#', 'https://example.org/?']) {
        const data = { ...custom, custom_url };
        assert.throws(() => build(data, data, guarded), /url/);
    }
});

test('only allowlisted Responses fields enter the native body, including multiline Unicode', () => {
    const data = {
        ...custom, model: 'gpt-test', messages: [{ role: 'user', content: '猫🐈\n---\n# 头\n'.repeat(8000) }],
        custom_include_headers: 'Authorization: private', proxy_password: 'private', secret_id: 'a',
    };
    const payload = responseBody(data, { items: [{ user: 'safe-user', extra: 'private' }] });
    const request = nativeGeneration(data, payload, { settings: custom, modern: true, state });
    assert.deepEqual(wire(request).payload, payload);
    assert(!JSON.stringify(request).includes('private'));
    assert.equal(payload.input[0].content[0].text, data.messages[0].content);
});

test('older Custom keeps the native selection and rejects managed bindings', () => {
    const request = legacy({ ...custom, secret_id: 'a' });
    assert.equal(request.secret_id, 'a');
    assert(!request.custom_auth);
    assert.throws(() => legacy({ ...custom, custom_auth: { version: 1 } }), /custom/);
    assert.throws(() => legacy({ ...custom, secret_id: '' }), ConnectionError);
});
