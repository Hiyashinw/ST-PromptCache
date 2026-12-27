/**
 * Responses protocol conversion. This module has no access to saved credentials.
 * @param {object} data SillyTavern Chat Completion request
 * @returns {string} Responses endpoint on the selected host
 */
export function responsesUrl(data) {
    const raw = data.chat_completion_source === 'custom' ? data.custom_url
        : data.chat_completion_source === 'openrouter' ? 'https://openrouter.ai/api/v1'
            : data.reverse_proxy || 'https://api.openai.com/v1';
    const url = new URL(raw);
    if (url.username || url.password || /[?#]/.test(url.href) || !['https:', 'http:'].includes(url.protocol)) throw new TypeError('Invalid API root');
    if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) throw new TypeError('HTTPS required');
    const path = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses)$/i, '');
    url.pathname = (path || '/v1') + '/responses';
    return url.href;
}

function contentParts(content, assistant) {
    if (typeof content === 'string') return [{ type: assistant ? 'output_text' : 'input_text', text: content }];
    if (!Array.isArray(content)) return [];
    return content.map(part => {
        if (['text', 'input_text', 'output_text'].includes(part.type)) return { type: assistant ? 'output_text' : 'input_text', text: part.text };
        if (!assistant && part.type === 'image_url') {
            const image = part.image_url;
            return { type: 'input_image', image_url: image?.url ?? image, detail: image?.detail ?? 'auto' };
        }
        if (!assistant && ['input_image', 'input_file'].includes(part.type)) return part;
        if (assistant && part.type === 'refusal') return part;
        throw new TypeError('Unsupported Responses content');
    });
}

function toItems(message) {
    if (message.role === 'tool') {
        return [{ type: 'function_call_output', call_id: message.tool_call_id,
            output: typeof message.content === 'string' ? message.content : contentParts(message.content, false) }];
    }
    if (!['assistant', 'user', 'system', 'developer'].includes(message.role)) throw new TypeError('Unsupported role');
    const content = contentParts(message.content, message.role === 'assistant');
    const items = [];
    if (content.length) items.push({ type: 'message', role: message.role, content });
    for (const tool of message.tool_calls || []) {
        if (tool.type !== 'function') throw new TypeError('Unsupported tool');
        items.push({ type: 'function_call', call_id: tool.id, name: tool.function.name, arguments: tool.function.arguments || '{}' });
    }
    return items;
}

function adaptTool(tool) {
    if (tool?.type !== 'function' || !tool.function) return tool;
    const fn = tool.function;
    return { type: 'function', name: fn.name, description: fn.description, parameters: fn.parameters, strict: fn.strict ?? false };
}

const extraKeys = new Set([
    'instructions', 'max_output_tokens', 'metadata', 'parallel_tool_calls', 'prompt_cache_key',
    'prompt_cache_retention', 'prompt_cache_options', 'reasoning', 'safety_identifier', 'service_tier', 'temperature',
    'text', 'tool_choice', 'tools', 'top_p', 'truncation', 'user', 'include', 'max_tool_calls',
]);

/**
 * Convert the final request without sending SillyTavern settings, proxy credentials
 * or Chat Completions-only fields to the Responses API.
 * @param {object} data Final Chat Completion data
 * @param {object} params Parsed connection fields
 * @returns {object} Responses request body
 */
export function responseBody(data, params = {}) {
    const { model = data.model, items = [], removed = [] } = params;
    const body = { model, stream: !!data.stream, store: false };
    const limit = data.max_completion_tokens ?? data.max_tokens;
    if (Number.isSafeInteger(limit) && limit > 0) body.max_output_tokens = limit;
    let messages = data.messages;
    if (data.tools?.length) body.tools = data.tools;
    if (data.tool_choice) body.tool_choice = data.tool_choice;
    if (data.enable_web_search) body.tools = [...(body.tools || []), { type: 'web_search' }];
    if (data.json_schema) {
        const { name, value, strict } = data.json_schema;
        body.text = { format: { type: 'json_schema', name, schema: value, strict: strict ?? true } };
    }
    let effort = data.reasoning_effort;
    let verbosity = data.verbosity;
    for (const item of items) {
        if (Array.isArray(item.messages)) messages = item.messages;
        for (const [key, value] of Object.entries(item)) {
            if (extraKeys.has(key)) body[key] = value;
            if (key === 'reasoning_effort') effort = value;
            if (key === 'verbosity') verbosity = value;
            if (['max_completion_tokens', 'max_tokens'].includes(key)) body.max_output_tokens = value;
        }
    }
    const points = new Set((params.points || []).slice(0, 4));
    let explicit = false;
    body.input = messages.flatMap((message, index) => {
        const converted = toItems(params.developer && index === 0 && message.role === 'system'
            ? { ...message, role: 'developer' } : message);
        if (points.has(index) && !['tool', 'assistant'].includes(message.role)) {
            const block = converted[0]?.content?.findLast(p => p.type === 'input_text' && p.text?.trim());
            if (block) {
                block.prompt_cache_breakpoint = { mode: 'explicit' };
                explicit = true;
            }
        }
        return converted;
    });
    if (explicit) body.prompt_cache_options = { mode: 'explicit' };
    if (Array.isArray(body.tools)) body.tools = body.tools.map(adaptTool);
    if (body.tool_choice?.function) body.tool_choice = { type: 'function', name: body.tool_choice.function.name };
    if (['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort) && !body.reasoning?.effort) {
        body.reasoning = { ...body.reasoning, effort };
    }
    if (['low', 'medium', 'high'].includes(verbosity) && !body.text?.verbosity) body.text = { ...body.text, verbosity };
    for (const field of removed) {
        if (typeof field !== 'string') continue;
        const [name, child] = field.split('.');
        if (name === 'max_tokens' || name === 'max_completion_tokens') delete body.max_output_tokens;
        if (name === 'reasoning_effort' && body.reasoning) delete body.reasoning.effort;
        if (name === 'verbosity' && body.text) delete body.text.verbosity;
        if (!extraKeys.has(name)) continue;
        if (!child) delete body[name];
        else if (body[name] && Object.hasOwn(body[name], child)) delete body[name][child];
    }
    return body;
}

function chatUsage(usage) {
    if (!usage) return undefined;
    if (usage.prompt_tokens !== undefined) return usage;
    return {
        prompt_tokens: usage.input_tokens,
        prompt_tokens_details: usage.input_tokens_details,
        completion_tokens: usage.output_tokens,
        completion_tokens_details: usage.output_tokens_details,
        total_tokens: usage.total_tokens,
    };
}

function finishReason(result, calls) {
    if (result.status === 'incomplete') return result.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length';
    return calls ? 'tool_calls' : 'stop';
}

function outputParts(result) {
    let text = '', reasoning = '';
    const tools = [];
    for (const item of result.output || []) {
        if (item.type === 'message') {
            for (const p of item.content || []) text += p.type === 'refusal' ? p.refusal || '' : p.text || '';
        } else if (item.type === 'reasoning') {
            for (const p of item.summary || []) reasoning += p.text || '';
        } else if (item.type === 'function_call') {
            tools.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments || '{}' } });
        }
    }
    return { text: text || result.output_text || '', reasoning, tools };
}

/**
 * Convert a complete response for SillyTavern's non-streaming renderer.
 * @param {object} result Responses API result
 * @returns {object} Chat completion
 */
export function toCompletion(result) {
    if (result.error || result.status === 'failed') return { error: { message: 'Responses API request failed' } };
    if (result.choices) return result;
    const { text, reasoning, tools } = outputParts(result);
    const message = { role: 'assistant', content: text };
    if (reasoning) message.reasoning_content = reasoning;
    if (tools.length) message.tool_calls = tools;
    return {
        id: result.id, model: result.model, object: 'chat.completion', usage: chatUsage(result.usage),
        choices: [{ index: 0, message, finish_reason: finishReason(result, tools.length) }],
    };
}

/**
 * Read JSON events across arbitrary chunk and UTF-8 boundaries.
 * @param {ReadableStream<Uint8Array>} body Response stream
 * @yields {object} Parsed JSON events
 */
export async function* readEvents(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let tail = '';
    let lines = [];
    let ended = false;
    try {
        while (true) {
            const { value, done } = await reader.read();
            ended = done;
            tail += decoder.decode(value, { stream: !done });
            const chunk = tail.split(/\r?\n/);
            tail = done ? '' : chunk.pop();
            if (done) chunk.push('');
            for (const line of chunk) {
                if (line.startsWith('data:')) lines.push(line.slice(5).trimStart());
                if (line.trim() || !lines.length) continue;
                const raw = lines.join('\n');
                lines = [];
                if (raw.trim() === '[DONE]') return;
                if (raw.trim()) yield JSON.parse(raw);
            }
            if (done) return;
        }
    } finally {
        if (!ended) await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

/**
 * Convert Responses events, emitting exactly one copy of text and tool calls.
 * @param {AsyncIterable<object>} events API events
 * @param {Function} onUsage Usage callback
 * @yields {object} OpenAI-compatible chat delta
 */
export async function* chatEvents(events, onUsage = () => {}) {
    let textSent = false;
    let reasoningSent = false;
    let complete = false;
    let count = 0;
    const seenTools = new Set();
    const delta = (value, finish = null, usage) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }], usage });
    for await (const event of events) {
        if (event.type === 'error' || event.type === 'response.failed' || event.error) throw new Error('Responses API request failed');
        if (event.choices) {
            if (event.usage) onUsage(event.usage);
            if (event.choices.some(c => c.finish_reason)) complete = true;
            yield event;
            continue;
        }
        switch (event.type) {
            case 'response.output_text.delta':
            case 'response.refusal.delta':
                if (event.delta) {
                    textSent = true;
                    yield delta({ content: event.delta });
                }
                break;
            case 'response.reasoning_summary_text.delta':
            case 'response.reasoning_text.delta':
                if (event.delta) {
                    reasoningSent = true;
                    yield delta({ reasoning_content: event.delta });
                }
                break;
            case 'response.output_item.done':
                if (event.item?.type === 'function_call') {
                    const item = event.item;
                    if (seenTools.has(item.call_id)) break;
                    seenTools.add(item.call_id);
                    yield delta({ tool_calls: [{ index: count++, id: item.call_id, type: 'function',
                        function: { name: item.name, arguments: item.arguments || '{}' } }] });
                }
                break;
            case 'response.incomplete':
            case 'response.completed': {
                const result = event.response || {};
                if (result.error || result.status === 'failed') throw new Error('Responses API request failed');
                const { text, reasoning, tools } = outputParts(result);
                if (reasoning && !reasoningSent) yield delta({ reasoning_content: reasoning });
                if (text && !textSent) yield delta({ content: text });
                for (const tool of tools) {
                    if (seenTools.has(tool.id)) continue;
                    seenTools.add(tool.id);
                    yield delta({ tool_calls: [{ index: count++, ...tool }] });
                }
                if (result.usage) onUsage(result.usage);
                yield delta({}, finishReason(result, count), chatUsage(result.usage));
                complete = true;
                break;
            }
        }
        if (complete) break;
    }
    if (!complete) throw new Error('Incomplete Responses stream');
}

function chatStream(events) {
    const encoder = new TextEncoder();
    return new ReadableStream({
        async pull(controller) {
            try {
                const { value, done } = await events.next();
                controller.enqueue(encoder.encode('data: ' + (done ? '[DONE]' : JSON.stringify(value)) + '\n\n'));
                if (done) controller.close();
            } catch (error) {
                if (error.name === 'AbortError') controller.error(error);
                else {
                    controller.enqueue(encoder.encode('data: {"error":{"message":"Responses stream interrupted"}}\n\n'));
                    controller.close();
                }
            }
        },
        async cancel() { await events.return(); },
    });
}

// The native generation route forwards the bytes without the upstream Content-Type.
// Inspect just the first non-whitespace character, never buffer an entire SSE stream.
async function isEventStream(result) {
    const type = result.headers.get('content-type')?.toLowerCase() || '';
    if (type.includes('text/event-stream')) return true;
    if (type.includes('json') || !result.body) return false;
    const reader = result.clone().body.getReader();
    const decoder = new TextDecoder();
    try {
        let length = 0;
        while (length < 8192) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.length;
            const first = decoder.decode(value.subarray(0, 8192), { stream: true }).trimStart()[0];
            if (first) return first !== '{' && first !== '[';
        }
        throw new Error('Empty Responses stream');
    } finally {
        // The other branch must remain readable. Awaiting a tee cancellation
        // would block until both branches have finished.
        reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

/**
 * Adapt the authenticated response to the format expected by SillyTavern.
 * @param {Response} result Authenticated response
 * @param {object} body Mapped request body
 * @param {Function} onUsage Callback receiving only numeric usage fields
 * @returns {Promise<Response>} Chat Completions response for the host
 */
export async function adaptResponse(result, body, onUsage) {
    if (!result.ok) {
        await result.body?.cancel().catch(() => undefined);
        const status = result.status === 400 && result.statusText === 'Unauthorized' ? 401 : result.status;
        return Response.json({ error: { message: 'Responses API HTTP ' + status } }, { status: result.status });
    }
    const streamed = await isEventStream(result);
    if (!streamed) {
        const json = await result.json();
        if (!body.stream) {
            if (json.usage) onUsage(json.usage);
            return Response.json(toCompletion(json));
        }
        const events = json.choices ? [json] : [{ type: 'response.completed', response: json }];
        return new Response(chatStream(chatEvents(events, onUsage)), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (!body.stream) {
        for await (const event of readEvents(result.body)) {
            if (['response.completed', 'response.incomplete'].includes(event.type)) {
                if (event.response?.usage) onUsage(event.response.usage);
                return Response.json(toCompletion(event.response));
            }
        }
        throw new Error('Incomplete Responses stream');
    }
    return new Response(chatStream(chatEvents(readEvents(result.body), onUsage)), {
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' },
    });
}
