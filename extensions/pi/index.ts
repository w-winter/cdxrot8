import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { accessTokenIdentity } from "../../server/lib/auth-file.js";
import { readAccountCredential, readAccountUsage, refreshAccountLimits } from "../../server/lib/account-service.js";
import { isEligibleForHeavyRun, normalizeAlias, rotationPolicyAliases } from "../../server/lib/accounts.js";
import { loadStore } from "../../server/lib/store.js";
import type {
  RateLimitRecord, RotationPolicy, StoredAccount, StoreFile, UsageRecord, UsageWindowRecord,
} from "../../server/lib/types.js";
import { usageWindows } from "../../server/lib/usage-windows.js";

const PROVIDER = "openai-codex";
const PIN_ENTRY = "codex-rotator-account";
const STATUS_KEY = "codex-auth-rotator";
const EXHAUSTED_USAGE_PERCENT = 100;
const pinSchema = z.object({ alias: z.string().min(1), accountId: z.string().min(1) });
const remoteIdentitySchema = z.object({ threadId: z.string(), accountScope: z.string().regex(/^[a-f0-9]{64}$/) });
type AccountPin = z.infer<typeof pinSchema>;
type SessionBinding =
  | { kind: "unbound" }
  | { kind: "pinned"; pin: AccountPin }
  | { kind: "remote"; scope: string };
type Selection =
  | { kind: "unselected" }
  | { kind: "selecting"; sessionId: string }
  | { kind: "selected"; sessionId: string; pin: AccountPin; accountBoundContext: boolean }
  | { kind: "failed"; sessionId: string; error: Error };
type AccountChoice =
  | { kind: "chosen"; pin: AccountPin }
  | { kind: "none"; reasons: string };

async function hasRotationAlternatives() {
  return (await loadStore()).accounts.length > 1;
}

function remoteAccountScope(ctx: ExtensionContext) {
  const scopeEntry = [...ctx.sessionManager.getEntries()].reverse().find((entry) => {
    if (entry.type !== "custom" || entry.customType !== "codex-context-agent") return false;
    const identity = remoteIdentitySchema.safeParse(entry.data);
    return identity.success && identity.data.threadId === ctx.sessionManager.getSessionId();
  });
  return scopeEntry?.type === "custom" ? remoteIdentitySchema.parse(scopeEntry.data).accountScope : null;
}

function describeWindows(limit: RateLimitRecord) {
  const { primary, weekly } = usageWindows(limit);
  const windows: [string, UsageWindowRecord | null][] = [["5-hour", primary], ["weekly", weekly]];
  return windows
    .flatMap(([label, window]) => window
      ? [`${label} ${window.usedPercent == null ? "usage unknown" : `${window.usedPercent}% used`}`]
      : [])
    .join(", ") || "no usage windows reported";
}

/**
 * Why an account cannot take a request, or null when it can. Preferred accounts must stay within the
 * policy's thresholds; other accounts serve until a window is exhausted or limits are blocked. An
 * unreadable quota means the account cannot take the request. Reads live quota without saving it, so
 * concurrent Pi sessions never contend for the vault lock.
 */
async function servingProblem(account: StoredAccount, policy: RotationPolicy, signal?: AbortSignal): Promise<string | null> {
  let usage: UsageRecord;
  try {
    usage = await readAccountUsage(account.alias, signal);
  } catch (error) {
    signal?.throwIfAborted();
    return `its quota is unavailable (${error instanceof Error ? error.message : "usage request failed"})`;
  }
  const limit = usage.rateLimit;
  if (usage.error != null || !limit) return `its quota is unavailable (${usage.error ?? "no rate limit reported"})`;
  if (policy.preferredAliases.includes(account.alias)) {
    return isEligibleForHeavyRun({ ...account, usage }, policy)
      ? null
      : `${describeWindows(limit)}, outside the policy's thresholds`;
  }
  const exhausted = !limit.allowed || limit.limitReached || [limit.primaryWindow, limit.secondaryWindow]
    .some((window) => window?.usedPercent != null && window.usedPercent >= EXHAUSTED_USAGE_PERCENT);
  return exhausted ? `${describeWindows(limit)}, exhausted or blocked` : null;
}

function storedAccount(store: StoreFile, pin: AccountPin) {
  return store.accounts.find((account) => account.alias === pin.alias && account.accountId === pin.accountId);
}

/** The first account in policy order, preferred before reserve, that can take a request. */
async function chooseAccount(store: StoreFile, excludedAlias: string | null, signal?: AbortSignal): Promise<AccountChoice> {
  const reasons: string[] = [];
  for (const alias of rotationPolicyAliases(store.rotationPolicy)) {
    if (alias === excludedAlias) continue;
    const account = store.accounts.find((item) => item.alias === alias);
    if (!account?.accountId) continue;
    const problem = await servingProblem(account, store.rotationPolicy, signal);
    if (!problem) return { kind: "chosen", pin: { alias, accountId: account.accountId } };
    reasons.push(`${alias}: ${problem}`);
  }
  return { kind: "none", reasons: reasons.join("; ") || "the rotation policy names no other stored account" };
}

async function resolvePinnedCredential(pin: AccountPin, signal?: AbortSignal) {
  const resolved = await readAccountCredential(pin.alias, signal);
  if (resolved.accountId !== pin.accountId) throw new Error(`Pinned account ${pin.alias} has changed identity`);
  return resolved;
}

function readSessionBinding(ctx: ExtensionContext): SessionBinding {
  const saved = [...ctx.sessionManager.getBranch()].reverse()
    .find((entry) => entry.type === "custom" && entry.customType === PIN_ENTRY);
  const scope = remoteAccountScope(ctx);
  if (saved?.type === "custom") {
    const pin = pinSchema.parse(saved.data);
    if (scope && createHash("sha256").update(pin.accountId).digest("hex") !== scope) {
      throw new Error("Codex rotation pin conflicts with this conversation's account-bound context");
    }
    return { kind: "pinned", pin };
  }
  return scope ? { kind: "remote", scope } : { kind: "unbound" };
}

function pinForRemoteScope(scope: string, store: StoreFile): AccountPin {
  const account = store.accounts.find((account) =>
    account.accountId != null && createHash("sha256").update(account.accountId).digest("hex") === scope);
  if (!account?.accountId) throw new Error("This conversation's Codex account is not registered in Codex Rotator");
  return { alias: account.alias, accountId: account.accountId };
}

export default async function codexAuthRotator(pi: ExtensionAPI) {
  const configPath = process.env.CODEX_ROTATOR_PI_CONFIG ?? path.join(
    os.homedir(), ".pi", "agent", "extensions", "codex-auth-rotator", "config.json",
  );
  const config = z.object({ enabled: z.boolean() }).strict().parse(JSON.parse(await fs.readFile(configPath, "utf8")));
  if (!config.enabled) return;

  let selection: Selection = { kind: "unselected" };
  let restoreAuth: (() => void) | undefined;
  let ui: ExtensionContext["ui"] | null = null;

  /**
   * Resolves the conversation's account for one request. When that account cannot take the request, the
   * conversation moves to the first account in policy order that can and stays there; a conversation
   * whose shared remote context belongs to its account stops instead.
   */
  async function credential(signal?: AbortSignal) {
    if (selection.kind === "failed") throw selection.error;
    if (selection.kind !== "selected") throw new Error("Codex account selection has not completed");
    const current = selection;
    const store = await loadStore();
    const account = storedAccount(store, current.pin);
    const problem = account ? await servingProblem(account, store.rotationPolicy, signal) : "it is no longer stored";
    if (!problem) return resolvePinnedCredential(current.pin, signal);
    if (current.accountBoundContext) {
      throw new Error(`${current.pin.alias} cannot take this request (${problem}), and this conversation's shared context belongs to it; no model request was submitted`);
    }
    const choice = await chooseAccount(store, current.pin.alias, signal);
    if (choice.kind === "none") {
      throw new Error(`${current.pin.alias} cannot take this request (${problem}) and no other stored account can (${choice.reasons}); no model request was submitted`);
    }
    pi.appendEntry(PIN_ENTRY, choice.pin);
    selection = { ...current, pin: choice.pin };
    const moved = `Codex account moved from ${current.pin.alias} to ${choice.pin.alias}: ${current.pin.alias} ${problem}`;
    console.error(`[codex-auth-rotator] ${moved} (session ${current.sessionId})`);
    ui?.setStatus(STATUS_KEY, `Codex account: ${choice.pin.alias}`);
    ui?.notify(moved, "warning");
    return resolvePinnedCredential(choice.pin, signal);
  }

  function restoreNormalAuth(ctx: ExtensionContext) {
    restoreAuth?.();
    restoreAuth = undefined;
    selection = { kind: "unselected" };
    ctx.ui.setStatus(STATUS_KEY, undefined);
  }

  async function initialize(ctx: ExtensionContext) {
    const sessionId = ctx.sessionManager.getSessionId();
    if (ctx.model?.provider !== PROVIDER) return false;
    if (!await hasRotationAlternatives()) {
      restoreNormalAuth(ctx);
      return false;
    }
    if (selection.kind === "selected" && selection.sessionId === sessionId) return true;
    const provider = ctx.modelRegistry.getRegisteredNativeProvider(PROVIDER) ?? ctx.modelRegistry.getProvider(PROVIDER);
    if (!provider?.auth.oauth) throw new Error("Codex rotation requires an OAuth-capable Codex provider");
    ui = ctx.ui;
    selection = { kind: "selecting", sessionId };

    try {
      const binding = readSessionBinding(ctx);
      const store = await loadStore();
      // Without a rotation policy, conversations without a pin or account-bound context keep Pi's saved login.
      if (binding.kind === "unbound" && rotationPolicyAliases(store.rotationPolicy).length === 0) {
        restoreNormalAuth(ctx);
        return false;
      }
      let pin: AccountPin;
      if (binding.kind === "pinned") {
        pin = binding.pin;
      } else if (binding.kind === "remote") {
        pin = pinForRemoteScope(binding.scope, store);
      } else {
        const choice = await chooseAccount(store, null, ctx.signal);
        if (choice.kind === "none") throw new Error(`No stored account can take this conversation (${choice.reasons})`);
        pin = choice.pin;
      }
      if (binding.kind !== "pinned") pi.appendEntry(PIN_ENTRY, pin);
      selection = { kind: "selected", sessionId, pin, accountBoundContext: remoteAccountScope(ctx) !== null };
      const selected = await credential(ctx.signal);
      ctx.ui.setStatus(STATUS_KEY, `Codex account: ${selected.alias}`);
      console.error(`[codex-auth-rotator] selected ${selected.alias} for session ${sessionId}`);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Codex account selection failed");
      selection = { kind: "failed", sessionId, error: failure };
      ctx.ui.notify(failure.message, "error");
    }

    if (restoreAuth) return true;
    // Pi Codex Provider checks object identity. Re-register the same provider so Pi also rebuilds models.json overrides.
    const { apiKey, oauth } = provider.auth;
    restoreAuth = () => {
      if (apiKey) provider.auth.apiKey = apiKey;
      else delete provider.auth.apiKey;
      provider.auth.oauth = oauth;
      if (ctx.modelRegistry.getRegisteredNativeProvider(PROVIDER) === provider) pi.registerProvider(provider);
    };
    provider.auth.apiKey = {
      name: "Codex Rotator",
      check: async () => ({ type: "oauth", source: "Codex Rotator" }),
      resolve: async (input) => {
        if (!await hasRotationAlternatives()) return apiKey?.resolve(input);
        return { auth: { apiKey: (await credential(input.signal)).access }, source: "Codex Rotator" };
      },
    };
    provider.auth.oauth = {
      ...oauth,
      refresh: async (stored, signal) => {
        if (!await hasRotationAlternatives()) return oauth.refresh(stored, signal);
        const identity = accessTokenIdentity(stored.access);
        const store = await loadStore();
        const account = store.accounts.find((account) => account.accountId === identity.accountId);
        if (!account) throw new Error("The saved Pi login is not registered in Codex Rotator");
        const refreshed = await readAccountCredential(account.alias, signal);
        return { ...stored, access: refreshed.access, refresh: refreshed.refresh, expires: refreshed.expires };
      },
      toAuth: async (stored) => {
        if (!await hasRotationAlternatives()) return oauth.toAuth(stored);
        return { apiKey: (await credential()).access };
      },
    };
    pi.registerProvider(provider);

    return true;
  }

  pi.on("session_start", async (_event, ctx) => { await initialize(ctx); });
  pi.on("session_shutdown", (_event, ctx) => restoreNormalAuth(ctx));
  pi.on("before_agent_start", async (_event, ctx) => {
    await initialize(ctx);
  });
  pi.registerCommand("codex-auth-use", {
    description: "Switch this idle conversation to a stored account while retaining its history",
    handler: async (args, ctx) => {
      try {
        if (!await hasRotationAlternatives()) {
          ctx.ui.notify("Rotation is inactive with fewer than two stored accounts; Pi uses its normal authentication", "info");
          return;
        }
        if (ctx.model?.provider !== PROVIDER) throw new Error("Select a Codex model before switching its account");
        if (!ctx.isIdle()) throw new Error("Wait for the current run to finish before switching accounts");
        const parsed = parseArgs({
          args: args.trim().split(/\s+/u).filter(Boolean),
          allowPositionals: true,
          strict: true,
        });
        const alias = normalizeAlias(parsed.positionals[0]);
        if (!alias || parsed.positionals.length !== 1) {
          throw new Error("Usage: /codex-auth-use <alias>");
        }
        const next = await readAccountCredential(alias, ctx.signal);
        const store = await loadStore();
        const account = store.accounts.find((account) => account.alias === alias);
        if (!account) throw new Error(`Account ${alias} is not stored`);
        const problem = await servingProblem(account, store.rotationPolicy, ctx.signal);
        if (problem) throw new Error(`Account ${alias} cannot take work: ${problem}`);
        if (selection.kind === "selected" && selection.pin.accountId === next.accountId) {
          ctx.ui.notify(`This conversation already uses ${alias}`, "info");
          return;
        }
        const scope = remoteAccountScope(ctx);
        if (scope && createHash("sha256").update(next.accountId).digest("hex") !== scope) {
          throw new Error("Codex rotation pin conflicts with this conversation's account-bound context");
        }
        const pin = { alias, accountId: next.accountId };
        pi.appendEntry(PIN_ENTRY, pin);
        selection = { kind: "selected", sessionId: ctx.sessionManager.getSessionId(), pin, accountBoundContext: scope !== null };
        ctx.ui.notify(`Selected ${alias}. Reloading this conversation's extensions; history is retained.`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "Account switch failed", "error");
        return;
      }
      await ctx.reload();
    },
  });
  pi.registerCommand("codex-auth-rotate", {
    description: "Refresh quotas and show the Codex account pinned to this conversation",
    handler: async (_args, ctx) => {
      if (!await hasRotationAlternatives()) {
        ctx.ui.notify("Rotation is inactive with fewer than two stored accounts; Pi uses its normal authentication", "info");
        return;
      }
      const result = await refreshAccountLimits();
      const alias = selection.kind === "selected" ? selection.pin.alias : "Pi's saved login";
      ctx.ui.notify(`Refreshed ${result.completed}/${result.total} accounts. Conversation account: ${alias}. Use /codex-auth-use <alias> to switch this conversation.`, result.failed ? "warning" : "info");
    },
  });
}
