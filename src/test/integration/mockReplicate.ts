import * as http from 'http';
import type { AddressInfo } from 'net';

export interface ReplicateReply {
	text?: string;
	toolCalls?: { name: string; args: unknown }[];
	/** Fail the prediction creation with this HTTP status. */
	status?: number;
}

interface RecordedPrediction {
	model: string;
	input: Record<string, unknown>;
}

/**
 * Minimal Replicate stand-in: `/account`, `/collections/language-models`, a model schema, predictions
 * and an SSE stream. Tool calls are written the way the prompt protocol asks models to write them.
 */
export class MockReplicate {
	readonly requests: RecordedPrediction[] = [];
	private readonly replies: ReplicateReply[] = [];
	private readonly predictions = new Map<string, string[]>();
	private server: http.Server | undefined;
	private counter = 0;
	url = '';

	queue(...replies: ReplicateReply[]): void {
		this.replies.push(...replies);
	}

	async start(): Promise<void> {
		this.server = http.createServer((req, res) => void this.handle(req, res));
		await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
	}

	async stop(): Promise<void> {
		await new Promise<void>(resolve => (this.server ? this.server.close(() => resolve()) : resolve()));
	}

	private tokens(reply: ReplicateReply): string[] {
		const calls = (reply.toolCalls ?? []).map(c => `<tool_call>${JSON.stringify({ name: c.name, arguments: c.args })}</tool_call>`);
		const full = [reply.text ?? '', ...calls].filter(Boolean).join('\n');
		const out: string[] = [];
		for (let i = 0; i < full.length; i += 7) {
			out.push(full.slice(i, i + 7));
		}
		return out.length ? out : [''];
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const url = (req.url ?? '').split('?')[0];
		if (this.handleStream(url, res)) {
			return;
		}
		const auth = req.headers.authorization;
		if (url.startsWith('/v1/') && auth !== 'Bearer r8_test') {
			return this.json(res, 401, { detail: 'Unauthenticated' });
		}
		if (req.method === 'GET' && url === '/v1/account') {
			return this.json(res, 200, { type: 'user', username: 'tester' });
		}
		if (req.method === 'GET' && url === '/v1/collections/language-models') {
			return this.json(res, 200, { models: [{ owner: 'mock', name: 'extra', description: 'extra model' }] });
		}
		if (req.method === 'GET' && /^\/v1\/models\/[^/]+\/[^/]+$/.test(url)) {
			return this.json(res, 200, { latest_version: { openapi_schema: { components: { schemas: { Input: { properties: {
				prompt: { type: 'string' }, system_prompt: { type: 'string' }, max_tokens: { type: 'integer', minimum: 1, maximum: 64000 },
			} } } } } } });
		}
		const create = /^\/v1\/models\/([^/]+\/[^/]+)\/predictions$/.exec(url);
		if (req.method === 'POST' && create) {
			let body = '';
			for await (const chunk of req) {
				body += chunk;
			}
			this.requests.push({ model: create[1], input: (JSON.parse(body) as { input: Record<string, unknown> }).input });
			const reply = this.replies.shift() ?? { text: 'OK' };
			if (reply.status) {
				return this.json(res, reply.status, { detail: `mock error ${reply.status}` });
			}
			const id = `pred${++this.counter}`;
			this.predictions.set(id, this.tokens(reply));
			const origin = this.url.replace(/\/v1$/, '');
			return this.json(res, 201, { id, status: 'starting', urls: { stream: `${origin}/stream/${id}` } });
		}
		const get = /^\/v1\/predictions\/([^/]+)$/.exec(url);
		if (req.method === 'GET' && get) {
			const tokens = this.predictions.get(get[1]);
			return tokens
				? this.json(res, 200, { id: get[1], status: 'succeeded', output: tokens })
				: this.json(res, 404, { detail: 'not found' });
		}
		if (req.method === 'POST' && /^\/v1\/predictions\/[^/]+\/cancel$/.test(url)) {
			return this.json(res, 200, { status: 'canceled' });
		}
		this.json(res, 404, { detail: 'not found' });
	}

	/** The stream endpoint lives outside /v1 and takes no token, like Replicate's stream host. */
	handleStream(url: string, res: http.ServerResponse): boolean {
		const m = /^\/stream\/([^/]+)$/.exec(url);
		const tokens = m && this.predictions.get(m[1]);
		if (!tokens) {
			return false;
		}
		res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
		tokens.forEach((t, i) => res.write(`event: output\nid: 1:${i}\n${t.split('\n').map(l => `data: ${l}`).join('\n')}\n\n`));
		res.end('event: done\ndata: {}\n\n');
		return true;
	}

	private json(res: http.ServerResponse, status: number, body: unknown): void {
		res.writeHead(status, { 'content-type': 'application/json' });
		res.end(JSON.stringify(body));
	}
}
