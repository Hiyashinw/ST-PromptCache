import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../engine.js';
import { preserveTurns } from '../history.js';

const pair = (m, n) => [{ role: 'assistant', content: m }, { role: 'user', content: n }];
const start = { role: 'system', content: 'rules' };
const end = { role: 'system', content: 'format' };
const raw = [{ is_user: false, mes: 'A' }, { is_user: true, mes: 'B' }];
const next = [...raw, { is_user: false, mes: 'C' }, { is_user: true, mes: 'D' }];
const first = [start, ...pair('<wrap>A</wrap>', '[instruction]B'), end];
const later = [start, ...pair('A', 'B'), ...pair('C', 'D'), end];
const ctx = { rows: raw, preset: 'one' };
const history = preserveTurns(first, ctx, null).history;
const request = messages => ({ model: 'gpt-6.2-sol', type: 'normal', chat_completion_source: 'custom', messages });

test('preserve only submitted formatting on an append, including fresh final instructions', () => {
    const before = structuredClone(later);
    const { messages, retained } = preserveTurns(later, { ...ctx, rows: next }, history);
    assert.equal(retained, 1);
    assert.deepEqual(messages, [start, ...first.slice(1, 3), ...later.slice(3)]);
    assert.deepEqual(later, before);
});

test('editing, swiping, changing prompts or replacing a role invalidates retained turns', () => {
    for (const [data, context] of [
        [later, { ...ctx, rows: next.with(0, { ...raw[0], mes: 'edited' }) }],
        [later, { ...ctx, rows: next.with(0, { ...raw[0], swipe_id: 2 }) }],
        [later, { preset: 'two', rows: next }],
        [later.with(0, { ...start, content: 'replaced' }), { ...ctx, rows: next }],
        [later.with(1, { role: 'system', content: 'override' }), { ...ctx, rows: next }],
        [later, ctx],
    ]) assert.equal(preserveTurns(data, context, history).retained, 0);
});

test('retaining formatted messages is opt-in, foreground-only and success-only', () => {
    const engine = createEngine();
    const options = { keepTurns: true };
    const plan = engine.prepare(request(first), options, ctx);
    const id = { ...ctx, rows: next };
    assert.equal(engine.prepare(request(later), options, id).result.retained, 0);
    assert(plan.commit());
    assert.equal(engine.prepare(request(later), {}, id).result.retained, 0);
    assert.equal(engine.prepare({ ...request(later), type: 'quiet' }, options, id).result.retained, 0);
    assert.equal(engine.prepare(request(later), options, id).result.retained, 1);
    engine.clear();
    assert.equal(engine.prepare(request(later), options, id).result.retained, 0);
});
