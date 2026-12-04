import { describe, expect, it, vi } from "vitest";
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

function interaction(prompt: (request: unknown) => Promise<string>, signal = new AbortController().signal) {
	return { signal, prompt, notify: vi.fn() } as never;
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

	it("resolves a legacy key from cpa.json and reports no key as unconfigured", async () => {
		const configured = provider({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-legacy", catalog });
		const auth = await configured.auth.apiKey?.resolve({} as never);
		expect(auth?.auth).toEqual({ apiKey: "sk-legacy" });
		expect(auth?.source).toContain("cpa.json");

		const empty = provider({ endpoint: "https://cpa.c2ph.com", catalog });
		expect(await empty.auth.apiKey?.resolve({} as never)).toBeUndefined();
	});

	it("prefers the credential pi holds over a legacy key", async () => {
		const p = provider({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-legacy", catalog });
		const auth = await p.auth.apiKey?.resolve({ credential: { type: "api_key", key: "sk-stored" } } as never);
		expect(auth?.auth).toEqual({ apiKey: "sk-stored" });
		expect(auth?.source).toBe("stored credential");
	});

	it("offers /login: asks for the key once and hands it back as an api_key credential", async () => {
		const p = provider({ endpoint: "https://cpa.c2ph.com" });
		expect(typeof p.auth.apiKey?.login).toBe("function");
		const prompt = vi.fn(async () => "  sk-pasted \n");
		const credential = await p.auth.apiKey?.login?.(interaction(prompt));
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt).toHaveBeenCalledWith({ type: "secret", message: "Enter CPA API key" });
		expect(credential).toEqual({ type: "api_key", key: "sk-pasted" });
	});

	it("refuses an empty or cancelled /login instead of storing a blank key", async () => {
		const p = provider({ endpoint: "https://cpa.c2ph.com" });
		await expect(p.auth.apiKey?.login?.(interaction(async () => "   "))).rejects.toThrow(/no key entered/);

		const aborted = new AbortController();
		aborted.abort();
		const prompt = vi.fn(async () => "sk-never-stored");
		await expect(p.auth.apiKey?.login?.(interaction(prompt, aborted.signal))).rejects.toThrow();
		expect(prompt).not.toHaveBeenCalled();
	});
});
