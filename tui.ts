/**
 * `/cpa` — the whole package behind one command.
 *
 * The panel answers three questions in the order a new user has them: what am I
 * connected to, which models may this key use, and what is registered right
 * now. There are no subcommands on purpose: `/cpa` opens the panel, and every
 * action (connect, pick models, refresh, remove the key) lives inside it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Input, Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
	API_LABEL,
	DEFAULT_MODELS,
	normalizeEndpoint,
	PROVIDER_NAME,
	maskKey,
	type CpaApi,
	type CpaCatalog,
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
		lines.push("! no key — enter it in Connection");
	} else if (!catalog) {
		lines.push("! catalog not read yet — refresh");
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

/** A read-only notice panel; enter/esc closes. */
function messagePanel(ctx: CommandContext, title: string, body: string): Promise<void> {
	return ctx.ui.custom<void>((tui, theme, _kb, done) => {
		return {
			render(width: number) {
				const w = Math.max(10, width);
				const lines = [...header(theme, w, title), "", ...body.split("\n").map((line) => truncateToWidth(` ${line}`, w))];
				lines.push(...footer(theme, w, "enter · esc close"));
				return lines;
			},
			invalidate() {},
			handleInput(data: string) {
				if (matchesKey(data, Key.return) || matchesKey(data, Key.escape)) done();
				else tui.requestRender();
			},
		};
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

function openModels(ctx: CommandContext, deps: CpaUiDeps): Promise<void> {
	const entries = chatModels(deps.catalog());
	if (entries.length === 0) {
		return messagePanel(
			ctx,
			`${PROVIDER_NAME.toLowerCase()} · models`,
			"No chat models yet.\nRefresh the connection first: /cpa → Connection → enter the key.",
		);
	}

	const settings = deps.settings();
	const overrides = new Map<string, CpaApi>(
		(settings.models ?? []).flatMap((choice) => (choice.api ? [[choice.id, choice.api] as const] : [])),
	);
	const ownedBy = new Map(entries.map((entry) => [entry.id, entry.ownedBy]));
	let specs = sortSpecs(entries.map((entry) => specFor(entry.id, entry.ownedBy, overrides.get(entry.id))));
	const vendors = [...new Set(specs.map((spec) => spec.vendor))];
	const newIds = new Set(deps.newModels());
	const initial = settings.models
		? settings.models.map((choice) => choice.id)
		: DEFAULT_MODELS.filter((id) => entries.some((entry) => entry.id === id));
	const checked = new Set(initial);
	let vendorIdx = 0;
	let cursor = 0;

	return ctx.ui.custom<void>((tui, theme, _kb, done) => {
		let saving = false;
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
			void deps.saveModels(choices).finally(() => done());
		};

		return {
			render(width: number) {
				const w = Math.max(10, width);
				const lines: string[] = [];
				const add = (line = ""): number => lines.push(truncateToWidth(line, w));
				lines.push(...header(theme, w, `${PROVIDER_NAME.toLowerCase()} · models`));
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
					done();
					return;
				}
				tui.requestRender();
			},
		};
	});
}

// ── connection form ───────────────────────────────────────────────────────────

function maskValue(value: string): string {
	return value ? "•".repeat(value.length) : "";
}

function openConnection(ctx: CommandContext, deps: CpaUiDeps, firstRun: boolean): Promise<boolean> {
	return ctx.ui.custom<boolean>((tui, theme, _kb, done) => {
		const endpoint = new Input({ placeholder: deps.settings().endpoint });
		endpoint.setValue(deps.settings().endpoint);
		const key = new Input({ placeholder: "paste the CPA API key" });
		let focus = 0;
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
			const endpointValue = normalizeEndpoint(endpoint.getValue());
			if (!endpointValue) {
				error = "that endpoint is not a valid http(s) URL";
				tui.requestRender();
				return;
			}
			const keyValue = key.getValue().trim();
			if (!keyValue && !deps.settings().apiKey) {
				error = "enter the API key";
				tui.requestRender();
				return;
			}
			busy = true;
			error = "";
			tui.requestRender();
			const result = await deps.connect(endpointValue, keyValue || undefined);
			busy = false;
			if (!result.ok) {
				error = result.error;
				tui.requestRender();
				return;
			}
			close(true);
		};

		return {
			render(width: number) {
				const w = Math.max(10, width);
				const lines: string[] = [];
				const add = (line = ""): number => lines.push(truncateToWidth(line, w));
				lines.push(...header(theme, w, `${PROVIDER_NAME.toLowerCase()} · connection`));
				add();
				if (firstRun) {
					add(` ${theme.fg("muted", "Enter the endpoint and the key you were given.")}`);
					add(` ${theme.fg("muted", "The key is saved to the agent directory in cpa.json (0600).")}`);
					add();
				}
				const label = (text: string, index: number): string =>
					index === focus ? theme.fg("accent", text.padEnd(9)) : theme.fg("muted", text.padEnd(9));
				const caret = theme.fg("accent", "▏");
				const endpointText = endpoint.getValue();
				const keyText = key.getValue();
				const savedKey = Boolean(deps.settings().apiKey);
				const keyShown = keyText
					? `${maskValue(keyText)}${focus === 1 ? caret : ""}`
					: savedKey
						? theme.fg("muted", "saved — type to replace")
						: theme.fg("muted", "not set");
				add(` ${label("Endpoint", 0)}${endpointText || theme.fg("muted", deps.settings().endpoint)}${focus === 0 ? caret : ""}`);
				add(` ${label("Key", 1)}${keyShown}`);
				add();
				if (error) add(` ${theme.fg("error", error)}`);
				if (busy) add(` ${theme.fg("muted", "checking the endpoint…")}`);
				lines.push(...footer(theme, w, "tab switch · enter save · esc cancel"));
				return lines;
			},
			invalidate() {},
			handleInput(data: string) {
				if (matchesKey(data, Key.escape)) {
					close(false);
					return;
				}
				if (matchesKey(data, Key.tab) || matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
					focus = focus === 0 ? 1 : 0;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.return)) {
					void submit();
					return;
				}
				if (focus === 0) endpoint.handleInput(data);
				else key.handleInput(data);
				tui.requestRender();
			},
		};
	});
}

// ── main panel ────────────────────────────────────────────────────────────────

type MainAction = "models" | "connection" | "refresh" | "clear" | "close";

interface MainItem {
	action: MainAction;
	label: string;
	hint: string;
}

function mainItems(deps: CpaUiDeps): MainItem[] {
	const items: MainItem[] = [
		{ action: "models", label: "Models", hint: "pick the lineup this key may use" },
		{ action: "connection", label: "Connection", hint: "endpoint and key" },
		{ action: "refresh", label: "Refresh catalog", hint: "re-read what this key can use" },
	];
	if (deps.settings().apiKey) items.push({ action: "clear", label: "Remove key", hint: "forget the saved key" });
	items.push({ action: "close", label: "Close", hint: "" });
	return items;
}

function openMain(ctx: CommandContext, deps: CpaUiDeps): Promise<MainAction> {
	return ctx.ui.custom<MainAction>((tui, theme, _kb, done) => {
		let cursor = 0;
		let busy = false;
		let note = "";
		let closed = false;
		const close = (action: MainAction): void => {
			if (closed) return;
			closed = true;
			done(action);
		};
		const act = async (action: MainAction): Promise<void> => {
			if (busy) return;
			if (action === "models" || action === "connection" || action === "close") {
				close(action);
				return;
			}
			busy = true;
			note = "";
			tui.requestRender();
			if (action === "refresh") {
				const result = await deps.refresh();
				note = result.ok ? `catalog: ${result.models.length} models` : `catalog: ${result.error}`;
			} else if (action === "clear") {
				await deps.clearKey();
				busy = false;
				close("connection");
				return;
			}
			busy = false;
			tui.requestRender();
		};

		return {
			render(width: number) {
				const w = Math.max(10, width);
				const items = mainItems(deps);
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
				add();
				if (note) add(` ${theme.fg(note.startsWith("catalog:") && note.includes("cannot") ? "error" : "muted", note)}`);
				if (busy) add(` ${theme.fg("muted", "working…")}`);
				lines.push(...footer(theme, w, "↑/↓ move · enter select · esc close"));
				return lines;
			},
			invalidate() {},
			handleInput(data: string) {
				const items = mainItems(deps);
				if (matchesKey(data, Key.up)) cursor = Math.max(0, cursor - 1);
				else if (matchesKey(data, Key.down)) cursor = Math.min(items.length - 1, cursor + 1);
				else if (matchesKey(data, Key.return)) {
					const item = items[cursor];
					if (item) void act(item.action);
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
		const connected = await openConnection(ctx, deps, true);
		if (!connected) return;
		// A fresh connection is completed by choosing the lineup, so the friend
		// never has to discover a second command or edit a file.
		if (!deps.settings().models) await openModels(ctx, deps);
	}

	for (;;) {
		const action = await openMain(ctx, deps);
		if (action === "models") {
			await openModels(ctx, deps);
		} else if (action === "connection") {
			const connected = await openConnection(ctx, deps, false);
			if (connected && !deps.settings().models) await openModels(ctx, deps);
		} else {
			return;
		}
	}
}
