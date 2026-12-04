import { describe, expect, it } from "vitest";
import { formatTokens, modelRows, statusLines, timeAgo, type CpaUiDeps } from "../tui.ts";
import { specFor } from "../catalog.ts";
import type { CpaSettings } from "../config.ts";

interface DepsOptions {
	state?: CpaSettings;
	/** pi's stored credential when it differs from what cpa.json holds. */
	key?: string;
	newModels?: readonly string[];
	modelsJsonConflict?: boolean;
}

function deps(options: DepsOptions = {}): CpaUiDeps {
	const settings: CpaSettings = options.state ?? {
		endpoint: "https://cpa.c2ph.com",
		apiKey: "sk-ci-fixture-not-a-real-key-4d2f",
		catalog: {
			fetchedAt: Date.now() - 60_000,
			models: [
				{ id: "claude-opus-5-5", ownedBy: "anthropic" },
				{ id: "gpt-6.2-astra", ownedBy: "openai" },
			],
		},
	};
	return {
		settings: () => settings,
		// An explicit `key` wins, `undefined` included: the panel must trust only this.
		key: () => (Object.prototype.hasOwnProperty.call(options, "key") ? options.key : settings.apiKey),
		catalog: () => settings.catalog,
		newModels: () => options.newModels ?? [],
		refresh: async () => ({ ok: true, models: [] }),
		connect: async () => ({ ok: true }),
		saveModels: async () => {},
		clearKey: async () => {},
		modelsJsonConflict: () => options.modelsJsonConflict ?? false,
	};
}

describe("formatTokens", () => {
	it("renders context and output sizes compactly", () => {
		expect(formatTokens(1_000_000)).toBe("1M");
		expect(formatTokens(1_048_576)).toBe("1M");
		expect(formatTokens(1_500_000)).toBe("1.5M");
		expect(formatTokens(272_000)).toBe("272k");
		expect(formatTokens(16_384)).toBe("16k");
		expect(formatTokens(512)).toBe("512");
	});
});

describe("timeAgo", () => {
	const now = 1_700_000_000_000;
	it("describes catalog age", () => {
		expect(timeAgo(undefined, now)).toBe("never");
		expect(timeAgo(now - 5_000, now)).toBe("just now");
		expect(timeAgo(now - 5 * 60_000, now)).toBe("5 min ago");
		expect(timeAgo(now - 3 * 3_600_000, now)).toBe("3 h ago");
		expect(timeAgo(now - 2 * 86_400_000, now)).toBe("2 d ago");
	});
});

describe("statusLines", () => {
	it("shows the endpoint, a masked key, catalog age and registered models", () => {
		const lines = statusLines(deps());
		expect(lines[0]).toBe("endpoint   https://cpa.c2ph.com");
		expect(lines[1]).toBe("key        sk-…4d2f");
		expect(lines[2]).toContain("2 models · 1 min ago");
		expect(lines[3]).toBe("registered 2");
	});

	it("warns when there is no key", () => {
		const lines = statusLines(deps({ state: { endpoint: "https://cpa.c2ph.com" } }));
		expect(lines).toContain("! no key — Auth → Login");
	});

	it("shows the key pi holds, whether or not cpa.json still has an old one", () => {
		const stored = statusLines(deps({ state: { endpoint: "https://cpa.c2ph.com" }, key: "sk-stored-1234" }));
		expect(stored[1]).toBe("key        sk-…1234");
		expect(stored).not.toContain("! no key — Auth → Login");

		const retired = statusLines(deps({ key: undefined, state: { endpoint: "https://cpa.c2ph.com", apiKey: "sk-legacy-1234" } }));
		expect(retired[1]).toBe("key        not set");
		expect(retired).toContain("! no key — Auth → Login");
		// With no word from the credential store, the key cpa.json still holds is shown.
		expect(statusLines(deps({ state: { endpoint: "https://cpa.c2ph.com", apiKey: "sk-legacy-1234" } }))[1]).toBe("key        sk-…1234");
	});

	it("warns about selected models this key cannot use", () => {
		const lines = statusLines(
			deps({
				state: {
					endpoint: "https://cpa.c2ph.com",
					apiKey: "sk-test-key",
					models: [{ id: "claude-opus-5-5" }, { id: "retired-model" }],
					catalog: { fetchedAt: Date.now(), models: [{ id: "claude-opus-5-5" }] },
				},
			}),
		);
		expect(lines.some((line) => line.startsWith("! 1 selected model is not available"))).toBe(true);
		expect(lines[3]).toBe("registered 1");
	});

	it("flags new models and a models.json conflict", () => {
		const lines = statusLines(deps({ newModels: ["gpt-6.2-sol"], modelsJsonConflict: true }));
		expect(lines).toContain("+ 1 new model — open Models to add");
		expect(lines).toContain("! models.json also defines a cpa provider — remove that block");
	});
});

describe("modelRows", () => {
	it("marks the checked and newly seen rows", () => {
		const rows = modelRows(
			[specFor("claude-opus-5-5"), specFor("gpt-6.2-astra")],
			new Set(["claude-opus-5-5"]),
			new Set(["gpt-6.2-astra"]),
		);
		expect(rows.map((row) => [row.spec.id, row.checked, row.isNew])).toEqual([
			["claude-opus-5-5", true, false],
			["gpt-6.2-astra", false, true],
		]);
	});
});
