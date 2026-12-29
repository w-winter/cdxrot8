import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, InMemoryCredentialStore, type Api, type AssistantMessage,
  type Model, type Provider, type ProviderRequestOptions, type TranscriptContext } from "@earendil-works/pi-ai";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-rotator-pi-"));
process.env.CODEX_SWITCHER_HOME = path.join(root, "vault");
process.env.CODEX_SWITCHER_AUTH_PATH = path.join(root, "codex-auth.json");
process.env.CODEX_ROTATOR_PI_CONFIG = path.join(root, "config.json");
process.env.PI_OFFLINE = "1";

const { buildExtractedAuthFromTokens, buildStoredAccount } = await import("./lib/auth-file.js");
const { loadStore, saveStore } = await import("./lib/store.js");
const { withMutationLock } = await import("./lib/mutation-lock.js");
const { readAccountCredential, readAccountUsage } = await import("./lib/account-service.js");
const originalFetch = globalThis.fetch;
let teamUsed = 0;
let proUsed = 20;
let teamError = false;
let proOutagesRemaining = 0;
let rejectTeamCheckpoint = false;
const sentAccounts: string[] = [];
const sessions: Awaited<ReturnType<typeof createAgentSession>>["session"][] = [];

function token(accountId: string, exp = 2_000_000_000) {
  return `header.${Buffer.from(JSON.stringify({ exp, "https://api.openai.com/auth": {
    chatgpt_account_id: accountId,
  } })).toString("base64url")}.signature`;
}

function accountId(access: string) {
  return JSON.parse(Buffer.from(access.split(".")[1]!, "base64url").toString())["https://api.openai.com/auth"].chatgpt_account_id;
}

beforeEach(async () => {
  sentAccounts.length = 0;
  teamUsed = 0;
  proUsed = 20;
  teamError = false;
  proOutagesRemaining = 0;
  rejectTeamCheckpoint = false;
  await fs.writeFile(process.env.CODEX_ROTATOR_PI_CONFIG!, JSON.stringify({ enabled: true }));
  const accounts = ["team", "pro"].map((alias) => buildStoredAccount(buildExtractedAuthFromTokens({
    accessToken: token(alias), refreshToken: `${alias}-refresh`, idToken: token(alias), accountId: alias,
  }), alias));
  await saveStore({ version: 1, thresholds: { notifyPercent: 80 }, lastSyncedAt: null, accounts,
    rotationPolicy: { preferredAliases: ["team"], reserveAliases: ["pro"],
      heavyRun: { maxPrimaryUsedPercent: 95, maxWeeklyUsedPercent: 95 } } });
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/wham\/usage$/);
    const id = new Headers(init?.headers).get("ChatGPT-Account-Id");
    if (id === "team" && teamError) return new Response("", { status: 500 });
    if (id === "pro" && proOutagesRemaining > 0) {
      proOutagesRemaining -= 1;
      return new Response("", { status: 503 });
    }
    return Response.json({ plan_type: id === "team" ? "team" : "pro", rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { used_percent: id === "team" ? teamUsed : proUsed,
        limit_window_seconds: id === "team" ? 18000 : 604800 },
      secondary_window: id === "team" ? { used_percent: teamUsed, limit_window_seconds: 604800 } : null,
    } });
  };
});

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  globalThis.fetch = originalFetch;
});

const SAVED_LOGIN_VALIDITY_MS = 24 * 60 * 60 * 1000;

async function start(manager = SessionManager.inMemory(root)) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai-codex", async () => ({
    type: "oauth", access: token("pro"), refresh: "pro-refresh", expires: Date.now() + SAVED_LOGIN_VALIDITY_MS,
  }));
  const runtime = await ModelRuntime.create({ credentials, modelsPath: path.join(root, "models.json") });
  const model = runtime.getModels("openai-codex")[0];
  assert.ok(model, "SDK must provide a Codex model");
  const stream = (m: Model<Api>, _context: TranscriptContext, options?: ProviderRequestOptions) => {
    const account = accountId(options!.apiKey!);
    sentAccounts.push(account);
    const failed = account === "team" && rejectTeamCheckpoint;
    const events = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant", content: [{ type: "text", text: "ok" }], api: m.api, provider: m.provider,
      model: m.id, stopReason: failed ? "error" : "stop", timestamp: Date.now(),
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    if (failed) {
      message.errorMessage = "invalid_encrypted_content";
      events.push({ type: "error", reason: "error", error: message });
    } else {
      events.push({ type: "done", reason: "stop", message });
    }
    events.end(message);
    return events;
  };
  const testProvider: Provider = { id: "openai-codex", name: "Test Codex", getModels: () => [model],
    stream, streamSimple: stream, auth: { oauth: {
      name: "Test OAuth", isSubscription: true,
      login: async () => { throw new Error("Unexpected login"); },
      refresh: async () => { throw new Error("Refresh must use the shared vault"); },
      toAuth: async (credential) => ({ apiKey: credential.access }),
    } } };
  runtime.registerNativeProvider(testProvider);
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [path.resolve("extensions/pi/index.ts")], systemPromptOverride: () => "Test assistant" });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
    sessionManager: manager, settingsManager: settings, resourceLoader: loader, tools: [] });
  sessions.push(session);
  await session.bindExtensions({
    commandContextActions: {
      waitForIdle: () => session.waitForIdle(),
      reload: () => session.reload({ beforeSessionStart: async () => { runtime.registerNativeProvider(testProvider); } }),
      newSession: async () => { throw new Error("Unexpected new session"); },
      fork: async () => { throw new Error("Unexpected fork"); },
      navigateTree: async () => { throw new Error("Unexpected tree navigation"); },
      switchSession: async () => { throw new Error("Unexpected session replacement"); },
    },
  });
  return { session, credentials, manager, runtime, testProvider };
}

test("the native provider keeps ownership during rotation and uses its saved login after shutdown", async () => {
  const { session, runtime, testProvider } = await start();
  await session.prompt("send on the preferred account");
  assert.deepEqual(sentAccounts, ["team"]);
  assert.equal(runtime.getRegisteredNativeProvider("openai-codex"), testProvider);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
  const auth = await runtime.getAuth("openai-codex");
  assert.ok(auth?.auth.apiKey);
  assert.equal(accountId(auth.auth.apiKey), "pro");
});

test("new conversations start on the preferred account and on the reserve once it passes its limit", async () => {
  const first = await start();
  await first.session.prompt("first conversation");
  teamUsed = 96;
  const second = await start();
  await second.session.prompt("second conversation");
  assert.deepEqual(sentAccounts, ["team", "pro"]);
});

test("a conversation moves to the reserve when its account passes its limit, keeps its history, and stays there", async () => {
  proUsed = 97;
  const { session, manager } = await start();
  await session.prompt("first on Team");
  const id = manager.getSessionId();
  const transcript = structuredClone(session.messages.filter((message) => message.role !== "system"));
  teamUsed = 96;
  await session.prompt("Team is past its limit");
  teamUsed = 10;
  await session.prompt("Team has recovered");
  assert.deepEqual(sentAccounts, ["team", "pro", "pro"]);
  assert.equal(manager.getSessionId(), id);
  assert.deepEqual(session.messages.filter((message) => message.role !== "system").slice(0, transcript.length), transcript);
});

test("an unreadable quota moves the conversation instead of sending on that account", async () => {
  const { session } = await start();
  await session.prompt("first on Team");
  teamError = true;
  await session.prompt("Team quota cannot be read");
  assert.deepEqual(sentAccounts, ["team", "pro"]);
});

test("a resumed conversation keeps the account it moved to", async () => {
  const first = await start();
  await first.session.prompt("first on Team");
  teamUsed = 100;
  await first.session.prompt("moves to Pro");
  teamUsed = 0;
  const resumed = await start(first.manager);
  await resumed.session.prompt("resumed");
  assert.deepEqual(sentAccounts, ["team", "pro", "pro"]);
});

test("nothing is sent when no account can take the request", async () => {
  const { session } = await start();
  await session.prompt("first on Team");
  teamUsed = 96;
  proUsed = 100;
  await session.prompt("must not spend extra credits");
  assert.deepEqual(sentAccounts, ["team"]);
  assert.match(JSON.stringify(session.messages), /no other stored account can/);
});

test("conversations choose and change accounts while another process holds the vault lock", async () => {
  await withMutationLock("refresh-limits:pro", async () => {
    const children = await Promise.all([start(), start()]);
    await Promise.all(children.map(({ session }) => session.prompt("start under the lock")));
    teamUsed = 96;
    await Promise.all(children.map(({ session }) => session.prompt("move under the lock")));
  });
  assert.deepEqual(sentAccounts, ["team", "team", "pro", "pro"]);
});

test("without a rotation policy, conversations use Pi's saved login", async () => {
  const store = await loadStore();
  store.rotationPolicy = { ...store.rotationPolicy, preferredAliases: [], reserveAliases: [] };
  await saveStore(store);
  globalThis.fetch = async () => { throw new Error("Conversations without a policy must not read rotator quotas"); };
  const { session } = await start();
  await session.prompt("use the saved login");
  assert.deepEqual(sentAccounts, ["pro"]);
});

test("a manually chosen account sends its credentials across turns without changing the saved login", async () => {
  const { session, credentials } = await start();
  await session.prompt("/codex-auth-use pro");
  await session.prompt("first");
  proUsed = 90;
  await session.prompt("follow-up");
  assert.deepEqual(sentAccounts, ["pro", "pro"]);
  const credential = await credentials.read("openai-codex");
  assert.equal(credential?.type, "oauth");
  assert.equal(accountId(credential.access), "pro");
  await assert.rejects(fs.access(process.env.CODEX_SWITCHER_AUTH_PATH!));
});

test("removing alternatives from a running session stops rotator auth mutations", async () => {
  const { session } = await start();
  await session.prompt("first on Team");
  const store = await loadStore();
  store.accounts = store.accounts.filter((account) => account.alias === "pro");
  await saveStore(store);
  globalThis.fetch = async () => { throw new Error("Single-account auth must not refresh rotator quotas"); };
  await withMutationLock("dashboard-refresh", async () => {
    await session.prompt("continue using normal Pi authentication");
  });
  assert.deepEqual(sentAccounts, ["team", "pro"]);
});

test("a child with account-bound context keeps its parent's account and stops rather than moving", async () => {
  const manager = SessionManager.inMemory(root);
  manager.appendCustomEntry("codex-context-agent", {
    threadId: manager.getSessionId(), accountScope: createHash("sha256").update("pro").digest("hex"),
  });
  const { session } = await start(manager);
  await session.prompt("use parent context");
  await session.prompt("/codex-auth-use team");
  await session.prompt("after refused switch");
  proUsed = 100;
  await session.prompt("must not move away from its context");
  assert.deepEqual(sentAccounts, ["pro", "pro"]);
  assert.match(JSON.stringify(session.messages), /shared context belongs to it/);
});

test("switching one existing Pi conversation retains its transcript and leaves another conversation on its account", async () => {
  const first = await start();
  const second = await start();
  await first.session.prompt("keep this existing conversation");
  await second.session.prompt("this conversation stays on Team");
  const id = first.manager.getSessionId();
  const transcript = structuredClone(first.session.messages.filter((message) => message.role !== "system"));
  await first.session.prompt("/codex-auth-use pro");
  assert.equal(first.manager.getSessionId(), id);
  assert.deepEqual(first.session.messages.filter((message) => message.role !== "system"), transcript);
  await first.session.prompt("continue on Pro");
  await second.session.prompt("continue on Team");
  assert.deepEqual(sentAccounts, ["team", "team", "pro", "team"]);
});

test("switching accounts with an encrypted checkpoint preserves the checkpoint", async () => {
  const { session, manager } = await start();
  await session.prompt("existing history");
  const firstMessage = manager.getBranch().find((entry) => entry.type === "message")!;
  manager.appendCompaction("[OpenAI native compaction checkpoint]", firstMessage.id, 1, {
    strategy: "openai-responses-compaction-v2",
    compactedWindow: [{ type: "compaction", encrypted_content: "opaque-checkpoint" }],
  });
  const checkpoints = structuredClone(manager.getBranch().filter((entry) => entry.type === "compaction"));
  const id = manager.getSessionId();
  await session.prompt("/codex-auth-use pro");
  assert.equal(manager.getSessionId(), id);
  assert.deepEqual(manager.getBranch().filter((entry) => entry.type === "compaction"), checkpoints);
  await session.prompt("continue on Pro with the checkpoint");
  assert.deepEqual(sentAccounts, ["team", "pro"]);
});

test("a token another process is refreshing keeps serving until it expires", async () => {
  const expiresInTwoMinutes = Math.floor(Date.now() / 1000) + 120;
  const store = await loadStore();
  store.accounts = store.accounts.map((account) => account.alias !== "team" ? account : buildStoredAccount(
    buildExtractedAuthFromTokens({ accessToken: token("team", expiresInTwoMinutes), refreshToken: "team-refresh",
      idToken: token("team", expiresInTwoMinutes), accountId: "team" }), "team"));
  await saveStore(store);
  await withMutationLock("resolve-credential:team", async () => {
    const { session } = await start();
    await session.prompt("while another process refreshes Team's token");
  });
  assert.deepEqual(sentAccounts, ["team"]);
});

test("a brief usage-endpoint outage does not stop a request", async () => {
  teamUsed = 96;
  const { session } = await start();
  await session.prompt("Team is past its limit");
  proOutagesRemaining = 1;
  await session.prompt("Pro's next quota read fails once");
  assert.deepEqual(sentAccounts, ["pro", "pro"]);
});

test("quota reads honor cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readAccountUsage("team", controller.signal), { name: "AbortError" });
});

test("credential resolution honors cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readAccountCredential("team", controller.signal), { name: "AbortError" });
});

test("a rejected encrypted checkpoint request can switch back without rewriting the checkpoint", async () => {
  const { session, manager } = await start();
  await session.prompt("/codex-auth-use pro");
  await session.prompt("existing history");
  const firstMessage = manager.getBranch().find((entry) => entry.type === "message")!;
  manager.appendCompaction("[OpenAI native compaction checkpoint]", firstMessage.id, 1, {
    strategy: "openai-responses-compaction-v2",
    compactedWindow: [{ type: "compaction", encrypted_content: "opaque-checkpoint" }],
  });
  const checkpoints = structuredClone(manager.getBranch().filter((entry) => entry.type === "compaction"));
  const id = manager.getSessionId();
  await session.prompt("/codex-auth-use team");
  rejectTeamCheckpoint = true;
  await session.prompt("test the checkpoint on Team");
  assert.match(JSON.stringify(session.messages), /invalid_encrypted_content/);
  await session.prompt("/codex-auth-use pro");
  await session.prompt("back on Pro");
  assert.deepEqual(sentAccounts, ["pro", "team", "pro"]);
  assert.equal(manager.getSessionId(), id);
  assert.deepEqual(manager.getBranch().filter((entry) => entry.type === "compaction"), checkpoints);
});
