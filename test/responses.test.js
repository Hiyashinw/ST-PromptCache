import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatEvents, readEvents, responseBody, responsesUrl, adaptResponse, toCompletion } from '../responses.js';
import { installTransport, isGpt } from '../transport.js';
import { createEngine, supportsGptBreakpoints } from '../engine.js';

globalThis.SillyTavern.libs.yaml = { parse: JSON.parse };
const base = {
    model: 'gpt-test', stream: true, type: 'normal',
    custom_url: 'https://example.invalid/v1', chat_completion_source: 'custom',
    messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'question' }],
};
const usage = { input_tokens: 2048, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 20 };
const result = { id: 'r', status: 'completed', usage, output: [{ type: 'message', content: [{ type: 'output_text', text: '好。' }] }] };
const completed = { type: 'response.completed', response: result };
const deltas = [
    { type: 'response.created' }, { type: 'response.output_text.delta', delta: '好' },
    { type: 'response.output_text.delta', delta: '。' }, completed,
];
function sse(events, split = 13) {
    const bytes = new TextEncoder().encode(events.map(x => 'event: ' + x.type + '\r\ndata: ' + JSON.stringify(x) + '\r\n\r\n').join(''));
    let i = 0;
    return new Response(new ReadableStream({
        pull(c) {
            if (i >= bytes.length) c.close();
            else { c.enqueue(bytes.slice(i, i + split)); i += split; }
        },
    }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}
async function collect(iterable) {
    const values = [];
    for await (const value of iterable) values.push(value);
    return values;
}

test('GPT aliases and namespaced models, with no fuzzy partial match', () => {
    for (const name of ['gpt', 'GPT-6.2-sol', 'vendor/gpt-4.1', 'gpt-special']) assert(isGpt(name));
    for (const name of ['chatgpt', 'my-gpt-5', 'claude', 'deepseek']) assert(!isGpt(name));
    assert(!supportsGptBreakpoints('gpt-4.1'));
    assert(!supportsGptBreakpoints('gpt-5.5'));
    assert(supportsGptBreakpoints('gpt-5.6'));
    assert(supportsGptBreakpoints('vendor/gpt-6'));
});

test('Responses URL normalizes roots, prefixes and pasted endpoints without forwarding auth or queries', () => {
    for (const suffix of ['', '/', '/v1', '/v1/', '/v1/chat/completions', '/v1/responses/']) {
        assert.equal(responsesUrl({ ...base, custom_url: 'https://example.org' + suffix }), 'https://example.org/v1/responses');
    }
    assert.equal(responsesUrl({ ...base, custom_url: 'https://example.org/api/v1/' }), 'https://example.org/api/v1/responses');
    for (const s of ['http://example.org', 'javascript:void(0)', 'https://user@host/', 'https://host/?key=a']) {
        assert.throws(() => responsesUrl({ ...base, custom_url: s }));
    }
});

test('only Responses request fields reach the provider', () => {
    const body = responseBody({ ...base, max_tokens: 1800, proxy_password: 'PRIVATE', user_name: 'PRIVATE', secret_id: 'PRIVATE' },
        { items: [{ stream_options: { include_usage: true }, prompt_cache_key: 'stable', store: true, proxy_password: 'PRIVATE' }] });
    assert.equal(body.max_output_tokens, 1800);
    assert.equal(body.prompt_cache_key, 'stable');
    assert.equal(body.store, false);
    assert(!JSON.stringify(body).includes('PRIVATE'));
    assert(!body.stream_options && !body.messages && !body.max_tokens);
    assert.deepEqual(body.input.map(x => x.role), ['system', 'user']);
});

test('only the leading system message changes to developer, and only when selected', () => {
    const data = { ...base, model: 'gpt-6.2-sol', messages: [...base.messages, { role: 'system', content: 'tail' }] };
    const original = structuredClone(data);
    const engine = createEngine();
    const enabled = engine.prepare(data, {}).result.developer;
    assert(enabled);
    const body = responseBody(data, { developer: enabled });
    assert.deepEqual(body.input.map(m => m.role), ['developer', 'user', 'system']);
    assert.equal(engine.prepare(data, { developer: false }).result.developer, false);
    assert.equal(engine.prepare({ ...data, model: 'gpt-4.1' }, {}).result.developer, false);
    assert.deepEqual(data, original);
});

test('Responses preserves images, tool calls, tool outputs and schema', () => {
    const body = responseBody({ ...base, messages: [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.invalid/x', detail: 'low' } }] },
        { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'a', function: { name: 'f', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'a', content: 'value' },
    ], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    json_schema: { name: 'format', value: { type: 'object' } } });
    assert.equal(body.input[0].content[0].type, 'input_image');
    assert.equal(body.input[1].type, 'function_call');
    assert.equal(body.input[2].type, 'function_call_output');
    assert.equal(body.input[2].call_id, 'a');
    assert.equal(body.tools[0].name, 'f');
    assert.equal(body.text.format.name, 'format');
});

test('explicit cache fields are opt-in and limited to eligible text blocks', () => {
    const data = { ...base, model: 'gpt-6.2-sol', messages: [...base.messages, { role: 'assistant', content: 'answer' }] };
    const engine = createEngine();
    assert.deepEqual(engine.prepare(data, {}).result.points, []);
    const { result } = engine.prepare(data, { gptBreakpoints: true });
    const body = responseBody(data, { points: [...result.points, 2] });
    assert.equal(body.prompt_cache_options.mode, 'explicit');
    assert(!body.input[2].content[0].prompt_cache_breakpoint);
    assert.equal(body.input[0].content[0].prompt_cache_breakpoint.mode, 'explicit');
});

test('stream decoder handles split UTF-8, CRLF, metadata and completion without duplication', async () => {
    const counts = [];
    const chunks = await collect(chatEvents(readEvents(sse(deltas, 1).body), x => counts.push(x)));
    assert.equal(chunks.map(c => c.choices[0].delta.content).join(''), '好。');
    assert.equal(chunks.at(-1).usage.prompt_tokens_details.cached_tokens, 1024);
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
    assert.deepEqual(counts, [usage]);
});

test('final-only events, tool calls and refusals are preserved', async () => {
    const call = { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"n":1}' };
    const done = { type: 'response.completed', response: { output: [call, result.output[0]] } };
    const events = await collect(chatEvents([{ type: 'response.output_item.done', item: call }, done]));
    assert.equal(events.flatMap(e => e.choices[0].delta.tool_calls || []).length, 1);
    assert.equal(events.at(-1).choices[0].finish_reason, 'tool_calls');
    assert.equal(events[1].choices[0].delta.content, '好。');
    const data = toCompletion({ status: 'incomplete', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] });
    assert.equal(data.choices[0].message.content, 'no');
    assert.equal(data.choices[0].finish_reason, 'length');
});

test('truncated streams and provider errors are not silently accepted', async () => {
    await assert.rejects(collect(chatEvents(deltas.slice(0, 3))));
    await assert.rejects(collect(chatEvents([{ type: 'response.failed' }])));
    const res = await adaptResponse(new Response('private provider response', { status: 429 }), base, () => {});
    assert.equal(res.status, 429);
    assert(!(await res.text()).includes('private'));
});

test('JSON and SSE responses are converted for both streaming preferences', async () => {
    for (const stream of [true, false]) {
        for (const useSse of [true, false]) {
            const upstream = useSse ? sse(deltas) : Response.json(result);
            const response = await adaptResponse(upstream, { ...base, stream }, () => {});
            if (stream) {
                const chunks = await collect(readEvents(response.body));
                assert.equal(chunks.map(c => c.choices[0].delta.content).join(''), '好。');
            } else assert.equal((await response.json()).choices[0].message.content, '好。');
        }
    }
});

test('transport only handles tagged local generations, restores the chain, forwards cancellation and never retries a failed request', async () => {
    const sent = [], untouched = [], metrics = [];
    const address = '/api/backends/chat-completions/generate';
    let status = 200;
    const fetch = async (url, init) => {
        if (url !== address || !JSON.parse(init.body).custom_url?.endsWith('/responses#')) {
            untouched.push([url, init]);
            return Response.json({});
        }
        sent.push({ ...JSON.parse(init.body), signal: init.signal });
        return status === 200 ? sse(deltas) : new Response(null, { status });
    };
    const host = { crypto: globalThis.crypto, location: new URL('http://localhost:8000/'), fetch };
    const transport = installTransport(host, key => key, () => ({ settings: base, modern: true, state: {} }));
    const data = structuredClone(base);
    const controller = new AbortController();
    const send = url => host.fetch(url, { method: 'POST', signal: controller.signal, body: JSON.stringify(data) });
    await send(address);
    transport.tag(data, { model: data.model }, x => metrics.push(x));
    await send('https://example.invalid' + address);
    await send('/api/secrets/write');
    const response = await send(address);
    await response.text();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].custom_url, 'https://example.invalid/v1/responses#');
    assert.equal(sent[0].signal, controller.signal);
    assert.equal(untouched.length, 3);
    assert.equal(metrics[0].ratio, 0.5);
    assert.equal(sent[0].chat_completion_source, 'custom');
    assert.equal(JSON.parse(sent[0].custom_include_body).store, false);
    assert.equal((await (await send(address)).json()).error.message, 'changed');
    status = 404;
    transport.tag(data, { model: data.model }, () => {});
    assert.equal((await (await send(address)).json()).error.message, 'Responses API HTTP 404');
    status = 409;
    transport.tag(data, { model: data.model }, () => {});
    assert.equal((await (await send(address)).json()).error.message, 'Responses API HTTP 409');
    transport.tag(data, { model: data.model }, () => {});
    data.secret_id = 'another';
    assert.equal((await send(address)).status, 400);
    assert.equal(sent.length, 3);
    assert.equal(untouched.length, 3);
    transport.close();
    assert.equal(host.fetch, fetch);
});

test('headerless native replies preserve split UTF-8 SSE, JSON, comments and exactly one usage update', async () => {
    for (const stream of [false, true]) {
        for (const raw of [JSON.stringify(result), ': keep-alive\r\n\r\n' + await sse(deltas).text()]) {
            const bytes = new TextEncoder().encode('\uFEFF \n' + raw);
            let i = 0;
            const reply = new Response(new ReadableStream({
                pull(controller) {
                    if (i === bytes.length) controller.close();
                    else controller.enqueue(bytes.slice(i, ++i));
                },
            }));
            const counts = [];
            const adapted = await adaptResponse(reply, { ...base, stream }, u => counts.push(u));
            const value = stream ? (await collect(readEvents(adapted.body))).map(c => c.choices[0].delta.content).join('')
                : (await adapted.json()).choices[0].message.content;
            assert.equal(value, '好。');
            assert.deepEqual(counts, [usage]);
        }
    }
});

test('ambiguous or missing bodies do not silently become successful responses', async () => {
    for (const raw of ['', ' '.repeat(8193)]) {
        await assert.rejects(adaptResponse(new Response(raw), base, () => {}));
    }
    const reply = await adaptResponse(new Response('private', { status: 400, statusText: 'Unauthorized' }), base, () => {});
    assert.equal(reply.status, 400);
    assert.equal((await reply.json()).error.message, 'Responses API HTTP 401');
});

test('changed connection, multiple candidates and cancellation stop before payment', async () => {
    let calls = 0;
    const host = { crypto: globalThis.crypto, location: new URL('http://localhost:8000/'), fetch: () => { calls++; } };
    const address = '/api/backends/chat-completions/generate';
    const settings = { ...base };
    const transport = installTransport(host, code => code, () => ({ settings, state: {}, modern: true }));
    const run = async (extra, signal) => {
        const data = { ...base, ...extra };
        transport.tag(data, { model: data.model }, () => {});
        const response = await host.fetch(address, { method: 'POST', body: JSON.stringify(data), signal });
        return (await response.json()).error.message;
    };
    assert.equal(await run({ n: 2 }), 'multiple');
    await assert.rejects(run({}, AbortSignal.abort()), { name: 'AbortError' });
    settings.custom_url = 'https://other.invalid';
    assert.equal(await run({}), 'changed');
    assert.equal(calls, 0);
    transport.close();
});

test('a malformed preset field leaves the valid field and chat key intact without mutating settings', async () => {
    const sent = [];
    const host = { crypto: globalThis.crypto, location: new URL('http://localhost:8000/'), fetch: async (url, init) => {
        sent.push(JSON.parse(JSON.parse(init.body).custom_include_body));
        return Response.json(result);
    } };
    const engine = createEngine();
    const transport = installTransport(host, code => code, () => ({ settings: base, state: {}, modern: true }));
    const run = async (include, exclude, routeKey = true) => {
        const data = { ...base, stream: false, max_tokens: 512, custom_include_body: include, custom_exclude_body: exclude };
        const plan = engine.prepare(data, { routeKey }, { chat: 'example' });
        assert(plan.result.yamlInvalid);
        assert.deepEqual(plan.patch, {});
        transport.tag(data, plan.result, () => {});
        const reply = await host.fetch('/api/backends/chat-completions/generate', { method: 'POST', body: JSON.stringify(data) });
        assert.equal(reply.status, 200);
        assert.equal(data.custom_include_body, include);
        assert.equal(data.custom_exclude_body, exclude);
        return sent.at(-1);
    };
    const first = await run('{', '["max_tokens"]');
    assert.match(first.prompt_cache_key, /^stpc-/);
    assert.equal(first.max_output_tokens, undefined);
    assert.equal((await run('{', '')).prompt_cache_key, first.prompt_cache_key);
    assert.equal((await run('{', '["prompt_cache_key"]')).prompt_cache_key, undefined);
    assert.equal((await run('{', '', false)).prompt_cache_key, undefined);
    assert.equal((await run('{"prompt_cache_key":"user"}', '[')).prompt_cache_key, 'user');
    transport.close();
});
