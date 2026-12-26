// A text-only projection for SillyTavern's native Messages API. The host
// rebuilds content blocks when sending native requests, which discards per-block
// cache flags. Its supported additional-parameters field is applied afterwards.

/**
 * Can the extension preserve the native converter's text layout exactly?
 * @param {object} request Chat Completion request
 * @returns {boolean} Whether to handle text blocks here
 */
export function canProject(request) {
    if (request.tools?.length || request.assistant_prefill || request.json_schema || request.enable_web_search) return false;
    if (!Array.isArray(request.messages) || !request.messages.length || request.messages.at(-1)?.role === 'assistant') return false;
    return request.messages.every(m => m && ['user', 'assistant', 'system'].includes(m.role)
        && typeof m.content === 'string' && m.content.trim()
        && Object.keys(m).every(k => ['role', 'content'].includes(k) || m[k] == null));
}

/**
 * Group adjacent text blocks for the Messages API. Model-specific options and
 * all other request fields remain under the host's control.
 * @param {object[]} messages Text messages with the requested breakpoints
 * @param {boolean} systemPrompt Whether to put initial system text into system
 * @returns {object|null} Additional fields, or null for a degenerate prompt
 */
export function projectText(messages, systemPrompt) {
    const turns = [];
    const system = [];
    for (const message of messages) {
        const blocks = typeof message.content === 'string'
            ? [{ type: 'text', text: message.content }]
            : message.content;
        if (systemPrompt && !turns.length && message.role === 'system') {
            system.push(...blocks);
            continue;
        }
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        if (turns.at(-1)?.role === role) turns.at(-1).content.push(...blocks);
        else turns.push({ role, content: [...blocks] });
    }
    if (!turns.length || turns.at(-1).role !== 'user') return null;
    return system.length ? { system, messages: turns } : { messages: turns };
}
