/**
 * The native CPA provider: one provider id, three wire protocols, and a model
 * list that is exactly what the current key may call.
 *
 * Auth resolution reads the key the `/cpa` panel saved. A key stored through
 * pi's own `/login cpa` also works (it wins), so nothing breaks for someone who
 * prefers the native credential flow — the panel is just the guided path.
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
