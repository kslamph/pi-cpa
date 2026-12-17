/**
 * The CPA catalog: what the key can use, how each model is spoken to, and the
 * metadata pi needs.
 *
 * Two facts shape this file:
 *
 * 1. `GET /v1/models` is key-scoped. It lists exactly the models that key may
 *    call; a blocked model answers 403. So the catalog — not a baked list — is
 *    the registration boundary: a model missing here is never registered.
 * 2. CPA's catalog carries ids and an `owned_by` hint, no rates or limits. Those
 *    come from three sources in order: the owner-tuned table below, pi's own
 *    generated catalog, then family rules. Every row records which source it
 *    came from, so the selector can mark estimates instead of pretending.
 */

import type {
	AnthropicMessagesCompat,
	Api,
	Model,
	ModelCost,
	ModelInputLimits,
	ModelPromptCache,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import {
	baseUrlFor,
	DEFAULT_MODELS,
	PROVIDER_ID,
	type CpaApi,
	type CpaCatalog,
	type CpaCatalogEntry,
	type CpaModelChoice,
	type CpaSettings,
	VENDOR_ORDER,
} from "./config.ts";

// ── metadata shapes ───────────────────────────────────────────────────────────

type Compat = OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat;
export type MetaSource = "known" | "builtin" | "family" | "generic";

export interface CpaModelSpec {
	id: string;
	name: string;
	vendor: string;
	api: CpaApi;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	cost: ModelCost;
	thinkingLevelMap?: ThinkingLevelMap;
	compat?: Compat;
	promptCache?: ModelPromptCache;
	inputLimits?: ModelInputLimits;
	/** Where the numbers came from; `family`/`generic` rows are estimates. */
	metaSource: MetaSource;
}

// ── shared metadata ───────────────────────────────────────────────────────────

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const SESSION_AFFINITY_COMPLETIONS: OpenAICompletionsCompat = {
	sendSessionAffinityHeaders: true,
	sessionAffinityFormat: "openai",
};

const SESSION_AFFINITY_RESPONSES: OpenAIResponsesCompat = {
	sessionAffinityFormat: "openai",
};

const SESSION_AFFINITY_ANTHROPIC: AnthropicMessagesCompat = {
	sendSessionAffinityHeaders: true,
};

const OPENAI_THINKING: ThinkingLevelMap = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const ANTHROPIC_ADAPTIVE_THINKING: ThinkingLevelMap = { ...OPENAI_THINKING };

/** Haiku 5.5 can turn thinking off; the other 5.5 rows cannot. */
const ANTHROPIC_HAIKU_THINKING: ThinkingLevelMap = {
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const ANTHROPIC_ADAPTIVE_COMPAT: AnthropicMessagesCompat = {
	...SESSION_AFFINITY_ANTHROPIC,
	supportsMidConvoEffort: true,
	supportsMidConvoSystemMessages: true,
	supportsMidConvoToolChanges: true,
	forceAdaptiveThinking: true,
	supportsTemperature: false,
	supportsStrictTools: true,
};

const ANTHROPIC_PROMPT_CACHE: ModelPromptCache = { short: 300, long: 3600 };

/**
 * Lean image encoding, close to what Claude Code sends: long edge 1568 px (the
 * size Anthropic's vision stops gaining detail), at most 700 kB of base64 per
 * image. pi's defaults (2000 px, 4.5 MiB) let a few screenshots fill the
 * provider's request-size cap and cost many more tokens.
 */
const LEAN_IMAGE_RESIZE = { maxWidth: 1568, maxHeight: 1568, maxBytes: 700_000, jpegQuality: 80 } as const;

const LEAN_IMAGE_LIMITS: ModelInputLimits = { images: { resize: LEAN_IMAGE_RESIZE } };

const ANTHROPIC_INPUT_LIMITS: ModelInputLimits = {
	maxRequestBytes: 33_554_432,
	images: {
		maxPerRequest: 600,
		resize: LEAN_IMAGE_RESIZE,
	},
};

const IMAGE_RESIZE: ModelInputLimits = {
	images: {
		resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 },
	},
};

const ZAI_COMPAT: OpenAICompletionsCompat = {
	...SESSION_AFFINITY_COMPLETIONS,
	supportsStore: false,
	supportsDeveloperRole: false,
	supportsReasoningEffort: true,
	maxTokensField: "max_tokens",
	thinkingFormat: "zai",
	supportsStrictMode: true,
	zaiToolStream: true,
};

const ZAI_THINKING: ThinkingLevelMap = {
	off: "disabled",
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	xhigh: null,
	max: "max",
};

const DEEPSEEK_COMPAT: OpenAICompletionsCompat = {
	supportsStore: false,
	supportsDeveloperRole: false,
	maxTokensField: "max_tokens",
	requiresReasoningContentOnAssistantMessages: true,
};

const DEEPSEEK_THINKING: ThinkingLevelMap = {
	off: "none",
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	xhigh: null,
	max: "max",
};

const GEMINI_THINKING: ThinkingLevelMap = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

const QWEN_THINKING: ThinkingLevelMap = {
	off: "none",
	minimal: null,
	low: "low",
	medium: "medium",
	high: null,
	xhigh: "xhigh",
	max: null,
};

const KIMI_THINKING: ThinkingLevelMap = {
	off: null,
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	xhigh: null,
	max: "max",
};

const GROK_THINKING: ThinkingLevelMap = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

const MUSE_THINKING: ThinkingLevelMap = {
	off: null,
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

/** Ember supports `max` (and defaults to it); Spark 1.1–1.2 and the 1.3 contributor do not. */
const MUSE_EMBER_THINKING: ThinkingLevelMap = { ...MUSE_THINKING, max: "max" };

const NEMOTRON_THINKING: ThinkingLevelMap = {
	off: "none",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

// ── the tuned lineup ──────────────────────────────────────────────────────────

/**
 * Metadata for every model the owner's CPA is known to serve.
 *
 * Provenance, per column:
 * - `contextWindow`, `maxTokens`, `cost`: the vendor's own entry in pi's
 *   generated catalog — published limits and list prices, so a session's spend
 *   reads the same as normal API pricing even though CPA bills differently.
 *   Where the catalog has no first-party entry, the owner's measured values
 *   stay. A max output equal to the context window (Kimi K3, Grok 4.7) is a
 *   catalog bug, so the conservative 64k is kept.
 * - `thinkingLevelMap`, `compat`: the owner's tuned values, exercised against
 *   this proxy. Official maps are used where the tuned row has none, or where
 *   the official map exposes strictly more levels (Kimi, MiMo, Gemini Lite).
 */

type KnownSpec = Omit<CpaModelSpec, "metaSource" | "name"> & { name?: string };

type CostTier = NonNullable<ModelCost["tiers"]>[number];

function c(input: number, output: number, cacheRead = 0, cacheWrite = 0, tier?: CostTier): ModelCost {
	return tier ? { input, output, cacheRead, cacheWrite, tiers: [tier] } : { input, output, cacheRead, cacheWrite };
}

function t(inputTokensAbove: number, input: number, output: number, cacheRead: number, cacheWrite: number): CostTier {
	return { inputTokensAbove, input, output, cacheRead, cacheWrite };
}

const TIDEPOOL_COMPAT: OpenAICompletionsCompat = {
	supportsStore: false,
	supportsDeveloperRole: false,
	supportsReasoningEffort: true,
	maxTokensField: "max_tokens",
	supportsStrictMode: true,
	sendSessionAffinityHeaders: true,
	sessionAffinityFormat: "openai",
};

const MIMO_THINKING: ThinkingLevelMap = { off: "off", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null };
const STEP_THINKING: ThinkingLevelMap = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
const HY4_THINKING: ThinkingLevelMap = { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null };
const CROUTON_THINKING: ThinkingLevelMap = { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
const QWEN_MAX_THINKING: ThinkingLevelMap = { off: null, minimal: null, low: "low", medium: "medium", high: null, xhigh: "xhigh", max: null };

/** Shared shapes, applied before a row's own overrides. */
const P = {
	anthropic: {
		input: ["text", "image"],
		thinkingLevelMap: ANTHROPIC_ADAPTIVE_THINKING,
		compat: ANTHROPIC_ADAPTIVE_COMPAT,
		promptCache: ANTHROPIC_PROMPT_CACHE,
		inputLimits: ANTHROPIC_INPUT_LIMITS,
	},
	anthropicNoOff: {
		input: ["text", "image"],
		thinkingLevelMap: ANTHROPIC_HAIKU_THINKING,
		compat: ANTHROPIC_ADAPTIVE_COMPAT,
		promptCache: ANTHROPIC_PROMPT_CACHE,
		inputLimits: ANTHROPIC_INPUT_LIMITS,
	},
	responses: {
		input: ["text", "image"],
		thinkingLevelMap: OPENAI_THINKING,
		compat: SESSION_AFFINITY_RESPONSES,
	},
	responsesOff: {
		input: ["text", "image"],
		thinkingLevelMap: { ...OPENAI_THINKING, off: "none" },
		compat: SESSION_AFFINITY_RESPONSES,
	},
	muse: {
		input: ["text", "image"],
		thinkingLevelMap: MUSE_THINKING,
		compat: { sessionAffinityFormat: "openai-nosession" },
	},
	museEmber: {
		input: ["text", "image"],
		thinkingLevelMap: MUSE_EMBER_THINKING,
		compat: { sessionAffinityFormat: "openai-nosession" },
		inputLimits: LEAN_IMAGE_LIMITS,
	},
	zai: {
		input: ["text", "image"],
		thinkingLevelMap: ZAI_THINKING,
		compat: ZAI_COMPAT,
		inputLimits: IMAGE_RESIZE,
	},
	gemini: {
		input: ["text", "image"],
		thinkingLevelMap: { ...GEMINI_THINKING, xhigh: null },
		compat: SESSION_AFFINITY_COMPLETIONS,
	},
	geminiX: {
		input: ["text", "image"],
		thinkingLevelMap: GEMINI_THINKING,
		compat: SESSION_AFFINITY_COMPLETIONS,
	},
	geminiMinimal: {
		input: ["text", "image"],
		thinkingLevelMap: { ...GEMINI_THINKING, minimal: "minimal" },
		compat: SESSION_AFFINITY_COMPLETIONS,
	},
	plain: { input: ["text", "image"] },
} satisfies Record<string, Partial<KnownSpec>>;

function row(
	id: string,
	vendor: string,
	api: CpaApi,
	contextWindow: number,
	maxTokens: number,
	cost: ModelCost,
	profile: Partial<KnownSpec>,
	extra: Partial<KnownSpec> = {},
): KnownSpec {
	// The cast restores the required `input` that the partial spread drops.
	return { id, vendor, api, contextWindow, maxTokens, cost, reasoning: true, input: ["text", "image"], ...profile, ...extra } as KnownSpec;
}

const KNOWN: Readonly<Record<string, KnownSpec>> = Object.fromEntries(
	[
		row("gpt-6.2-astra", "OpenAI", "openai-responses", 1_050_000, 128_000, c(8, 40, 0.4, 10, t(272_000, 16, 60, 0.8, 20)), P.responses),
		row("gpt-6.2-sol", "OpenAI", "openai-responses", 1_050_000, 128_000, c(2, 10, 0.1, 2.5, t(272_000, 4, 15, 0.2, 5)), P.responses),
		row("gpt-6-luna", "OpenAI", "openai-responses", 1_050_000, 128_000, c(0.1, 0.5, 0.01, 0.125, t(272_000, 0.2, 0.75, 0.02, 0.25)), P.responsesOff),
		// 500k is the window openai-codex publishes for terra and the owner measured
		// through this proxy; the plain `openai` entry says 272k.
		row("gpt-6.1-terra", "OpenAI", "openai-responses", 1_050_000, 128_000, c(1, 5, 0.05, 1.25, t(272_000, 2, 7.5, 0.1, 2.5)), P.responsesOff),
		row("gemini-4-argon", "Google", "openai-completions", 1_048_576, 65_536, c(2, 10, 0.1, 0), P.gemini),
		row("gemini-4-hydrogen", "Google", "openai-completions", 1_048_576, 65_536, c(1.5, 7.5, 0.075, 0), P.geminiX),
		row("gemini-4-neon", "Google", "openai-completions", 1_048_576, 65_536, c(3, 15, 0.15, 0), P.geminiX),
		row("gemini-3.8-flash", "Google", "openai-completions", 1_048_576, 65_536, c(0.75, 3.75, 0.075, 0), P.gemini),
		row("gemini-3-flash", "Google", "openai-completions", 1_048_576, 64_000, c(0.5, 2.5, 0.05, 0), P.gemini),
		row("gemini-3.5-flash-lite", "Google", "openai-completions", 1_048_576, 65_536, c(0.3, 2.5, 0.03, 0), P.geminiMinimal),
		row("glm-5.3", "Zhipu", "openai-completions", 1_000_000, 131_072, c(1.4, 4.4, 0.26, 0), P.zai, { input: ["text"] }),
		row("glm-5.4", "Zhipu", "openai-completions", 1_000_000, 131_072, c(1.19516, 4.18306, 0.29879, 0), P.zai),
		row("glm-5.3-flash", "Zhipu", "openai-completions", 1_000_000, 131_072, c(0.15, 0.5, 0.03, 0), P.zai),
		row("tidepool-alpha-free", "Other", "openai-completions", 1_048_576, 131_072, c(0, 0, 0, 0), P.plain, {
			input: ["text"],
			thinkingLevelMap: OPENAI_THINKING,
			compat: TIDEPOOL_COMPAT,
		}),
		row("deepseek-v4.1-flash", "DeepSeek", "openai-completions", 1_048_576, 384_000, c(0.3, 1.2, 0.006, 0), P.plain, {
			thinkingLevelMap: DEEPSEEK_THINKING,
			compat: DEEPSEEK_COMPAT,
			inputLimits: LEAN_IMAGE_LIMITS,
		}),
		row("qwen3.8-flash", "Qwen", "openai-completions", 1_000_000, 131_072, c(0.16, 0.47, 0.016, 0.16), P.plain, {
			thinkingLevelMap: QWEN_THINKING,
		}),
		row("claude-opus-5-5", "Anthropic", "anthropic-messages", 1_000_000, 128_000, c(4, 20, 0.2, 5), P.anthropic),
		row("claude-sonnet-5-5", "Anthropic", "anthropic-messages", 1_000_000, 128_000, c(2, 10, 0.1, 2.5), P.anthropic),
		row("claude-haiku-5-5", "Anthropic", "anthropic-messages", 1_000_000, 128_000, c(0.1, 0.5, 0.01, 0.125, t(100_000, 0.5, 2.5, 0.05, 0.625)), P.anthropicNoOff),
		row("claude-opus-4-6-thinking", "Anthropic", "anthropic-messages", 1_000_000, 128_000, c(5, 25, 0.5, 6.25), P.anthropic),
		row("claude-sonnet-4-6", "Anthropic", "anthropic-messages", 1_000_000, 128_000, c(3, 15, 0.3, 3.75), P.anthropic),
		row("qwen3.8-max", "Qwen", "openai-completions", 1_000_000, 131_072, c(2, 6, 0.25, 2), P.plain, {
			thinkingLevelMap: QWEN_MAX_THINKING,
		}),
		row("muse-spark-1.3-contributor", "Meta", "openai-responses", 1_048_576, 131_072, c(0.1, 0.2, 0.002, 0), P.muse),
		// Zen caps Ember output at 270k (Meta direct allows 524,288); see models.dev
		// providers/opencode/models/muse-ember-1.1-free.toml.
		row("muse-ember-1.1-free", "Meta", "openai-responses", 1_048_576, 270_000, c(0, 0, 0, 0), P.museEmber),
		row("minimax-m3.1-flash", "MiniMax", "openai-completions", 1_000_000, 128_000, c(0.09, 0.36, 0.009, 0), P.plain, {
			thinkingLevelMap: OPENAI_THINKING,
		}),
		row("grok-4.7", "xAI", "openai-completions", 500_000, 64_000, c(2, 6, 0.5, 0, t(200_000, 4, 12, 1, 0)), P.plain, {
			thinkingLevelMap: GROK_THINKING,
		}),
		row("hy4-preview", "Other", "openai-completions", 1_024_000, 128_000, c(0.834, 2.501, 0.042, 0), P.plain, {
			input: ["text"],
			thinkingLevelMap: HY4_THINKING,
		}),
		row("mimo-v2.6-flash", "Xiaomi", "openai-completions", 1_048_576, 131_072, c(0.14, 0.28, 0.0028, 0), P.plain, {
			thinkingLevelMap: MIMO_THINKING,
		}),
		row("mimo-v2.6-pro", "Xiaomi", "openai-completions", 1_048_576, 131_072, c(0.435, 0.87, 0.0036, 0), P.plain, {
			thinkingLevelMap: MIMO_THINKING,
		}),
		row("minimax-m3", "MiniMax", "openai-completions", 1_000_000, 128_000, c(0.3, 1.2, 0.06, 0, t(512_000, 0.6, 2.4, 0.12, 0)), P.plain),
		row("kimi-k3", "Moonshot", "openai-completions", 1_048_576, 64_000, c(3, 15, 0.3, 0), P.plain, {
			thinkingLevelMap: KIMI_THINKING,
		}),
		row("kimi-k3.1-pro", "Moonshot", "openai-completions", 1_048_576, 64_000, c(2, 10, 0.2, 0), P.plain, {
			thinkingLevelMap: KIMI_THINKING,
		}),
		row("step-5-preview", "StepFun", "openai-completions", 1_000_000, 64_000, c(1, 2.7, 0.1, 0), P.plain, {
			thinkingLevelMap: STEP_THINKING,
		}),
		row("iceman-contributor-free", "Other", "openai-completions", 262_144, 64_000, c(0, 0, 0, 0), P.plain, { input: ["text"] }),
		row("crouton-alpha", "Other", "openai-completions", 1_048_576, 64_000, c(0, 0, 0, 0), P.plain, {
			thinkingLevelMap: CROUTON_THINKING,
		}),
		row("openrouter-free", "Other", "openai-completions", 1_048_576, 64_000, c(0, 0, 0, 0), P.plain, {
			thinkingLevelMap: CROUTON_THINKING,
		}),
		row("deepseek-v4.1-flash-free", "DeepSeek", "openai-completions", 200_000, 32_000, c(0, 0, 0, 0), P.plain, {
			thinkingLevelMap: DEEPSEEK_THINKING,
			compat: DEEPSEEK_COMPAT,
			inputLimits: LEAN_IMAGE_LIMITS,
		}),
		row("hy4-flash-free", "Other", "openai-completions", 1_048_576, 128_000, c(0, 0, 0, 0), P.plain, {
			thinkingLevelMap: HY4_THINKING,
		}),
		row("mimo-v2.6-flash-free", "Other", "openai-completions", 200_000, 128_000, c(0, 0, 0, 0), P.plain),
		row("nemotron-3.5-super-vl-free", "Other", "openai-completions", 1_048_576, 131_072, c(0, 0, 0, 0), P.plain, {
			thinkingLevelMap: NEMOTRON_THINKING,
		}),
		row("codex-auto-review", "OpenAI", "openai-responses", 272_000, 128_000, c(1, 5, 0.05, 1.25), P.responses),
		row("gpt-6-chat-thinking", "OpenAI", "openai-responses", 272_000, 128_000, c(1, 5, 0.05, 1.25), P.responses),
	].map((spec) => [spec.id, spec]),
);

// ── family rules ──────────────────────────────────────────────────────────────

interface FamilyRule {
	test: RegExp;
	vendor: string;
	api: CpaApi;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap?: ThinkingLevelMap;
	compat?: Compat;
	promptCache?: ModelPromptCache;
	inputLimits?: ModelInputLimits;
}

/**
 * First match wins. The order matters: the Claude 5.5 rule must come before the
 * generic Claude rule, and the Codex/GPT rules before the catch-all.
 */
const FAMILIES: readonly FamilyRule[] = [
	{
		test: /^claude-(opus|sonnet|haiku)-5/i,
		vendor: "Anthropic",
		api: "anthropic-messages",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		thinkingLevelMap: ANTHROPIC_ADAPTIVE_THINKING,
		compat: ANTHROPIC_ADAPTIVE_COMPAT,
		promptCache: ANTHROPIC_PROMPT_CACHE,
		inputLimits: ANTHROPIC_INPUT_LIMITS,
	},
	{
		test: /^claude/i,
		vendor: "Anthropic",
		api: "anthropic-messages",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		compat: SESSION_AFFINITY_ANTHROPIC,
		promptCache: ANTHROPIC_PROMPT_CACHE,
		inputLimits: ANTHROPIC_INPUT_LIMITS,
	},
	{
		test: /^gpt-oss/i,
		vendor: "OpenAI",
		api: "openai-completions",
		reasoning: true,
		input: ["text"],
		contextWindow: 131_072,
		maxTokens: 32_768,
		thinkingLevelMap: OPENAI_THINKING,
	},
	{
		test: /^muse-ember/i,
		vendor: "Meta",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 270_000,
		thinkingLevelMap: MUSE_EMBER_THINKING,
		compat: { sessionAffinityFormat: "openai-nosession" },
		inputLimits: LEAN_IMAGE_LIMITS,
	},
	{
		test: /^muse/i,
		vendor: "Meta",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		thinkingLevelMap: MUSE_THINKING,
		compat: { sessionAffinityFormat: "openai-nosession" },
	},
	{
		test: /^(gpt-6|gpt-5|codex|o[1-9])([-.]|$)/i,
		vendor: "OpenAI",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 272_000,
		maxTokens: 64_000,
		thinkingLevelMap: OPENAI_THINKING,
		compat: SESSION_AFFINITY_RESPONSES,
	},
	{
		test: /^deepseek/i,
		vendor: "DeepSeek",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinkingLevelMap: DEEPSEEK_THINKING,
		compat: DEEPSEEK_COMPAT,
		inputLimits: LEAN_IMAGE_LIMITS,
	},
	{
		test: /^glm/i,
		vendor: "Zhipu",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		thinkingLevelMap: ZAI_THINKING,
		compat: ZAI_COMPAT,
		inputLimits: IMAGE_RESIZE,
	},
	{
		test: /^gemini/i,
		vendor: "Google",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 64_000,
		thinkingLevelMap: GEMINI_THINKING,
		compat: SESSION_AFFINITY_COMPLETIONS,
	},
	{
		test: /^qwen/i,
		vendor: "Qwen",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		thinkingLevelMap: QWEN_THINKING,
	},
	{
		test: /^(kimi|moonshot)/i,
		vendor: "Moonshot",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 64_000,
		thinkingLevelMap: KIMI_THINKING,
	},
	{
		test: /^grok/i,
		vendor: "xAI",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 500_000,
		maxTokens: 64_000,
		thinkingLevelMap: GROK_THINKING,
	},
	{
		test: /^minimax/i,
		vendor: "MiniMax",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		thinkingLevelMap: OPENAI_THINKING,
	},
	{
		test: /^mimo/i,
		vendor: "Xiaomi",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 128_000,
	},
	{
		test: /^muse-ember/i,
		vendor: "Meta",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 270_000,
		thinkingLevelMap: MUSE_EMBER_THINKING,
		inputLimits: LEAN_IMAGE_LIMITS,
	},
	{
		test: /^muse/i,
		vendor: "Meta",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 64_000,
		thinkingLevelMap: MUSE_THINKING,
	},
	{
		test: /^step/i,
		vendor: "StepFun",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	},
	{
		test: /^nemotron/i,
		vendor: "NVIDIA",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 64_000,
		thinkingLevelMap: NEMOTRON_THINKING,
	},
];

function familyFor(id: string): FamilyRule | undefined {
	return FAMILIES.find((family) => family.test.test(id));
}

// ── pi's generated catalog ────────────────────────────────────────────────────

/**
 * The same id exists in several providers with different facts, and the
 * resellers are the ones with wrong numbers: `azure`/`github-copilot` report a
 * 1.05M window for GPT-6.2, `opencode` reports different GLM prices, and
 * `cloudflare-ai-gateway` caps Gemini at 32k. Only the vendor's own entries are
 * trustworthy, so the index is built from this list and nothing else.
 */
const BUILTIN_PROVIDERS: readonly string[] = [
	"anthropic",
	"openai",
	"openai-codex",
	"zai",
	"deepseek",
	"google",
	"google-vertex",
	"moonshotai",
	"xai",
	"minimax",
	"meta",
	"xiaomi",
	"mistral",
	"nvidia",
];

let builtinCache: Map<string, Model<Api>> | undefined;

function builtinModel(id: string): Model<Api> | undefined {
	if (!builtinCache) {
		const index = new Map<string, Model<Api>>();
		for (const provider of BUILTIN_PROVIDERS) {
			let models: readonly Model<Api>[] = [];
			try {
				models = getBuiltinModels(provider as Parameters<typeof getBuiltinModels>[0]) as readonly Model<Api>[];
			} catch {
				continue;
			}
			for (const model of models) {
				if (!index.has(model.id)) index.set(model.id, model);
			}
		}
		builtinCache = index;
	}
	return builtinCache.get(id);
}

// ── classification ────────────────────────────────────────────────────────────

/**
 * The protocol used to call a model.
 *
 * Claude speaks Messages and GPT-6/Codex speak Responses natively; everything
 * else is safest over Chat Completions, which CPA translates for every upstream.
 * Only ids missing from the tuned table reach this heuristic.
 */
export function classifyApi(id: string, ownedBy?: string): CpaApi {
	const lower = id.toLowerCase();
	const owner = ownedBy?.toLowerCase();
	if (lower.startsWith("claude")) return "anthropic-messages";
	if (/^(gpt-6|gpt-5|codex|o[1-9])([-.]|$)/.test(lower)) return "openai-responses";
	if (owner === "anthropic") return "anthropic-messages";
	if (owner === "openai" && lower.startsWith("gpt-")) return "openai-responses";
	return "openai-completions";
}

export function vendorOf(id: string): string {
	return familyFor(id)?.vendor ?? "Other";
}

/**
 * Image generators, embeddings and speech models show up in `/v1/models` on a
 * CPA that fronts those upstreams, but pi only calls chat models. Hiding them
 * keeps the picker honest instead of offering a row that can only fail.
 */
const NON_CHAT =
	/(^|[-_.])(image|images|flux|sdxl|stable-diffusion|dreamshaper|inpainting|embedding|embeddings|rerank|whisper|tts)([-_.]|$)/i;

export function isChatModel(id: string): boolean {
	return !NON_CHAT.test(id);
}

/** The catalog entries a pi provider can actually use. */
export function chatModels(catalog: CpaCatalog | undefined): CpaCatalogEntry[] {
	return (catalog?.models ?? []).filter((entry) => isChatModel(entry.id));
}

const ACRONYMS: Readonly<Record<string, string>> = {
	gpt: "GPT",
	glm: "GLM",
	mimo: "MiMo",
};

function prettyName(id: string): string {
	return id
		.split(/[-_]/)
		.filter(Boolean)
		.map((part) => {
			const lower = part.toLowerCase();
			const acronym = ACRONYMS[lower];
			if (acronym) return acronym;
			if (/^\d/.test(part)) return part;
			if (part.length <= 3) return part.toUpperCase();
			return part.charAt(0).toUpperCase() + part.slice(1);
		})
		.join(" ");
}

// ── resolution ────────────────────────────────────────────────────────────────

function fromFamily(id: string, family: FamilyRule, api: CpaApi, source: MetaSource): CpaModelSpec {
	// A compat block only makes sense for the API it was written for.
	const compat = family.api === api ? family.compat : undefined;
	return {
		id,
		name: prettyName(id),
		vendor: family.vendor,
		api,
		reasoning: family.reasoning,
		input: [...family.input],
		contextWindow: family.contextWindow,
		maxTokens: family.maxTokens,
		cost: { ...ZERO_COST },
		...(family.thinkingLevelMap ? { thinkingLevelMap: family.thinkingLevelMap } : {}),
		...(compat ? { compat } : {}),
		...(family.promptCache ? { promptCache: family.promptCache } : {}),
		...(family.inputLimits ? { inputLimits: family.inputLimits } : {}),
		metaSource: source,
	};
}

/**
 * Resolve one catalog id into the full spec. The protocol is never chosen by
 * the user: a tuned row records the one verified for this proxy, and anything
 * else falls back to the heuristic.
 */
export function specFor(id: string, ownedBy?: string): CpaModelSpec {
	const known = KNOWN[id];
	const api = known?.api ?? classifyApi(id, ownedBy);
	if (known) {
		const compat = known.api === api ? known.compat : undefined;
		return {
			...known,
			name: known.name ?? builtinModel(id)?.name ?? prettyName(id),
			api,
			...(compat ? { compat } : { compat: undefined }),
			metaSource: "known",
		};
	}
	const builtin = builtinModel(id);
	if (builtin) {
		const family = familyFor(id);
		const compat = family?.api === api ? family.compat : undefined;
		return {
			id,
			name: builtin.name || prettyName(id),
			vendor: family?.vendor ?? "Other",
			api,
			reasoning: builtin.reasoning,
			input: [...builtin.input],
			contextWindow: builtin.contextWindow,
			maxTokens: builtin.maxTokens,
			cost: { ...builtin.cost },
			...(builtin.thinkingLevelMap ? { thinkingLevelMap: builtin.thinkingLevelMap } : {}),
			...(compat ? { compat } : {}),
			...(builtin.promptCache ? { promptCache: builtin.promptCache } : {}),
			...(builtin.inputLimits ? { inputLimits: builtin.inputLimits } : {}),
			metaSource: "builtin",
		};
	}
	const family = familyFor(id);
	if (family) return fromFamily(id, family, api, "family");
	return {
		id,
		name: prettyName(id),
		vendor: "Other",
		api,
		reasoning: false,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 16_384,
		cost: { ...ZERO_COST },
		metaSource: "generic",
	};
}

/** The pi model object for one spec. */
export function toModel(spec: CpaModelSpec, endpoint: string): Model<CpaApi> {
	return {
		id: spec.id,
		name: spec.name,
		api: spec.api,
		provider: PROVIDER_ID,
		baseUrl: baseUrlFor(spec.api, endpoint),
		reasoning: spec.reasoning,
		input: spec.input,
		cost: spec.cost,
		contextWindow: spec.contextWindow,
		maxTokens: spec.maxTokens,
		...(spec.thinkingLevelMap ? { thinkingLevelMap: spec.thinkingLevelMap } : {}),
		...(spec.compat ? { compat: spec.compat } : {}),
		...(spec.promptCache ? { promptCache: spec.promptCache } : {}),
		...(spec.inputLimits ? { inputLimits: spec.inputLimits } : {}),
	};
}

// ── selection ─────────────────────────────────────────────────────────────────

/** The selection as configured, or the default lineup limited to this catalog. */
export function enabledChoices(settings: CpaSettings, catalog: CpaCatalog | undefined): CpaModelChoice[] {
	if (settings.models) return settings.models;
	const available = new Set(chatModels(catalog).map((entry) => entry.id));
	return DEFAULT_MODELS.filter((id) => available.has(id)).map((id) => ({ id }));
}

/**
 * The models that are actually registered: selected *and* present in the
 * key-scoped catalog. A blocked model is never registered, which is why a
 * missing catalog registers nothing at all.
 */
export function registeredSpecs(settings: CpaSettings, catalog: CpaCatalog | undefined): CpaModelSpec[] {
	if (!catalog || catalog.models.length === 0) return [];
	const byId = new Map(chatModels(catalog).map((entry) => [entry.id, entry]));
	const specs: CpaModelSpec[] = [];
	for (const choice of enabledChoices(settings, catalog)) {
		const entry = byId.get(choice.id);
		if (!entry) continue;
		specs.push(specFor(choice.id, entry.ownedBy));
	}
	return specs;
}

/** Selected ids the current key cannot use (shown as a warning, never registered). */
export function unavailableChoices(settings: CpaSettings, catalog: CpaCatalog | undefined): string[] {
	if (!catalog) return [];
	const available = new Set(chatModels(catalog).map((entry) => entry.id));
	return enabledChoices(settings, catalog)
		.map((choice) => choice.id)
		.filter((id) => !available.has(id));
}

/** Vendor-first ordering for the selector and for the saved lineup. */
export function sortSpecs(specs: readonly CpaModelSpec[]): CpaModelSpec[] {
	const vendorRank = (vendor: string): number => {
		const index = VENDOR_ORDER.indexOf(vendor);
		return index < 0 ? VENDOR_ORDER.length : index;
	};
	const defaultRank = (id: string): number => {
		const index = DEFAULT_MODELS.indexOf(id);
		return index < 0 ? DEFAULT_MODELS.length : index;
	};
	return [...specs].sort(
		(a, b) =>
			vendorRank(a.vendor) - vendorRank(b.vendor) ||
			defaultRank(a.id) - defaultRank(b.id) ||
			a.id.localeCompare(b.id),
	);
}

// ── catalog fetch ─────────────────────────────────────────────────────────────

export type CatalogResult =
	| { ok: true; models: CpaCatalogEntry[] }
	| { ok: false; error: string };

const CATALOG_TIMEOUT_MS = 12_000;

function parseCatalog(body: unknown): CpaCatalogEntry[] | undefined {
	if (!body || typeof body !== "object") return undefined;
	const root = body as { data?: unknown; models?: unknown };
	const list = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : undefined;
	if (!list) return undefined;
	const seen = new Set<string>();
	const entries: CpaCatalogEntry[] = [];
	for (const item of list) {
		if (typeof item === "string") {
			const id = item.trim();
			if (id && !seen.has(id)) {
				seen.add(id);
				entries.push({ id });
			}
			continue;
		}
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const raw = item as { id?: unknown; owned_by?: unknown };
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const ownedBy = typeof raw.owned_by === "string" ? raw.owned_by.trim() : "";
		entries.push(ownedBy ? { id, ownedBy } : { id });
	}
	return entries;
}

function statusError(status: number): string {
	if (status === 401) return "the key was rejected (401)";
	if (status === 403) return "this key has no access (403)";
	if (status === 404) return "no /v1/models on this endpoint (404)";
	return `the endpoint answered HTTP ${status}`;
}

/**
 * Read the key-scoped catalog. Never throws: the caller decides whether a
 * failure keeps the last snapshot (startup) or blocks a save (setup).
 */
export async function fetchCatalog(
	endpoint: string,
	apiKey: string,
	signal?: AbortSignal,
): Promise<CatalogResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
	const forwardAbort = (): void => controller.abort();
	signal?.addEventListener("abort", forwardAbort, { once: true });
	try {
		const response = await fetch(`${endpoint}/v1/models`, {
			headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
			signal: controller.signal,
		});
		if (!response.ok) return { ok: false, error: statusError(response.status) };
		const body = (await response.json().catch(() => undefined)) as unknown;
		const models = parseCatalog(body);
		if (!models) return { ok: false, error: "the endpoint did not return a model list" };
		return { ok: true, models };
	} catch (error) {
		if (controller.signal.aborted && !signal?.aborted) return { ok: false, error: "the catalog request timed out" };
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `cannot reach ${endpoint} — ${message}` };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", forwardAbort);
	}
}
