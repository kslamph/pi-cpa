/**
 * `/cpa` — the whole package behind one command.
 *
 * The panel answers three questions in the order a new user has them: what am I
 * connected to, which models may this key use, and what is registered right
 * now. There are no subcommands on purpose: `/cpa` opens the panel, and every
 * action (log in, log out, pick models) lives inside it. The catalog is read
 * when the picker opens, so nothing has to be refreshed by hand.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Input, Key, matchesKey, renderFakeCursor, truncateToWidth } from "@earendil-works/pi-tui";
import {
	API_LABEL,
	DEFAULT_MODELS,
	PROVIDER_NAME,
	maskKey,
	type CpaApi,
	type CpaCatalog,
	type CpaCatalogEntry,
	type CpaModelChoice,
	type CpaSettings,
} from "./config.ts";
import {
	apiMix,
	chatModels,
	classifyApi,
	registeredSpecs,
	sortSpecs,
	specFor,
	unavailableChoices,
	type CatalogResult,
	type CpaModelSpec,
} from "./catalog.ts";

export type CommandContext = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

export interface CpaUiDeps {
	settings(): CpaSettings;
	catalog(): CpaCatalog | undefined;
	/** Ids discovered by the most recent catalog read (empty on first read). */
	newModels(): readonly string[];
	/** Re-read the key-scoped catalog; keeps the last snapshot on failure. */
	refresh(): Promise<CatalogResult>;
	/** Validate and persist endpoint + key; `apiKey` omitted keeps the saved key. */
	connect(endpoint: string, apiKey?: string): Promise<{ ok: true } | { ok: false; error: string }>;
	saveModels(choices: CpaModelChoice[]): Promise<void>;
	clearKey(): Promise<void>;
	modelsJsonConflict(): boolean;
}

// ── formatting helpers (pure, so they are testable without a terminal) ────────

export function formatTokens(count: number): string {
	if (count >= 1_000_000) {
		const millions = count / 1_000_000;
		return `${millions >= 10 ? Math.round(millions) : millions.toFixed(1).replace(/\.0$/, "")}M`;
	}
	if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
	return String(count);
}

export function timeAgo(epochMs: number | undefined, now = Date.now()): string {
	if (!epochMs) return "never";
	const seconds = Math.max(0, Math.round((now - epochMs) / 1_000));
	if (seconds < 45) return "just now";
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	return `${Math.round(hours / 24)} d ago`;
}

function plural(count: number, one: string, many = `${one}s`): string {
	return count === 1 ? one : many;
}

function shortList(ids: readonly string[], limit = 4): string {
	if (ids.length <= limit) return ids.join(", ");
	return `${ids.slice(0, limit).join(", ")} +${ids.length - limit}`;
}

/** Status block shared by the panel and headless output. */
export function statusLines(deps: CpaUiDeps): string[] {
	const settings = deps.settings();
	const catalog = deps.catalog();
	const specs = registeredSpecs(settings, catalog);
	const mix = apiMix(specs);
	const lines = [
		`endpoint   ${settings.endpoint}`,
		`key        ${maskKey(settings.apiKey)}`,
		`catalog    ${catalog ? `${chatModels(catalog).length} models · ${timeAgo(catalog.fetchedAt)}` : "not read yet"}`,
		`registered ${specs.length}${mix ? ` (${mix})` : ""}`,
	];
	if (!settings.apiKey) {
		lines.push("! no key — Auth → Login");
	} else if (!catalog) {
		lines.push("! catalog not read yet — open Models");
	}
	const unavailable = unavailableChoices(settings, catalog);
	if (unavailable.length > 0) {
		lines.push(
			`! ${unavailable.length} selected ${plural(unavailable.length, "model is", "models are")} not available to this key: ${shortList(unavailable)}`,
		);
	}
	const fresh = deps.newModels();
	if (fresh.length > 0) lines.push(`+ ${fresh.length} new ${plural(fresh.length, "model")} — open Models to add`);
	if (deps.modelsJsonConflict()) lines.push("! models.json also defines a cpa provider — remove that block");
	return lines;
}

// ── small panel primitives ────────────────────────────────────────────────────

interface PanelState {
	busy?: boolean;
	error?: string;
	note?: string;
}

function header(theme: { fg(color: string, text: string): string; bold(text: string): string }, width: number, title: string): string[] {
	return [theme.fg("accent", "─".repeat(width)), ` ${theme.fg("accent", theme.bold(title))}`];
}

function footer(theme: { fg(color: string, text: string): string }, width: number, text: string): string[] {
	return ["", theme.fg("muted", truncateToWidth(` ${text}`, width))];
}

function bullets(theme: { fg(color: string, text: string): string }, width: number, lines: readonly string[]): string[] {
	return lines.map((line) => {
		if (line.startsWith("! ")) return theme.fg("warning", truncateToWidth(` ${line}`, width));
		if (line.startsWith("+ ")) return theme.fg("success", truncateToWidth(` ${line}`, width));
		return truncateToWidth(` ${line}`, width);
	});
}

// ── models selector ───────────────────────────────────────────────────────────

const API_CYCLE: readonly CpaApi[] = ["openai-completions", "openai-responses", "anthropic-messages"];

function nextApi(api: CpaApi): CpaApi {
	const index = API_CYCLE.indexOf(api);
	return API_CYCLE[(index + 1) % API_CYCLE.length]!;
}

export interface ModelsRow {
	spec: CpaModelSpec;
	checked: boolean;
	isNew: boolean;
}

export function modelRows(
	specs: readonly CpaModelSpec[],
	checked: ReadonlySet<string>,
	newIds: ReadonlySet<string>,
): ModelsRow[] {
	return specs.map((spec) => ({ spec, checked: checked.has(spec.id), isNew: newIds.has(spec.id) }));
}

function openModels(ctx: CommandContext, deps: CpaUiDeps, revalidate = true): Promise<void> {
	// The catalog is key-scoped and changes without notice, so reading it here is
	// the only refresh path: opening the picker always asks the endpoint again.
	const overrides = new Map<string, CpaApi>(
		(deps.settings().models ?? []).flatMap((choice) => (choice.api ? [[choice.id, choice.api] as const] : [])),
	);
	const ownedBy = new Map<string, string | undefined>();
	let entries: CpaCatalogEntry[] = [];
	let specs: CpaModelSpec[] = [];
	let vendors: string[] = [];
	let newIds = new Set<string>();
	const checked = new Set<string>();
	let vendorIdx = 0;
	let cursor = 0;
	let loading = revalidate;
	let error = "";

	const load = (): void => {
		entries = chatModels(deps.catalog());
		for (const entry of entries) ownedBy.set(entry.id, entry.ownedBy);
		specs = sortSpecs(entries.map((entry) => specFor(entry.id, entry.ownedBy, overrides.get(entry.id))));
		vendors = [...new Set(specs.map((spec) => spec.vendor))];
		newIds = new Set(deps.newModels());
		const settings = deps.settings();
		const selected = settings.models
			? settings.models.map((choice) => choice.id)
			: DEFAULT_MODELS.filter((id) => entries.some((entry) => entry.id === id));
		for (const id of selected) checked.add(id);
		loading = false;
	};
	if (!revalidate) load();

	return ctx.ui.custom<void>((tui, theme, _kb, done) => {
		let saving = false;
		let closed = false;
		const close = (): void => {
			if (closed) return;
			closed = true;
			done();
		};
		if (revalidate) {
			void deps.refresh().then((result) => {
				if (closed) return;
				if (!result.ok) error = result.error;
				load();
				tui.requestRender();
			});
		}
		const rowsFor = (): CpaModelSpec[] => specs.filter((spec) => spec.vendor === vendors[vendorIdx]);
		const rebuild = (): void => {
			specs = sortSpecs(entries.map((entry) => specFor(entry.id, entry.ownedBy, overrides.get(entry.id))));
			cursor = Math.min(cursor, Math.max(0, rowsFor().length - 1));
		};
		const toggle = (id: string): void => {
			if (checked.has(id)) checked.delete(id);
			else checked.add(id);
		};
		const save = (): void => {
			if (saving) return;
			saving = true;
			const choices: CpaModelChoice[] = [];
			for (const spec of specs) {
				if (!checked.has(spec.id)) continue;
				const override = overrides.get(spec.id);
				const automatic = classifyApi(spec.id, ownedBy.get(spec.id));
				choices.push(override && override !== automatic ? { id: spec.id, api: override } : { id: spec.id });
			}
			void deps.saveModels(choices).finally(close);
		};

		return {
			render(width: number) {
				const w = Math.max(10, width);
				const lines: string[] = [];
				const add = (line = ""): number => lines.push(truncateToWidth(line, w));
				lines.push(...header(theme, w, `${PROVIDER_NAME.toLowerCase()} · models`));
				if (loading) {
					add();
					add(` ${theme.fg("muted", "reading the catalog…")}`);
					lines.push(...footer(theme, w, "esc cancel"));
					return lines;
				}
				if (entries.length === 0) {
					add();
					const text = error
						? `Could not read the catalog: ${error}`
						: "This key has no chat models.\nCheck the key: /cpa → Auth → Login.";
					for (const line of text.split("\n")) add(` ${line.startsWith("Check") ? theme.fg("muted", line) : line}`);
					lines.push(...footer(theme, w, "enter · esc close"));
					return lines;
				}
				const tabs = vendors
					.map((vendor, index) => (index === vendorIdx ? theme.fg("accent", `[${vendor}]`) : theme.fg("muted", ` ${vendor} `)))
					.join(" ");
				add(` ${tabs}`);
				add();
				const visible = rowsFor();
				const rows = modelRows(visible, checked, newIds);
				const idWidth = Math.min(28, Math.max(16, ...visible.map((spec) => spec.id.length)));
				rows.forEach((row, index) => {
					const pointer = index === cursor ? theme.fg("accent", "❯") : " ";
					const box = row.checked ? theme.fg("accent", "[×]") : theme.fg("muted", "[ ]");
					const id = row.spec.id.padEnd(idWidth);
					const api = API_LABEL[row.spec.api].padEnd(10);
					const ctxWindow = formatTokens(row.spec.contextWindow).padEnd(5);
					const out = formatTokens(row.spec.maxTokens).padEnd(5);
					const markers: string[] = [];
					if (row.isNew) markers.push(theme.fg("success", "new"));
					if (row.spec.metaSource === "family" || row.spec.metaSource === "generic") markers.push(theme.fg("muted", "~"));
					add(` ${pointer} ${box} ${id}  ${api} ${ctxWindow} ${out}  ${markers.join(" ")}`);
				});
				add();
				add(` ${theme.fg("muted", "~ estimated metadata (not in the known table or pi's catalog)")}`);
				if (error) add(` ${theme.fg("warning", `catalog: ${error} — showing the last snapshot`)}`);
				lines.push(
					...footer(
						theme,
						w,
						`←/→ vendor · ↑/↓ move · space toggle · a all · p protocol · enter save (${checked.size} on) · esc cancel`,
					),
				);
				return lines;
			},
			invalidate() {},
			handleInput(data: string) {
				if (loading) {
					if (matchesKey(data, Key.escape)) close();
					return;
				}
				if (entries.length === 0) {
					if (matchesKey(data, Key.escape) || matchesKey(data, Key.return)) close();
					return;
				}
				const visible = rowsFor();
				if (matchesKey(data, Key.left)) {
					vendorIdx = (vendorIdx + vendors.length - 1) % vendors.length;
					cursor = 0;
				} else if (matchesKey(data, Key.right)) {
					vendorIdx = (vendorIdx + 1) % vendors.length;
					cursor = 0;
				} else if (matchesKey(data, Key.up)) {
					cursor = Math.max(0, cursor - 1);
				} else if (matchesKey(data, Key.down)) {
					cursor = Math.min(visible.length - 1, cursor + 1);
				} else if (matchesKey(data, Key.space)) {
					const id = visible[cursor]?.id;
					if (id) toggle(id);
				} else if (data === "a") {
					const ids = visible.map((spec) => spec.id);
					const allOn = ids.length > 0 && ids.every((id) => checked.has(id));
					for (const id of ids) {
						if (allOn) checked.delete(id);
						else checked.add(id);
					}
				} else if (data === "p") {
					const spec = visible[cursor];
					if (spec) {
						const api = nextApi(spec.api);
						const automatic = classifyApi(spec.id, ownedBy.get(spec.id));
						if (api === automatic) overrides.delete(spec.id);
						else overrides.set(spec.id, api);
						rebuild();
					}
				} else if (matchesKey(data, Key.return)) {
					save();
					return;
				} else if (matchesKey(data, Key.escape)) {
					close();
					return;
				}
				tui.requestRender();
			},
		};
	});
}

// ── auth panel ────────────────────────────────────────────────────────────────

function maskValue(value: string): string {
	return value ? "•".repeat(value.length) : "";
}

type AuthAction = "login" | "logout" | "close";

/** One row: Login while no key is saved, Logout once one is. */
function openAuth(ctx: CommandContext, deps: CpaUiDeps): Promise<AuthAction> {
	return ctx.ui.custom<AuthAction>((tui, theme, _kb, done) => {
		let closed = false;
		const close = (action: AuthAction): void => {
			if (closed) return;
			closed = true;
			done(action);
		};

		return {
			render(width: number) {
				const w = Math.max(10, width);
				const settings = deps.settings();
				const hasKey = Boolean(settings.apiKey);
				const lines: string[] = [];
				const add = (line = ""): number => lines.push(truncateToWidth(line, w));
				lines.push(...header(theme, w, `${PROVIDER_NAME.toLowerCase()} · auth`));
				add();
				add(` ${theme.fg("muted", "key".padEnd(9))}${maskKey(settings.apiKey)}`);
				add();
				const label = hasKey ? "Logout" : "Login";
				const hint = hasKey ? "forget the saved key" : "paste the API key you were given";
				add(` ${theme.fg("accent", "❯")} ${theme.fg("accent", label.padEnd(16))} ${theme.fg("muted", hint)}`);
				add();
				add(` ${theme.fg("muted", "The endpoint is read from cpa.json — edit that file to use another server.")}`);
				lines.push(...footer(theme, w, "enter select · esc close"));
				return lines;
			},
			invalidate() {},
			handleInput(data: string) {
				if (matchesKey(data, Key.return)) {
					close(deps.settings().apiKey ? "logout" : "login");
					return;
				}
				if (matchesKey(data, Key.escape)) close("close");
			},
		};
	});
}

/** The paste form: one masked field, enter saves, esc goes back. */
function openLogin(ctx: CommandContext, deps: CpaUiDeps, firstRun: boolean): Promise<boolean> {
	return ctx.ui.custom<boolean>(
		(tui, theme, _kb, done) => {
			const input = new Input({ placeholder: "paste the API key" });
			let busy = false;
			let error = "";
			let closed = false;
			const close = (value: boolean): void => {
				if (closed) return;
				closed = true;
				done(value);
			};
			const submit = async (): Promise<void> => {
				if (busy) return;
				const value = input.getValue().trim();
				if (!value) {
					error = "paste the API key first";
					tui.requestRender();
					return;
				}
				busy = true;
				error = "";
				tui.requestRender();
				const result = await deps.connect(deps.settings().endpoint, value);
				busy = false;
				if (!result.ok) {
					error = result.error;
					tui.requestRender();
					return;
				}
				close(true);
			};

			const component = {
				focused: true,
				render(width: number) {
					const w = Math.max(10, width);
					const lines: string[] = [];
					const add = (line = ""): number => lines.push(truncateToWidth(line, w));
					lines.push(...header(theme, w, `${PROVIDER_NAME.toLowerCase()} · login`));
					add();
					add(` ${theme.fg("muted", `Paste the API key for ${deps.settings().endpoint}.`)}`);
					add(` ${theme.fg("muted", "It is saved to cpa.json (0600) in the agent directory.")}`);
					if (firstRun) add(` ${theme.fg("muted", "To use another server, set endpoint in that file first.")}`);
					add();
					const caret = component.focused ? `${CURSOR_MARKER}${renderFakeCursor(" ")}` : "";
					const value = input.getValue();
					const shown = value
						? `${maskValue(value)}${caret}`
						: `${theme.fg("muted", "paste the key here")}${caret}`;
					add(` ${theme.fg("accent", "Key".padEnd(6))}${shown}`);
					add();
					if (error) add(` ${theme.fg("error", error)}`);
					if (busy) add(` ${theme.fg("muted", "checking the key…")}`);
					lines.push(...footer(theme, w, "enter save · esc back"));
					return lines;
				},
				invalidate() {},
				handleInput(data: string) {
					if (matchesKey(data, Key.escape)) {
						close(false);
						return;
					}
					if (matchesKey(data, Key.return)) {
						void submit();
						return;
					}
					input.handleInput(data);
					tui.requestRender();
				},
			};
			return component;
		},
		{ blocked: { kind: "auth", message: "cpa: paste the API key" } },
	);
}

// ── main panel ────────────────────────────────────────────────────────────────

type MainAction = "models" | "auth" | "close";

interface MainItem {
	action: MainAction;
	label: string;
	hint: string;
}

function mainItems(): MainItem[] {
	return [
		{ action: "models", label: "Models", hint: "pick the lineup this key may use" },
		{ action: "auth", label: "Auth", hint: "log in or out" },
	];
}

function openMain(ctx: CommandContext, deps: CpaUiDeps): Promise<MainAction> {
	return ctx.ui.custom<MainAction>((tui, theme, _kb, done) => {
		let cursor = 0;
		let closed = false;
		const close = (action: MainAction): void => {
			if (closed) return;
			closed = true;
			done(action);
		};

		return {
			render(width: number) {
				const w = Math.max(10, width);
				const items = mainItems();
				cursor = Math.min(cursor, Math.max(0, items.length - 1));
				const lines: string[] = [];
				const add = (line = ""): number => lines.push(truncateToWidth(line, w));
				lines.push(...header(theme, w, `${PROVIDER_NAME.toLowerCase()} · status`));
				add();
				lines.push(...bullets(theme, w, statusLines(deps)));
				add();
				items.forEach((item, index) => {
					const pointer = index === cursor ? theme.fg("accent", "❯") : " ";
					const label = index === cursor ? theme.fg("accent", item.label.padEnd(16)) : item.label.padEnd(16);
					const hint = item.hint ? theme.fg("muted", item.hint) : "";
					add(` ${pointer} ${label} ${hint}`);
				});
				lines.push(...footer(theme, w, "↑/↓ move · enter select · esc close"));
				return lines;
			},
			invalidate() {},
			handleInput(data: string) {
				const items = mainItems();
				if (matchesKey(data, Key.up)) cursor = Math.max(0, cursor - 1);
				else if (matchesKey(data, Key.down)) cursor = Math.min(items.length - 1, cursor + 1);
				else if (matchesKey(data, Key.return)) {
					const item = items[cursor];
					if (item) close(item.action);
					return;
				} else if (matchesKey(data, Key.escape)) {
					close("close");
					return;
				}
				tui.requestRender();
			},
		};
	});
}

// ── entry point ───────────────────────────────────────────────────────────────

/**
 * `/cpa`. With a UI it opens the panel; headless runs print the same status to
 * stderr so a scripted run still says what is configured.
 */
export async function runCpa(deps: CpaUiDeps, ctx: CommandContext): Promise<void> {
	if (!ctx.hasUI) {
		const text = `${PROVIDER_NAME.toLowerCase()} · status\n${statusLines(deps).join("\n")}`;
		ctx.ui.notify(text, "info");
		process.stderr.write(`${text}\n`);
		return;
	}

	if (!deps.settings().apiKey) {
		const saved = await openLogin(ctx, deps, true);
		if (!saved) return;
		// A fresh login is completed by choosing the lineup, so the friend never
		// has to discover a second command or edit a file.
		if (!deps.settings().models) await openModels(ctx, deps, false);
	}

	for (;;) {
		const action = await openMain(ctx, deps);
		if (action === "models") {
			await openModels(ctx, deps);
		} else if (action === "auth") {
			for (;;) {
				const choice = await openAuth(ctx, deps);
				if (choice === "login") {
					// esc in the paste form goes back to Auth, not to the status panel.
					const saved = await openLogin(ctx, deps, false);
					if (!saved) continue;
					if (!deps.settings().models) await openModels(ctx, deps, false);
				} else if (choice === "logout") {
					await deps.clearKey();
				}
				break;
			}
		} else {
			return;
		}
	}
}
