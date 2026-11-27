import { describe, expect, it } from "vitest";
import { createCpaProvider } from "../provider.ts";
import type { CpaCatalog, CpaSettings } from "../config.ts";

const catalog: CpaCatalog = {
	fetchedAt: 1,
	models: [
		{ id: "claude-opus-5-5", ownedBy: "anthropic" },
		{ id: "gpt-6.2-astra", ownedBy: "openai" },
		{ id: "gpt-image-2.5", ownedBy: "openai" },
	],
};

function provider(settings: CpaSettings) {
	return createCpaProvider({ settings: () => settings, catalog: () => settings.catalog });
}

describe("createCpaProvider", () => {
	it("registers the selected models only", () => {
		const p = provider({
			endpoint: "https://cpa.c2ph.com",
			apiKey: "sk-test",
			models: [{ id: "claude-opus-5-5" }, { id: "gpt-6.2-astra" }, { id: "gpt-image-2.5" }],
			catalog,
		});
		expect(p.id).toBe("cpa");
		expect(p.getModels().map((model) => model.id)).toEqual(["claude-opus-5-5", "gpt-6.2-astra"]);
		expect(p.getModels().map((model) => model.api)).toEqual(["anthropic-messages", "openai-responses"]);
		expect(p.getModels().map((model) => model.baseUrl)).toEqual([
			"https://cpa.c2ph.com",
			"https://cpa.c2ph.com/v1",
		]);
	});

	it("registers nothing before the first catalog read", () => {
		expect(provider({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-test" }).getModels()).toEqual([]);
	});

	it("resolves the stored panel key and reports no key as unconfigured", async () => {
		const configured = provider({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-test", catalog });
		const auth = await configured.auth.apiKey?.resolve({} as never);
		expect(auth?.auth).toEqual({ apiKey: "sk-test" });

		const empty = provider({ endpoint: "https://cpa.c2ph.com", catalog });
		expect(await empty.auth.apiKey?.resolve({} as never)).toBeUndefined();
	});

	it("prefers a credential stored by pi's own login", async () => {
		const p = provider({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-panel", catalog });
		const auth = await p.auth.apiKey?.resolve({ credential: { type: "api_key", key: "sk-login" } } as never);
		expect(auth?.auth).toEqual({ apiKey: "sk-login" });
		expect(auth?.source).toBe("stored credential");
	});
});
