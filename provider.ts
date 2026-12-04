/**
 * The native CPA provider: one provider id, three wire protocols, and a model
 * list that is exactly what the current key may call.
 *
 * The key is pi's own `cpa` credential in auth.json, saved by the `/cpa` panel
 * or by `/login cpa`. A key still in `cpa.json` (pi-cpa 0.2.3 or earlier, kept
 * only when the move into the credential store failed) is the fallback.
 */

import type { Model, Provider } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { PROVIDER_ID, PROVIDER_NAME, resolveEndpoint, settingsPath, type CpaApi, type CpaCatalog, type CpaSettings } from "./config.ts";
import { registeredSpecs, toModel } from "./catalog.ts";

export interface CpaProviderDeps {
	settings(): CpaSettings;
	catalog(): CpaCatalog | undefined;
}

/** The models pi will register right now (selected ∩ key-scoped catalog). */
export function cpaModels(deps: CpaProviderDeps): Model<CpaApi>[] {
	const endpoint = resolveEndpoint(deps.settings().endpoint);
	return registeredSpecs(deps.settings(), deps.catalog()).map((spec) => toModel(spec, endpoint));
}

export function createCpaProvider(deps: CpaProviderDeps): Provider<CpaApi> {
	const endpoint = resolveEndpoint(deps.settings().endpoint);
	return createProvider({
		id: PROVIDER_ID,
		name: PROVIDER_NAME,
		baseUrl: `${endpoint}/v1`,
		auth: {
			apiKey: {
				name: "CPA API key",
				/** `/login cpa`: pi asks for the key and stores what comes back in auth.json. */
				async login(interaction) {
					interaction.signal.throwIfAborted();
					const entered = (await interaction.prompt({ type: "secret", message: "Enter CPA API key" })).trim();
					interaction.signal.throwIfAborted();
					if (!entered) throw new Error("no key entered");
					return { type: "api_key", key: entered };
				},
				async resolve({ credential }) {
					const stored = credential?.key?.trim();
					const key = stored || deps.settings().apiKey?.trim();
					if (!key) return undefined;
					// Never put the key itself in a label: status surfaces print this.
					return { auth: { apiKey: key }, source: stored ? "stored credential" : settingsPath() };
				},
			},
		},
		models: cpaModels(deps),
		api: {
			"openai-completions": openAICompletionsApi(),
			"openai-responses": openAIResponsesApi(),
			"anthropic-messages": anthropicMessagesApi(),
		},
	});
}
