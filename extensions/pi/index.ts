import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { accessTokenIdentity } from "../../server/lib/auth-file.js";
import { readAccountCredential, refreshAccountLimits } from "../../server/lib/account-service.js";
import { isEligibleForHeavyRun, normalizeAlias, selectRotationTarget } from "../../server/lib/accounts.js";
import { loadStore } from "../../server/lib/store.js";
import type { StoreFile } from "../../server/lib/types.js";

const PROVIDER = "openai-codex";
const PIN_ENTRY = "codex-rotator-account";
const EXHAUSTED_USAGE_PERCENT = 100;
const pinSchema = z.object({ alias: z.string().min(1), accountId: z.string().min(1) });
const remoteIdentitySchema = z.object({ threadId: z.string(), accountScope: z.string().regex(/^[a-f0-9]{64}$/) });
type AccountPin = z.infer<typeof pinSchema>;
type SessionBinding =
  | { kind: "new" }
  | { kind: "pinned"; pin: AccountPin }
  | { kind: "remote"; scope: string }
  | { kind: "existing"; accountId: string };
type Selection =
  | { kind: "unselected" }
  | { kind: "selecting"; sessionId: string }
  | { kind: "selected"; sessionId: string; pin: AccountPin }
  | { kind: "failed"; sessionId: string; error: Error };

function remoteAccountScope(ctx: ExtensionContext) {
  const scopeEntry = [...ctx.sessionManager.getEntries()].reverse().find((entry) => {
    if (entry.type !== "custom" || entry.customType !== "codex-context-agent") return false;
    const identity = remoteIdentitySchema.safeParse(entry.data);
    return identity.success && identity.data.threadId === ctx.sessionManager.getSessionId();
  });
  return scopeEntry?.type === "custom" ? remoteIdentitySchema.parse(scopeEntry.data).accountScope : null;
}

async function readSessionBinding(ctx: ExtensionContext): Promise<SessionBinding> {
  const entries = ctx.sessionManager.getBranch();
  const saved = [...entries].reverse().find((entry) => entry.type === "custom" && entry.customType === PIN_ENTRY);
  const scope = remoteAccountScope(ctx);
  if (saved?.type === "custom") {
    const pin = pinSchema.parse(saved.data);
    if (scope && createHash("sha256").update(pin.accountId).digest("hex") !== scope) {
      throw new Error("Codex rotation pin conflicts with this conversation's account-bound context");
    }
    return { kind: "pinned", pin };
  }
  if (scope) return { kind: "remote", scope };
  if (!entries.some((entry) => entry.type === "message"
    && entry.message.role === "assistant" && entry.message.stopReason !== "error")) {
    return { kind: "new" };
  }
  const currentToken = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
  if (!currentToken) throw new Error("This conversation's Codex credentials are unavailable");
  return { kind: "existing", accountId: accessTokenIdentity(currentToken).accountId };
}

function selectSessionPin(binding: SessionBinding, store: StoreFile): AccountPin {
  if (binding.kind === "pinned") return binding.pin;
  const alias = binding.kind === "new" ? selectRotationTarget(store, null).alias : null;
  const account = store.accounts.find((account) => {
    if (binding.kind === "new") return account.alias === alias;
    if (binding.kind === "existing") return account.accountId === binding.accountId;
    return account.accountId != null && createHash("sha256").update(account.accountId).digest("hex") === binding.scope;
  });
  if (!account) {
    throw new Error(binding.kind === "new"
      ? "No eligible Codex account has enough quota; refresh limits or adjust the rotation policy"
      : "This conversation's Codex account is not registered in Codex Rotator");
  }
  if (!account.accountId) throw new Error(`Missing account identity for ${account.alias}`);
  return { alias: account.alias, accountId: account.accountId };
}

export default async function codexAuthRotator(pi: ExtensionAPI) {
  const configPath = process.env.CODEX_ROTATOR_PI_CONFIG ?? path.join(
    os.homedir(), ".pi", "agent", "extensions", "codex-auth-rotator", "config.json",
  );
  const config = z.object({ enabled: z.boolean() }).strict().parse(JSON.parse(await fs.readFile(configPath, "utf8")));
  if (!config.enabled) return;

  let selection: Selection = { kind: "unselected" };

  async function credential(signal?: AbortSignal) {
    if (selection.kind === "failed") throw selection.error;
    if (selection.kind !== "selected") throw new Error("Codex account selection has not completed");
    const pin = selection.pin;
    await refreshAccountLimits({ alias: pin.alias });
    const store = await loadStore();
    const account = store.accounts.find((account) => account.alias === pin.alias);
    const limit = account?.usage?.rateLimit;
    if (!limit || account.usage?.error != null) {
      throw new Error(`Quota unavailable for ${pin.alias}; no model request was submitted`);
    }
    if (!limit.allowed || limit.limitReached
      || [limit.primaryWindow, limit.secondaryWindow].some((window) =>
        window?.usedPercent != null && window.usedPercent >= EXHAUSTED_USAGE_PERCENT)) {
      throw new Error(`Quota exhausted for ${pin.alias}; use /codex-auth-use <alias> to switch accounts. No model request was submitted`);
    }
    const resolved = await readAccountCredential(pin.alias, signal);
    if (resolved.accountId !== pin.accountId) throw new Error(`Pinned account ${pin.alias} has changed identity`);
    return resolved;
  }

  async function initialize(ctx: ExtensionContext) {
    const sessionId = ctx.sessionManager.getSessionId();
    if (ctx.model?.provider !== PROVIDER || (selection.kind === "selected" && selection.sessionId === sessionId)) {
      return;
    }
    const provider = ctx.modelRegistry.getRegisteredNativeProvider(PROVIDER) ?? ctx.modelRegistry.getProvider(PROVIDER);
    if (!provider?.auth.oauth) throw new Error("Codex rotation requires an OAuth-capable Codex provider");
    selection = { kind: "selecting", sessionId };

    try {
      const binding = await readSessionBinding(ctx);
      const result = await refreshAccountLimits();
      if (result.failed > 0) ctx.ui.notify(`Codex Rotator: ${result.failed} account refresh failed`, "warning");
      const pin = selectSessionPin(binding, await loadStore());
      selection = { kind: "selected", sessionId, pin };
      await credential(ctx.signal);
      if (binding.kind !== "pinned") pi.appendEntry(PIN_ENTRY, pin);
      ctx.ui.setStatus("codex-auth-rotator", `Codex account: ${pin.alias}`);
      console.error(`[codex-auth-rotator] selected ${pin.alias} for session ${sessionId}`);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Codex account selection failed");
      selection = { kind: "failed", sessionId, error: failure };
      ctx.ui.notify(failure.message, "error");
    }

    // Request auth comes from the session's pin; the saved Pi login remains its own account.
    pi.registerProvider({
      ...provider,
      auth: {
        apiKey: {
          name: "Codex Rotator",
          check: async () => ({ type: "oauth", source: "Codex Rotator" }),
          resolve: async ({ signal }) => ({
            auth: { apiKey: (await credential(signal)).access }, source: "Codex Rotator",
          }),
        },
        oauth: {
          ...provider.auth.oauth,
          refresh: async (stored, signal) => {
            const identity = accessTokenIdentity(stored.access);
            const store = await loadStore();
            const account = store.accounts.find((account) => account.accountId === identity.accountId);
            if (!account) throw new Error("The saved Pi login is not registered in Codex Rotator");
            const refreshed = await readAccountCredential(account.alias, signal);
            return { ...stored, access: refreshed.access, refresh: refreshed.refresh, expires: refreshed.expires };
          },
          toAuth: async () => ({ apiKey: (await credential()).access }),
        },
      },
    });

  }

  pi.on("session_start", async (_event, ctx) => { await initialize(ctx); });
  pi.on("before_agent_start", async (_event, ctx) => {
    await initialize(ctx);
    if (ctx.model?.provider !== PROVIDER) return;
    await credential(ctx.signal);
  });
  pi.registerCommand("codex-auth-use", {
    description: "Switch this idle conversation to a stored account while retaining its history",
    handler: async (args, ctx) => {
      try {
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
        const result = await refreshAccountLimits();
        if (result.failed > 0) ctx.ui.notify(`Codex Rotator: ${result.failed} account refresh failed`, "warning");
        const store = await loadStore();
        const account = store.accounts.find((account) => account.alias === alias);
        if (!account || !isEligibleForHeavyRun(account, store.rotationPolicy)) {
          throw new Error(`Account ${alias} is missing, unhealthy, or below the configured quota headroom`);
        }
        const next = await readAccountCredential(alias, ctx.signal);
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
        selection = { kind: "selected", sessionId: ctx.sessionManager.getSessionId(), pin };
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
      const result = await refreshAccountLimits();
      const alias = selection.kind === "selected" ? selection.pin.alias : "unselected";
      ctx.ui.notify(`Refreshed ${result.completed}/${result.total} accounts. Conversation account: ${alias}. Use /codex-auth-use <alias> to switch this conversation.`, result.failed ? "warning" : "info");
    },
  });
}
