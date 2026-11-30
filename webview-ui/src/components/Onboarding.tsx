import { post } from '../vscodeApi';
import { Codicon, ExternalLink, useProvider } from './common';

/** Lets the user pick which provider to connect. Hidden when there is only one. */
export function ProviderTabs() {
	const { current, all } = useProvider();
	if (all.length < 2) {
		return null;
	}
	return (
		<div className="provider-tabs" role="tablist" aria-label="Provider">
			{all.map(p => (
				<button
					key={p.id}
					type="button"
					role="tab"
					aria-selected={p.id === current.id}
					className={`provider-tab${p.id === current.id ? ' active' : ''}`}
					onClick={() => post({ type: 'selectProvider', provider: p.id })}
				>
					{p.label}
				</button>
			))}
		</div>
	);
}

function hostOf(url: string): string {
	return url.replace(/^https?:\/\//, '');
}

/** "Connect <provider>" card. The key itself is entered in a native VS Code input box, never here. */
export function ConnectCard({ message }: { message?: string }) {
	const { current } = useProvider();
	const replicate = current.id === 'replicate';
	return (
		<div className="connect-card">
			<ProviderTabs />
			<div className="connect-icon"><Codicon name="key" /></div>
			<h2>Connect {current.label}</h2>
			{message && <p className="connect-error">{message}</p>}
			<p>
				{replicate
					? 'Use your own Replicate API token to run Claude, GPT, Llama, DeepSeek and other models. Replicate has no native tool calling, so tool use is emulated through the prompt and can vary by model.'
					: 'bis-code runs on OpenRouter, so one API key gives you hundreds of models from Anthropic, OpenAI, Google and others.'}
			</p>
			<ol>
				<li>Create {replicate ? 'a token' : 'a key'} at <ExternalLink href={current.keyUrl}>{hostOf(current.keyUrl)}</ExternalLink>.</li>
				<li>Click <b>Set API key</b> and paste it. It is stored in your OS keychain.</li>
			</ol>
			<button type="button" className="primary" onClick={() => post({ type: 'requestApiKey' })}>Set API key</button>
		</div>
	);
}

export function Onboarding() {
	return (
		<div className="onboarding">
			<ConnectCard />
		</div>
	);
}
