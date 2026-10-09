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
const { saveStore } = await import("./lib/store.js");
const { readAccountCredential, refreshAccountLimits } = await import("./lib/account-service.js");
const originalFetch = globalThis.fetch;
let teamUsed = 0;
let proUsed = 20;
let teamError = false;
let rejectTeamCheckpoint = false;
const sentAccounts: string[] = [];
const sessions: Awaited<ReturnType<typeof createAgentSession>>["session"][] = [];

function token(accountId: string) {
  return `header.${Buffer.from(JSON.stringify({ exp: 2_000_000_000, "https://api.openai.com/auth": {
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
  rejectTeamCheckpoint = false;
  await fs.writeFile(process.env.CODEX_ROTATOR_PI_CONFIG!, JSON.stringify({ enabled: true }));
  const accounts = ["team", "pro"].map((alias) => buildStoredAccount(buildExtractedAuthFromTokens({
    accessToken: token(alias), refreshToken: `${alias}-refresh`, idToken: token(alias), accountId: alias,
  }), alias));
  await saveStore({ version: 1, thresholds: { notifyPercent: 80 }, lastSyncedAt: null, accounts,
    rotationPolicy: { preferredAliases: ["team"], reserveAliases: ["pro"],
      heavyRun: { maxPrimaryUsedPercent: 60, maxWeeklyUsedPercent: 80 } } });
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/wham\/usage$/);
    const id = new Headers(init?.headers).get("ChatGPT-Account-Id");
    if (id === "team" && teamError) return new Response("", { status: 500 });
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

async function start(manager = SessionManager.inMemory(root)) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai-codex", async () => ({
    type: "oauth", access: token("pro"), refresh: "pro-refresh", expires: 1,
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
  return { session, credentials, manager };
}

test("Pi sends Team credentials and keeps its account across turns without changing the saved login", async () => {
  const { session, credentials } = await start();
  await session.prompt("first");
  teamUsed = 90;
  await session.prompt("follow-up");
  assert.deepEqual(sentAccounts, ["team", "team"]);
  const credential = await credentials.read("openai-codex");
  assert.equal(credential?.type, "oauth");
  assert.equal(accountId(credential.access), "pro");
  await assert.rejects(fs.access(process.env.CODEX_SWITCHER_AUTH_PATH!));
});

test("new Pi conversations use weekly-only Pro reserve, while a resume keeps its original account", async () => {
  teamUsed = 90;
  const first = await start();
  await first.session.prompt("first");
  teamUsed = 0;
  const resumed = await start(first.manager);
  await resumed.session.prompt("resume");
  const fresh = await start();
  await fresh.session.prompt("new conversation");
  assert.deepEqual(sentAccounts, ["pro", "pro", "team"]);
  await fs.writeFile(path.join(root, "rotation-result.json"), JSON.stringify({ accounts: sentAccounts }));
});

test("an exhausted pinned account cannot submit requests after a quota refresh or resume", async () => {
  const first = await start();
  await first.session.prompt("first");
  teamUsed = 100;
  await refreshAccountLimits();
  await first.session.prompt("must not spend extra credits");
  const resumed = await start(first.manager);
  await resumed.session.prompt("must not spend extra credits on resume");
  assert.deepEqual(sentAccounts, ["team"]);
  assert.match(JSON.stringify(resumed.session.messages), /quota.*exhausted/i);
  await first.session.prompt("/codex-auth-use pro");
  await first.session.prompt("continue on Pro");
  assert.deepEqual(sentAccounts, ["team", "pro"]);
});

test("a failed Team refresh selects Pro for a new Pi conversation", async () => {
  teamError = true;
  const { session } = await start();
  await session.prompt("first");
  assert.deepEqual(sentAccounts, ["pro"]);
});

test("no safe account blocks a new Pi request instead of using the saved login", async () => {
  teamUsed = proUsed = 90;
  const { session } = await start();
  await session.prompt("first");
  assert.deepEqual(sentAccounts, []);
  assert.match(session.getLastAssistantText() ?? JSON.stringify(session.messages), /No eligible|No safe/);
  teamUsed = 0;
  await session.prompt("retry after quota recovery");
  assert.deepEqual(sentAccounts, ["team"]);
});

test("a child with account-bound context retains its parent's account", async () => {
  const manager = SessionManager.inMemory(root);
  manager.appendCustomEntry("codex-context-agent", {
    threadId: manager.getSessionId(), accountScope: createHash("sha256").update("pro").digest("hex"),
  });
  const { session } = await start(manager);
  await session.prompt("use parent context");
  await session.prompt("/codex-auth-use team");
  await session.prompt("after refused switch");
  assert.deepEqual(sentAccounts, ["pro", "pro"]);
});

test("switching one existing Pi conversation retains its transcript and leaves another conversation on Pro", async () => {
  teamUsed = 90;
  const first = await start();
  const second = await start();
  await first.session.prompt("keep this existing conversation");
  await second.session.prompt("this conversation stays on Pro");
  const id = first.manager.getSessionId();
  const transcript = structuredClone(first.session.messages.filter((message) => message.role !== "system"));
  teamUsed = 0;
  await first.session.prompt("/codex-auth-use team");
  assert.equal(first.manager.getSessionId(), id);
  assert.deepEqual(first.session.messages.filter((message) => message.role !== "system"), transcript);
  await first.session.prompt("continue on Team");
  await second.session.prompt("continue on Pro");
  assert.deepEqual(sentAccounts, ["pro", "pro", "team", "pro"]);
  await fs.writeFile(path.join(root, "existing-session-switch.json"), JSON.stringify({
    accounts: sentAccounts, sessionIdPreserved: true, transcriptPreserved: true,
  }));
});

test("switching accounts with an encrypted checkpoint preserves the checkpoint without an override", async () => {
  teamUsed = 90;
  const { session, manager } = await start();
  await session.prompt("existing history");
  const firstMessage = manager.getBranch().find((entry) => entry.type === "message")!;
  manager.appendCompaction("[OpenAI native compaction checkpoint]", firstMessage.id, 1, {
    strategy: "openai-responses-compaction-v2",
    compactedWindow: [{ type: "compaction", encrypted_content: "opaque-checkpoint" }],
  });
  const checkpoints = structuredClone(manager.getBranch().filter((entry) => entry.type === "compaction"));
  const id = manager.getSessionId();
  teamUsed = 0;
  await session.prompt("/codex-auth-use team");
  assert.equal(manager.getSessionId(), id);
  assert.deepEqual(manager.getBranch().filter((entry) => entry.type === "compaction"), checkpoints);
  await session.prompt("continue on Team with the checkpoint");
  assert.deepEqual(sentAccounts, ["pro", "team"]);
});

test("credential resolution honors cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readAccountCredential("team", controller.signal), { name: "AbortError" });
});

test("a rejected encrypted checkpoint request can switch back without rewriting the checkpoint", async () => {
  teamUsed = 90;
  const { session, manager } = await start();
  await session.prompt("existing history");
  const firstMessage = manager.getBranch().find((entry) => entry.type === "message")!;
  manager.appendCompaction("[OpenAI native compaction checkpoint]", firstMessage.id, 1, {
    strategy: "openai-responses-compaction-v2",
    compactedWindow: [{ type: "compaction", encrypted_content: "opaque-checkpoint" }],
  });
  const checkpoints = structuredClone(manager.getBranch().filter((entry) => entry.type === "compaction"));
  const id = manager.getSessionId();
  teamUsed = 0;
  await session.prompt("/codex-auth-use team");
  rejectTeamCheckpoint = true;
  await session.prompt("test the checkpoint on Team");
  assert.match(JSON.stringify(session.messages), /invalid_encrypted_content/);
  await session.prompt("/codex-auth-use pro");
  await session.prompt("back on Pro");
  assert.deepEqual(sentAccounts, ["pro", "team", "pro"]);
  assert.equal(manager.getSessionId(), id);
  assert.deepEqual(manager.getBranch().filter((entry) => entry.type === "compaction"), checkpoints);
  await fs.writeFile(path.join(root, "encrypted-switch-result.json"), JSON.stringify({
    accounts: sentAccounts, checkpointUnchanged: true, sessionIdPreserved: true,
  }));
});
