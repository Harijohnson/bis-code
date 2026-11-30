import * as vscode from 'vscode';
import type { CatalogView } from '../providers/types';
import { formatPrice, modelLabel } from '../shared/format';

/** Shows the current model; clicking it opens the model picker. */
export class ModelStatusBar implements vscode.Disposable {
	private readonly item = vscode.window.createStatusBarItem('bisCode.model', vscode.StatusBarAlignment.Right, 100);

	constructor(private readonly catalog: CatalogView) {
		this.item.name = 'bis-code model';
		this.item.command = 'bisCode.selectModel';
	}

	update(modelId: string | undefined, providerLabel = 'OpenRouter'): void {
		const model = this.catalog.find(modelId);
		this.item.text = `$(sparkle) ${providerLabel} · ${modelLabel(modelId, this.catalog.models)}`;
		this.item.tooltip = model
			? `bis-code: ${model.name}\n${model.id}\n${formatPrice(model)}${model.supportsTools ? '' : '\n⚠ No tool support (Chat mode only)'}`
			: `bis-code: click to select a ${providerLabel} model`;
		this.item.show();
	}

	dispose(): void {
		this.item.dispose();
	}
}
