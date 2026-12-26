import { createEngine, DEFAULTS, optionsFor } from './engine.js';
import { bindPresetRandom, randomScope } from './fixed-random.js';
import { parseUsage } from './usage.js';
import { installTransport, isGpt } from './transport.js';
import { responsesUrl } from './responses.js';

const MODULE = 'hiyashi_cache';
const FOLDER = 'third-party/' + new URL('.', import.meta.url).pathname.split('/').at(-2);
const engine = createEngine();
let root;
let pending;
let transport;
let lastView;
let lastKeyHost;
let active = false;
let macroRegistered = false;
const subscriptions = [];
const context = () => SillyTavern.getContext();

function settings() {
    return context().extensionSettings[MODULE];
}

function identity(provider) {
    const ctx = context();
    return {
        salt: settings()?.salt,
        chat: ctx.getCurrentChatId(),
        group: ctx.groupId,
        avatar: ctx.characters[ctx.characterId]?.avatar,
        provider,
        preset: settings()?.keepTurns ? SillyTavern.libs.sha256(JSON.stringify([
            ctx.chatCompletionSettings.preset_settings_openai,
            ctx.chatCompletionSettings.prompts, ctx.chatCompletionSettings.prompt_order,
        ])) : '',
        rows: ctx.chat,
        legacy: !ctx.customProviders,
    };
}

function explain(code) {
    const { t } = context();
    const text = {
        version: t`GPT Responses requires SillyTavern 1.20.1 or newer.`,
        key: t`Save a key for this host in ST Prompt Cache.`,
        url: t`Check the API root and use HTTPS.`,
        changed: t`The connection changed. Send the message again.`,
        multiple: t`Set the number of responses to 1.`,
        responses: t`Check the Responses endpoint and model.`,
    };
    return text[code];
}

function keyButton(data) {
    if (!root) return;
    const box = root.querySelector('[data-field="provider"]');
    const ctx = context();
    const settings = data || ctx.chatCompletionSettings;
    const source = settings.chat_completion_source;
    const model = data?.model || (source === 'custom' ? settings.custom_model : ctx.getChatCompletionModel?.(settings));
    const gpt = isGpt(model) && ['openai', 'openrouter', 'custom'].includes(source);
    box.hidden = !gpt;
    if (!gpt) return;
    let url;
    try { url = responsesUrl(settings); } catch {
        box.textContent = explain('url');
        lastKeyHost = null;
        return;
    }
    if (!ctx.providerRequests?.createKeyButton) {
        box.textContent = explain('version');
        return;
    }
    const host = new URL(url).host;
    if (lastKeyHost === host) return;
    lastKeyHost = host;
    const label = document.createElement('small');
    label.textContent = 'Responses · ' + host;
    box.replaceChildren(label, ctx.providerRequests.createKeyButton(url));
}

function draw(result, model, status) {
    if (!root) return;
    const { t } = context();
    const text = {
        adaptive: t`Stable prefix`,
        marked: t`Manual cache points`,
        unmarked: t`Waiting for markers`,
        single: t`Single anchor`,
        rolling: t`Rolling anchors`,
        existing: t`Existing cache settings`,
        automatic: t`Provider caching`,
        top: t`Automatic cache control`,
        key: t`Chat cache key`,
        gptPoints: t`GPT Responses cache points`,
        legacy: t`Use Custom for additional parameters.`,
        conflict: t`Check the order of cache durations.`,
        override: t`Custom parameters override the model or messages.`,
        invalid: t`Check the additional parameters in the API connection.`,
        skipped: t`Unsupported model or connection`,
        error: t`Cache processing failed.`,
    };
    const states = {
        sent: t`Prepared`, done: t`Reply received`, stopped: t`Stopped`,
        idle: t`Ready`, off: t`Disabled`, skipped: t`Skipped`,
    };
    const field = name => root.querySelector('[data-field="' + name + '"]');
    const value = result?.match?.fraction;
    field('usage').textContent = result?.usage
        ? (result.usage.read === null ? '—' : result.usage.read.toLocaleString() + ' / ' + result.usage.input.toLocaleString() + ' · ' + (result.usage.ratio * 100).toFixed(2) + '%')
        : '—';
    field('model').textContent = model || t`Chat Completion`;
    field('state').textContent = states[status] || states.idle;
    field('prefix').textContent = value == null ? '—' : (value * 100).toFixed(1) + '%';
    field('meter').value = (value || 0) * 100;
    field('points').textContent = result?.points?.map(i => '#' + (i + 1)).join(' · ') || '—';
    field('action').textContent = text[result?.action] || '';
    field('warning').hidden = !result?.yamlInvalid || result?.action === 'invalid';
    field('warning').textContent = field('warning').hidden ? '' : text.invalid;
}

function idle() {
    pending = null;
    lastView = null;
    keyButton();
    if (root) {
        root.querySelector('[data-action="reroll"]').disabled = !settings()?.enabled || !settings()?.fixedRandom || !context().getCurrentChatId();
        root.querySelector('[data-field="usage-input"]').value = '';
        root.querySelector('[data-field="usage-result"]').textContent = '';
    }
    draw(null, '', settings()?.enabled ? 'idle' : 'off');
}

function showUsage(result, background) {
    return counts => {
        if (background || lastView !== result) return;
        result.usage = counts;
        draw(result, result.model, pending ? 'sent' : 'done');
    };
}

function prepare(data, meta) {
    if (!active || !settings()?.enabled || !data) return;
    const background = ['quiet', 'impersonate'].includes(data.type);
    if (!background) pending = null;
    try {
        const current = identity(meta?.customProviderId);
        const plan = engine.prepare(data, settings(), current);
        if (!plan) {
            if (!background) {
                lastView = null;
                draw({ action: 'skipped' }, data.model, 'skipped');
            }
            return;
        }
        Object.assign(data, plan.patch);
        transport.tag(data, plan.result, showUsage(plan.result, background));
        if (background) return;
        lastView = plan.result;
        keyButton({ ...data, model: plan.result.model });
        pending = {
            chat: current.chat,
            model: plan.result.model,
            result: plan.result,
            commit: plan.commit,
            type: data.type,
        };
        draw(plan.result, plan.result.model, 'sent');
    } catch (error) {
        if (!background) draw({ action: 'error' }, data.model, 'skipped');
        // Errors may include user-provided YAML or prompt fragments.
        console.warn('[ST Prompt Cache]', error?.name || 'Error');
    }
}

function received(index, type) {
    if (!pending || type === 'first_message') return;
    const { chat, getCurrentChatId } = context();
    const message = chat[index];
    if (pending.chat !== getCurrentChatId() || !message || message.is_user || message.is_system || !message.mes?.trim()) return;
    if (pending.type && type && pending.type !== type) return;
    if (message.mes.trim() === '...' || message.mes.trim() === '…') return;
    pending.commit();
    draw(pending.result, pending.model, 'done');
    pending = null;
}

function cancel() {
    if (pending) {
        lastView = null;
        draw(pending.result, pending.model, 'stopped');
    }
    pending = null;
}

// Streaming hides the Stop button (GENERATION_ENDED) just before MESSAGE_RECEIVED.
function end() {
    const plan = pending;
    if (plan) setTimeout(() => {
        if (pending === plan) cancel();
    }, 1000);
}

function reset() {
    engine.clear();
    idle();
}

function syncControls() {
    const options = optionsFor(settings());
    for (const input of root.querySelectorAll('[data-option]')) {
        const value = options[input.dataset.option];
        if (input.type === 'checkbox') input.checked = value;
        else input.value = String(value);
    }
}

function calculateUsage() {
    const { t } = context();
    const input = root.querySelector('[data-field="usage-input"]');
    const result = root.querySelector('[data-field="usage-result"]');
    const usage = parseUsage(input.value);
    input.value = '';
    if (!usage) {
        result.textContent = t`Check the usage JSON.`;
    } else if (usage.read === null) {
        result.textContent = t`Cache reads were omitted.`;
    } else {
        result.textContent = usage.read.toLocaleString() + ' / ' + usage.input.toLocaleString() + '  ·  ' + (usage.ratio * 100).toFixed(2) + '%';
    }
}

function change(event) {
    const input = event.target;
    const key = input.dataset.option;
    if (!Object.hasOwn(DEFAULTS, key)) return;
    const value = input.type === 'checkbox' ? input.checked : input.type === 'number' ? input.valueAsNumber : input.value;
    settings()[key] = optionsFor({ [key]: value })[key];
    context().saveSettingsDebounced();
    syncControls();
    reset();
}

/** Register the request hook once, including on a renamed extension folder. */
export async function activate() {
    if (active) return;
    active = true;
    const ctx = context();
    const { eventSource, eventTypes, extensionSettings } = ctx;
    transport = installTransport(globalThis, context, explain);
    const stored = extensionSettings[MODULE];
    if (!macroRegistered && ctx.macros?.envBuilder?.registerProvider) {
        ctx.macros.envBuilder.registerProvider(env => {
            if (!active || !env.content?.includes('{{')) return;
            const c = context();
            bindPresetRandom(env, c, c.extensionSettings[MODULE], SillyTavern.libs);
        });
        macroRegistered = true;
    }
    const salt = typeof stored?.salt === 'string' && /^[a-f0-9]{32}$/.test(stored.salt)
        ? stored.salt
        : Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    extensionSettings[MODULE] = { ...stored, ...optionsFor(stored), salt };
    if (stored?.salt !== salt) ctx.saveSettingsDebounced();
    const listen = (name, fn, last = false) => {
        if (!name) return;
        if (last && eventSource.makeLast) eventSource.makeLast(name, fn);
        else eventSource.on(name, fn);
        subscriptions.push([name, fn]);
    };
    listen(eventTypes.CHAT_COMPLETION_SETTINGS_READY, prepare, true);
    listen(eventTypes.MESSAGE_RECEIVED, received);
    listen(eventTypes.GENERATION_STOPPED, cancel);
    listen(eventTypes.GENERATION_ENDED, end);
    listen(eventTypes.CHAT_CHANGED, reset);
    listen(eventTypes.CHATCOMPLETION_SOURCE_CHANGED, () => keyButton());
    listen(eventTypes.CHATCOMPLETION_MODEL_CHANGED, () => keyButton());
    const html = await ctx.renderExtensionTemplateAsync(FOLDER, 'settings');
    if (!active) return;
    const panel = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    panel.insertAdjacentHTML('beforeend', html);
    root = panel.querySelector('#' + MODULE);
    root.addEventListener('change', change);
    root.querySelector('.inline-drawer-toggle').addEventListener('click', () => keyButton());
    root.querySelector('[data-action="clear"]').addEventListener('click', reset);
    root.querySelector('[data-action="reroll"]').addEventListener('click', () => {
        const scope = randomScope(context(), settings());
        if (!scope) return;
        const rerolls = { ...settings().rerolls };
        const revision = ((rerolls[scope] || 0) + 1) >>> 0;
        delete rerolls[scope];
        rerolls[scope] = revision;
        settings().rerolls = Object.fromEntries(Object.entries(rerolls).slice(-128));
        ctx.saveSettingsDebounced();
        reset();
    });
    root.querySelector('[data-action="usage"]').addEventListener('click', calculateUsage);
    root.querySelector('[data-field="macro-warning"]').hidden = macroRegistered && ctx.powerUserSettings?.experimental_macro_engine !== false;
    syncControls();
    idle();
}

/** Release runtime resources without deleting the user's configuration. */
export function disable() {
    active = false;
    pending = null;
    for (const [name, fn] of subscriptions.splice(0)) context().eventSource.removeListener(name, fn);
    root?.remove();
    root = null;
    engine.clear();
    transport?.close();
    lastKeyHost = null;
    lastView = null;
}

/** Restore default settings when the user clears or deletes the extension. */
export function clean() {
    disable();
    const ctx = context();
    delete ctx.extensionSettings[MODULE];
    ctx.saveSettingsDebounced();
}
