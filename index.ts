/**
 * pi-cpa: a guided `cpa` provider for CLIProxyAPI endpoints.
 *
 * Install, run `/cpa`, paste the endpoint and key, pick the lineup. The panel
 * owns the key, the selection and the catalog snapshot in one 0600 file, so a
 * friend never edits models.json.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	hasModelsJsonCpaBlock,
	loadSettings,
	normalizeEndpoint,
	resolveEndpoint,
	saveSettings,
	type CpaSettings,
} from "./config.ts";
import { fetchCatalog, registeredSpecs, unavailableChoices, type CatalogResult } from "./catalog.ts";
import { createCpaProvider } from "./provider.ts";
import { runCpa, type CpaUiDeps } from "./tui.ts";

export default function piCpa(pi: ExtensionAPI): void {
	let settings: CpaSettings = loadSettings();
	let newlySeen: string[] = [];
	let inFlight: Promise<CatalogResult> | undefined;
	let ui: { notify(message: string, level?: "info" | "warning" | "error"): void } | undefined;
	let headless = false;

	const notify = (message: string, level: "info" | "warning" | "error" = "info"): void => {
		ui?.notify(message, level);
		if (headless && level !== "info") process.stderr.write(`cpa: ${message}\n`);
	};

	const sync = (): void => {
		pi.registerProvider(createCpaProvider({ settings: () => settings, catalog: () => settings.catalog }));
	};

	/** Model ids this read added over the previous snapshot (empty on first read). */
	const diffNew = (ids: readonly string[]): string[] => {
		const previous = settings.catalog?.models.map((entry) => entry.id) ?? [];
		if (previous.length === 0) return [];
		const before = new Set(previous);
		return ids.filter((id) => !before.has(id));
	};

	const refresh = (reason: "session" | "ui"): Promise<CatalogResult> => {
		if (inFlight) return inFlight;
		const apiKey = settings.apiKey?.trim();
		const endpoint = resolveEndpoint(settings.endpoint);
		if (!apiKey) return Promise.resolve({ ok: false, error: "no API key yet" });
		const run = (async (): Promise<CatalogResult> => {
			const result = await fetchCatalog(endpoint, apiKey);
			// The key or endpoint may have changed while this read was in flight.
			if (settings.apiKey?.trim() !== apiKey || resolveEndpoint(settings.endpoint) !== endpoint) {
				return { ok: false, error: "the connection changed while the catalog was being read" };
			}
			if (!result.ok) return result;
			newlySeen = diffNew(result.models.map((entry) => entry.id));
			settings = { ...settings, catalog: { fetchedAt: Date.now(), models: result.models } };
			saveSettings(settings);
			sync();
			if (reason === "session" && newlySeen.length > 0) {
				notify(`cpa: ${newlySeen.length} new model${newlySeen.length === 1 ? "" : "s"} available — /cpa → Models`);
			}
			const blocked = unavailableChoices(settings, settings.catalog);
			if (blocked.length > 0) {
				notify(`cpa: ${blocked.length} selected model${blocked.length === 1 ? " is" : "s are"} not available to this key`, "warning");
			}
			return result;
		})();
		inFlight = run;
		void run.finally(() => {
			if (inFlight === run) inFlight = undefined;
		});
		return run;
	};

	const deps: CpaUiDeps = {
		settings: () => settings,
		catalog: () => settings.catalog,
		newModels: () => newlySeen,
		refresh: () => refresh("ui"),
		async connect(endpointInput, apiKeyInput) {
			const endpoint = normalizeEndpoint(endpointInput);
			if (!endpoint) return { ok: false, error: "that endpoint is not a valid http(s) URL" };
			const apiKey = apiKeyInput?.trim() || settings.apiKey?.trim();
			if (!apiKey) return { ok: false, error: "enter the API key" };
			const result = await fetchCatalog(endpoint, apiKey);
			if (!result.ok) return { ok: false, error: result.error };
			newlySeen = diffNew(result.models.map((entry) => entry.id));
			settings = { ...settings, endpoint, apiKey, catalog: { fetchedAt: Date.now(), models: result.models } };
			saveSettings(settings);
			sync();
			return { ok: true };
		},
		async saveModels(choices) {
			settings = { ...settings, models: choices };
			saveSettings(settings);
			newlySeen = [];
			sync();
		},
		async clearKey() {
			// The snapshot is key-scoped, so logging out drops it too.
			settings = { ...settings, apiKey: undefined, catalog: undefined };
			newlySeen = [];
			saveSettings(settings);
			sync();
		},
		modelsJsonConflict: () => hasModelsJsonCpaBlock(),
	};

	pi.registerCommand("cpa", {
		description: "Configure the CPA provider: auth, models, catalog",
		handler: async (_args, ctx) => {
			ui = ctx.ui;
			headless = !ctx.hasUI;
			await runCpa(deps, ctx);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		ui = ctx.ui;
		headless = !ctx.hasUI;
		if (!settings.apiKey) {
			notify("cpa: no key yet — run /cpa to connect");
			return;
		}
		const specs = registeredSpecs(settings, settings.catalog);
		if (specs.length === 0) notify("cpa: no models registered yet — run /cpa");
		else notify(`cpa: ready — ${specs.length} models`);
		void refresh("session");
	});

	sync();

	// Integration seam for tests and debugging; not part of the public surface.
	(pi as unknown as { __cpa?: unknown }).__cpa = { deps, get settings() { return settings; }, refresh };
}
