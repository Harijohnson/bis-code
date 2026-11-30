import type { ModelInfo } from '../shared/protocol';

export const REPLICATE_MODEL_CACHE_KEY = 'bisCode.modelCache.replicate';

interface Curated {
	id: string;
	name: string;
	description: string;
	contextLength: number;
	maxCompletionTokens: number;
	vision?: boolean;
	reasoning?: boolean;
}

/**
 * Chat-capable models on Replicate that bis-code is tuned for. Replicate has no per-model capability
 * metadata, so this table supplies context sizes and flags. All of them run tools through the
 * prompt-based protocol in toolProtocol.ts. Any other `owner/name` can still be typed into the picker.
 */
const CURATED: Curated[] = [
	{ id: 'anthropic/claude-4-sonnet', name: 'Anthropic: Claude 4 Sonnet', description: 'Strong general coding model.', contextLength: 200_000, maxCompletionTokens: 64_000, vision: true },
	{ id: 'anthropic/claude-3.7-sonnet', name: 'Anthropic: Claude 3.7 Sonnet', description: 'Hybrid reasoning model with strong coding.', contextLength: 200_000, maxCompletionTokens: 64_000, vision: true },
	{ id: 'anthropic/claude-3.5-haiku', name: 'Anthropic: Claude 3.5 Haiku', description: 'Fast and inexpensive.', contextLength: 200_000, maxCompletionTokens: 8192, vision: true },
	{ id: 'openai/gpt-5', name: 'OpenAI: GPT-5', description: 'OpenAI flagship reasoning model.', contextLength: 400_000, maxCompletionTokens: 128_000, vision: true, reasoning: true },
	{ id: 'openai/gpt-4.1', name: 'OpenAI: GPT-4.1', description: 'Long-context coding model.', contextLength: 1_000_000, maxCompletionTokens: 32_768, vision: true },
	{ id: 'openai/gpt-4o', name: 'OpenAI: GPT-4o', description: 'Fast multimodal model.', contextLength: 128_000, maxCompletionTokens: 16_384, vision: true },
	{ id: 'google/gemini-2.5-flash', name: 'Google: Gemini 2.5 Flash', description: 'Fast, very long context.', contextLength: 1_000_000, maxCompletionTokens: 65_536, vision: true, reasoning: true },
	{ id: 'meta/meta-llama-3.1-405b-instruct', name: 'Meta: Llama 3.1 405B Instruct', description: 'Largest open Llama 3.1.', contextLength: 128_000, maxCompletionTokens: 8192 },
	{ id: 'deepseek-ai/deepseek-v3', name: 'DeepSeek: DeepSeek V3', description: 'Strong open model for code.', contextLength: 64_000, maxCompletionTokens: 8192 },
	{ id: 'deepseek-ai/deepseek-r1', name: 'DeepSeek: DeepSeek R1', description: 'Open reasoning model.', contextLength: 64_000, maxCompletionTokens: 8192, reasoning: true },
];

function fromCurated(c: Curated): ModelInfo {
	return {
		id: c.id,
		name: c.name,
		description: c.description,
		provider: c.id.slice(0, c.id.indexOf('/')),
		contextLength: c.contextLength,
		// Replicate bills per model and metric, not per token in a uniform way, so no price is claimed.
		promptPrice: -1,
		completionPrice: -1,
		inputModalities: c.vision ? ['text', 'image'] : ['text'],
		supportedParameters: ['max_tokens', 'temperature'],
		maxCompletionTokens: c.maxCompletionTokens,
		supportsTools: true,
		supportsVision: !!c.vision,
		supportsReasoning: !!c.reasoning,
		isFree: false,
	};
}

interface RawCollectionModel {
	owner?: string;
	name?: string;
	description?: string | null;
}

/**
 * Merges the curated list with models from Replicate's collection (when it could be fetched).
 * Collection-only models have unknown capabilities, so they are not marked tool-capable and the
 * picker's "Tool-capable only" filter hides them until the user opts in.
 */
export function normalizeReplicateModels(raw: unknown): ModelInfo[] {
	const models = new Map<string, ModelInfo>(CURATED.map(c => [c.id, fromCurated(c)]));
	const collection = (raw as { collection?: RawCollectionModel[] } | undefined)?.collection;
	for (const m of Array.isArray(collection) ? collection : []) {
		if (!m || typeof m.owner !== 'string' || typeof m.name !== 'string' || !m.owner || !m.name) {
			continue;
		}
		const id = `${m.owner}/${m.name}`;
		if (models.has(id)) {
			continue;
		}
		const description = typeof m.description === 'string' ? m.description : '';
		models.set(id, {
			id,
			name: `${m.owner}: ${m.name}`,
			description: description.length > 300 ? description.slice(0, 297) + '…' : description,
			provider: m.owner,
			contextLength: 0,
			promptPrice: -1,
			completionPrice: -1,
			inputModalities: ['text'],
			supportedParameters: [],
			supportsTools: false,
			supportsVision: false,
			supportsReasoning: false,
			isFree: false,
		});
	}
	return [...models.values()];
}
