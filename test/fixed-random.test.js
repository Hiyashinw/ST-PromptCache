import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPresetRandom, randomScope } from '../fixed-random.js';

const content = '{{random::A::B::C}} | {{roll::2d6+1}}';
function setup() {
    const ctx = {
        mainApi: 'openai', getCurrentChatId: () => 'sample', characters: [{ avatar: 'a' }], characterId: 0,
        chatCompletionSettings: { preset_settings_openai: 'sample', prompts: [{ identifier: 'header', content }] },
    };
    const settings = { enabled: true, fixedRandom: true, salt: 'user salt' };
    const env = { content, dynamicMacros: {}, contentHash: 55 };
    const seeds = [];
    const libs = {
        seedrandom: key => {
            seeds.push(key);
            return () => 0.55;
        },
        droll: { parse: s => s === '2d6+1' ? { numDice: 2, numSides: 6, modifier: 1, maxResult: 13 } : false },
    };
    return { env, ctx, settings, libs, seeds, bind: () => bindPresetRandom(env, ctx, settings, libs) };
}

test('only active preset strings are eligible for deterministic random choices', () => {
    for (const mutate of [
        f => { f.settings.enabled = false; },
        f => { f.settings.fixedRandom = false; },
        f => { f.ctx.mainApi = 'textgenerationwebui'; },
        f => { f.env.content = 'another prompt {{roll::6}}'; },
        f => { f.ctx.getCurrentChatId = () => ''; },
    ]) {
        const f = setup();
        mutate(f);
        assert.equal(f.bind(), false);
        assert.deepEqual(f.env.dynamicMacros, {});
    }
});

test('same slot and offset reproduce the same choice, with live nested values', () => {
    const f = setup();
    const saved = structuredClone(f.ctx.chatCompletionSettings);
    assert.equal(f.bind(), true);
    const random = f.env.dynamicMacros.random.handler;
    assert.equal(random({ list: ['A', 'B', 'C'], globalOffset: 4 }), 'B');
    assert.equal(random({ list: ['A', 'new', 'C'], globalOffset: 4 }), 'new');
    assert.equal(f.seeds[0], f.seeds[1]);
    random({ list: ['A', 'B', 'C'], globalOffset: 15 });
    assert.notEqual(f.seeds[1], f.seeds[2]);
    assert.deepEqual(f.ctx.chatCompletionSettings, saved);
    assert.equal(f.env.dynamicMacros.pick, undefined);
});

test('comma lists, escaped commas, old colon form and uppercase names', () => {
    const f = setup();
    f.env.content = f.ctx.chatCompletionSettings.assistant_prefill = '{{RANDOM::A::B}}';
    assert(f.bind());
    const run = line => f.env.dynamicMacros.random.handler({ list: [line], globalOffset: 0 });
    assert.equal(run('a,b,c'), 'b');
    assert.equal(run('a::b::c'), 'b');
    assert.equal(run('a,b\\,c,d'), 'b,c');
});

test('dice rolls are reproducible and invalid expressions stay empty', () => {
    const f = setup();
    f.bind();
    let warnings = 0;
    const roll = formula => f.env.dynamicMacros.roll.handler({
        unnamedArgs: [formula], globalOffset: 7, warn: () => warnings++,
    });
    assert.equal(roll('2d6+1'), '9');
    assert.equal(roll('2d6+1'), '9');
    assert.equal(roll('nonsense'), '');
    assert.equal(warnings, 1);
    assert.equal(f.seeds[0], f.seeds[1]);
});

test('chat, group, persona, template and reroll stay isolated', () => {
    function seed(f) {
        f.bind();
        f.env.dynamicMacros.random.handler({ list: ['a', 'b'], globalOffset: 1 });
        return f.seeds[0];
    }
    const a = setup();
    const ref = seed(a);
    for (const change of [
        f => { f.ctx.getCurrentChatId = () => 'other'; },
        f => { f.ctx.groupId = 'group'; },
        f => { f.ctx.characters[0].avatar = 'other'; },
        f => { f.ctx.chatCompletionSettings.preset_settings_openai = 'other'; },
        f => { f.env.contentHash = 99; },
        f => { f.settings.rerolls = { [randomScope(f.ctx, f.settings)]: 1 }; },
    ]) {
        const b = setup();
        change(b);
        assert.notEqual(seed(b), ref);
    }
    const other = setup();
    other.settings.rerolls = { unrelated: 4 };
    assert.equal(seed(other), ref);
    assert(!ref.includes('sample'));
});

test('existing dynamic macros have priority over the extension', () => {
    const f = setup();
    const own = { random: 'mine', roll: 'other' };
    f.env.dynamicMacros = { ...own };
    f.bind();
    assert.deepEqual(f.env.dynamicMacros, own);
});
