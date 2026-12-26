import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeUsage, parseUsage } from '../usage.js';

test('native input includes reads and writes exactly once', () => {
    const metrics = summarizeUsage({
        input_tokens: 50, cache_creation_input_tokens: 50, cache_read_input_tokens: 900,
        cache_creation: { ephemeral_5m_input_tokens: 50 }, output_tokens: 70,
    });
    assert.deepEqual(metrics, { input: 1000, read: 900, write: 50, output: 70, ratio: 0.9 });
});

test('native split TTL counts fill in a missing write total', () => {
    const metrics = summarizeUsage({
        input_tokens: 1, cache_read_input_tokens: 12,
        cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 2 },
    });
    assert.equal(metrics.ratio, 0.6);
    assert.equal(metrics.write, 7);
});

test('OpenAI and DeepSeek inputs already include reads', () => {
    for (const usage of [
        { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 896, cached_read_tokens: 896 } },
        { prompt_tokens: 1000, prompt_cache_hit_tokens: 896, prompt_cache_miss_tokens: 104 },
        { input_tokens: 1000, input_tokens_details: { cached_tokens: 896 } },
    ]) assert.equal(summarizeUsage(usage).ratio, 0.896);
});

test('missing, zero and impossible counts are separate conditions', () => {
    const missing = { prompt_tokens: 1000 };
    assert.equal(summarizeUsage(missing).ratio, null);
    assert.equal(summarizeUsage(missing, { missingIsZero: true }).ratio, 0);
    assert.equal(summarizeUsage({ ...missing, cached_tokens: 0 }).ratio, 0);
    assert.equal(summarizeUsage({ ...missing, cached_tokens: 1001 }), null);
    assert.equal(summarizeUsage({ prompt_tokens: 0 }), null);
    assert.equal(summarizeUsage({ prompt_tokens: -5 }), null);
});

test('pasted JSON returns only metric fields', () => {
    const usage = { prompt_tokens: 1000, cached_tokens: 800 };
    for (const obj of [usage, { usage, text: 'private' }, { message: { usage, content: 'private' } }]) {
        const result = parseUsage(JSON.stringify(obj));
        assert.equal(result.ratio, 0.8);
        assert(!JSON.stringify(result).includes('private'));
    }
    for (const invalid of ['abc', '{}', 'null', '[]', null, 'a'.repeat(65537)]) assert.equal(parseUsage(invalid), null);
});
