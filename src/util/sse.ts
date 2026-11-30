export interface SseEvent {
	/** The `event:` field; `message` when absent. */
	event: string;
	/** Joined `data:` lines. */
	data: string;
	id?: string;
}

/**
 * Server-Sent Events reader that keeps the event name and id (unlike `sseData` in the OpenRouter
 * stream parser, which only needs payloads). Follows the SSE spec: one leading space after the
 * colon is dropped, comment lines are skipped, CRLF is accepted, and UTF-8 may split across chunks.
 */
export async function* sseEvents(body: AsyncIterable<Uint8Array | string>): AsyncGenerator<SseEvent> {
	const decoder = new TextDecoder();
	let buffer = '';
	let event = '';
	let id: string | undefined;
	let data: string[] = [];

	const value = (line: string, name: string): string => {
		const rest = line.slice(name.length + 1);
		return rest.startsWith(' ') ? rest.slice(1) : rest;
	};

	function* takeLines(final: boolean): Generator<SseEvent> {
		const flush = function* (): Generator<SseEvent> {
			if (data.length || event) {
				yield { event: event || 'message', data: data.join('\n'), id };
			}
			event = '';
			data = [];
		};
		let nl: number;
		while ((nl = buffer.indexOf('\n')) >= 0) {
			let line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			if (line.endsWith('\r')) {
				line = line.slice(0, -1);
			}
			if (line === '') {
				yield* flush();
			} else if (line.startsWith(':')) {
				// comment / keep-alive
			} else if (line === 'data' || line.startsWith('data:')) {
				data.push(line === 'data' ? '' : value(line, 'data'));
			} else if (line.startsWith('event:')) {
				event = value(line, 'event');
			} else if (line.startsWith('id:')) {
				id = value(line, 'id');
			}
		}
		if (final) {
			const rest = buffer.replace(/\r$/, '');
			buffer = '';
			if (rest.startsWith('data:')) {
				data.push(value(rest, 'data'));
			} else if (rest.startsWith('event:')) {
				event = value(rest, 'event');
			}
			yield* flush();
		}
	}

	for await (const chunk of body) {
		buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
		yield* takeLines(false);
	}
	buffer += decoder.decode();
	yield* takeLines(true);
}
