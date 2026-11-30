import type { ChatMessage, ChatRequest } from '../providers/types';
import { renderToolCall, renderToolResult, toolInstructions } from './toolProtocol';

/** Which input fields a Replicate model accepts. Names differ per model, so they come from its OpenAPI schema. */
export interface InputSpec {
	prompt: string;
	/** Absent when the model has no system prompt field; the system text is then folded into `prompt`. */
	system?: string;
	maxTokens?: string;
	maxTokensRange?: { min?: number; max?: number };
	temperature?: string;
	temperatureRange?: { min?: number; max?: number };
}

/** Used until (or unless) the model's schema could be read. */
export const DEFAULT_SPEC: InputSpec = {
	prompt: 'prompt',
	system: 'system_prompt',
	maxTokens: 'max_tokens',
	temperature: 'temperature',
};

interface SchemaProperty {
	type?: string;
	minimum?: number;
	maximum?: number;
}

function firstOf(props: Record<string, SchemaProperty>, names: string[]): string | undefined {
	return names.find(n => n in props);
}

function range(prop: SchemaProperty | undefined): { min?: number; max?: number } | undefined {
	if (!prop || (prop.minimum === undefined && prop.maximum === undefined)) {
		return undefined;
	}
	return { min: prop.minimum, max: prop.maximum };
}

/** Reads `GET /models/{owner}/{name}` → `latest_version.openapi_schema.components.schemas.Input.properties`. */
export function specFromModel(raw: unknown): InputSpec | undefined {
	const props = (raw as {
		latest_version?: { openapi_schema?: { components?: { schemas?: { Input?: { properties?: Record<string, SchemaProperty> } } } } };
	} | undefined)?.latest_version?.openapi_schema?.components?.schemas?.Input?.properties;
	if (!props || typeof props !== 'object') {
		return undefined;
	}
	const maxTokens = firstOf(props, ['max_tokens', 'max_new_tokens', 'max_completion_tokens', 'max_output_tokens']);
	const temperature = firstOf(props, ['temperature']);
	return {
		prompt: firstOf(props, ['prompt', 'input', 'text', 'question']) ?? 'prompt',
		system: firstOf(props, ['system_prompt', 'system', 'system_message']),
		maxTokens,
		maxTokensRange: maxTokens ? range(props[maxTokens]) : undefined,
		temperature,
		temperatureRange: temperature ? range(props[temperature]) : undefined,
	};
}

function clamp(value: number, r: { min?: number; max?: number } | undefined): number {
	if (!r) {
		return value;
	}
	return Math.min(r.max ?? Infinity, Math.max(r.min ?? -Infinity, value));
}

function textOf(message: ChatMessage): string {
	return message.content ?? '';
}

/**
 * Flattens the chat into one system string and one prompt string.
 * A lone user message is passed through untouched; longer histories become a labelled transcript
 * that ends with an open "Assistant:" turn.
 */
export function renderTranscript(messages: ChatMessage[]): { system: string; prompt: string } {
	const system = messages.filter(m => m.role === 'system').map(textOf).join('\n\n');
	const rest = messages.filter(m => m.role !== 'system');
	if (rest.length === 1 && rest[0].role === 'user') {
		return { system, prompt: rest[0].content };
	}
	const names = new Map<string, string>();
	const blocks: string[] = [];
	for (const m of rest) {
		if (m.role === 'user') {
			blocks.push(`User:\n${m.content}`);
		} else if (m.role === 'assistant') {
			for (const c of m.tool_calls ?? []) {
				names.set(c.id, c.function.name);
			}
			const text = [m.content ?? '', ...(m.tool_calls ?? []).map(renderToolCall)].filter(Boolean).join('\n');
			blocks.push(`Assistant:\n${text}`);
		} else {
			blocks.push(`User:\n${renderToolResult(m, names)}`);
		}
	}
	blocks.push('Assistant:');
	return { system, prompt: blocks.join('\n\n') };
}

/** Builds the `input` object for a prediction. Only sets fields the model's schema has. */
export function buildInput(request: ChatRequest, spec: InputSpec): Record<string, unknown> {
	const useTools = !!request.tools?.length && request.tool_choice !== 'none';
	const messages = request.messages.map((m, i) =>
		useTools && m.role === 'system' && i === request.messages.findIndex(x => x.role === 'system')
			? { ...m, content: `${m.content}\n\n${toolInstructions(request.tools!)}` }
			: m);
	if (useTools && !messages.some(m => m.role === 'system')) {
		messages.unshift({ role: 'system', content: toolInstructions(request.tools!) });
	}
	const { system, prompt } = renderTranscript(messages);
	const input: Record<string, unknown> = {};
	if (system && spec.system) {
		input[spec.system] = system;
		input[spec.prompt] = prompt;
	} else {
		input[spec.prompt] = system ? `${system}\n\n${prompt}` : prompt;
	}
	if (request.max_tokens !== undefined && spec.maxTokens) {
		input[spec.maxTokens] = Math.round(clamp(request.max_tokens, spec.maxTokensRange));
	}
	if (request.temperature !== undefined && spec.temperature) {
		input[spec.temperature] = clamp(request.temperature, spec.temperatureRange);
	}
	return input;
}
