import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const manifest = JSON.parse(read('manifest.json'));

test('the manifest has working lifecycle exports and no Extras dependency', async () => {
    assert.deepEqual(manifest.requires, []);
    assert.deepEqual(manifest.dependencies, []);
    assert(read(manifest.css).includes('#hiyashi_cache'));
    assert.equal(manifest.version, JSON.parse(read('package.json')).version);
    const mod = await import('../' + manifest.js);
    for (const hook of Object.values(manifest.hooks)) assert.equal(typeof mod[hook], 'function');
});

test('the browser entry and all imported modules use only local ES modules', () => {
    const checked = new Set();
    const inspect = file => {
        if (checked.has(file)) return;
        checked.add(file);
        const code = read(file);
        assert.doesNotMatch(code, /node:|(?:window|globalThis)\.fetch\s*=|\bfetch\s*\(|\bXMLHttpRequest\b|\.listen\s*\(|localStorage|sessionStorage/);
        for (const match of code.matchAll(/from\s+'([^']+)'/g)) {
            assert.match(match[1], /^\.\/[a-z-]+\.js$/);
            inspect(match[1].slice(2));
        }
    };
    inspect(manifest.js);
    assert(checked.has('engine.js') && checked.has('cache-policy.js'));
});

test('all interface labels have a Simplified Chinese translation', () => {
    const locale = JSON.parse(read(manifest.i18n['zh-cn']));
    const keys = [...read('settings.html').matchAll(/data-i18n="(?:\[[^\]]+\])?([^"]+)"/g),
        ...read('index.js').matchAll(/t\x60([^\x60]+)\x60/g)].map(m => m[1]);
    assert(keys.length > 25);
    for (const k of keys) assert(locale[k]?.length, k);
    assert.equal(locale['Fix random values'], '固定随机');
});
