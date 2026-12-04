/**
 * pi's credential store (`<agent-dir>/auth.json`): the one place the CPA key
 * lives.
 *
 * pi gives extensions no API for this file, so it is handled the way pi's own
 * `AuthStorage` handles it: a JSON object keyed by provider id, each entry
 * `{ type: "api_key", key }` or an OAuth credential, written with two-space
 * indentation and mode `0600` when first created. Reads never throw. Writes
 * are a read-modify-write of that object under a temp file and rename, so a
 * crash leaves the old or the new file and every other provider's entry is
 * kept. pi re-reads the file whenever its revision changes, so a key written
 * here is honoured by the running session without a restart.
 *
 * This module never logs or returns other providers' entries, and never
 * rewrites a file it could not parse.
 */

import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { agentDir, saveSettings, PROVIDER_ID, type CpaSettings } from "./config.ts";

/** `<agent-dir>/auth.json`, honoring pi's own directory override. */
export function authPath(): string {
	return join(agentDir(), "auth.json");
}

/**
 * How long a write waits for pi's lock on auth.json. pi holds it for its whole
 * read-modify-write, and an OAuth refresh makes its network call inside that,
 * so it can stay held for seconds. A lock directory older than pi's own stale
 * setting is left over from a crashed process and is not waited for.
 */
const LOCK_WAIT_MS = 3_000;
const LOCK_STALE_MS = 30_000;

/** Rename can fail only because the file cannot be replaced, just rewritten. */
const IN_PLACE_ONLY = new Set(["EACCES", "EPERM", "EBUSY", "EXDEV"]);

export class CredentialStoreBusyError extends Error {
	constructor(path: string) {
		super(`pi is updating ${path} right now`);
		this.name = "CredentialStoreBusyError";
	}
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null | undefined)?.code;
	return typeof code === "string" ? code : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The parsed store. Missing file = empty; anything else that is not an object throws. */
function parseStore(text: string | undefined): Record<string, unknown> {
	if (text === undefined) return {};
	const parsed = JSON.parse(stripBom(text)) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("auth.json is not a JSON object");
	}
	return parsed as Record<string, unknown>;
}

function readText(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** The file pi writes: `auth.json` itself, or what it points at when it is a symlink. */
function resolveTarget(path: string): string {
	return existsSync(path) ? realpathSync(path) : path;
}

/** True while pi holds its lock (`auth.json.lock`, a directory) and it is not stale. */
function locked(target: string): boolean {
	try {
		const age = Date.now() - statSync(`${target}.lock`).mtimeMs;
		return age < LOCK_STALE_MS;
	} catch {
		return false;
	}
}

function pause(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Read-modify-write the store. `change` returns false when nothing needs
 * writing. Throws before touching anything when the file cannot be parsed or
 * pi is writing it.
 */
function update(path: string, change: (data: Record<string, unknown>) => boolean, waitMs: number): void {
	const target = resolveTarget(path);
	const deadline = Date.now() + waitMs;
	while (locked(target)) {
		if (Date.now() >= deadline) throw new CredentialStoreBusyError(path);
		pause(25);
	}

	const data = parseStore(readText(target));
	if (!change(data)) return;
	// The mode applies only on creation, so an administrator's mode survives.
	const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	const next = JSON.stringify(data, null, 2);
	const temp = `${target}.${process.pid}.tmp`;
	const options = { encoding: "utf8", mode } as const;
	let staged = true;
	try {
		writeFileSync(temp, next, options);
		chmodSync(temp, mode);
	} catch (error) {
		if (!inPlaceOnly(error)) throw error;
		staged = false;
	}
	if (!staged) {
		// The directory is not writable but the file is: rewrite it in place,
		// which is how pi itself writes auth.json.
		writeFileSync(target, next, options);
		return;
	}
	try {
		renameSync(temp, target);
	} catch (error) {
		if (!inPlaceOnly(error)) {
			void unlinkSync(temp);
			throw error;
		}
		// A bind-mounted auth.json cannot be replaced, only overwritten. The
		// temp file is kept if that fails, since it holds the complete content.
		copyFileSync(temp, target);
		unlinkSync(temp);
	}
}

/** Rename, or creating a sibling, fails this way when the file can only be rewritten. */
function inPlaceOnly(error: unknown): boolean {
	return IN_PLACE_ONLY.has(errorCode(error) ?? "");
}

/** The stored CPA key, or undefined when this provider has none it can use. Never throws. */
export function readCredential(path = authPath()): string | undefined {
	try {
		const entry = parseStore(readText(resolveTarget(path)))[PROVIDER_ID] as { key?: unknown } | undefined;
		if (!entry || typeof entry !== "object") return undefined;
		return typeof entry.key === "string" && entry.key.trim() ? entry.key : undefined;
	} catch {
		// Unreadable or malformed: no stored key, and nothing here writes over it.
		return undefined;
	}
}

/** Save the key as pi's `cpa` credential, replacing any earlier one. */
export function storeCredential(key: string, path = authPath(), waitMs = LOCK_WAIT_MS): void {
	const trimmed = key.trim();
	if (!trimmed) throw new Error("refusing to store an empty key");
	update(
		path,
		(data) => {
			data[PROVIDER_ID] = { type: "api_key", key: trimmed };
			return true;
		},
		waitMs,
	);
}

/** Forget the `cpa` credential; every other provider's entry is kept. */
export function removeCredential(path = authPath(), waitMs = LOCK_WAIT_MS): void {
	update(
		path,
		(data) => {
			if (!Object.prototype.hasOwnProperty.call(data, PROVIDER_ID)) return false;
			delete data[PROVIDER_ID];
			return true;
		},
		waitMs,
	);
}

export type KeyMigration =
	| { kind: "none" }
	| { kind: "moved"; warning?: string }
	| { kind: "kept"; error: string };

/**
 * Move a key saved by pi-cpa 0.2.3 or earlier (`apiKey` in cpa.json) into pi's
 * credential store. Runs at every load for as long as a legacy key exists, so
 * it resumes after a failure and finishes what another running session wrote
 * back. The key leaves cpa.json only once the store is seen to hold it; if the
 * store cannot be written, cpa.json keeps the key and the provider runs on it
 * as before.
 */
export function migrateLegacyKey(settings: CpaSettings, path = authPath()): KeyMigration {
	const legacy = settings.apiKey?.trim();
	if (!legacy) return { kind: "none" };
	if (!readCredential(path)) {
		try {
			storeCredential(legacy, path);
		} catch (error) {
			return { kind: "kept", error: errorMessage(error) };
		}
		if (!readCredential(path)) return { kind: "kept", error: "the store did not keep the key" };
	}
	try {
		saveSettings({ ...settings, apiKey: undefined });
	} catch (error) {
		return {
			kind: "moved",
			warning: `the key is in pi's credential store, but cpa.json could not be updated — ${errorMessage(error)}`,
		};
	}
	return { kind: "moved" };
}
