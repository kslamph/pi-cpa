/**
 * Configuration for the CPA provider.
 *
 * Everything the extension needs — endpoint, key, chosen lineup — lives in one
 * file under pi's agent directory (`<agent-dir>/cpa.json`, 0600). `models.json`
 * is never read for configuration and never written: the point of this package
 * is that a friend installs it, runs `/cpa`, and never edits JSON by hand.
 *
 * The catalog snapshot is persisted next to the selection so a later start can
 * register the same models without a network round-trip. It only ever holds
 * model ids and the upstream `owned_by` hint — never a key, never a response.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The three wire protocols this provider speaks. */
export type CpaApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export const CPA_APIS: readonly CpaApi[] = ["openai-completions", "openai-responses", "anthropic-messages"];

/** Short label for the selector row and status line. */
export const API_LABEL: Readonly<Record<CpaApi, string>> = {
	"openai-completions": "chat",
	"openai-responses": "responses",
	"anthropic-messages": "messages",
};

export function isCpaApi(value: unknown): value is CpaApi {
	return typeof value === "string" && (CPA_APIS as readonly string[]).includes(value);
}

/** One enabled model. `api` is present only when the user overrode the heuristic. */
export interface CpaModelChoice {
	id: string;
	api?: CpaApi;
}

/** One entry of the key-scoped `GET /v1/models` catalog. */
export interface CpaCatalogEntry {
	id: string;
	/** CPA's upstream hint (`openai`, `anthropic`, `zai`, …). */
	ownedBy?: string;
}

export interface CpaCatalog {
	fetchedAt: number;
	models: CpaCatalogEntry[];
}

export interface CpaSettings {
	/** Normalized origin, e.g. `https://cpa.c2ph.com`. */
	endpoint: string;
	/** Stored in this file (0600) by the `/cpa` panel. */
	apiKey?: string;
	/** Enabled lineup. `undefined` means "never configured" (defaults apply). */
	models?: CpaModelChoice[];
	/** Last successful catalog read, persisted for offline startup. */
	catalog?: CpaCatalog;
}

export const PROVIDER_ID = "cpa";
export const PROVIDER_NAME = "CPA";
export const DEFAULT_ENDPOINT = "https://cpa.c2ph.com";

/**
 * The lineup a fresh install starts with, in the owner's preferred order.
 * A model is only registered when the key's own catalog lists it.
 */
export const DEFAULT_MODELS: readonly string[] = [
	"claude-sonnet-5-5",
	"claude-opus-5-5",
	"claude-haiku-5-5",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.1-terra",
	"gpt-6-luna",
	"deepseek-v4.1-flash",
	"glm-5.4",
	"glm-5.3-flash",
];

/** Vendor tabs in the selector: the four the owner cares about, then the rest. */
export const VENDOR_ORDER: readonly string[] = [
	"DeepSeek",
	"OpenAI",
	"Anthropic",
	"Zhipu",
	"Google",
	"Qwen",
	"Moonshot",
	"xAI",
	"MiniMax",
	"Xiaomi",
	"Meta",
	"StepFun",
	"NVIDIA",
	"Other",
];

/** `<agent-dir>`, honoring pi's own override. */
export function agentDir(): string {
	const override = process.env.PI_CODING_AGENT_DIR?.trim();
	return override ? override : join(homedir(), ".pi", "agent");
}

/** `CPA_CONFIG` exists for tests; normal use never sets it. */
export function settingsPath(): string {
	return process.env.CPA_CONFIG ?? join(agentDir(), "cpa.json");
}

/** `models.json` is only read to warn about a conflicting hand-written block. */
export function modelsJsonPath(): string {
	return join(agentDir(), "models.json");
}

/**
 * Normalize what a person types into an origin.
 *
 * Accepts a bare host, a URL with a trailing slash, and the `…/v1` or
 * `…/v1beta` form people copy out of other tools. The stored value never has a
 * trailing slash or a protocol suffix, because each API derives its own path:
 * OpenAI routes use `<origin>/v1`, Anthropic uses `<origin>` (pi appends
 * `/v1/messages`).
 */
export function normalizeEndpoint(input: string): string | undefined {
	const raw = input.trim();
	if (!raw) return undefined;
	let url: URL;
	try {
		url = new URL(raw.includes("://") ? raw : `https://${raw}`);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	if (!url.hostname) return undefined;
	const path = url.pathname
		.replace(/\/+$/, "")
		.replace(/\/v1(beta)?$/i, "")
		.replace(/\/+$/, "");
	return `${url.protocol}//${url.host}${path}`;
}

/** The effective origin: stored value normalized, default when unusable. */
export function resolveEndpoint(input: string | undefined): string {
	return normalizeEndpoint(input ?? "") ?? DEFAULT_ENDPOINT;
}

/** Per-protocol base URL. The Anthropic adapter appends `/v1/messages` itself. */
export function baseUrlFor(api: CpaApi, endpoint: string): string {
	return api === "anthropic-messages" ? endpoint : `${endpoint}/v1`;
}

/** `sk-…4d2f` — enough to recognize a key, never enough to use one. */
export function maskKey(key: string | undefined): string {
	const trimmed = key?.trim();
	if (!trimmed) return "not set";
	if (trimmed.length <= 8) return "•".repeat(trimmed.length);
	return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

function dedupeChoices(choices: readonly CpaModelChoice[]): CpaModelChoice[] {
	const seen = new Set<string>();
	const out: CpaModelChoice[] = [];
	for (const choice of choices) {
		if (!choice.id || seen.has(choice.id)) continue;
		seen.add(choice.id);
		out.push(choice.api ? { id: choice.id, api: choice.api } : { id: choice.id });
	}
	return out;
}

export function loadSettings(): CpaSettings {
	try {
		const parsed = JSON.parse(readFileSync(settingsPath(), "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { endpoint: DEFAULT_ENDPOINT };
		const raw = parsed as Record<string, unknown>;
		const out: CpaSettings = {
			endpoint: normalizeEndpoint(typeof raw.endpoint === "string" ? raw.endpoint : "") ?? DEFAULT_ENDPOINT,
		};
		if (typeof raw.apiKey === "string" && raw.apiKey.trim()) out.apiKey = raw.apiKey.trim();
		if (Array.isArray(raw.models)) {
			const models: CpaModelChoice[] = [];
			for (const item of raw.models) {
				if (!item || typeof item !== "object" || Array.isArray(item)) continue;
				const entry = item as { id?: unknown; api?: unknown };
				if (typeof entry.id !== "string" || !entry.id.trim()) continue;
				models.push(isCpaApi(entry.api) ? { id: entry.id.trim(), api: entry.api } : { id: entry.id.trim() });
			}
			out.models = dedupeChoices(models);
		}
		if (raw.catalog && typeof raw.catalog === "object" && !Array.isArray(raw.catalog)) {
			const catalog = raw.catalog as { fetchedAt?: unknown; models?: unknown };
			const entries: CpaCatalogEntry[] = [];
			if (Array.isArray(catalog.models)) {
				for (const item of catalog.models) {
					if (typeof item === "string") {
						if (item.trim()) entries.push({ id: item.trim() });
						continue;
					}
					if (!item || typeof item !== "object" || Array.isArray(item)) continue;
					const entry = item as { id?: unknown; ownedBy?: unknown };
					if (typeof entry.id !== "string" || !entry.id.trim()) continue;
					entries.push(
						typeof entry.ownedBy === "string" && entry.ownedBy.trim()
							? { id: entry.id.trim(), ownedBy: entry.ownedBy.trim() }
							: { id: entry.id.trim() },
					);
				}
			}
			if (entries.length > 0) {
				out.catalog = {
					fetchedAt: typeof catalog.fetchedAt === "number" ? catalog.fetchedAt : 0,
					models: entries,
				};
			}
		}
		return out;
	} catch {
		// Missing or malformed is not fatal: the panel recreates the file.
		return { endpoint: DEFAULT_ENDPOINT };
	}
}

/**
 * Atomic, owner-only write. The key lives in this file, so a half-written file
 * must never be left behind and a pre-existing permissive mode must be fixed.
 */
export function saveSettings(settings: CpaSettings): void {
	const path = settingsPath();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
	chmodSync(temp, 0o600);
	renameSync(temp, path);
	chmodSync(path, 0o600);
}

/**
 * A hand-written `providers.cpa` block in `models.json` would layer above this
 * provider and shadow its key, so the panel warns instead of silently
 * double-registering. Read-only; nothing is modified.
 */
export function hasModelsJsonCpaBlock(): boolean {
	try {
		const parsed = JSON.parse(readFileSync(modelsJsonPath(), "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const providers = (parsed as { providers?: unknown }).providers;
		if (!providers || typeof providers !== "object" || Array.isArray(providers)) return false;
		return Object.prototype.hasOwnProperty.call(providers, PROVIDER_ID);
	} catch {
		return false;
	}
}
