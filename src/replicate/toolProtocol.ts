import type { ChatMessage, ToolCall, ToolDefinition } from '../providers/types';

// Replicate language models have no native tool-calling API, so tool use is emulated:
// the tools are described in the prompt, the model answers with <tool_call> blocks, and
// ToolCallExtractor turns those back into the ToolCall objects the agent loop expects.

export const TOOL_OPEN = '<tool_call>';
export const TOOL_CLOSE = '</tool_call>';

/** System-prompt addendum that teaches the model the calling convention. */
export function toolInstructions(tools: ToolDefinition[]): string {
	const list = tools
		.map(t => `- ${t.function.name}: ${t.function.description}\n  arguments (JSON schema): ${JSON.stringify(t.function.parameters)}`)
		.join('\n');
	return [
		'# Tool calling',
		'You can call tools. To call one, write a block exactly like this (the JSON must be valid):',
		`${TOOL_OPEN}{"name": "<tool name>", "arguments": {<arguments as a JSON object>}}${TOOL_CLOSE}`,
		'Rules:',
		'- Use only the tools listed below, with arguments that match their schema.',
		'- You may write one short sentence before a call. You may write several blocks in one reply when the calls are independent.',
		'- After the last block, stop. Do not write the tool results yourself and do not guess them.',
		'- Results come back in the next message as <tool_result name="..." id="...">...</tool_result> blocks.',
		'- When you do not need a tool, answer normally without any block.',
		'',
		'Available tools:',
		list,
	].join('\n');
}

export function renderToolCall(call: ToolCall): string {
	let args: unknown = call.function.arguments;
	try {
		args = JSON.parse(call.function.arguments || '{}');
	} catch {
		// keep the raw string
	}
	return `${TOOL_OPEN}${JSON.stringify({ name: call.function.name, arguments: args })}${TOOL_CLOSE}`;
}

/** Renders one tool message; `names` maps tool_call_id → tool name from earlier assistant turns. */
export function renderToolResult(message: Extract<ChatMessage, { role: 'tool' }>, names: Map<string, string>): string {
	const name = names.get(message.tool_call_id) ?? 'tool';
	return `<tool_result name="${name}" id="${message.tool_call_id}">\n${message.content}\n</tool_result>`;
}

export interface ParsedToolCall {
	id: string;
	name: string;
	/** JSON text. Malformed model output is passed through so the agent can report the error back. */
	arguments: string;
}

let counter = 0;

function nextId(): string {
	counter = (counter + 1) % 1_000_000;
	return `call_${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function stripFence(body: string): string {
	const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(body.trim());
	return m ? m[1] : body.trim();
}

/** Parses the text between <tool_call> and </tool_call>. Never throws. */
export function parseToolCallBody(raw: string): ParsedToolCall {
	const body = stripFence(raw);
	try {
		const value = JSON.parse(body) as { name?: unknown; arguments?: unknown; parameters?: unknown };
		if (value && typeof value === 'object' && typeof value.name === 'string') {
			const args = value.arguments ?? value.parameters ?? {};
			return { id: nextId(), name: value.name, arguments: typeof args === 'string' ? args : JSON.stringify(args) };
		}
	} catch {
		// fall through to the lenient path
	}
	const name = /"name"\s*:\s*"([^"]+)"/.exec(body)?.[1];
	return { id: nextId(), name: name ?? 'unknown_tool', arguments: body };
}

/** Length of the longest suffix of `text` that is a proper prefix of `tag`. */
function partialTagLength(text: string, tag: string): number {
	for (let n = Math.min(text.length, tag.length - 1); n > 0; n--) {
		if (tag.startsWith(text.slice(text.length - n))) {
			return n;
		}
	}
	return 0;
}

export interface ExtractResult {
	/** Visible text that is safe to show now. */
	text: string;
	calls: ParsedToolCall[];
}

/**
 * Incrementally splits streamed model output into visible text and tool calls.
 * A possible tag prefix at the end of a chunk is held back until the next chunk decides it.
 */
export class ToolCallExtractor {
	private pending = '';
	private inCall = false;

	feed(chunk: string): ExtractResult {
		this.pending += chunk;
		let text = '';
		const calls: ParsedToolCall[] = [];
		while (true) {
			if (!this.inCall) {
				const open = this.pending.indexOf(TOOL_OPEN);
				if (open >= 0) {
					text += this.pending.slice(0, open);
					this.pending = this.pending.slice(open + TOOL_OPEN.length);
					this.inCall = true;
					continue;
				}
				const keep = partialTagLength(this.pending, TOOL_OPEN);
				text += this.pending.slice(0, this.pending.length - keep);
				this.pending = this.pending.slice(this.pending.length - keep);
				break;
			}
			const close = this.pending.indexOf(TOOL_CLOSE);
			if (close < 0) {
				break;
			}
			calls.push(parseToolCallBody(this.pending.slice(0, close)));
			this.pending = this.pending.slice(close + TOOL_CLOSE.length);
			this.inCall = false;
		}
		return { text, calls };
	}

	/** Flushes what is left at the end of the stream. A call missing its closing tag is still honoured if it parses. */
	finish(): ExtractResult {
		const rest = this.pending;
		const wasInCall = this.inCall;
		this.pending = '';
		this.inCall = false;
		if (!wasInCall) {
			return { text: rest, calls: [] };
		}
		const call = parseToolCallBody(rest);
		if (call.name !== 'unknown_tool') {
			return { text: '', calls: [call] };
		}
		return { text: TOOL_OPEN + rest, calls: [] };
	}
}
