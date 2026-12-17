import { afterEach, describe, expect, it, vi } from "vitest";
import {
	chatModels,
	classifyApi,
	enabledChoices,
	fetchCatalog,
	registeredSpecs,
	sortSpecs,
	specFor,
	isChatModel,
	toModel,
	unavailableChoices,
	vendorOf,
} from "../catalog.ts";
import { DEFAULT_MODELS, type CpaSettings } from "../config.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("classifyApi", () => {
	it("sends Claude to Messages and GPT-6/Codex to Responses", () => {
		expect(classifyApi("claude-opus-5-5")).toBe("anthropic-messages");
		expect(classifyApi("claude-haiku-5-5")).toBe("anthropic-messages");
		expect(classifyApi("gpt-6.2-astra")).toBe("openai-responses");
		expect(classifyApi("gpt-6-luna")).toBe("openai-responses");
		expect(classifyApi("codex-mini-latest")).toBe("openai-responses");
		expect(classifyApi("o3")).toBe("openai-responses");
	});

	it("leaves everything else on Chat Completions", () => {
		expect(classifyApi("deepseek-v4.1-flash")).toBe("openai-completions");
		expect(classifyApi("glm-5.4")).toBe("openai-completions");
		expect(classifyApi("gemini-4-hydrogen")).toBe("openai-completions");
		expect(classifyApi("gpt-4o")).toBe("openai-completions");
		expect(classifyApi("qwen3.8-max")).toBe("openai-completions");
	});

	it("keeps image generators off the chat list", () => {
		expect(classifyApi("gpt-image-2.5")).toBe("openai-completions");
		expect(isChatModel("gpt-6.2-astra")).toBe(true);
		expect(isChatModel("gemini-3.1-flash-image")).toBe(false);
		expect(isChatModel("flux-2-dev")).toBe(false);
		expect(isChatModel("stable-diffusion-xl-base-1.0")).toBe(false);
		expect(isChatModel("dreamshaper-8-lcm")).toBe(false);
		expect(isChatModel("nemotron-3.5-super-vl")).toBe(true);
	});

	it("uses the upstream hint when the id is ambiguous", () => {
		expect(classifyApi("some-model", "anthropic")).toBe("anthropic-messages");
		expect(classifyApi("gpt-custom", "openai")).toBe("openai-responses");
		expect(classifyApi("some-model", "openai")).toBe("openai-completions");
	});
});

describe("vendorOf", () => {
	it("groups the known families", () => {
		expect(vendorOf("deepseek-v4.1-flash")).toBe("DeepSeek");
		expect(vendorOf("gpt-6.2-astra")).toBe("OpenAI");
		expect(vendorOf("claude-opus-5-5")).toBe("Anthropic");
		expect(vendorOf("glm-5.4")).toBe("Zhipu");
		expect(vendorOf("kimi-k3")).toBe("Moonshot");
		expect(vendorOf("gpt-oss-120b-medium")).toBe("OpenAI");
		expect(vendorOf("mystery-model")).toBe("Other");
	});
});

describe("specFor", () => {
	it("uses the tuned table for the default lineup", () => {
		const spec = specFor("claude-opus-5-5");
		expect(spec.metaSource).toBe("known");
		expect(spec.api).toBe("anthropic-messages");
		expect(spec.contextWindow).toBe(1_000_000);
		expect(spec.maxTokens).toBe(128_000);
		expect(spec.cost).toMatchObject({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
		expect(spec.compat).toBeDefined();
	});

	it("encodes images leanly (1568 px, 700 kB) for Claude, DeepSeek and Ember", () => {
		const lean = { maxWidth: 1568, maxHeight: 1568, maxBytes: 700_000, jpegQuality: 80 };
		for (const id of ["claude-opus-5-5", "claude-sonnet-5-6", "deepseek-v4.1-flash", "deepseek-v4.1-flash-free", "deepseek-v9", "muse-ember-1.1-free", "muse-ember-2"]) {
			expect(specFor(id).inputLimits?.images?.resize, id).toEqual(lean);
		}
	});

	it("falls back to family rules for an unknown member of a known family", () => {
		const spec = specFor("claude-sonnet-5-6");
		expect(spec.metaSource).toBe("family");
		expect(spec.vendor).toBe("Anthropic");
		expect(spec.api).toBe("anthropic-messages");
		expect(spec.reasoning).toBe(true);
	});

	it("uses the vendor's own entry when the id is outside the table", () => {
		const spec = specFor("glm-5.2");
		expect(spec.metaSource).toBe("builtin");
		expect(spec.vendor).toBe("Zhipu");
		expect(spec.contextWindow).toBe(1_000_000);
		expect(spec.maxTokens).toBe(131_072);
	});

	it("takes published limits and list prices for the tuned ids", () => {
		const luna = specFor("gpt-6-luna");
		expect(luna.maxTokens).toBe(128_000);
		expect(luna.cost.tiers?.[0]?.inputTokensAbove).toBe(272_000);
		const glm = specFor("glm-5.3");
		expect(glm.maxTokens).toBe(131_072);
		expect(glm.cost).toMatchObject({ input: 1.4, output: 4.4 });
		const kimi = specFor("kimi-k3");
		expect(kimi.maxTokens).toBe(64_000);
		expect(kimi.cost).toMatchObject({ input: 3, output: 15 });
		expect(specFor("grok-4.7").maxTokens).toBe(64_000);
	});

	it("matches the vendors' published context and output limits (0.3.1)", () => {
		for (const id of ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-6.1-terra"]) {
			expect(specFor(id).contextWindow).toBe(1_050_000);
			expect(specFor(id).maxTokens).toBe(128_000);
		}
		expect(specFor("claude-opus-4-6-thinking").maxTokens).toBe(128_000);
		expect(specFor("qwen3.8-max").maxTokens).toBe(131_072);
		expect(specFor("qwen3.8-flash").maxTokens).toBe(131_072);
		expect(specFor("deepseek-v4.1-flash").maxTokens).toBe(384_000);
		const free = specFor("deepseek-v4.1-flash-free");
		expect(free.contextWindow).toBe(200_000);
		expect(free.maxTokens).toBe(32_000);
		for (const id of ["minimax-m3", "minimax-m3.1-flash", "hy4-preview", "hy4-flash-free", "mimo-v2.6-flash-free"]) {
			expect(specFor(id).maxTokens).toBe(128_000);
		}
	});

	it("keeps the tuned thinking map when the catalog's is narrower", () => {
		const spec = specFor("claude-sonnet-4-6");
		expect(spec.maxTokens).toBe(128_000);
		expect(spec.thinkingLevelMap?.high).toBe("high");
		expect(spec.thinkingLevelMap?.low).toBe("low");
	});

	it("gives muse-ember-1.1-free the Zen spec: 270k output and max thinking", () => {
		const spec = specFor("muse-ember-1.1-free");
		expect(spec.metaSource).toBe("known");
		expect(spec.vendor).toBe("Meta");
		expect(spec.api).toBe("openai-responses");
		expect(spec.contextWindow).toBe(1_048_576);
		expect(spec.maxTokens).toBe(270_000);
		expect(spec.thinkingLevelMap?.off).toBeNull();
		expect(spec.thinkingLevelMap?.minimal).toBe("minimal");
		expect(spec.thinkingLevelMap?.max).toBe("max");
		expect(spec.compat).toEqual({ sessionAffinityFormat: "openai-nosession" });
		// Spark has no `max`; its limits must not leak into the Ember row.
		expect(specFor("muse-spark-1.3-contributor").maxTokens).toBe(131_072);
		expect(specFor("muse-spark-1.3-contributor").thinkingLevelMap?.max).toBeNull();
	});

	it("marks a total unknown as an estimate", () => {
		const spec = specFor("mystery-model");
		expect(spec.metaSource).toBe("generic");
		expect(spec.vendor).toBe("Other");
		expect(spec.api).toBe("openai-completions");
		expect(spec.reasoning).toBe(false);
	});
});

describe("toModel", () => {
	it("derives the per-protocol base URL", () => {
		const endpoint = "https://cpa.c2ph.com";
		expect(toModel(specFor("claude-opus-5-5"), endpoint).baseUrl).toBe(endpoint);
		expect(toModel(specFor("gpt-6.2-astra"), endpoint).baseUrl).toBe(`${endpoint}/v1`);
		expect(toModel(specFor("deepseek-v4.1-flash"), endpoint).baseUrl).toBe(`${endpoint}/v1`);
		expect(toModel(specFor("deepseek-v4.1-flash"), endpoint).provider).toBe("cpa");
	});
});

describe("selection", () => {
	const settings: CpaSettings = { endpoint: "https://cpa.c2ph.com" };
	const catalog = {
		fetchedAt: 1,
		models: [
			{ id: "claude-opus-5-5", ownedBy: "anthropic" },
			{ id: "gpt-6.2-astra", ownedBy: "openai" },
			{ id: "deepseek-v4.1-flash", ownedBy: "deepseek" },
		],
	};

	it("limits the default lineup to what the key can use", () => {
		expect(enabledChoices(settings, catalog).map((choice) => choice.id)).toEqual([
			"claude-opus-5-5",
			"gpt-6.2-astra",
			"deepseek-v4.1-flash",
		]);
	});

	it("ignores image models even when they are selected", () => {
		const withImage = {
			fetchedAt: 1,
			models: [...catalog.models, { id: "gpt-image-2.5", ownedBy: "openai" }],
		};
		const selected: CpaSettings = { ...settings, models: [{ id: "gpt-image-2.5" }, { id: "claude-opus-5-5" }] };
		expect(chatModels(withImage).map((entry) => entry.id)).not.toContain("gpt-image-2.5");
		expect(registeredSpecs(selected, withImage).map((spec) => spec.id)).toEqual(["claude-opus-5-5"]);
	});

	it("registers nothing without a catalog", () => {
		expect(registeredSpecs(settings, undefined)).toEqual([]);
		expect(enabledChoices(settings, undefined)).toEqual([]);
	});

	it("never registers a selected model the key cannot use", () => {
		const selected: CpaSettings = { ...settings, models: [{ id: "claude-opus-5-5" }, { id: "blocked-model" }] };
		expect(registeredSpecs(selected, catalog).map((spec) => spec.id)).toEqual(["claude-opus-5-5"]);
		expect(unavailableChoices(selected, catalog)).toEqual(["blocked-model"]);
	});

});

describe("sortSpecs", () => {
	it("orders vendors as configured, then the default lineup", () => {
		const specs = ["glm-5.4", "gpt-6.2-astra", "deepseek-v4.1-flash", "claude-opus-5-5"].map((id) => specFor(id));
		expect(sortSpecs(specs).map((spec) => spec.vendor)).toEqual(["DeepSeek", "OpenAI", "Anthropic", "Zhipu"]);
	});
});

describe("fetchCatalog", () => {
	it("parses data[] and dedupes ids", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				new Response(
					JSON.stringify({
						object: "list",
						data: [
							{ id: "gpt-6.2-astra", object: "model", owned_by: "openai" },
							{ id: "gpt-6.2-astra", owned_by: "openai" },
							{ id: "claude-opus-5-5", owned_by: "anthropic" },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			),
		);
		const result = await fetchCatalog("https://cpa.c2ph.com", "sk-test");
		expect(result).toEqual({
			ok: true,
			models: [
				{ id: "gpt-6.2-astra", ownedBy: "openai" },
				{ id: "claude-opus-5-5", ownedBy: "anthropic" },
			],
		});
	});

	it("sends the key as a bearer token to /v1/models", async () => {
		const spy = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
		vi.stubGlobal("fetch", spy);
		await fetchCatalog("https://cpa.c2ph.com", "sk-test");
		expect(spy).toHaveBeenCalledWith(
			"https://cpa.c2ph.com/v1/models",
			expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer sk-test" }) }),
		);
	});

	it("explains an access failure instead of throwing", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 403 })));
		expect(await fetchCatalog("https://cpa.c2ph.com", "sk-test")).toEqual({
			ok: false,
			error: "this key has no access (403)",
		});
	});

	it("reports a non-list body", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>hi</html>", { status: 200 })));
		expect(await fetchCatalog("https://cpa.c2ph.com", "sk-test")).toEqual({
			ok: false,
			error: "the endpoint did not return a model list",
		});
	});

	it("reports a network failure without leaking the key", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("getaddrinfo ENOTFOUND cpa.c2ph.com");
			}),
		);
		const result = await fetchCatalog("https://cpa.c2ph.com", "sk-secret");
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toContain("sk-secret");
	});
});
