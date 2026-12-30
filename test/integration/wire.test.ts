import { expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { policySchema } from "../../src/core/policy";
import { modelOrigin } from "../../src/host/catalog";
import { PolicyStore } from "../../src/runtime/policy-store";
import { UsageLedger } from "../../src/runtime/ledger";
import { fixedRate, verifyMeteredRequest } from "../../src/core/pricing";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { A, ALIAS } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

const openAI = "wire-openai-chat";
const anthropic = "wire-anthropic";
const toolId = "call_wire_fixture";
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const urlFor = (provider: string) => `https://${provider}.invalid`;

const sse = (records: object[], eventNames = false) => new Response(records.map(record =>
  `${eventNames && "type" in record ? `event: ${record.type}\n` : ""}data: ${JSON.stringify(record)}\n\n`,
).join("") + (eventNames ? "" : "data: [DONE]\n\n"), { headers: { "content-type": "text/event-stream" } });

test("paid dispatch rejects any late change of destination, output ceiling, model, lane or hosted tools", async () => {
  const url = "https://api.openai.com/v1/responses";
  const model = "gpt-4o-2024-08-06";
  const base = { model, input: [], stream: true, service_tier: "default", max_output_tokens: 512 };
  const verify = (fields: object, target = url) => verifyMeteredRequest(target, {
    method: "POST", body: JSON.stringify({ ...base, ...fields }),
  }, model, 512);
  for (const change of [{ max_output_tokens: 513 }, { max_output_tokens: undefined }, { model: "different" },
    { service_tier: "priority" }, { tools: [{ type: "web_search" }] }, { input: [{ content: [{ type: "input_image" }] }] }]) {
    await expect(verify(change)).rejects.toThrow("Unverified paid payload");
  }
  await expect(verify({}, `${url}/other`)).rejects.toThrow("Unverified paid transport");
});

test.each(["bounded", "empty", "insufficient", "interrupted", "changed-price", "unconfirmed"] as const)(
  "metered HTTP requires explicit rate consent and commits at most one attempt: %s", async mode => {
    const id = "gpt-4o-2024-08-06";
    const physical = getBundledModel("openai", id);
    const rate = fixedRate(physical)!;
    expect(rate).toBeDefined();
    expect(fixedRate({ ...physical, baseUrl: "https://other.invalid" })).toBeUndefined();
    expect(fixedRate({ ...physical, omitMaxOutputTokens: true })).toBeUndefined();
    expect(fixedRate({ ...physical, cost: { ...physical.cost, output: 100 } })).toBeUndefined();
    const key = `openai/${id}`;
    const original = globalThis.fetch;
    const bodies: Record<string, unknown>[] = [];
    try {
      const { messages } = await sdk("plain", {
        launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Fix a typo",
        scope: [`${A}/shared`, `${ALIAS}/auto`, key],
        async beforePrompt(session) {
          const auth = session.modelRegistry.authStorage;
          auth.keys.setRuntime("openai", "synthetic-standard");
          auth.usage.reports = async () => null;
          globalThis.fetch = Object.assign(async (target: string | URL | Request, init?: RequestInit) => {
            const request = new Request(target, init);
            bodies.push(await request.json() as Record<string, unknown>);
            if (mode === "interrupted") throw new Error("Connection lost after request");
            const item = { id: "msg_standard", type: "message", status: "in_progress", role: "assistant", content: [] };
            const text = { type: "output_text", text: "Standard fixture done", annotations: [] };
            return sse([
              { type: "response.created", response: { id: "resp_fixture", model: id } },
              ...(mode === "empty" ? [] : [
                { type: "response.output_item.added", output_index: 0, item },
                { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { ...text, text: "" } },
                { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text.text },
                { type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed", content: [text] } },
              ]),
              { type: "response.completed", response: { id: "resp_fixture", model: id, status: "completed",
                usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
            ], true);
          }, { preconnect() {} });
          const store = new PolicyStore(session.sessionManager.getCwd());
          store.save(store.read(), policySchema.parse({ version: 1, routing: { outputTokenCap: 512 },
            providers: { openai: { enabled: true, billing: "metered", coverage: "exact",
              originHash: modelOrigin(physical.baseUrl)!.originHash, budget: { period: "day", maxUsd: mode === "insufficient" ? .32 : .4 } } },
            models: { [key]: { enabled: true, tier: 2, rateConsent: mode === "unconfirmed" ? undefined :
              mode === "changed-price" ? "f".repeat(64) : rate.fingerprint } },
          }));
          await session.prompt("/auto on");
          if (mode === "unconfirmed" || mode === "changed-price") expect(session.model?.provider).toBe(A);
          else {
            expect(session.model?.provider).toBe(ALIAS);
            await session.prompt("/auto effort off");
          }
        },
        async afterPrompt(session) {
          const ledger = new UsageLedger(new PolicyStore(session.sessionManager.getCwd()).directory);
          try {
            const report = ledger.totals("openai", "day");
            if (mode === "bounded" || mode === "empty") expect(report).toMatchObject({ requests: 1, settled: 350, reserved: 0, uncertain: 0 });
            else if (mode === "interrupted") expect(report).toMatchObject({ requests: 1, settled: 0, uncertain: 325120 });
            else expect(report.requests).toBe(0);
          } finally { ledger.close(); }
        },
      });
      if (mode === "interrupted" || mode === "bounded" || mode === "empty") {
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toMatchObject({ model: id, max_output_tokens: 512, service_tier: "default" });
      } else expect(bodies).toEqual([]);
      if (mode === "insufficient" || mode === "empty") expect(messages.at(-1)).toMatchObject({ stopReason: "aborted" });
      if (mode === "bounded") expect(messages.at(-1)).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Standard fixture done" }] });
    } finally { globalThis.fetch = original; }
  });

function anthropicReply(model: string) {
  return sse([
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 21, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Wire fixture done" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ], true);
}

// The native HTTP codec runs normally; only the network boundary is replaced.
test("native OpenAI chat and Anthropic wire codecs preserve the completed tool call across a 503", async () => {
  const originalFetch = globalThis.fetch;
  const requests: { destination: string; path: string; headers: Headers; body: Record<string, unknown> }[] = [];
  try {
    const { trace, messages, model } = await sdk("plain", {
      launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) {
        globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          const destination = url.hostname.split(".", 1)[0]!;
          if (destination !== openAI && destination !== anthropic) throw new Error("Attempt to leave the wire fixture");
          const body = await request.json() as Record<string, unknown>;
          requests.push({ destination, path: url.pathname, headers: request.headers, body });
          if (destination === openAI && requests.length === 1) {
            const base = { id: "chatcmpl-fixture", model: "chat-fixture", created: 1, object: "chat.completion.chunk" };
            return sse([
              { ...base, choices: [{ index: 0, finish_reason: null, delta: { role: "assistant", tool_calls: [
                { index: 0, id: toolId, type: "function", function: { name: "contract_effect", arguments: "{}" } },
              ] } }] },
              { ...base, choices: [{ index: 0, finish_reason: "tool_calls", delta: {} }] },
              { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
            ]);
          }
          if (destination === openAI) return Response.json({ error: { message: "Test service unavailable", type: "server_error" } }, { status: 503 });
          return anthropicReply("messages-fixture");
        }, { preconnect() {} });
        const offers = [
          { provider: openAI, api: "openai-completions" as const, model: "chat-fixture", speed: .95 },
          { provider: anthropic, api: "anthropic-messages" as const, model: "messages-fixture", speed: .1 },
        ];
        for (const offer of offers) session.modelRegistry.registerProvider(offer.provider, {
          api: offer.api, baseUrl: urlFor(offer.provider), apiKey: `synthetic-${offer.provider}`,
          models: [{ id: offer.model, name: offer.model, input: ["text"], contextWindow: 65_536, maxTokens: 4096,
            reasoning: true, thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium] }, cost: usage }],
        }, "wire-contract");
        const store = new PolicyStore(session.sessionManager.getCwd());
        store.save(store.read(), policySchema.parse({ version: 1,
          providers: Object.fromEntries(offers.map(({ provider }) => [provider, {
            enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true, originHash: modelOrigin(urlFor(provider))!.originHash,
          }])),
          models: Object.fromEntries(offers.map(({ provider, model, speed }) => [`${provider}/${model}`, { enabled: true, tier: 2, speed }])),
        }));
        await session.prompt("/auto on");
      },
    });
    expect(model?.provider).toBe(ALIAS);
    expect(trace.filter(entry => entry.event === "effect")).toEqual([{ event: "effect", id: toolId }]);
    expect(requests.map(({ destination, path }) => [destination, path])).toEqual([
      [openAI, "/chat/completions"], [openAI, "/chat/completions"], [anthropic, "/v1/messages"],
    ]);
    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer synthetic-${openAI}`);
    const anthHeaders = requests[2]!.headers;
    expect(anthHeaders.get("authorization") ?? anthHeaders.get("x-api-key"))
      .toMatch(new RegExp(`^(?:Bearer )?synthetic-${anthropic}$`));
    expect(requests[1]!.body.messages).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: toolId, content: "effect recorded" }));
    const blocks = (requests[2]!.body.messages as Array<{ content: unknown }>).flatMap(message =>
      Array.isArray(message.content) ? message.content : []) as Array<{ type: string; id?: string; tool_use_id?: string; content?: unknown }>;
    const call = blocks.find(block => block.type === "tool_use");
    const result = blocks.find(block => block.type === "tool_result");
    expect(call?.id).toBeTruthy();
    expect(result?.tool_use_id).toBe(call?.id);
    expect(JSON.stringify(result?.content)).toContain("effect recorded");
    expect(messages.at(-1)).toMatchObject({ role: "assistant", provider: anthropic, model: "messages-fixture", stopReason: "stop",
      content: [{ type: "text", text: "Wire fixture done" }], usage: { input: 21, output: 4 } });
  } finally { globalThis.fetch = originalFetch; }
});

test.each([
  ["stencil", "deepseek/deepseek-v4.1-flash", "https://cloud.stencil.so/v1"],
  ["fireworks-nexus", "nemotron-3-ultra-nvfp4", "https://api.fireworks.ai/inference/v1"],
] as const)("%s uses the native plan route with an enforced output cap", async (provider, modelId, base) => {
  const nexus = provider === "fireworks-nexus";
  const requestId = nexus ? `accounts/fireworks/models/${modelId}` : modelId;
  const key = `${provider}/${modelId}`;
  const nativeFetch = globalThis.fetch;
  const destinations: string[] = [];
  try {
    const { model, messages } = await sdk("plain", {
      launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Fix a typo",
      scope: [`${A}/shared`, `${ALIAS}/auto`, key],
      async beforePrompt(session) {
        const auth = session.modelRegistry.authStorage;
        auth.usage.reports = async () => null;
        await auth.credentials.set(provider, {
          type: "oauth", access: "synthetic-pass", refresh: "synthetic-only", expires: Date.now() + 600_000, accountId: "synthetic",
        });
        if (nexus) {
          session.modelRegistry.registerProvider(provider, {
            api: "openai-completions", baseUrl: base,
            discoverModels: async () => [{ provider, id: modelId, requestModelId: requestId, name: "Nexus fixture",
              api: "openai-completions", baseUrl: base, reasoning: false, input: ["text"], supportsTools: true,
              cost: { input: .6, output: 2.4, cacheRead: .12, cacheWrite: 0 }, contextWindow: 262_144, maxTokens: 128_000 }],
          }, "nexus-roster-contract");
          await session.modelRegistry.refreshDiscoverableProviders([provider], "online");
        }
        globalThis.fetch = Object.assign(async (target: string | URL | Request, init?: RequestInit) => {
          const request = new Request(target, init);
          destinations.push(request.url);
          expect(request.url).toBe(`${base}/chat/completions`);
          expect(request.headers.get("authorization")).toBe("Bearer synthetic-pass");
          expect(request.redirect).toBe("error");
          const body = request.headers.get("content-encoding") === "zstd"
            ? JSON.parse(new TextDecoder().decode(await Bun.zstdDecompress(await request.bytes())))
            : await request.json() as { model: string; stream: boolean; max_tokens?: number; max_completion_tokens?: number };
          expect(body).toMatchObject({ model: requestId, stream: true });
          expect(body.max_completion_tokens ?? body.max_tokens).toBe(512);
          const frame = { id: "plan-fixture", model: requestId, created: 1, object: "chat.completion.chunk" };
          return sse([
            { ...frame, choices: [{ index: 0, finish_reason: null, delta: { role: "assistant", content: "Plan fixture done" } }] },
            { ...frame, choices: [{ index: 0, finish_reason: "stop", delta: {} }] },
            { ...frame, choices: [], usage: { prompt_tokens: 51, completion_tokens: 9, total_tokens: 60 } },
          ]);
        }, { preconnect() {} });
        const store = new PolicyStore(session.sessionManager.getCwd());
        store.save(store.read(), policySchema.parse({ version: 1, routing: { outputTokenCap: 512 },
          providers: { [provider]: {
            enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true, originHash: modelOrigin(base)!.originHash,
          } }, models: { [key]: { enabled: true, tier: 2 } },
        }));
        await session.prompt("/auto on");
      },
    });
    expect(model?.provider).toBe(ALIAS);
    expect(destinations).toEqual([`${base}/chat/completions`]);
    expect(messages.at(-1)).toMatchObject({ role: "assistant", provider, model: modelId, stopReason: "stop",
      content: [{ type: "text", text: "Plan fixture done" }], usage: { input: 51, output: 9 } });
  } finally { globalThis.fetch = nativeFetch; }
});

test.each([
  ["openai-codex", "oauth", undefined], ["openai-codex", "api-key", undefined],
  ["openai-codex", "oauth", 1024], ["openai-codex", "rotate", undefined], ["openai-codex", "recover", undefined],
  ["anthropic", "oauth", 1024], ["anthropic", "api-key", 1024],
] as const)("bundled %s %s: require OAuth and enforce output cap %s", async (provider, login, outputTokenCap) => {
  const claude = provider === "anthropic";
  const modelId = claude ? "claude-sonnet-5-6" : "gpt-6.2-sol";
  const base = claude ? "https://api.anthropic.com" : "https://chatgpt.com/backend-api";
  const path = claude ? "/v1/messages" : "/codex/responses";
  const token = claude ? "sk-ant-oat-synthetic-only" : "synthetic-codex-token";
  const accounts: string[] = [];
  const destinations: string[] = [];
  const originalFetch = globalThis.fetch;
  try {
    const { model, messages } = await sdk("plain", {
      launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Fix a typo",
      scope: [`${A}/shared`, `${ALIAS}/auto`, `${provider}/${modelId}`],
      async beforePrompt(session) {
        const auth = session.modelRegistry.authStorage;
        auth.usage.reports = async () => null;
        const oauth = { type: "oauth" as const, access: token, refresh: "synthetic-only", expires: Date.now() + 600_000, accountId: "synthetic" };
        if (login === "rotate" || login === "recover") {
          await auth.credentials.set(provider, [{ ...oauth, accountId: "first", access: "synthetic-first" }, oauth]);
          const first = auth.credentials.list(provider)[0]!.id;
          expect(auth.sessions.pin(provider, session.sessionId, first, { restoredAtMs: Date.now() })).toBe(true);
          auth.usage.reports = async () => ["first", "synthetic"].map(accountId => ({
            provider, fetchedAt: Date.now(), limits: [{ id: "balance", label: "Plan", scope: { provider, accountId },
              amount: { unit: "percent", remainingFraction: accountId === "synthetic" ? .9 : login === "rotate" ? 0 : 1 } }],
          }));
          const native = auth.keys.getWithCredential.bind(auth.keys);
          auth.keys.getWithCredential = async (name, id, options) => {
            if (name === provider && options?.accountIds?.length) {
              accounts.push(options.accountIds[0]!);
              if (login === "recover" && options.accountIds[0] === "first") throw new Error("Unavailable sign-in");
            }
            return native(name, id, options);
          };
        } else if (login === "oauth") await auth.credentials.set(provider, oauth);
        else auth.keys.setRuntime(provider, token);
        globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          destinations.push(url.origin + url.pathname);
          expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
          expect(request.headers.has("x-api-key")).toBe(false);
          expect(request.redirect).toBe("error");
          const encoding = request.headers.get("content-encoding");
          const bytes = await request.bytes();
          const json = encoding === "zstd" ? await Bun.zstdDecompress(bytes) : encoding === "gzip" ? Bun.gunzipSync(bytes) : bytes;
          const body = JSON.parse(new TextDecoder().decode(json));
          if (claude) {
            expect(body).toMatchObject({ model: modelId, stream: true, max_tokens: 1024, output_config: { effort: "low" } });
            expect(body.speed).not.toBe("fast");
            return anthropicReply(modelId);
          }
          expect(body).toMatchObject({ model: modelId, stream: true, service_tier: "default" });
          const item = { id: "msg_fixture", type: "message", status: "in_progress", role: "assistant", content: [] };
          const part = { type: "output_text", text: "Codex fixture done", annotations: [] };
          return sse([
            { type: "response.created", response: { id: "resp_fixture", model: modelId } },
            { type: "response.output_item.added", output_index: 0, item },
            { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { ...part, text: "" } },
            { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: part.text },
            { type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed", content: [part] } },
            { type: "response.completed", response: { id: "resp_fixture", model: modelId, status: "completed", usage: { input_tokens: 26, output_tokens: 4, total_tokens: 30 } } },
          ], true);
        }, { preconnect() {} });
        const store = new PolicyStore(session.sessionManager.getCwd());
        store.save(store.read(), policySchema.parse({ version: 1, routing: { outputTokenCap },
          providers: { [provider]: {
            reserveMode: login === "rotate" || login === "recover" ? "strict" : "soft",
            enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true, originHash: modelOrigin(base)!.originHash,
          } }, models: { [`${provider}/${modelId}`]: { enabled: true, tier: 2, covered: claude } },
        }));
        await session.prompt("/auto on");
        await session.prompt("/auto effort low");
      },
    });
    expect(model?.provider).toBe(ALIAS);
    if (login === "recover") expect(accounts).toEqual(["first", "synthetic"]);
    // Codex omits the output limit on the wire, so a requested cap must block it.
    if (login !== "api-key" && (claude || outputTokenCap === undefined)) {
      expect(destinations).toEqual([`${base}${path}`]);
      expect(messages.at(-1)).toMatchObject({ role: "assistant", provider, model: modelId, stopReason: "stop",
        content: [{ type: "text", text: claude ? "Wire fixture done" : "Codex fixture done" }], usage: { input: claude ? 21 : 26, output: 4 } });
    } else {
      expect(destinations).toEqual([]);
      expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
    }
  } finally { globalThis.fetch = originalFetch; }
});
