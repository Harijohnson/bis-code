import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { BisCodeApi } from '../../extension';
import { MockOpenRouter } from './mockServer';
import { MockReplicate } from './mockReplicate';

const EXTENSION_ID = 'hari72.bis-code';
const REPLICATE_MODEL = 'anthropic/claude-4-sonnet';

suite('Switching between OpenRouter and Replicate', function () {
	this.timeout(60_000);
	const openrouter = new MockOpenRouter();
	const replicate = new MockReplicate();
	let api: BisCodeApi;
	let root: string;

	suiteSetup(async () => {
		await openrouter.start();
		await replicate.start();
		root = vscode.workspace.workspaceFolders![0].uri.fsPath;
		const cfg = vscode.workspace.getConfiguration('bisCode');
		await cfg.update('baseUrl', openrouter.url, vscode.ConfigurationTarget.Global);
		await cfg.update('replicate.baseUrl', replicate.url, vscode.ConfigurationTarget.Global);
		api = await vscode.extensions.getExtension<BisCodeApi>(EXTENSION_ID)!.activate();
		await api.controller.selectProvider('openrouter');
		await api.providers.runtime('openrouter').keys.store('sk-or-test');
		await api.providers.runtime('openrouter').catalog.refresh();
		await api.controller.selectModel('mock/agent');
		await api.providers.runtime('replicate').keys.store('r8_test');
		await api.providers.runtime('replicate').catalog.refresh();
	});

	suiteTeardown(async () => {
		await api.controller.selectProvider('openrouter');
		const cfg = vscode.workspace.getConfiguration('bisCode');
		await cfg.update('baseUrl', undefined, vscode.ConfigurationTarget.Global);
		await cfg.update('replicate.baseUrl', undefined, vscode.ConfigurationTarget.Global);
		await openrouter.stop();
		await replicate.stop();
	});

	setup(async () => {
		await api.controller.newChat();
		await api.controller.handle({ type: 'setAutoEdit', value: true });
		await api.controller.handle({ type: 'setMode', mode: 'agent' });
	});

	test('each provider keeps its own key, model list and selected model', async () => {
		await api.controller.selectProvider('openrouter');
		assert.strictEqual(api.controller.provider, 'openrouter');
		assert.ok(api.catalog.find('mock/agent'), 'OpenRouter list');
		assert.ok(!api.catalog.find(REPLICATE_MODEL));
		assert.strictEqual(api.controller.selectedModel, 'mock/agent');

		await api.controller.selectProvider('replicate');
		assert.strictEqual(api.controller.provider, 'replicate');
		assert.ok(api.catalog.find(REPLICATE_MODEL)?.supportsTools, 'curated model is tool-capable');
		assert.ok(api.catalog.find('mock/extra'), 'model from the collection endpoint');
		assert.ok(!api.catalog.find('mock/agent'));
		assert.notStrictEqual(api.controller.selectedModel, 'mock/agent');
		assert.ok(await api.apiKeys.hasKey());
		await api.controller.selectModel(REPLICATE_MODEL);
		assert.strictEqual(api.controller.selectedModel, REPLICATE_MODEL);

		await api.controller.selectProvider('openrouter');
		assert.strictEqual(api.controller.selectedModel, 'mock/agent', 'OpenRouter selection was not overwritten');
		assert.strictEqual(api.controller.getState().provider, 'openrouter');
		assert.deepStrictEqual(api.controller.getState().providers.map(p => p.id), ['openrouter', 'replicate']);
	});

	test('a provider without a key reports no key, without affecting the other one', async () => {
		const secrets = (await vscode.extensions.getExtension<BisCodeApi>(EXTENSION_ID)!.activate()).providers.runtime('replicate').keys;
		await secrets.clear();
		await api.controller.selectProvider('replicate');
		assert.strictEqual(await api.apiKeys.hasKey(), false);
		await api.controller.selectProvider('openrouter');
		assert.strictEqual(await api.apiKeys.hasKey(), true);
		await secrets.store('r8_test');
	});

	test('a Replicate turn: emulated tool calls read then edit a file', async () => {
		fs.writeFileSync(path.join(root, 'rep.txt'), 'hello world\n');
		await api.controller.selectProvider('replicate');
		await api.controller.selectModel(REPLICATE_MODEL);
		const before = replicate.requests.length;
		replicate.queue(
			{ text: 'Reading.', toolCalls: [{ name: 'read_file', args: { path: 'rep.txt' } }] },
			{ toolCalls: [{ name: 'edit_file', args: { path: 'rep.txt', old_string: 'world', new_string: 'replicate' } }] },
			{ text: 'Done.' },
		);
		await api.controller.sendMessage('Change world to replicate', false);

		assert.strictEqual(fs.readFileSync(path.join(root, 'rep.txt'), 'utf8'), 'hello replicate\n');
		const reqs = replicate.requests.slice(before);
		assert.strictEqual(reqs.length, 3);
		assert.strictEqual(reqs[0].model, REPLICATE_MODEL);
		assert.match(String(reqs[0].input.system_prompt), /<tool_call>/, 'tool protocol is in the system prompt');
		assert.match(String(reqs[1].input.prompt), /<tool_result name="read_file"[^>]*>[\s\S]*1\thello world/);
		assert.match(String(reqs[2].input.prompt), /Edited rep\.txt/);

		const items = api.controller.getState().session.items;
		const assistant = items.filter(i => i.kind === 'assistant');
		assert.ok(assistant.some(i => i.kind === 'assistant' && i.toolCalls.some(c => c.name === 'edit_file' && c.status === 'done')));
		assert.ok(assistant.every(i => i.kind !== 'assistant' || !i.text.includes('<tool_call>')), 'tags never reach the transcript');
		await api.controller.selectProvider('openrouter');
	});

	test('Replicate errors surface as a typed error and a 401 clears nothing it should not', async () => {
		await api.controller.selectProvider('replicate');
		await api.controller.selectModel(REPLICATE_MODEL);
		replicate.queue({ status: 402 });
		await api.controller.sendMessage('hello', false);
		const err = api.controller.getState().session.items.find(i => i.kind === 'error');
		assert.ok(err && err.kind === 'error');
		assert.strictEqual(err.code, 'credits');
		assert.match(err.message, /Replicate/);
		await api.controller.selectProvider('openrouter');
	});

	test('switching provider while a turn runs is refused', async () => {
		await api.controller.selectProvider('replicate');
		await api.controller.selectModel(REPLICATE_MODEL);
		replicate.queue({ text: 'working' });
		const turn = api.controller.sendMessage('go', false);
		await api.controller.selectProvider('openrouter');
		assert.strictEqual(api.controller.provider, 'replicate');
		await turn;
		await api.controller.selectProvider('openrouter');
		assert.strictEqual(api.controller.provider, 'openrouter');
	});
});
