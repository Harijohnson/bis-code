import type { ErrorCode, ModelInfo, Usage } from '../shared/protocol';

// Provider-neutral types shared by every LLM backend (OpenRouter, Replicate, ...).
// The agent loop only speaks these.

export type ProviderId = 'openrouter' | 'replicate';

export const PROVIDER_IDS: readonly ProviderId[] = ['openrouter', 'replicate'];

export function isProviderId(value: unknown): value is ProviderId {
	return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value);
}

export interface ToolCall {
	id: string;
	type: 'function';
	function: { name: string; arguments: string };
}

/** Reasoning detail block (OpenRouter passes these back so providers can continue reasoning across tool calls). */
export type ReasoningDetail = Record<string, unknown> & { type: string };

export type ChatMessage =
	| { role: 'system'; content: string }
	| { role: 'user'; content: string }
	| { role: 'assistant'; content: string | null; tool_calls?: ToolCall[]; reasoning_details?: ReasoningDetail[] }
	| { role: 'tool'; tool_call_id: string; content: string };

export interface JsonSchema {
	type: 'object';
	properties: Record<string, { type: string; description?: string; items?: { type: string }; enum?: string[] }>;
	required?: string[];
	additionalProperties?: boolean;
}

export interface ToolDefinition {
	type: 'function';
	function: { name: string; description: string; parameters: JsonSchema };
}

export interface ChatRequest {
	model: string;
	messages: ChatMessage[];
	tools?: ToolDefinition[];
	tool_choice?: 'auto' | 'none';
	max_tokens?: number;
	temperature?: number;
	/** OpenRouter only; other providers ignore it. */
	transforms?: string[];
}

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'error' | 'content_filter' | (string & {});

export type StreamEvent =
	| { type: 'text'; text: string }
	| { type: 'reasoning'; text: string }
	| { type: 'toolCallStart'; index: number; id: string; name: string }
	| {
		type: 'done';
		finishReason: FinishReason | undefined;
		toolCalls: ToolCall[];
		usage?: Usage;
		model?: string;
		reasoningDetails?: ReasoningDetail[];
	};

export type ProviderErrorCode = ErrorCode | 'aborted';

export class ProviderError extends Error {
	/** From a `Retry-After` header, when the server sent one. */
	retryAfterMs?: number;

	constructor(
		readonly code: ProviderErrorCode,
		message: string,
		readonly status?: number,
		readonly retryable = false,
	) {
		super(message);
		this.name = 'ProviderError';
	}
}

export function isAbortError(err: unknown): boolean {
	return err instanceof ProviderError
		? err.code === 'aborted'
		: err instanceof Error && (err.name === 'AbortError' || err.name === 'CanceledError');
}

export interface KeyInfo {
	/** Account or key label shown after connecting. */
	label?: string;
	usage?: number;
	limit?: number | null;
	isFreeTier?: boolean;
}

export type KeyValidation =
	| { ok: true; info: KeyInfo }
	| { ok: false; reason: 'invalid' | 'network'; message: string };

/** What the agent loop needs from a provider's HTTP client. */
export interface LlmClient {
	/** Throws ProviderError (code `aborted` when the signal fires). */
	chatStream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent>;
	/** Non-streaming completion (used for compaction summaries). */
	chat(request: ChatRequest, signal?: AbortSignal): Promise<{ content: string; usage?: Usage }>;
}

/** The API-key surface the controller uses. Implemented by ApiKeyManager and by the active-provider facade. */
export interface KeyProvider {
	getKey(): Promise<string | undefined>;
	hasKey(): Promise<boolean>;
	promptAndStore(): Promise<boolean>;
	store(key: string): Promise<void>;
	clear(): Promise<void>;
	invalidate(): void;
	readonly onDidChange: (listener: () => void) => { dispose(): void };
}

/** The model-list surface used by the UI. Implemented by ModelCatalog and by the active-provider facade. */
export interface CatalogView {
	readonly models: ModelInfo[];
	readonly stale: boolean;
	readonly error: string | undefined;
	readonly loading: boolean;
	onDidChange(listener: () => void): { dispose(): void };
	refresh(): Promise<void>;
	find(id: string | undefined): ModelInfo | undefined;
}

/** Display strings and links that differ per provider. */
export interface ProviderInfo {
	id: ProviderId;
	label: string;
	/** Where the user creates an API key. */
	keyUrl: string;
	/** Where the user adds credit. */
	creditsUrl: string;
	keyPlaceholder: string;
}

export const PROVIDER_INFO: Record<ProviderId, ProviderInfo> = {
	openrouter: {
		id: 'openrouter',
		label: 'OpenRouter',
		keyUrl: 'https://openrouter.ai/keys',
		creditsUrl: 'https://openrouter.ai/credits',
		keyPlaceholder: 'sk-or-v1-...',
	},
	replicate: {
		id: 'replicate',
		label: 'Replicate',
		keyUrl: 'https://replicate.com/account/api-tokens',
		creditsUrl: 'https://replicate.com/account/billing',
		keyPlaceholder: 'r8_...',
	},
};
