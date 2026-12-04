/**
 * pi-cpa: a guided `cpa` provider for CLIProxyAPI endpoints.
 *
 * Install, run `/cpa`, paste the key, pick the lineup. The key is pi's own
 * `cpa` credential in auth.json (`/login cpa` works too); the panel owns the
 * endpoint, the model selection and the catalog snapshot in one 0600 file, so
 * a friend never edits models.json.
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
import { migrateLegacyKey, readCredential, removeCredential, storeCredential } from "./credentials.ts";
import { fetchCatalog, registeredSpecs, unavailableChoices, type CatalogResult } from "./catalog.ts";
import { createCpaProvider } from "./provider.ts";
import { runCpa, type CpaUiDeps } from "./tui.ts";

type Level = "info" | "warning" | "error";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export default function piCpa(pi: ExtensionAPI): void {
	let settings = loadSettings();
	/**
	 * pi's `cpa` credential, else a legacy key still in cpa.json. Read on every
	 * call: `/login` and `/logout` change the store without telling this
	 * extension.
	 */
	const currentKey = (): string | undefined => readCredential() ?? settings.apiKey?.trim();

	const migration = migrateLegacyKey(settings);
	// On "kept" the legacy key stays in memory and in cpa.json: it is what the provider runs on.
	if (migration.kind === "moved") settings = { ...settings, apiKey: undefined };
	// The snapshot is key-scoped, so it must not outlive the key. `/logout cpa`
	// drops the key without telling this extension.
	if (!currentKey() && settings.catalog) {
		settings = { ...settings, catalog: undefined };
		saveSettings(settings);
	}

	let newlySeen: string[] = [];
	let inFlight: Promise<CatalogResult> | undefined;
	let ui: { notify(message: string, level?: Level): void } | undefined;
	let headless = false;
	/** Said before the session exists, so before there is anywhere to say it. */
	const early: Array<{ message: string; level: Level }> = [];

	const notify = (message: string, level: Level = "info"): void => {
		if (ui) ui.notify(message, level);
		else if (!headless) early.push({ message, level });
		if (headless && level !== "info") {
			// Every message here already names the extension; do not say it twice.
			process.stderr.write(`${message.startsWith("cpa: ") ? "" : "cpa: "}${message}\n`);
		}
	};

	if (migration.kind === "moved") {
		const note = "the saved key now lives in pi's credential store — change it with /cpa or /login cpa";
		notify(
			migration.warning ? `cpa: ${note}; ${migration.warning}` : `cpa: ${note}`,
			migration.warning ? "warning" : "info",
		);
	} else if (migration.kind === "kept") {
		notify(`cpa: could not move the saved key into pi's credential store, so cpa.json still holds it — ${migration.error}`, "warning");
	}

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
		const apiKey = currentKey();
		const endpoint = resolveEndpoint(settings.endpoint);
		if (!apiKey) return Promise.resolve({ ok: false, error: "no API key yet" });
		const run = (async (): Promise<CatalogResult> => {
			const result = await fetchCatalog(endpoint, apiKey);
			// The key or endpoint may have changed while this read was in flight.
			if (currentKey() !== apiKey || resolveEndpoint(settings.endpoint) !== endpoint) {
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
		key: currentKey,
		catalog: () => settings.catalog,
		newModels: () => newlySeen,
		refresh: () => refresh("ui"),
		async connect(endpointInput, apiKeyInput) {
			const endpoint = normalizeEndpoint(endpointInput);
			if (!endpoint) return { ok: false, error: "that endpoint is not a valid http(s) URL" };
			const entered = apiKeyInput?.trim();
			const apiKey = entered || currentKey();
			if (!apiKey) return { ok: false, error: "enter the API key" };
			const result = await fetchCatalog(endpoint, apiKey);
			if (!result.ok) return { ok: false, error: result.error };
			if (entered) {
				try {
					storeCredential(entered);
				} catch (error) {
					return { ok: false, error: `the key works, but pi's credential store would not take it — ${describe(error)}` };
				}
			}
			newlySeen = diffNew(result.models.map((entry) => entry.id));
			settings = {
				...settings,
				endpoint,
				// A legacy key is dropped once the store holds a key of this provider's own.
				apiKey: entered ? undefined : settings.apiKey,
				catalog: { fetchedAt: Date.now(), models: result.models },
			};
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
			try {
				removeCredential();
			} catch (error) {
				notify(`cpa: could not remove the key from pi's credential store — ${describe(error)}`, "error");
				return;
			}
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
		for (const pending of early) notify(pending.message, pending.level);
		early.length = 0;
		if (!currentKey()) {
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
