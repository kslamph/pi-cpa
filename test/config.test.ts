import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	baseUrlFor,
	DEFAULT_ENDPOINT,
	hasModelsJsonCpaBlock,
	loadSettings,
	maskKey,
	normalizeEndpoint,
	resolveEndpoint,
	saveSettings,
	settingsPath,
	type CpaSettings,
} from "../config.ts";

let dir: string;
const savedEnv = { config: process.env.CPA_CONFIG, agent: process.env.PI_CODING_AGENT_DIR };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-cpa-config-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.CPA_CONFIG = join(dir, "cpa.json");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	if (savedEnv.config === undefined) delete process.env.CPA_CONFIG;
	else process.env.CPA_CONFIG = savedEnv.config;
	if (savedEnv.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedEnv.agent;
});

describe("normalizeEndpoint", () => {
	it("strips trailing slashes, /v1 and /v1beta", () => {
		expect(normalizeEndpoint("https://cpa.c2ph.com/")).toBe("https://cpa.c2ph.com");
		expect(normalizeEndpoint("https://cpa.c2ph.com/v1")).toBe("https://cpa.c2ph.com");
		expect(normalizeEndpoint("https://cpa.c2ph.com/v1beta/")).toBe("https://cpa.c2ph.com");
		expect(normalizeEndpoint(" https://cpa.c2ph.com/v1/ ")).toBe("https://cpa.c2ph.com");
	});

	it("keeps a real path prefix", () => {
		expect(normalizeEndpoint("https://example.com/cpa/v1")).toBe("https://example.com/cpa");
	});

	it("assumes https for a bare host", () => {
		expect(normalizeEndpoint("cpa.c2ph.com")).toBe("https://cpa.c2ph.com");
		expect(normalizeEndpoint("cpa.c2ph.com:8443/v1")).toBe("https://cpa.c2ph.com:8443");
	});

	it("rejects non-http schemes and junk", () => {
		expect(normalizeEndpoint("ftp://cpa.c2ph.com")).toBeUndefined();
		expect(normalizeEndpoint("")).toBeUndefined();
		expect(normalizeEndpoint("   ")).toBeUndefined();
		expect(normalizeEndpoint("http://")).toBeUndefined();
	});

	it("resolves a missing endpoint to the default", () => {
		expect(resolveEndpoint(undefined)).toBe(DEFAULT_ENDPOINT);
		expect(resolveEndpoint("not a url")).toBe(DEFAULT_ENDPOINT);
	});
});

describe("baseUrlFor", () => {
	it("appends /v1 for OpenAI routes and leaves Anthropic bare", () => {
		expect(baseUrlFor("openai-completions", "https://x.test")).toBe("https://x.test/v1");
		expect(baseUrlFor("openai-responses", "https://x.test")).toBe("https://x.test/v1");
		expect(baseUrlFor("anthropic-messages", "https://x.test")).toBe("https://x.test");
	});
});

describe("maskKey", () => {
	it("never reveals the middle of a key", () => {
		expect(maskKey(undefined)).toBe("not set");
		expect(maskKey("")).toBe("not set");
		expect(maskKey("short")).toBe("•••••");
		const masked = maskKey("sk-ci-fixture-not-a-real-key-4d2f");
		expect(masked).toBe("sk-…4d2f");
		expect(masked).not.toContain("fixture-not-a-real");
	});
});

describe("settings persistence", () => {
	it("round-trips endpoint, a legacy key, choices and catalog", () => {
		const settings: CpaSettings = {
			endpoint: "https://cpa.c2ph.com",
			apiKey: "sk-test-key",
			models: [{ id: "claude-opus-5-5" }, { id: "gpt-6.2-astra" }],
			catalog: { fetchedAt: 1_700_000_000_000, models: [{ id: "claude-opus-5-5", ownedBy: "anthropic" }] },
		};
		saveSettings(settings);
		expect(loadSettings()).toEqual(settings);
	});

	it("writes an owner-only file", () => {
		saveSettings({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-test-key" });
		const mode = statSync(settingsPath()).mode & 0o777;
		expect(mode).toBe(0o600);
	});

	it("starts from the default endpoint when the file is missing or broken", () => {
		expect(loadSettings()).toEqual({ endpoint: DEFAULT_ENDPOINT });
		writeFileSync(settingsPath(), "{not json", "utf8");
		expect(loadSettings()).toEqual({ endpoint: DEFAULT_ENDPOINT });
	});

	it("drops duplicate and malformed choices", () => {
		writeFileSync(
			settingsPath(),
			JSON.stringify({
				endpoint: "https://cpa.c2ph.com/v1",
				models: [{ id: "a" }, { id: "a" }, { id: "" }, 7, { id: "b", api: "openai-responses" }],
			}),
			"utf8",
		);
		expect(loadSettings()).toEqual({
			endpoint: "https://cpa.c2ph.com",
			models: [{ id: "a" }, { id: "b" }],
		});
	});

	it("keeps a legacy key it is handed in cpa.json and nowhere else", () => {
		saveSettings({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-secret-value" });
		const raw = readFileSync(settingsPath(), "utf8");
		expect(raw).toContain("sk-secret-value");
	});

	it("writes no key field once the key has moved to pi's credential store", () => {
		saveSettings({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-secret-value", models: [{ id: "gpt-6.2-astra" }] });
		saveSettings({ ...loadSettings(), apiKey: undefined });
		const raw = readFileSync(settingsPath(), "utf8");
		expect(raw).not.toContain("apiKey");
		expect(raw).not.toContain("sk-secret-value");
		expect(loadSettings()).toEqual({ endpoint: "https://cpa.c2ph.com", models: [{ id: "gpt-6.2-astra" }] });
	});
});

describe("hasModelsJsonCpaBlock", () => {
	it("detects a hand-written cpa provider", () => {
		writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { cpa: { baseUrl: "x" } } }), "utf8");
		expect(hasModelsJsonCpaBlock()).toBe(true);
	});

	it("ignores other providers and missing files", () => {
		expect(hasModelsJsonCpaBlock()).toBe(false);
		writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { other: {} } }), "utf8");
		expect(hasModelsJsonCpaBlock()).toBe(false);
		writeFileSync(join(dir, "models.json"), JSON.stringify([{ id: "cpa" }]), "utf8");
		expect(hasModelsJsonCpaBlock()).toBe(false);
	});
});
