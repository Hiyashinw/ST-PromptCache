const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const first = (...values) => values.map(count).find(n => n !== null) ?? null;

/**
 * Read one request's token counts without counting the same cache hit twice.
 * @param {object} usage OpenAI-style or Anthropic-style usage object
 * @param {object} [options] Reporting convention for omitted cache fields
 * @param {boolean} [options.missingIsZero] Treat an omitted cache read as zero
 * @returns {{input:number,read:number|null,write:number|null,output:number|null,ratio:number|null}|null} Token counts
 */
export function summarizeUsage(usage, { missingIsZero = false } = {}) {
    if (!usage || typeof usage !== 'object') return null;
    const details = usage.prompt_tokens_details || usage.input_tokens_details || {};
    const read = first(usage.cache_read_input_tokens, details.cached_tokens, details.cached_read_tokens,
        usage.prompt_cache_hit_tokens, usage.cached_tokens);
    const parts = usage.cache_creation;
    const short = count(parts?.ephemeral_5m_input_tokens);
    const long = count(parts?.ephemeral_1h_input_tokens);
    const write = first(usage.cache_creation_input_tokens, details.cache_creation_tokens, details.cache_write_tokens,
        short !== null || long !== null ? (short || 0) + (long || 0) : null);
    const prompt = count(usage.prompt_tokens);
    const inputTokens = count(usage.input_tokens);
    const native = prompt === null && inputTokens !== null && !usage.input_tokens_details;
    const input = native ? inputTokens + (read || 0) + (write || 0) : prompt ?? inputTokens;
    if (!input || !Number.isSafeInteger(input) || read > input || write > input || (read || 0) + (write || 0) > input) return null;
    const hits = read ?? (missingIsZero ? 0 : null);
    return {
        input, read: hits, write,
        output: first(usage.completion_tokens, usage.output_tokens),
        ratio: hits === null ? null : hits / input,
    };
}

/**
 * Accept only the JSON usage object, or one API response containing usage.
 * @param {string} raw JSON pasted by the user
 * @returns {object|null} Counts with no request or reply text
 */
export function parseUsage(raw) {
    if (typeof raw !== 'string' || raw.length > 65536) return null;
    try {
        const json = JSON.parse(raw);
        return summarizeUsage(json?.usage ?? json?.message?.usage ?? json);
    } catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
    }
}
