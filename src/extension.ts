import * as vscode from 'vscode';
import { ChatController } from './agent/controller';
import { PermissionGate } from './agent/permissions';
import { ProjectMap } from './agent/projectMap';
import { SessionManager } from './agent/session';
import { loadDevEnv } from './config/devEnv';
import { Settings } from './config/settings';
import { ProviderHub } from './providers/hub';
import { PROVIDER_INFO, type CatalogView, type KeyProvider } from './providers/types';
import { DiffPreviewProvider } from './tools/diffPreview';
import { createToolRegistry } from './tools/registry';
import { pickModel } from './ui/modelQuickPick';
import { ModelStatusBar } from './ui/statusBar';
import { ChatViewProvider } from './webview/ChatViewProvider';

/** Returned from activate() so integration tests can drive the extension. */
export interface BisCodeApi {
	controller: ChatController;
	/** Key manager and model catalog of whichever provider is active. */
	apiKeys: KeyProvider;
	catalog: CatalogView;
	providers: ProviderHub;
}

let controller: ChatController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<BisCodeApi> {
	const devEnv = loadDevEnv(context);
	const settings = new Settings(devEnv);

	// Keys only ever live here, in the extension host. Each provider has its own client, key and model list.
	const providers = new ProviderHub(context, settings, devEnv);
	const { apiKeys, client, catalog } = providers;
	providers.init();

	const sessions = new SessionManager(vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'sessions'));
	await sessions.init();

	// Built in the background for every newly opened project, then kept current.
	const projectMap = new ProjectMap(context.storageUri, settings);
	void projectMap.init();

	const diff = new DiffPreviewProvider();
	controller = new ChatController({
		context, settings, providers, apiKeys, client, catalog, sessions, diff, projectMap,
		gate: new PermissionGate(),
		registry: createToolRegistry(),
	});
	await controller.init();
	const chat = controller;

	const provider = new ChatViewProvider(context.extensionUri, chat);
	const statusBar = new ModelStatusBar(catalog);
	const updateStatusBar = () => statusBar.update(chat.selectedModel, providers.info.label);
	updateStatusBar();

	const selectModel = async () => {
		const id = await pickModel(catalog, chat.selectedModel, chat.recentModels, settings.showOnlyToolModels, providers.info.label);
		if (id) {
			await chat.selectModel(id);
		}
	};

	const selectProvider = async () => {
		const items = providers.list().map(p => ({
			label: `${p.id === providers.active ? '$(check) ' : ''}${p.label}`,
			description: p.id === providers.active ? 'active' : undefined,
			detail: p.id === 'replicate' ? 'Open and hosted models. Tools are emulated through the prompt.' : 'Hundreds of models through one API, with native tool calling.',
			id: p.id,
		}));
		const picked = await vscode.window.showQuickPick(items, { title: 'bis-code: Select provider', placeHolder: 'Choose the LLM provider to use' });
		if (picked) {
			await chat.selectProvider(picked.id);
		}
	};

	const setKeyFor = (id: keyof typeof PROVIDER_INFO) => async () => {
		const ok = await providers.runtime(id).keys.promptAndStore();
		if (ok && id !== providers.active) {
			const choice = await vscode.window.showInformationMessage(`bis-code: ${PROVIDER_INFO[id].label} is connected. Switch to it now?`, 'Switch');
			if (choice === 'Switch') {
				await chat.selectProvider(id);
			}
		}
	};

	context.subscriptions.push(
		providers,
		diff,
		statusBar,
		projectMap,
		{ dispose: () => void chat.dispose() },
		vscode.workspace.registerTextDocumentContentProvider(DiffPreviewProvider.scheme, diff),
		vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider),
		chat.onDidChangeModel(updateStatusBar),

		vscode.commands.registerCommand('bisCode.focus', () => provider.reveal()),
		vscode.commands.registerCommand('bisCode.newChat', async () => {
			await provider.reveal();
			await chat.newChat();
		}),
		vscode.commands.registerCommand('bisCode.selectModel', selectModel),
		vscode.commands.registerCommand('bisCode.selectProvider', selectProvider),
		vscode.commands.registerCommand('bisCode.setApiKey', () => apiKeys.promptAndStore()),
		vscode.commands.registerCommand('bisCode.setOpenRouterApiKey', setKeyFor('openrouter')),
		vscode.commands.registerCommand('bisCode.setReplicateApiKey', setKeyFor('replicate')),
		vscode.commands.registerCommand('bisCode.clearApiKey', () => chat.clearApiKey()),
		vscode.commands.registerCommand('bisCode.refreshModels', async () => {
			await catalog.refresh();
			if (catalog.error) {
				vscode.window.showErrorMessage(`bis-code: ${catalog.error}`);
			} else {
				vscode.window.showInformationMessage(`bis-code: loaded ${catalog.models.length} models.`);
			}
		}),
		vscode.commands.registerCommand('bisCode.addSelectionToChat', async () => {
			if (!chat.addSelectionToComposer()) {
				vscode.window.showInformationMessage('bis-code: select some code first.');
				return;
			}
			await provider.reveal();
		}),
		vscode.commands.registerCommand('bisCode.stop', () => chat.stop()),
		vscode.commands.registerCommand('bisCode.showProjectMap', () => projectMap.show()),
	);

	return { controller: chat, apiKeys, catalog, providers };
}

export async function deactivate(): Promise<void> {
	await controller?.dispose();
	controller = undefined;
}
