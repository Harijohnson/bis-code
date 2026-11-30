import * as vscode from 'vscode';
import type { KeyInfo, KeyProvider, KeyValidation, ProviderId, ProviderInfo } from '../providers/types';
import { PROVIDER_INFO } from '../providers/types';

/** SecretStorage entry per provider. The OpenRouter name predates multi-provider support; keep it so stored keys survive. */
export const SECRET_KEYS: Record<ProviderId, string> = {
	openrouter: 'bisCode.openRouterApiKey',
	replicate: 'bisCode.replicateApiToken',
};
export const SECRET_KEY = SECRET_KEYS.openrouter;

function describeConnection(provider: ProviderInfo, info: KeyInfo): string {
	if (provider.id === 'openrouter') {
		const { usage, limit } = info;
		const credit = typeof limit === 'number' ? ` Credit used: $${(usage ?? 0).toFixed(2)} of $${limit.toFixed(2)}.` : '';
		return `bis-code is connected to OpenRouter.${credit}`;
	}
	return `bis-code is connected to ${provider.label}${info.label ? ` as ${info.label}` : ''}.`;
}

/**
 * Resolves one provider's key (first match wins):
 * 1. `.env` in the extension root, Development mode only (never stored)
 * 2. SecretStorage
 * 3. nothing → onboarding
 *
 * The key never leaves the extension host. There is one manager per provider.
 */
export class ApiKeyManager implements vscode.Disposable, KeyProvider {
	private readonly secretKey: string;
	private cached: string | undefined;
	private loaded = false;
	/** Set when the .env key got a 401 or the user cleared keys during development. */
	private envDisabled = false;
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChange = this.emitter.event;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly secrets: vscode.SecretStorage,
		/** Key from the dev `.env` (Development mode only). */
		private readonly devKey: string | undefined,
		private readonly validate: (key: string) => Promise<KeyValidation>,
		private readonly provider: ProviderInfo = PROVIDER_INFO.openrouter,
	) {
		this.secretKey = SECRET_KEYS[provider.id];
		// Keeps every open window in sync.
		this.disposables.push(secrets.onDidChange(e => {
			if (e.key === this.secretKey) {
				this.loaded = false;
				this.cached = undefined;
				this.emitter.fire();
			}
		}));
	}

	async getKey(): Promise<string | undefined> {
		if (this.devKey && !this.envDisabled) {
			return this.devKey;
		}
		if (!this.loaded) {
			this.cached = await this.secrets.get(this.secretKey);
			this.loaded = true;
		}
		return this.cached;
	}

	async hasKey(): Promise<boolean> {
		return !!(await this.getKey());
	}

	/** Asks for a key with a native password box, validates it against the provider, then stores it. */
	async promptAndStore(): Promise<boolean> {
		const { label, keyUrl, keyPlaceholder } = this.provider;
		let prompt = `Paste your ${label} API key. Create one at ${keyUrl}`;
		while (true) {
			const input = await vscode.window.showInputBox({
				title: `bis-code: ${label} API key`,
				prompt,
				password: true,
				ignoreFocusOut: true,
				placeHolder: keyPlaceholder,
				validateInput: v => (v.trim() ? undefined : 'Enter an API key'),
			});
			if (input === undefined) {
				return false;
			}
			const key = input.trim();
			const result = await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: `Checking ${label} API key…` },
				() => this.validate(key),
			);
			if (result.ok) {
				await this.store(key);
				vscode.window.showInformationMessage(describeConnection(this.provider, result.info));
				return true;
			}
			if (result.reason === 'invalid') {
				prompt = `${label} rejected that key (invalid key). Paste a different key.`;
				continue;
			}
			const choice = await vscode.window.showWarningMessage(
				`Couldn't verify the key: ${result.message}`,
				{ modal: true, detail: 'You can save it anyway and it will be checked on the next request.' },
				'Save Anyway', 'Try Again',
			);
			if (choice === 'Save Anyway') {
				await this.store(key);
				return true;
			}
			if (choice !== 'Try Again') {
				return false;
			}
		}
	}

	async store(key: string): Promise<void> {
		this.envDisabled = true;
		await this.secrets.store(this.secretKey, key);
		this.cached = key;
		this.loaded = true;
		this.emitter.fire();
	}

	async clear(): Promise<void> {
		this.envDisabled = true;
		await this.secrets.delete(this.secretKey);
		this.cached = undefined;
		this.loaded = true;
		this.emitter.fire();
	}

	/** Called on a 401: forget the key in memory so onboarding shows, without touching storage. */
	invalidate(): void {
		if (this.devKey && !this.envDisabled) {
			this.envDisabled = true;
		} else {
			this.cached = undefined;
			this.loaded = true;
		}
		this.emitter.fire();
	}

	dispose(): void {
		this.emitter.dispose();
		for (const d of this.disposables) {
			d.dispose();
		}
	}
}
