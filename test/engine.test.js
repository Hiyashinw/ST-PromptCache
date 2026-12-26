import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, optionsFor, policyFor } from '../engine.js';
import { canProject, projectText } from '../anthropic.js';

const identity = { salt: 'test', chat: 'chat-a', avatar: 'one', provider: 'manual' };
const msg = (role, content) => ({ role, content });
const request = (model = 'claude-test', overrides = {}) => ({
    model, type: 'normal', chat_completion_source: 'custom', custom_url: 'https://example.invalid/v1',
    messages: [
        msg('system', 'S'.repeat(120)), msg('user', 'Q1'), msg('assistant', 'A1'),
        msg('user', 'Q2'), msg('assistant', 'A2'), msg('user', 'Q3'), msg('system', 'epilogue'),
    ],
    ...overrides,
});
const native = (overrides = {}) => request('claude-test', {
    chat_completion_source: 'claude', use_sysprompt: true, ...overrides,
});
const text = m => typeof m.content === 'string' ? m.content : m.content.map(c => c.text).join('');
const wire = m => [m.role, text(m)];
const control = { type: 'ephemeral' };
const prepare = (data, settings = {}, id = identity) => createEngine().prepare(data, settings, id);
const additions = patch => Object.assign({}, ...JSON.parse(patch.custom_include_body || patch.additional_parameters.include_body));
const controls = messages => messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.cache_control).map(c => c.cache_control) : []);
globalThis.SillyTavern.libs.yaml = { parse: JSON.parse };

test('settings use safe defaults and validate numeric and enumerated values', () => {
    assert.deepEqual(optionsFor({ strategy: 'x', reserve: 6, ttl: '3y', mode: false }), optionsFor(null));
    assert.equal(optionsFor().fixedRandom, true);
    assert.equal(optionsFor({ reserve: 0 }).reserve, 0);
    assert.equal(optionsFor({ enabled: false }).enabled, false);
});

test('only supported Chat Completion requests participate', () => {
    for (const [source, model, policy] of [
        ['custom', 'anthropic/claude-haiku-5-5', 'claude'], ['custom', 'deepseek-flash', 'implicit'],
        ['custom', 'gpt-6.2-sol', 'gpt'], ['openrouter', 'anthropic/claude-sonnet-4', 'claude'],
        ['openai', 'gpt-4.1', 'gpt'], ['claude', 'other', 'native'],
        ['custom', 'not-claude-here', 'off'], ['custom', 'test-gpt-4', 'off'],
        ['makersuite', 'gpt-4', 'off'], ['custom', 'unlisted', 'off'],
    ]) assert.equal(policyFor(request(model, { chat_completion_source: source }), optionsFor()), policy);
    assert.equal(prepare(request(), { enabled: false }), null);
    assert.equal(prepare({ ...request(), messages: [] }), null);
    assert.equal(prepare(null), null);
});

test('adaptive policy keeps the stable head and stops before the newest assistant', () => {
    const data = request();
    const saved = structuredClone(data);
    const { patch, result } = prepare(data);
    assert.deepEqual(data, saved);
    assert.deepEqual(patch.messages.map(wire), saved.messages.map(wire));
    assert.equal(result.points[0], 0);
    assert.equal(result.points.at(-1), 3);
    assert.deepEqual(Object.keys(patch), ['messages']);
    assert.equal(controls(patch.messages).length, result.points.length);
    assert.equal(prepare(data, { reserve: 0 }).result.points.at(-1), 6);
    assert.equal(prepare(data, { reserve: 2 }).result.points.at(-1), 1);
});

test('long chats retain the last successful boundary while advancing', () => {
    const engine = createEngine();
    const r = request();
    r.messages = [msg('system', 'rule'), ...Array.from({ length: 79 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', String(i)))];
    const first = engine.prepare(r, {}, identity);
    assert.equal(first.result.points.length, 4);
    const edge = first.result.points.at(-1);
    assert(first.commit());
    r.messages[edge + 1].content += 'modified';
    r.messages.push(msg('assistant', 'new'), msg('user', 'newer'));
    const again = engine.prepare(r, {}, identity);
    assert.equal(again.result.match.count, edge + 1);
    assert(again.result.points.includes(edge));
    assert(again.result.points.at(-1) > edge);
    assert(again.result.points.length <= 4);
    assert.equal(new Set(again.result.points).size, again.result.points.length);
});

test('aborted, superseded and reset plans cannot learn an invalid prefix', () => {
    const engine = createEngine();
    const r = request();
    const first = engine.prepare(r, {}, identity);
    const second = engine.prepare(r, {}, identity);
    assert.equal(second.result.match, null);
    assert.equal(second.commit(), true);
    assert.equal(second.commit(), false);
    assert.equal(first.commit(), false);
    const third = engine.prepare(r, {}, identity);
    assert.equal(third.result.match.fraction, 1);
    engine.clear();
    assert.equal(third.commit(), false);
    assert.equal(engine.prepare(r, {}, identity).result.match, null);
});

test('prefix comparison is isolated by model, host, group, character, chat and background kind', () => {
    const engine = createEngine();
    const r = request();
    engine.prepare(r, {}, identity).commit();
    for (const delta of [{ chat: 'chat-b' }, { avatar: 'two' }, { group: 'two' }, { provider: 'alternate' }]) {
        assert.equal(engine.prepare(r, {}, { ...identity, ...delta }).result.match, null);
    }
    for (const delta of [{ model: 'claude-other' }, { type: 'quiet' }, { custom_url: 'https://other.invalid/' }]) {
        assert.equal(engine.prepare({ ...r, ...delta }, {}, identity).result.match, null);
    }
    r.messages[1].content = 'changed';
    const next = engine.prepare(r, {}, identity);
    assert.equal(next.result.match.count, 1);
    assert.equal(next.result.match.chars, 120);
    assert.equal(text(next.patch.messages[1]), 'changed');
    r.tools = [{ name: 'new' }];
    assert.equal(engine.prepare(r, {}, identity).result.match.count, 0);
});

test('no dropped tool calls, image blocks or changed multimodal input', () => {
    const image = { type: 'image_url', image_url: { url: 'https://example.invalid/img.png' } };
    const call = { role: 'assistant', content: null, tool_calls: [{ function: { arguments: '{"example":"[[CACHE_BREAK]]"}' } }] };
    const tool = { role: 'tool', content: '[[CACHE_BREAK]]', tool_call_id: 'id' };
    const r = request('claude-test', { messages: [
        msg('system', [{ type: 'text', text: 'abc' }, image]), call, tool,
        msg('user', [image]), msg('assistant', 'answer'), msg('user', 'question'),
    ] });
    const result = prepare(r);
    assert.deepEqual(result.patch.messages[0].content[1], image);
    assert.deepEqual(result.patch.messages.slice(1), r.messages.slice(1));
    assert.equal(result.result.marked, false);
});

test('caller-owned controls are preserved and never duplicated', () => {
    const r = request();
    r.messages[0].content = [{ type: 'text', text: 'personality', cache_control: control }];
    assert.deepEqual(prepare(r).patch, {});
    r.messages[3].content += '[[CACHE_BREAK]]';
    const plan = prepare(r);
    assert.equal(controls(plan.patch.messages).length, 1);
    assert.equal(plan.patch.messages[3].content, 'Q2');
    assert.deepEqual(prepare(request('claude-x', { tools: [{ name: 'tool', cache_control: control }] })).patch, {});
});

test('manual inline and standalone markers honor the long-before-short constraint', () => {
    const r = request('claude-x', { messages: [
        msg('system', 'A[[CACHE_BREAK]]B'), msg('user', 'C'), msg('user', '[[CACHE_BREAK_SHORT]]'), msg('user', 'D'),
    ] });
    const plan = prepare(r, { ttl: 'manual' });
    assert.equal(plan.result.action, 'marked');
    assert.deepEqual(plan.patch.messages.map(text), ['AB', 'C', 'D']);
    assert.deepEqual(controls(plan.patch.messages).map(x => x.ttl), ['1h', '5m']);
    r.messages = [msg('user', 'Q[[CACHE_BREAK_SHORT]]'), msg('user', 'W[[CACHE_BREAK]]')];
    const conflict = prepare(r, { ttl: 'manual' });
    assert.equal(conflict.result.action, 'conflict');
    assert.deepEqual(conflict.patch.messages.map(text), ['Q', 'W']);
});

test('manual-only mode leaves unmarked prompts alone and caps excessive markers', () => {
    assert.deepEqual(prepare(request(), { mode: 'manual' }).patch, {});
    const many = Array.from({ length: 11 }, (_, i) => msg('user', i + '[[CACHE_BREAK]]'));
    const { patch } = prepare(request('model', { messages: many }), { mode: 'manual' });
    assert.equal(controls(patch.messages).length, 4);
    assert.deepEqual(patch.messages.map(text), many.map((_, i) => String(i)));
});

test('retained single and rolling anchor policies are usable across turns', () => {
    for (const strategy of ['rolling', 'single']) {
        const engine = createEngine();
        const data = request();
        for (let i = 0; i < 6; i++) {
            const plan = engine.prepare(data, { strategy }, identity);
            assert.equal(plan.result.action, strategy);
            assert(plan.result.points.length >= 1 && plan.result.points.length <= 4);
            assert.deepEqual(plan.patch.messages.map(wire), data.messages.map(wire));
            assert.equal(plan.commit(), true);
            data.messages.push(msg('assistant', 'a' + i), msg('user', 'u' + i));
        }
    }
});

test('DeepSeek automatic prefix caching emits no extra controls or route key', () => {
    const data = request('deepseek-flash');
    assert.deepEqual(prepare(data).patch, {});
    data.messages[2].content = '[[CACHE_BREAK_SHORT]]';
    const { patch } = prepare(data);
    assert.equal(patch.messages.length, data.messages.length - 1);
    assert(!JSON.stringify(patch).includes('CACHE_BREAK'));
    assert.equal(controls(patch.messages).length, 0);
});

test('GPT cache key is opaque, stable, optional and scoped to the chat', () => {
    const r = request('gpt-6.2-sol', { custom_include_body: '{"frequency_penalty":0.3}' });
    const first = additions(prepare(r).patch);
    assert.match(first.prompt_cache_key, /^stpc-[a-f0-9]{40}$/);
    assert.equal(first.frequency_penalty, 0.3);
    r.messages.push(msg('assistant', 'new'));
    assert.equal(additions(prepare(r).patch).prompt_cache_key, first.prompt_cache_key);
    assert.notEqual(additions(prepare(r, {}, { ...identity, chat: 'b' }).patch).prompt_cache_key, first.prompt_cache_key);
    assert.deepEqual(prepare(r, { routeKey: false }).patch, {});
    r.custom_include_body = '{"prompt_cache_key":"user-supplied"}';
    assert.deepEqual(prepare(r).patch, {});
    r.custom_include_body = '';
    r.custom_exclude_body = '["prompt_cache_key"]';
    assert.deepEqual(prepare(r).patch, {});
});

test('additional parameters cannot be discarded or silently replaced on parse errors', () => {
    for (const data of [
        request('gpt-5', { custom_include_body: 'bad yaml:' }),
        native({ additional_parameters: { include_body: 'invalid:' } }),
    ]) {
        const p = prepare(data);
        assert.equal(p.result.action, 'invalid');
        assert.deepEqual(p.patch, {});
    }
    const override = request('claude-test', { custom_include_body: '{"messages":[]}' });
    assert.deepEqual(prepare(override).patch, {});
    const model = request('some-model', { custom_include_body: '{"model":"gpt-5"}' });
    assert.equal(prepare(model).result.action, 'key');
});

test('Claude native sends text-only points after server conversion and leaves the client messages intact', () => {
    const r = native({ additional_parameters: { include_body: '{"top_p":0.5}', exclude_body: '["temperature"]' } });
    const saved = structuredClone(r);
    const p = prepare(r, { ttl: '5m' });
    const actual = additions(p.patch);
    assert.equal(actual.top_p, 0.5);
    assert.equal(p.patch.additional_parameters.exclude_body, '["temperature"]');
    assert.equal(p.patch.messages, undefined);
    assert.deepEqual(r, saved);
    assert.deepEqual(actual.system[0].cache_control, { type: 'ephemeral', ttl: '5m' });
    assert.deepEqual(actual.messages.map(x => x.role), ['user', 'assistant', 'user', 'assistant', 'user']);
    assert.deepEqual(actual.messages.at(-1).content.map(b => b.text), ['Q3', 'epilogue']);
    assert.equal(controls(actual.messages).length + 1, p.result.points.length);
    const plain = projectText(r.messages, false);
    assert.equal(plain.system, undefined);
    assert.equal(plain.messages[0].content.length, 2);
});

test('native complex prompts keep host conversion and fall back to top-level control', () => {
    for (const data of [
        native({ tools: [{ type: 'function' }] }), native({ assistant_prefill: 'go' }),
        native({ messages: [{ name: 'example_user', role: 'user', content: 'U' }] }),
        native({ messages: [msg('user', [{ type: 'image_url' }])] }),
        native({ messages: [msg('assistant', 'A')] }),
    ]) {
        assert.equal(canProject(data), false);
        const plan = prepare(data);
        assert.deepEqual(additions(plan.patch), { cache_control: control });
        assert.equal(plan.result.action, 'top');
    }
    assert.deepEqual(prepare(native(), {}, { legacy: true }).patch, {});
    assert.deepEqual(prepare(request('claude-x', { custom_prompt_post_processing: 'merge' })).patch,
        { custom_include_body: '[{"cache_control":{"type":"ephemeral"}}]' });
});
