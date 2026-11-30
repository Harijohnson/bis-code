import * as vscode from 'vscode';
import { ApiKeyManager } from '../config/apiKeyManager';
import type { DevEnv } from '../config/devEnv';
import type { Settings } from '../config/settings';
import { OpenRouterClient } from '../openrouter/client';
import { ModelCatalog } from '../openrouter/models';
import { ReplicateClient } from '../replicate/client';
import { normalizeReplicateModels, REPLICATE_MODEL_CACHE_KEY } from '../replicate/models';
import type { ModelInfo, Usage } from '../shared/protocol';
import {
	isProviderId, PROVIDER_IDS, PROVIDER_INFO,
	type CatalogView, type ChatRequest, type KeyProvider, type LlmClient, type ProviderId, type ProviderInfo, type StreamEvent,
} from './types';

const ACTIVE_PROVIDER_KEY = 'bisCode.provider';

/** Everything that belongs to one provider. */
export interface ProviderRuntime {
	info: ProviderInfo;
	client: LlmClient;
	keys: ApiKeyManager;
	catalog: ModelCatalog;
}

/** Each provider keeps its own selected model and recents. OpenRouter keeps its original keys so nothing is lost on upgrade. */
export function selectedModelKey(provider: ProviderId): string {
	return provider === 'openrouter' ? 'bisCode.selectedModel' : `bisCode.selectedModel.${provider}`;
}

export function recentModelsKey(provider: ProviderId): string {
	return provider === 'openrouter' ? 'bisCode.recentModels' : `bisCode.recentModels.${provider}`;
}

class Listeners {
	private readonly set = new Set<() => void>();

	add(listener: () => void): { dispose(): void } {
		this.set.add(listener);
		return { dispose: () => this.set.delete(listener) };
	}

	fire(): void {
		for (const l of [...this.set]) {
			l();
		}
	}
}

/**
 * Owns one client, key manager and model catalog per provider, and exposes the *active* one through
 * facades with the same shape. Everything downstream (agent loop, controller, status bar) talks to
 * the facades, so switching providers needs no changes there.
 */
export class ProviderHub implements vscode.Disposable {
	private readonly runtimes: Record<ProviderId, ProviderRuntime>;
	private readonly initialized = new Set<ProviderId>();
	private readonly providerListeners = new Listeners();
	private readonly keyListeners = new Listeners();
	private readonly catalogListeners = new Listeners();
	private readonly disposables: vscode.Disposable[] = [];

	/** Facades for the active provider. */
	readonly client: LlmClient;
	readonly apiKeys: KeyProvider;
	readonly catalog: CatalogView;

	constructor(private readonly context: vscode.ExtensionContext, private readonly settings: Settings, devEnv: DevEnv) {
		const openrouterClient = new OpenRouterClient({
			getKey: () => this.runtimes.openrouter.keys.getKey(),
			getBaseUrl: () => settings.baseUrl,
		});
		const replicateClient = new ReplicateClient({
			getKey: () => this.runtimes.replicate.keys.getKey(),
			getBaseUrl: () => settings.replicateBaseUrl,
		});
		this.runtimes = {
			openrouter: {
				info: PROVIDER_INFO.openrouter,
				client: openrouterClient,
				keys: new ApiKeyManager(context.secrets, devEnv.apiKey, key => openrouterClient.validateKey(key), PROVIDER_INFO.openrouter),
				catalog: new ModelCatalog(context.globalState, () => openrouterClient.fetchModels(), () => settings.baseUrl),
			},
			replicate: {
				info: PROVIDER_INFO.replicate,
				client: replicateClient,
				keys: new ApiKeyManager(context.secrets, devEnv.replicateApiKey, key => replicateClient.validateKey(key), PROVIDER_INFO.replicate),
				catalog: new ModelCatalog(
					context.globalState, () => replicateClient.fetchModels(), () => settings.replicateBaseUrl, Date.now,
					{ normalize: normalizeReplicateModels, cacheKey: REPLICATE_MODEL_CACHE_KEY, label: 'Replicate' },
				),
			},
		};

		for (const id of PROVIDER_IDS) {
			const rt = this.runtimes[id];
			this.disposables.push(
				rt.keys,
				rt.keys.onDidChange(() => this.active === id && this.keyListeners.fire()),
				rt.catalog.onDidChange(() => this.active === id && this.catalogListeners.fire()),
			);
		}

		const hub = this;
		this.client = {
			chatStream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
				return hub.current.client.chatStream(request, signal);
			},
			chat(request: ChatRequest, signal?: AbortSignal): Promise<{ content: string; usage?: Usage }> {
				return hub.current.client.chat(request, signal);
			},
		};
		this.apiKeys = {
			getKey: () => this.current.keys.getKey(),
			hasKey: () => this.current.keys.hasKey(),
			promptAndStore: () => this.current.keys.promptAndStore(),
			store: key => this.current.keys.store(key),
			clear: () => this.current.keys.clear(),
			invalidate: () => this.current.keys.invalidate(),
			onDidChange: listener => this.keyListeners.add(listener),
		};
		this.catalog = {
			get models(): ModelInfo[] { return hub.current.catalog.models; },
			get stale(): boolean { return hub.current.catalog.stale; },
			get error(): string | undefined { return hub.current.catalog.error; },
			get loading(): boolean { return hub.current.catalog.loading; },
			onDidChange: listener => this.catalogListeners.add(listener),
			refresh: () => this.current.catalog.refresh(),
			find: id => this.current.catalog.find(id),
		};
	}

	/** Loads the active provider's model list (cached, refreshed when stale). The other one loads on first use. */
	init(): void {
		this.ensureInit(this.active);
	}

	private ensureInit(id: ProviderId): void {
		if (!this.initialized.has(id)) {
			this.initialized.add(id);
			this.runtimes[id].catalog.init();
		}
	}

	get active(): ProviderId {
		const stored = this.context.globalState.get<string>(ACTIVE_PROVIDER_KEY);
		return isProviderId(stored) ? stored : this.settings.provider;
	}

	get info(): ProviderInfo {
		return PROVIDER_INFO[this.active];
	}

	list(): ProviderInfo[] {
		return PROVIDER_IDS.map(id => PROVIDER_INFO[id]);
	}

	/** The runtime for the active provider. */
	get current(): ProviderRuntime {
		return this.runtimes[this.active];
	}

	runtime(id: ProviderId): ProviderRuntime {
		return this.runtimes[id];
	}

	onDidChangeProvider(listener: () => void): { dispose(): void } {
		return this.providerListeners.add(listener);
	}

	async setActive(id: ProviderId): Promise<void> {
		if (id === this.active) {
			return;
		}
		await this.context.globalState.update(ACTIVE_PROVIDER_KEY, id);
		this.ensureInit(id);
		this.providerListeners.fire();
		this.keyListeners.fire();
		this.catalogListeners.fire();
	}

	dispose(): void {
		for (const d of this.disposables) {
			d.dispose();
		}
	}
}
