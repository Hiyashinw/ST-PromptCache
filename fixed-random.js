import { hashCanonical } from './cache-policy.js';

// Only match original input from the active Chat Completion preset. Never lock
// a user's dice roll, a slash command or an outgoing piece of generated text.
const PRESET_FIELDS = [
    'new_chat_prompt', 'new_group_chat_prompt', 'new_example_chat_prompt',
    'continue_nudge_prompt', 'group_nudge_prompt', 'impersonation_prompt',
    'assistant_prefill', 'assistant_impersonation', 'scenario_format',
    'personality_format', 'wi_format', 'send_if_empty',
];

/**
 * Opaque local identifier for a chat's reroll counter.
 * @param {object} ctx Current SillyTavern context
 * @param {object} settings Current extension settings
 * @returns {string|null} Salted chat identifier
 */
export function randomScope(ctx, settings) {
    const chat = ctx.getCurrentChatId();
    if (!chat) return null;
    return hashCanonical([settings.salt, ctx.groupId, ctx.characters[ctx.characterId]?.avatar, chat]).slice(0, 32);
}

function presetSlot(preset, content) {
    const prompt = preset?.prompts?.find(p => p?.content === content);
    if (prompt) return prompt.identifier || 'prompt';
    return PRESET_FIELDS.find(key => preset?.[key] === content);
}

function choicesOf(list) {
    if (list.length !== 1) return list;
    const [text] = list;
    if (text.includes('::')) return text.split('::').map(s => s.trim());
    const items = [''];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\\' && text[i + 1] === ',') {
            items[items.length - 1] += ',';
            i++;
        } else if (text[i] === ',') {
            items.push('');
        } else {
            items[items.length - 1] += text[i];
        }
    }
    return items.map(s => s.trim());
}

/**
 * Provide deterministic random choices for one preset input. Called by the
 * host's MacroEnvBuilder after local dynamic macros have been registered.
 * @param {object} env The host's per-expansion environment
 * @param {object} ctx Current SillyTavern context
 * @param {object} settings Extension settings including the installation salt
 * @param {object} libs Host's seedrandom and droll implementations
 * @returns {boolean} Whether this expansion belongs to a random preset slot
 */
export function bindPresetRandom(env, ctx, settings, libs) {
    if (!settings?.enabled || settings.fixedRandom === false || ctx.mainApi !== 'openai') return false;
    const content = env.content;
    if (typeof content !== 'string' || !/{{\s*#?\s*(?:random|roll)\b/i.test(content) || !env.dynamicMacros) return false;
    const preset = ctx.chatCompletionSettings;
    const slot = presetSlot(preset, content);
    const scope = randomScope(ctx, settings);
    if (!slot || !scope) return false;
    const base = hashCanonical([
        scope, settings.rerolls?.[scope] || 0, preset.preset_settings_openai,
        slot, env.contentHash ?? content,
    ]);
    const rng = (kind, offset) => libs.seedrandom(base + '/' + kind + '/' + offset);
    if (!Object.hasOwn(env.dynamicMacros, 'random')) {
        env.dynamicMacros.random = {
            list: true,
            handler: ({ list, globalOffset }) => {
                // Resolve arguments every time. Only the choice index is fixed.
                const items = choicesOf(list);
                if (!items.length) return '';
                return items[Math.floor(rng('random', globalOffset)() * items.length)];
            },
        };
    }
    if (!Object.hasOwn(env.dynamicMacros, 'roll')) {
        env.dynamicMacros.roll = {
            unnamedArgs: [{ name: 'formula', type: 'string' }],
            returnType: 'integer',
            handler: ({ unnamedArgs: [input], globalOffset, warn }) => {
                const formula = /^\d+$/.test(input) ? '1d' + input : input;
                const spec = libs.droll.parse(formula);
                if (!spec || spec.numDice > 10000 || !Number.isSafeInteger(spec.maxResult)) {
                    warn('Invalid dice formula');
                    return '';
                }
                const sample = rng('roll', globalOffset);
                let total = spec.modifier;
                for (let i = 0; i < spec.numDice; i++) total += 1 + Math.floor(sample() * spec.numSides);
                return String(total);
            },
        };
    }
    // SillyTavern already seeds "pick" per chat and supports /reroll-pick.
    return true;
}
