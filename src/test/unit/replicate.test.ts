import * as assert from 'assert';
import type { ChatMessage, StreamEvent } from '../../providers/types';
import { ProviderError } from '../../providers/types';
import { joinOutput, mapReplicateError, ReplicateClient } from '../../replicate/client';
import { buildInput, DEFAULT_SPEC, renderTranscript, specFromModel } from '../../replicate/input';
import { normalizeReplicateModels } from '../../replicate/models';
import { parseToolCallBody, ToolCallExtractor, toolInstructions } from '../../replicate/toolProtocol';
import { sseEvents } from '../../util/sse';
import { chunked, collect } from './helpers';

const BASE = 'https://api.mock.local/v1';

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function sse(text: string): Response {
	return new Response(new Blob([text]).stream(), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function outputEvents(tokens: string[], tail = 'event: done\ndata: {}\n\n'): string {
	// A newline inside a token is sent as several `data:` lines, as Replicate does.
	const data = (t: string) => t.split('\n').map(line => `data: ${line}`).join('\n');
	return tokens.map((t, i) => `event: output\nid: 1:${i}\n${data(t)}\n\n`).join('') + tail;
}

interface Call { method: string; url: string; headers: Record<string, string>; body?: unknown }

type Route = (call: Call) => Response | undefined;

/** A fetch that records calls and answers with the first route that returns a response. */
function makeClient(routes: Route[], calls: Call[] = [], overrides: { getKey?: () => Promise<string | undefined> } = {}) {
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		const call: Call = {
			method: init?.method ?? 'GET',
			url,
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
		};
		calls.push(call);
		for (const route of routes) {
			const res = route(call);
			if (res) {
				return res;
			}
		}
		return json({ detail: `unrouted ${call.method} ${url}` }, 404);
	}) as unknown as typeof fetch;
	return new ReplicateClient({
		getKey: overrides.getKey ?? (async () => 'r8_test'),
		getBaseUrl: () => `${BASE}/`,
		fetchImpl,
		retryBaseMs: 1,
		pollMs: 1,
	});
}

const SCHEMA = { latest_version: { openapi_schema: { components: { schemas: { Input: { properties: {
	prompt: { type: 'string' },
	system_prompt: { type: 'string' },
	max_tokens: { type: 'integer', minimum: 1024, maximum: 64000 },
	temperature: { type: 'number', minimum: 0, maximum: 1 },
} } } } } } };

const modelRoute: Route = c => c.method === 'GET' && c.url === `${BASE}/models/acme/chat` ? json(SCHEMA) : undefined;
const createRoute = (prediction: unknown): Route => c =>
	c.method === 'POST' && c.url === `${BASE}/models/acme/chat/predictions` ? json(prediction, 201) : undefined;
const getRoute = (...predictions: unknown[]): Route => {
	let i = 0;
	return c => c.method === 'GET' && c.url === `${BASE}/predictions/p1` ? json(predictions[Math.min(i++, predictions.length - 1)]) : undefined;
};
const STREAM_URL = 'https://stream.mock.local/v1/files/abc';
const streamRoute = (body: string): Route => c => c.url === STREAM_URL ? sse(body) : undefined;

const request = { model: 'acme/chat', messages: [{ role: 'user', content: 'hi' }] as ChatMessage[] };

suite('sseEvents', () => {
	test('keeps event names, ids and tokens with leading spaces, at any chunk size', async () => {
		const text = 'event: output\nid: 1:0\ndata: Hello\n\nevent: output\nid: 1:1\ndata:  world\n\n: keep-alive\n\nevent: done\ndata: {}\n\n';
		for (const size of [1, 3, 100000]) {
			const events = await collect(sseEvents(chunked(text, size)));
			assert.deepStrictEqual(events.map(e => [e.event, e.data]), [['output', 'Hello'], ['output', ' world'], ['done', '{}']]);
			assert.strictEqual(events[0].id, '1:0');
		}
	});

	test('joins multi-line data (a newline token) and accepts CRLF', async () => {
		const events = await collect(sseEvents(chunked('event: output\r\ndata:\r\ndata:\r\n\r\n', 4)));
		assert.deepStrictEqual(events.map(e => e.data), ['\n']);
	});
});

suite('ToolCallExtractor', () => {
	const run = (chunks: string[]) => {
		const x = new ToolCallExtractor();
		let text = '';
		const calls = [];
		for (const c of chunks) {
			const r = x.feed(c);
			text += r.text;
			calls.push(...r.calls);
		}
		const end = x.finish();
		return { text: text + end.text, calls: [...calls, ...end.calls] };
	};
	const full = 'Let me look.\n<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>';

	test('splits visible text from a tool call', () => {
		const { text, calls } = run([full]);
		assert.strictEqual(text, 'Let me look.\n');
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].name, 'read_file');
		assert.deepStrictEqual(JSON.parse(calls[0].arguments), { path: 'a.ts' });
	});

	test('gives the same result for every possible chunk split', () => {
		for (let i = 1; i < full.length; i++) {
			const { text, calls } = run([full.slice(0, i), full.slice(i)]);
			assert.strictEqual(text, 'Let me look.\n', `split at ${i}`);
			assert.strictEqual(calls.length, 1, `split at ${i}`);
		}
		const { text, calls } = run(full.split(''));
		assert.strictEqual(text, 'Let me look.\n');
		assert.strictEqual(calls.length, 1);
	});

	test('a lookalike prefix that never becomes a tag is released as text', () => {
		const { text, calls } = run(['a <tool', 'box> b']);
		assert.strictEqual(text, 'a <toolbox> b');
		assert.strictEqual(calls.length, 0);
	});

	test('several calls in one reply keep their order and get distinct ids', () => {
		const { calls } = run(['<tool_call>{"name":"a","arguments":{}}</tool_call><tool_call>{"name":"b","arguments":{}}</tool_call>']);
		assert.deepStrictEqual(calls.map(c => c.name), ['a', 'b']);
		assert.notStrictEqual(calls[0].id, calls[1].id);
	});

	test('a call missing its closing tag is still honoured at the end of the stream', () => {
		const { text, calls } = run(['ok <tool_call>{"name":"a","arguments":{"x":1}}']);
		assert.strictEqual(text, 'ok ');
		assert.strictEqual(calls[0].name, 'a');
	});

	test('an unterminated block that is not a call comes back as text', () => {
		const { text, calls } = run(['<tool_call>not json at all']);
		assert.strictEqual(calls.length, 0);
		assert.strictEqual(text, '<tool_call>not json at all');
	});

	test('malformed JSON keeps the tool name and passes the raw body so the agent can report the error', () => {
		const c = parseToolCallBody('{"name": "edit_file", "arguments": {oops}');
		assert.strictEqual(c.name, 'edit_file');
		assert.throws(() => JSON.parse(c.arguments));
	});

	test('accepts a fenced block and `parameters` as the arguments key', () => {
		const c = parseToolCallBody('```json\n{"name":"grep","parameters":{"pattern":"x"}}\n```');
		assert.strictEqual(c.name, 'grep');
		assert.deepStrictEqual(JSON.parse(c.arguments), { pattern: 'x' });
	});
});

suite('Replicate input building', () => {
	test('reads field names and ranges from the model schema', () => {
		const spec = specFromModel(SCHEMA)!;
		assert.strictEqual(spec.prompt, 'prompt');
		assert.strictEqual(spec.system, 'system_prompt');
		assert.strictEqual(spec.maxTokens, 'max_tokens');
		assert.deepStrictEqual(spec.maxTokensRange, { min: 1024, max: 64000 });
		assert.strictEqual(specFromModel({}), undefined);
		const alt = specFromModel({ latest_version: { openapi_schema: { components: { schemas: { Input: { properties: { prompt: {}, max_new_tokens: {} } } } } } } })!;
		assert.strictEqual(alt.maxTokens, 'max_new_tokens');
		assert.strictEqual(alt.system, undefined);
	});

	test('a lone user message is sent untouched; max_tokens is clamped into the model range', () => {
		const input = buildInput({ ...request, max_tokens: 256, temperature: 5 }, specFromModel(SCHEMA)!);
		assert.deepStrictEqual(input, { prompt: 'hi', max_tokens: 1024, temperature: 1 });
	});

	test('without a system field the system text is folded into the prompt', () => {
		const spec = { prompt: 'prompt' };
		const input = buildInput({ model: 'm', messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hi' }] }, spec);
		assert.strictEqual(input.prompt, 'Be brief.\n\nhi');
	});

	test('history becomes a labelled transcript with tool calls and results, ending on an open Assistant turn', () => {
		const { prompt, system } = renderTranscript([
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'read it' },
			{ role: 'assistant', content: 'ok', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
			{ role: 'tool', tool_call_id: 'c1', content: 'file text' },
		]);
		assert.strictEqual(system, 'sys');
		assert.ok(prompt.includes('User:\nread it'));
		assert.ok(prompt.includes('<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>'));
		assert.ok(prompt.includes('<tool_result name="read_file" id="c1">\nfile text\n</tool_result>'));
		assert.ok(prompt.endsWith('Assistant:'));
	});

	test('tool instructions are added to the system prompt only when tools are offered', () => {
		const tools = [{ type: 'function' as const, function: { name: 'read_file', description: 'Reads a file', parameters: { type: 'object' as const, properties: {} } } }];
		const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }];
		const withTools = buildInput({ model: 'm', messages, tools, tool_choice: 'auto' }, DEFAULT_SPEC);
		assert.ok(String(withTools.system_prompt).includes(toolInstructions(tools)));
		const none = buildInput({ model: 'm', messages, tools, tool_choice: 'none' }, DEFAULT_SPEC);
		assert.strictEqual(none.system_prompt, 'sys');
	});
});

suite('ReplicateClient', () => {
	test('streams output, never sends the token to the stream host, and reports usage', async () => {
		const calls: Call[] = [];
		const client = makeClient([
			modelRoute,
			createRoute({ id: 'p1', status: 'starting', urls: { stream: STREAM_URL } }),
			streamRoute(outputEvents(['Hel', 'lo', ' there'])),
			getRoute({ id: 'p1', status: 'succeeded', output: ['Hel', 'lo', ' there'], metrics: { input_token_count: 7, output_token_count: 3 } }),
		], calls);
		const events = await collect(client.chatStream({ ...request, max_tokens: 2000 }));
		assert.strictEqual(events.filter(e => e.type === 'text').map(e => (e as { text: string }).text).join(''), 'Hello there');
		const done = events[events.length - 1] as Extract<StreamEvent, { type: 'done' }>;
		assert.strictEqual(done.type, 'done');
		assert.strictEqual(done.finishReason, 'stop');
		assert.deepStrictEqual(done.usage, { promptTokens: 7, completionTokens: 3, totalTokens: 10 });

		const create = calls.find(c => c.method === 'POST')!;
		assert.strictEqual(create.headers.Authorization, 'Bearer r8_test');
		assert.deepStrictEqual(create.body, { input: { prompt: 'hi', max_tokens: 2000 } });
		const stream = calls.find(c => c.url === STREAM_URL)!;
		assert.strictEqual(stream.headers.Authorization, undefined);
		assert.strictEqual(stream.headers.Accept, 'text/event-stream');
	});

	test('emulated tool calls come out as toolCallStart and done.toolCalls, with the tags hidden from the text', async () => {
		const output = ['Looking.\n<tool_', 'call>{"name":"read_file",', '"arguments":{"path":"a.ts"}}</tool_call>'];
		const client = makeClient([
			modelRoute,
			createRoute({ id: 'p1', status: 'starting', urls: { stream: STREAM_URL } }),
			streamRoute(outputEvents(output)),
			getRoute({ id: 'p1', status: 'succeeded', output }),
		]);
		const events = await collect(client.chatStream({
			...request,
			tools: [{ type: 'function', function: { name: 'read_file', description: 'd', parameters: { type: 'object', properties: {} } } }],
			tool_choice: 'auto',
		}));
		const text = events.filter(e => e.type === 'text').map(e => (e as { text: string }).text).join('');
		assert.strictEqual(text, 'Looking.\n');
		const start = events.find(e => e.type === 'toolCallStart') as Extract<StreamEvent, { type: 'toolCallStart' }>;
		assert.strictEqual(start.name, 'read_file');
		const done = events[events.length - 1] as Extract<StreamEvent, { type: 'done' }>;
		assert.strictEqual(done.finishReason, 'tool_calls');
		assert.strictEqual(done.toolCalls[0].id, start.id);
		assert.deepStrictEqual(JSON.parse(done.toolCalls[0].function.arguments), { path: 'a.ts' });
	});

	test('without a stream URL it polls and emits only the new text each time', async () => {
		const client = makeClient([
			modelRoute,
			createRoute({ id: 'p1', status: 'starting', urls: {} }),
			getRoute(
				{ id: 'p1', status: 'processing', output: ['One'] },
				{ id: 'p1', status: 'processing', output: ['One', ' two'] },
				{ id: 'p1', status: 'succeeded', output: ['One', ' two', ' three'] },
			),
		]);
		const events = await collect(client.chatStream(request));
		assert.deepStrictEqual(events.filter(e => e.type === 'text').map(e => (e as { text: string }).text), ['One', ' two', ' three']);
	});

	test('a stream cut short is completed from the prediction without repeating text', async () => {
		const client = makeClient([
			modelRoute,
			createRoute({ id: 'p1', status: 'starting', urls: { stream: STREAM_URL } }),
			streamRoute(outputEvents(['Hel'], 'event: error\ndata: {"detail":"408: 408 Request Timeout"}\n\n').replace(/event: error[\s\S]*$/, '')),
			getRoute({ id: 'p1', status: 'processing', output: ['Hel'] }, { id: 'p1', status: 'succeeded', output: ['Hel', 'lo'] }),
		]);
		const events = await collect(client.chatStream(request));
		assert.strictEqual(events.filter(e => e.type === 'text').map(e => (e as { text: string }).text).join(''), 'Hello');
	});

	test('a failed prediction throws a model error with Replicate\'s message', async () => {
		const client = makeClient([
			modelRoute,
			createRoute({ id: 'p1', status: 'starting', urls: {} }),
			getRoute({ id: 'p1', status: 'failed', error: 'CUDA out of memory' }),
		]);
		await assert.rejects(collect(client.chatStream(request)), (e: unknown) => e instanceof ProviderError && e.code === 'model' && /out of memory/.test(e.message));
	});

	test('an error event in the stream is thrown', async () => {
		const client = makeClient([
			modelRoute,
			createRoute({ id: 'p1', status: 'starting', urls: { stream: STREAM_URL } }),
			streamRoute('event: error\ndata: {"detail":"Something went wrong"}\n\nevent: done\ndata: {"reason":"error"}\n\n'),
		]);
		await assert.rejects(collect(client.chatStream(request)), (e: unknown) => e instanceof ProviderError && /Something went wrong/.test(e.message));
	});

	test('retries 429 then succeeds; gives up on 401 without retrying', async () => {
		const calls: Call[] = [];
		let created = 0;
		const client = makeClient([
			modelRoute,
			c => c.method === 'POST' && c.url.endsWith('/predictions')
				? (created++ === 0 ? json({ detail: 'Request was throttled.' }, 429, { 'retry-after': '0' }) : json({ id: 'p1', status: 'starting', urls: {} }, 201))
				: undefined,
			getRoute({ id: 'p1', status: 'succeeded', output: ['ok'] }),
		], calls);
		const events = await collect(client.chatStream(request));
		assert.strictEqual(events[0].type, 'text');
		assert.strictEqual(created, 2);

		const bad = makeClient([c => c.url.endsWith('/models/acme/chat') ? json({ detail: 'Unauthenticated' }, 401) : undefined]);
		await assert.rejects(collect(bad.chatStream(request)), (e: unknown) => e instanceof ProviderError && e.code === 'auth');
	});

	test('abort cancels the prediction on Replicate', async () => {
		const calls: Call[] = [];
		const controller = new AbortController();
		const client = makeClient([
			modelRoute,
			createRoute({ id: 'p1', status: 'starting', urls: {} }),
			c => c.method === 'POST' && c.url === `${BASE}/predictions/p1/cancel` ? json({ id: 'p1', status: 'canceled' }) : undefined,
			c => {
				if (c.method === 'GET' && c.url === `${BASE}/predictions/p1`) {
					controller.abort();
					return json({ id: 'p1', status: 'processing', output: [] });
				}
				return undefined;
			},
		], calls);
		await assert.rejects(collect(client.chatStream(request, controller.signal)), (e: unknown) => e instanceof ProviderError && e.code === 'aborted');
		await new Promise(r => setTimeout(r, 5));
		assert.ok(calls.some(c => c.url === `${BASE}/predictions/p1/cancel`));
	});

	test('rejects model ids that are not owner/name before calling the API', async () => {
		const calls: Call[] = [];
		const client = makeClient([], calls);
		await assert.rejects(collect(client.chatStream({ ...request, model: 'meta/llama:abc123' })), (e: unknown) => e instanceof ProviderError && e.code === 'model');
		await assert.rejects(collect(client.chatStream({ ...request, model: 'nonsense' })), (e: unknown) => e instanceof ProviderError && e.code === 'model');
		assert.strictEqual(calls.length, 0);
	});

	test('no token is an auth error', async () => {
		const client = makeClient([], [], { getKey: async () => undefined });
		await assert.rejects(collect(client.chatStream(request)), (e: unknown) => e instanceof ProviderError && e.code === 'auth');
	});

	test('chat() waits for the prediction and returns the joined text', async () => {
		const calls: Call[] = [];
		const client = makeClient([
			modelRoute,
			createRoute({ id: 'p1', status: 'processing', urls: {} }),
			getRoute({ id: 'p1', status: 'succeeded', output: ['Sum', 'mary'], metrics: { input_token_count: 5, output_token_count: 2 } }),
		], calls);
		const res = await client.chat({ ...request, max_tokens: 2048 });
		assert.strictEqual(res.content, 'Summary');
		assert.strictEqual(res.usage?.totalTokens, 7);
		const create = calls.find(c => c.method === 'POST')!;
		assert.strictEqual(create.headers.Prefer, 'wait=60');
	});

	test('validateKey uses GET /account', async () => {
		const ok = makeClient([c => c.url === `${BASE}/account` ? json({ type: 'user', username: 'hari' }) : undefined]);
		const res = await ok.validateKey('r8_x');
		assert.deepStrictEqual(res, { ok: true, info: { label: 'hari' } });
		const bad = makeClient([c => c.url === `${BASE}/account` ? json({ detail: 'nope' }, 401) : undefined]);
		assert.deepStrictEqual(await bad.validateKey('r8_x'), { ok: false, reason: 'invalid', message: 'Invalid API token.' });
		const down = makeClient([c => c.url === `${BASE}/account` ? json({}, 500) : undefined]);
		assert.strictEqual((await down.validateKey('r8_x') as { reason: string }).reason, 'network');
	});

	test('error mapping', () => {
		assert.strictEqual(mapReplicateError(401, '').code, 'auth');
		assert.strictEqual(mapReplicateError(402, '').code, 'credits');
		assert.strictEqual(mapReplicateError(404, '').code, 'model');
		assert.strictEqual(mapReplicateError(422, 'bad input').message, 'bad input');
		assert.ok(mapReplicateError(429, '').retryable);
		assert.strictEqual(joinOutput(['a', 'b']), 'ab');
		assert.strictEqual(joinOutput('x'), 'x');
		assert.strictEqual(joinOutput(null), '');
	});
});

suite('Replicate model list', () => {
	test('curated models are tool-capable; collection-only models are not, and ids are not duplicated', () => {
		const models = normalizeReplicateModels({ collection: [
			{ owner: 'anthropic', name: 'claude-4-sonnet', description: 'dup' },
			{ owner: 'acme', name: 'chatty', description: 'x'.repeat(400) },
			{ owner: 5, name: 'bad' },
		] });
		assert.strictEqual(models.filter(m => m.id === 'anthropic/claude-4-sonnet').length, 1);
		assert.ok(models.find(m => m.id === 'anthropic/claude-4-sonnet')!.supportsTools);
		const extra = models.find(m => m.id === 'acme/chatty')!;
		assert.strictEqual(extra.supportsTools, false);
		assert.ok(extra.description.length <= 300);
		assert.ok(!models.some(m => m.name.includes('bad')));
		assert.ok(normalizeReplicateModels(undefined).length > 0);
	});
});
