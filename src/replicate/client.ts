import {
	isAbortError, PROVIDER_INFO, ProviderError,
	type ChatRequest, type KeyValidation, type LlmClient, type StreamEvent, type ToolCall,
} from '../providers/types';
import type { Usage } from '../shared/protocol';
import { sseEvents } from '../util/sse';
import { buildInput, DEFAULT_SPEC, specFromModel, type InputSpec } from './input';
import { ToolCallExtractor, type ParsedToolCall } from './toolProtocol';

export const DEFAULT_REPLICATE_BASE_URL = 'https://api.replicate.com/v1';

const MAX_RETRIES = 3;
const RETRYABLE_STATUS = new Set([429, 502, 503]);
const MODEL_ID = /^[\w.-]+\/[\w.-]+$/;
const CHARS_PER_TOKEN = 4;

export interface ReplicateClientOptions {
	getKey(): Promise<string | undefined>;
	getBaseUrl(): string;
	/** For tests. */
	fetchImpl?: typeof fetch;
	/** For tests: base delay for exponential backoff. */
	retryBaseMs?: number;
	/** For tests: delay between polls of a running prediction. */
	pollMs?: number;
}

type PredictionStatus = 'starting' | 'processing' | 'succeeded' | 'failed' | 'canceled';

interface Prediction {
	id: string;
	status: PredictionStatus;
	output?: unknown;
	error?: string | null;
	metrics?: { input_token_count?: number; output_token_count?: number };
	urls?: { get?: string; cancel?: string; stream?: string };
}

const TERMINAL = new Set<PredictionStatus>(['succeeded', 'failed', 'canceled']);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new ProviderError('aborted', 'Stopped'));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new ProviderError('aborted', 'Stopped'));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

async function* readBody(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	const reader = body.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				return;
			}
			if (value) {
				yield value;
			}
		}
	} finally {
		reader.cancel().catch(() => undefined);
	}
}

/** Replicate errors look like `{"detail": "..."}` (sometimes with `title`). */
export function extractReplicateError(body: string): string {
	try {
		const parsed = JSON.parse(body) as { detail?: unknown; title?: unknown; error?: unknown };
		for (const field of [parsed.detail, parsed.error, parsed.title]) {
			if (typeof field === 'string' && field) {
				return field;
			}
		}
		return body.slice(0, 500);
	} catch {
		return body.slice(0, 500);
	}
}

export function mapReplicateError(status: number | undefined, message: string | undefined): ProviderError {
	const msg = (message ?? '').trim();
	switch (status) {
		case 401:
			return new ProviderError('auth', 'Your Replicate API token is invalid or was revoked.', status);
		case 402:
			return new ProviderError('credits', `Your Replicate account is out of credit. Add credit at ${PROVIDER_INFO.replicate.creditsUrl}.`, status);
		case 403:
			return new ProviderError('model', msg || 'Replicate refused this request (HTTP 403).', status);
		case 404:
			return new ProviderError('model', msg || 'Replicate could not find that model. Ids look like owner/name.', status);
		case 408:
			return new ProviderError('network', msg || 'The request timed out.', status, true);
		case 422:
			return new ProviderError('model', msg || 'Replicate rejected the model input.', status);
		case 429:
			return new ProviderError('rateLimit', msg || 'Rate limited by Replicate.', status, true);
		case 502:
		case 503:
		case 504:
			return new ProviderError('model', msg || 'Replicate is unavailable right now.', status, true);
	}
	if (status === 400 || status === 413) {
		return new ProviderError('model', msg || `The request was rejected (HTTP ${status}).`, status);
	}
	return new ProviderError('unknown', msg || (status ? `Replicate returned HTTP ${status}.` : 'Unknown error.'), status, status !== undefined && status >= 500);
}

function toProviderError(err: unknown, signal?: AbortSignal): ProviderError {
	if (err instanceof ProviderError) {
		return err;
	}
	if (signal?.aborted || isAbortError(err)) {
		return new ProviderError('aborted', 'Stopped');
	}
	const message = err instanceof Error ? err.message : String(err);
	return new ProviderError('network', `Could not reach Replicate: ${message}`, undefined, true);
}

/** LLM output arrives as an array of string pieces (or one string). */
export function joinOutput(output: unknown): string {
	if (typeof output === 'string') {
		return output;
	}
	return Array.isArray(output) ? output.filter(p => typeof p === 'string').join('') : '';
}

function estimateTokens(chars: number): number {
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

export class ReplicateClient implements LlmClient {
	private readonly specs = new Map<string, InputSpec>();

	constructor(private readonly options: ReplicateClientOptions) { }

	private get fetch(): typeof fetch {
		return this.options.fetchImpl ?? fetch;
	}

	private baseUrl(): string {
		return this.options.getBaseUrl().replace(/\/+$/, '');
	}

	private headers(key: string, extra?: Record<string, string>): Record<string, string> {
		return { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json', ...extra };
	}

	private async requireKey(): Promise<string> {
		const key = await this.options.getKey();
		if (!key) {
			throw new ProviderError('auth', 'No Replicate API token is set.');
		}
		return key;
	}

	/** Request with retries for 429/502/503 and network errors. Returns an OK response. */
	private async send(method: 'GET' | 'POST', path: string, body: unknown, signal?: AbortSignal, extra?: Record<string, string>): Promise<Response> {
		const key = await this.requireKey();
		const base = this.options.retryBaseMs ?? 1000;
		let lastError: ProviderError | undefined;
		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			if (attempt > 0) {
				const backoff = lastError?.retryAfterMs ?? Math.min(base * 2 ** (attempt - 1), 8 * base) + Math.random() * base * 0.5;
				await sleep(backoff, signal);
			}
			if (signal?.aborted) {
				throw new ProviderError('aborted', 'Stopped');
			}
			let res: Response;
			try {
				res = await this.fetch(`${this.baseUrl()}${path}`, {
					method,
					headers: this.headers(key, extra),
					body: body === undefined ? undefined : JSON.stringify(body),
					signal,
				});
			} catch (err) {
				lastError = toProviderError(err, signal);
				if (lastError.code === 'aborted') {
					throw lastError;
				}
				continue;
			}
			if (res.ok) {
				return res;
			}
			const err = mapReplicateError(res.status, extractReplicateError(await res.text().catch(() => '')));
			if (!RETRYABLE_STATUS.has(res.status)) {
				throw err;
			}
			const retryAfterSec = Number(res.headers.get('retry-after'));
			if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
				err.retryAfterMs = Math.min(retryAfterSec * 1000, 20_000);
			}
			lastError = err;
		}
		throw lastError ?? new ProviderError('unknown', 'Request failed.');
	}

	private async inputSpec(model: string, signal?: AbortSignal): Promise<InputSpec> {
		const cached = this.specs.get(model);
		if (cached) {
			return cached;
		}
		try {
			const res = await this.send('GET', `/models/${model}`, undefined, signal);
			const spec = specFromModel(await res.json()) ?? DEFAULT_SPEC;
			this.specs.set(model, spec);
			return spec;
		} catch (err) {
			const e = toProviderError(err, signal);
			if (e.code === 'aborted' || e.code === 'auth' || e.code === 'credits' || e.status === 404) {
				throw e;
			}
			return DEFAULT_SPEC; // schema is a nicety; try with the common field names
		}
	}

	private async createPrediction(request: ChatRequest, wait: boolean, signal?: AbortSignal): Promise<Prediction> {
		if (!MODEL_ID.test(request.model)) {
			throw new ProviderError('model', `"${request.model}" is not a Replicate model id. Use the form owner/name, for example meta/meta-llama-3.1-405b-instruct.`);
		}
		const spec = await this.inputSpec(request.model, signal);
		const res = await this.send(
			'POST', `/models/${request.model}/predictions`, { input: buildInput(request, spec) }, signal,
			wait ? { Prefer: 'wait=60' } : undefined,
		);
		return await res.json() as Prediction;
	}

	private async getPrediction(id: string, signal?: AbortSignal): Promise<Prediction> {
		const res = await this.send('GET', `/predictions/${encodeURIComponent(id)}`, undefined, signal);
		return await res.json() as Prediction;
	}

	/** Best effort: stops billing for a prediction nobody is listening to. */
	private async cancel(id: string): Promise<void> {
		try {
			const key = await this.options.getKey();
			if (key) {
				await this.fetch(`${this.baseUrl()}/predictions/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: this.headers(key) });
			}
		} catch {
			// nothing to do; the prediction times out on its own
		}
	}

	private failure(p: Prediction): ProviderError {
		return p.status === 'canceled'
			? new ProviderError('aborted', 'Stopped')
			: new ProviderError('model', p.error ? String(p.error).slice(0, 500) : 'The model failed to produce a response.', undefined, false);
	}

	/** The stream URL is only trusted over https, or when it shares the API's origin (mock servers in tests). */
	private streamUrl(prediction: Prediction): string | undefined {
		const raw = prediction.urls?.stream;
		if (!raw) {
			return undefined;
		}
		try {
			const url = new URL(raw);
			const sameOrigin = url.origin === new URL(this.baseUrl()).origin;
			return url.protocol === 'https:' || sameOrigin ? url.toString() : undefined;
		} catch {
			return undefined;
		}
	}

	/** Streams a prediction. Tool calls are carved out of the text by ToolCallExtractor. */
	async *chatStream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
		let predictionId: string | undefined;
		let finished = false;
		const extractor = new ToolCallExtractor();
		const calls: ToolCall[] = [];
		let raw = '';

		const absorb = function* (result: { text: string; calls: ParsedToolCall[] }): Generator<StreamEvent> {
			if (result.text) {
				yield { type: 'text', text: result.text };
			}
			for (const c of result.calls) {
				calls.push({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } });
				yield { type: 'toolCallStart', index: calls.length - 1, id: c.id, name: c.name };
			}
		};

		try {
			const created = await this.createPrediction(request, false, signal);
			predictionId = created.id;
			let last: Prediction = created;

			const streamUrl = this.streamUrl(created);
			if (streamUrl && !TERMINAL.has(created.status)) {
				try {
					const res = await this.fetch(streamUrl, { headers: { 'Accept': 'text/event-stream', 'Cache-Control': 'no-store' }, signal });
					if (res.ok && res.body) {
						for await (const ev of sseEvents(readBody(res.body as ReadableStream<Uint8Array>))) {
							if (ev.event === 'output') {
								raw += ev.data;
								yield* absorb(extractor.feed(ev.data));
							} else if (ev.event === 'error') {
								throw new ProviderError('model', extractReplicateError(ev.data) || 'The model reported an error.');
							} else if (ev.event === 'done') {
								break;
							}
						}
					}
				} catch (err) {
					const e = toProviderError(err, signal);
					if (e.code === 'aborted' || e.code === 'model') {
						throw e;
					}
					// A dropped stream is not fatal: fall through and read the rest by polling.
				}
			}

			// Whether the stream ended cleanly or never existed, read what is left from the prediction itself.
			const pollMs = this.options.pollMs ?? 1000;
			while (true) {
				last = await this.getPrediction(predictionId, signal);
				const full = joinOutput(last.output);
				if (full.length > raw.length) {
					const rest = full.slice(raw.length);
					raw = full;
					yield* absorb(extractor.feed(rest));
				}
				if (TERMINAL.has(last.status)) {
					break;
				}
				await sleep(pollMs, signal);
			}
			if (last.status !== 'succeeded') {
				throw this.failure(last);
			}

			yield* absorb(extractor.finish());
			finished = true;
			const promptTokens = last.metrics?.input_token_count ?? estimateTokens(JSON.stringify(request.messages).length);
			const completionTokens = last.metrics?.output_token_count ?? estimateTokens(raw.length);
			yield {
				type: 'done',
				finishReason: calls.length ? 'tool_calls' : (request.max_tokens !== undefined && completionTokens >= request.max_tokens * 0.98 ? 'length' : 'stop'),
				toolCalls: calls,
				usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
				model: request.model,
			};
		} catch (err) {
			finished = true;
			if (predictionId && (signal?.aborted || isAbortError(err))) {
				void this.cancel(predictionId);
			}
			throw toProviderError(err, signal);
		} finally {
			// The consumer stopped reading early (e.g. generator.return()): stop the prediction.
			if (!finished && predictionId) {
				void this.cancel(predictionId);
			}
		}
	}

	/** Non-streaming completion (used for compaction summaries). */
	async chat(request: ChatRequest, signal?: AbortSignal): Promise<{ content: string; usage?: Usage }> {
		let predictionId: string | undefined;
		try {
			let prediction = await this.createPrediction({ ...request, tools: undefined }, true, signal);
			predictionId = prediction.id;
			const pollMs = this.options.pollMs ?? 1000;
			while (!TERMINAL.has(prediction.status)) {
				await sleep(pollMs, signal);
				prediction = await this.getPrediction(prediction.id, signal);
			}
			if (prediction.status !== 'succeeded') {
				throw this.failure(prediction);
			}
			const content = joinOutput(prediction.output);
			const promptTokens = prediction.metrics?.input_token_count ?? estimateTokens(JSON.stringify(request.messages).length);
			const completionTokens = prediction.metrics?.output_token_count ?? estimateTokens(content.length);
			return { content, usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens } };
		} catch (err) {
			if (predictionId && (signal?.aborted || isAbortError(err))) {
				void this.cancel(predictionId);
			}
			throw toProviderError(err, signal);
		}
	}

	/** Validates a token with `GET /account`. */
	async validateKey(key: string, signal?: AbortSignal): Promise<KeyValidation> {
		let res: Response;
		try {
			res = await this.fetch(`${this.baseUrl()}/account`, { headers: this.headers(key), signal });
		} catch (err) {
			return { ok: false, reason: 'network', message: err instanceof Error ? err.message : String(err) };
		}
		if (res.status === 401 || res.status === 403) {
			return { ok: false, reason: 'invalid', message: 'Invalid API token.' };
		}
		if (!res.ok) {
			return { ok: false, reason: 'network', message: `Replicate returned HTTP ${res.status}.` };
		}
		try {
			const json = await res.json() as { username?: string; name?: string };
			return { ok: true, info: { label: json.username ?? json.name } };
		} catch {
			return { ok: true, info: {} };
		}
	}

	/**
	 * Models from Replicate's language-models collection, best effort. The curated list in models.ts
	 * is the backbone, so a failure here is not an error.
	 */
	async fetchModels(signal?: AbortSignal): Promise<unknown> {
		const key = await this.options.getKey();
		if (!key) {
			return { collection: [] };
		}
		try {
			const res = await this.fetch(`${this.baseUrl()}/collections/language-models`, { headers: this.headers(key), signal });
			if (!res.ok) {
				return { collection: [] };
			}
			const json = await res.json() as { models?: unknown };
			return { collection: Array.isArray(json.models) ? json.models : [] };
		} catch (err) {
			if (signal?.aborted || isAbortError(err)) {
				throw toProviderError(err, signal);
			}
			return { collection: [] };
		}
	}
}
