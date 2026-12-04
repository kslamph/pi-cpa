import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piCpa from "../index.ts";
import { loadSettings, saveSettings, settingsPath, type CpaSettings } from "../config.ts";
import { authPath, readCredential, storeCredential } from "../credentials.ts";
import type { CpaUiDeps } from "../tui.ts";

interface Seam {
	deps: CpaUiDeps;
	settings: CpaSettings;
	refresh(): Promise<unknown>;
}

interface RegisteredProvider {
	id: string;
	auth: { apiKey: { resolve(input: unknown): Promise<unknown> } };
}

let dir: string;
const savedEnv = { config: process.env.CPA_CONFIG, agent: process.env.PI_CODING_AGENT_DIR };
/** The catalog as cpa.json stores it. */
const CATALOG = [
	{ id: "claude-opus-5-5", ownedBy: "anthropic" },
	{ id: "gpt-6.2-astra", ownedBy: "openai" },
];
/** What `GET /v1/models` answers for it. */
const WIRE = CATALOG.map((entry) => ({ id: entry.id, owned_by: entry.ownedBy }));

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-cpa-index-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.CPA_CONFIG = join(dir, "cpa.json");
	// Nothing in this file may touch the real agent directory, and no request leaves the process.
	expect(authPath()).toBe(join(dir, "auth.json"));
	expect(settingsPath()).toBe(join(dir, "cpa.json"));
	vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: WIRE }), { status: 200 })));
});

afterEach(() => {
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
	if (savedEnv.config === undefined) delete process.env.CPA_CONFIG;
	else process.env.CPA_CONFIG = savedEnv.config;
	if (savedEnv.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedEnv.agent;
});

/** Load the extension the way pi does, with just enough of `pi` to record what it does. */
function load(): { seam: Seam; providers: RegisteredProvider[]; start(hasUI: boolean): string[] } {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const providers: RegisteredProvider[] = [];
	const pi = {
		registerProvider(provider: RegisteredProvider) {
			providers.push(provider);
		},
		registerCommand() {},
		on(name: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(name, handler);
		},
	} as unknown as ExtensionAPI;
	piCpa(pi);
	const seam = (pi as unknown as { __cpa: Seam }).__cpa;
	return {
		seam,
		providers,
		start(hasUI: boolean): string[] {
			const notify = vi.fn();
			handlers.get("session_start")?.({}, { hasUI, ui: { notify } });
			return notify.mock.calls.map((call) => call[0]);
		},
	};
}

describe("piCpa at load", () => {
	it("moves a legacy key into pi's credential store before registering the provider", async () => {
		saveSettings({
			endpoint: "https://cpa.c2ph.com",
			apiKey: "sk-legacy-2001",
			models: [{ id: "claude-opus-5-5" }],
			catalog: { fetchedAt: 1, models: CATALOG },
		});
		const h = load();
		expect(readCredential()).toBe("sk-legacy-2001");
		expect(statSync(authPath()).mode & 0o777).toBe(0o600);
		expect(readFileSync(settingsPath(), "utf8")).not.toContain("sk-legacy-2001");
		expect(loadSettings()).toEqual({
			endpoint: "https://cpa.c2ph.com",
			models: [{ id: "claude-opus-5-5" }],
			catalog: { fetchedAt: 1, models: CATALOG },
		});
		expect(h.seam.deps.key()).toBe("sk-legacy-2001");
		expect(h.providers.map((provider) => provider.id)).toEqual(["cpa"]);

		const said = h.start(true);
		expect(said).toEqual([
			"cpa: the saved key now lives in pi's credential store — change it with /cpa or /login cpa",
			"cpa: ready — 1 models",
		]);
		await h.seam.refresh();
	});

	it("touches nothing when there is neither a legacy key nor a stored credential", () => {
		const h = load();
		expect(existsSync(authPath())).toBe(false);
		expect(h.start(true)).toEqual(["cpa: no key yet — run /cpa to connect"]);
	});

	it("runs on the legacy key and says so when the store cannot take it", async () => {
		saveSettings({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-legacy-2002", catalog: { fetchedAt: 1, models: CATALOG } });
		writeFileSync(authPath(), "{not json");
		const h = load();
		expect(h.seam.deps.key()).toBe("sk-legacy-2002");
		expect(loadSettings().apiKey).toBe("sk-legacy-2002");
		const said = h.start(true);
		expect(said[0]?.startsWith("cpa: could not move the saved key into pi's credential store")).toBe(true);
		// The default lineup, cut down to what the catalog lists.
		expect(said[1]).toBe("cpa: ready — 2 models");
		await h.seam.refresh();
	});

	it("still warns on stderr in a headless run, as before the move", () => {
		saveSettings({ endpoint: "https://cpa.c2ph.com", apiKey: "sk-legacy-2009" });
		writeFileSync(authPath(), "{not json");
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		let lines: string[] = [];
		try {
			load().start(false);
			lines = write.mock.calls.map((call) => String(call[0]));
		} finally {
			write.mockRestore(); // Also clears the recorded calls, so read them first.
		}
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^cpa: could not move the saved key into pi's credential store, so cpa\.json still holds it — .+\n$/);
	});

	it("drops a catalog snapshot that outlived its key", () => {
		saveSettings({ endpoint: "https://cpa.c2ph.com", models: [{ id: "claude-opus-5-5" }], catalog: { fetchedAt: 1, models: CATALOG } });
		writeFileSync(authPath(), "{}");
		load();
		const settings = loadSettings();
		expect(settings.catalog).toBeUndefined();
		expect(settings.models).toEqual([{ id: "claude-opus-5-5" }]);
	});

	it("hands pi the stored key when it asks the provider for auth", async () => {
		storeCredential("sk-stored-2003");
		const h = load();
		const resolution = await h.providers[0]?.auth.apiKey.resolve({ credential: { type: "api_key", key: "sk-stored-2003" } });
		expect(resolution).toEqual({ auth: { apiKey: "sk-stored-2003" }, source: "stored credential" });
	});
});

describe("/cpa panel", () => {
	it("saves a pasted key into the credential store and never into cpa.json", async () => {
		const h = load();
		expect(await h.seam.deps.connect("cpa.c2ph.com/v1", "sk-pasted-2004")).toEqual({ ok: true });
		expect(readCredential()).toBe("sk-pasted-2004");
		expect(statSync(authPath()).mode & 0o777).toBe(0o600);
		const settings = loadSettings();
		expect(settings.apiKey).toBeUndefined();
		expect(settings.endpoint).toBe("https://cpa.c2ph.com");
		expect(settings.catalog?.models).toEqual(CATALOG);
		expect(readFileSync(settingsPath(), "utf8")).not.toContain("sk-pasted-2004");
		expect(h.seam.deps.key()).toBe("sk-pasted-2004");
		// Once at load, again after the save: pi re-checks availability on each registration.
		expect(h.providers).toHaveLength(2);
	});

	it("re-saves the endpoint with the stored key when no key is pasted", async () => {
		const h = load();
		expect(await h.seam.deps.connect("https://cpa.c2ph.com", undefined)).toEqual({ ok: false, error: "enter the API key" });
		storeCredential("sk-stored-2005");
		expect(await h.seam.deps.connect("https://other.example", undefined)).toEqual({ ok: true });
		expect(readCredential()).toBe("sk-stored-2005");
		expect(loadSettings().endpoint).toBe("https://other.example");
	});

	it("saves nothing when the endpoint rejects the key", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 401 })));
		const h = load();
		expect(await h.seam.deps.connect("https://cpa.c2ph.com", "sk-rejected-2006")).toEqual({
			ok: false,
			error: "the key was rejected (401)",
		});
		expect(existsSync(authPath())).toBe(false);
		expect(existsSync(settingsPath())).toBe(false);
	});

	it("reports a key the store would not take instead of pretending it was saved", async () => {
		writeFileSync(authPath(), "{not json");
		const h = load();
		const result = await h.seam.deps.connect("https://cpa.c2ph.com", "sk-pasted-2007");
		expect(result.ok).toBe(false);
		expect(result.ok ? "" : result.error).toContain("pi's credential store would not take it");
		expect(h.seam.deps.key()).toBeUndefined();
	});

	it("logout forgets the stored key and the key-scoped snapshot, keeping the lineup", async () => {
		const h = load();
		await h.seam.deps.connect("https://cpa.c2ph.com", "sk-pasted-2008");
		await h.seam.deps.saveModels([{ id: "gpt-6.2-astra" }]);
		await h.seam.deps.clearKey();
		expect(readCredential()).toBeUndefined();
		expect(h.seam.deps.key()).toBeUndefined();
		expect(loadSettings()).toEqual({ endpoint: "https://cpa.c2ph.com", models: [{ id: "gpt-6.2-astra" }] });
	});
});
