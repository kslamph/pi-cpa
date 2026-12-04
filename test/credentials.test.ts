import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, saveSettings, settingsPath, type CpaSettings } from "../config.ts";
import {
	CredentialStoreBusyError,
	authPath,
	migrateLegacyKey,
	readCredential,
	removeCredential,
	storeCredential,
} from "../credentials.ts";

let dir: string;
const savedEnv = { config: process.env.CPA_CONFIG, agent: process.env.PI_CODING_AGENT_DIR };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-cpa-credentials-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.CPA_CONFIG = join(dir, "cpa.json");
	// Nothing in this file may touch the real store.
	expect(authPath()).toBe(join(dir, "auth.json"));
	expect(settingsPath()).toBe(join(dir, "cpa.json"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	if (savedEnv.config === undefined) delete process.env.CPA_CONFIG;
	else process.env.CPA_CONFIG = savedEnv.config;
	if (savedEnv.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedEnv.agent;
});

const others = {
	wokey: { type: "api_key", key: "sk-other-provider" },
	"anthropic-oauth": { type: "oauth", access: "a", refresh: "r", expires: 1 },
};

function readStore(): Record<string, unknown> {
	return JSON.parse(readFileSync(authPath(), "utf8")) as Record<string, unknown>;
}

describe("storeCredential", () => {
	it("creates auth.json owner-only, in pi's own layout, holding only the cpa entry", () => {
		storeCredential("  sk-cpa-0001  ");
		const mode = statSync(authPath()).mode & 0o777;
		expect(mode).toBe(0o600);
		expect(readFileSync(authPath(), "utf8")).toBe(`${JSON.stringify({ cpa: { type: "api_key", key: "sk-cpa-0001" } }, null, 2)}`);
		expect(readCredential()).toBe("sk-cpa-0001");
	});

	it("keeps every other provider's entry and the file's existing mode", () => {
		writeFileSync(authPath(), JSON.stringify(others, null, 2));
		chmodSync(authPath(), 0o640);
		storeCredential("sk-cpa-0002");
		expect(readStore()).toEqual({ ...others, cpa: { type: "api_key", key: "sk-cpa-0002" } });
		expect(statSync(authPath()).mode & 0o777).toBe(0o640);
		storeCredential("sk-cpa-0003");
		expect(readStore()).toEqual({ ...others, cpa: { type: "api_key", key: "sk-cpa-0003" } });
	});

	it("never overwrites a file it cannot parse", () => {
		writeFileSync(authPath(), "{not json");
		expect(readCredential()).toBeUndefined();
		expect(() => storeCredential("sk-cpa-0004")).toThrow();
		expect(readFileSync(authPath(), "utf8")).toBe("{not json");
	});

	it("refuses an empty key before touching anything", () => {
		expect(() => storeCredential("   ")).toThrow(/empty key/);
		expect(existsSync(authPath())).toBe(false);
	});

	it("writes through a symlink instead of replacing it", () => {
		const real = join(dir, "real");
		mkdirSync(real);
		const target = join(real, "auth.json");
		writeFileSync(target, JSON.stringify(others));
		symlinkSync(target, authPath());
		storeCredential("sk-cpa-0005");
		expect(readlinkSync(authPath())).toBe(target);
		expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ ...others, cpa: { type: "api_key", key: "sk-cpa-0005" } });
	});
});

describe("readCredential", () => {
	it("is undefined for a missing entry, a foreign type or an empty key", () => {
		expect(readCredential()).toBeUndefined();
		writeFileSync(authPath(), JSON.stringify({ cpa: { type: "oauth", access: "a", refresh: "r", expires: 1 } }));
		expect(readCredential()).toBeUndefined();
		writeFileSync(authPath(), JSON.stringify({ cpa: { type: "api_key", key: "  " } }));
		expect(readCredential()).toBeUndefined();
		writeFileSync(authPath(), JSON.stringify({ cpa: "sk-not-an-object" }));
		expect(readCredential()).toBeUndefined();
	});

	it("reads a byte-order mark like pi does", () => {
		writeFileSync(authPath(), `\uFEFF${JSON.stringify({ cpa: { type: "api_key", key: "sk-cpa-0006" } })}`);
		expect(readCredential()).toBe("sk-cpa-0006");
	});
});

describe("removeCredential", () => {
	it("forgets only the cpa entry", () => {
		writeFileSync(authPath(), JSON.stringify({ ...others, cpa: { type: "api_key", key: "sk-cpa-0007" } }));
		removeCredential();
		expect(readStore()).toEqual(others);
	});

	it("leaves the file untouched when there is nothing to remove", () => {
		writeFileSync(authPath(), JSON.stringify(others));
		const before = statSync(authPath(), { bigint: true });
		removeCredential();
		const after = statSync(authPath(), { bigint: true });
		expect(after.mtimeNs).toBe(before.mtimeNs);
		expect(after.ino).toBe(before.ino);
	});
});

// Permissions mean nothing to root, and some cases here depend on them.
const limited = process.getuid?.() === 0;

describe("pi's lock", () => {
	it("waits for a held lock and gives up without writing", () => {
		writeFileSync(authPath(), JSON.stringify(others));
		mkdirSync(`${authPath()}.lock`);
		expect(() => storeCredential("sk-cpa-0009", authPath(), 80)).toThrow(CredentialStoreBusyError);
		expect(readStore()).toEqual(others);
	});

	it("does not wait for a lock a crashed process left behind", () => {
		const lock = `${authPath()}.lock`;
		mkdirSync(lock);
		const old = new Date(Date.now() - 120_000);
		utimesSync(lock, old, old);
		storeCredential("sk-cpa-0010", authPath(), 0);
		expect(readCredential()).toBe("sk-cpa-0010");
	});

	it.skipIf(limited)("rewrites the file in place, same inode, when its directory is not writable", () => {
		mkdirSync(join(dir, "locked"), { mode: 0o700 });
		const path = join(dir, "locked", "auth.json");
		writeFileSync(path, JSON.stringify(others));
		const inode = statSync(path, { bigint: true }).ino;
		chmodSync(join(dir, "locked"), 0o500);
		try {
			storeCredential("sk-cpa-0011", path, 0);
		} finally {
			chmodSync(join(dir, "locked"), 0o700);
		}
		expect(statSync(path, { bigint: true }).ino).toBe(inode);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...others, cpa: { type: "api_key", key: "sk-cpa-0011" } });
	});
});

const legacy: CpaSettings = {
	endpoint: "https://cpa.c2ph.com",
	apiKey: "sk-legacy-0012",
	models: [{ id: "claude-opus-5-5" }],
	catalog: { fetchedAt: 1, models: [{ id: "claude-opus-5-5", ownedBy: "anthropic" }] },
};

describe("migrateLegacyKey", () => {
	it("moves a key saved by pi-cpa 0.2.3 into the store and out of cpa.json", () => {
		saveSettings(legacy);
		expect(migrateLegacyKey(loadSettings())).toEqual({ kind: "moved" });
		expect(readCredential()).toBe("sk-legacy-0012");
		expect(statSync(authPath()).mode & 0o777).toBe(0o600);
		const { apiKey, ...rest } = legacy;
		expect(loadSettings()).toEqual(rest);
	});

	it("keeps a credential that is already there and still retires the legacy copy", () => {
		saveSettings(legacy);
		storeCredential("sk-newer-0013");
		expect(migrateLegacyKey(loadSettings())).toEqual({ kind: "moved" });
		expect(readCredential()).toBe("sk-newer-0013");
		expect(loadSettings().apiKey).toBeUndefined();
	});

	it("is a no-op without a legacy key", () => {
		saveSettings({ endpoint: legacy.endpoint, models: legacy.models });
		expect(migrateLegacyKey(loadSettings())).toEqual({ kind: "none" });
		expect(existsSync(authPath())).toBe(false);
	});

	it("leaves cpa.json as it was when the store cannot take the key", () => {
		saveSettings(legacy);
		writeFileSync(authPath(), "{not json");
		const result = migrateLegacyKey(loadSettings());
		expect(result.kind).toBe("kept");
		expect(loadSettings().apiKey).toBe("sk-legacy-0012");
		expect(readFileSync(authPath(), "utf8")).toBe("{not json");
	});

	it.skipIf(limited)("finishes on a later start when cpa.json could not be updated", () => {
		// cpa.json in a directory that cannot be written; auth.json in one that can.
		const folder = join(dir, "settings");
		mkdirSync(folder);
		process.env.CPA_CONFIG = join(folder, "cpa.json");
		saveSettings(legacy);
		chmodSync(folder, 0o500);
		try {
			expect(migrateLegacyKey(legacy)).toEqual({ kind: "moved", warning: expect.stringContaining("could not be updated") });
		} finally {
			chmodSync(folder, 0o700);
		}
		expect(readCredential()).toBe("sk-legacy-0012");
		// Both copies exist until the next start, and the stored one wins there.
		expect(loadSettings().apiKey).toBe("sk-legacy-0012");
		expect(migrateLegacyKey(loadSettings())).toEqual({ kind: "moved" });
		expect(loadSettings().apiKey).toBeUndefined();
	});

	it("resumes after an older session wrote the legacy layout back", () => {
		storeCredential("sk-current-0014");
		saveSettings(legacy);
		expect(migrateLegacyKey(loadSettings())).toEqual({ kind: "moved" });
		expect(readCredential()).toBe("sk-current-0014");
		expect(loadSettings().apiKey).toBeUndefined();
	});
});
