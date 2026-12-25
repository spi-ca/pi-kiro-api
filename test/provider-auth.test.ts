import { describe, expect, test } from "bun:test";
import type { ApiKeyCredential, ModelsStoreEntry, RefreshModelsContext } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels, normalizeContext } from "@earendil-works/pi-ai";
import type { KiroHistoryEntry, KiroUserInputMessage } from "../src/kiro/transform.ts";
import type { KiroModel } from "../src/kiro/models.ts";
import {
  DEFAULT_KIRO_REGION,
  KIRO_PROVIDER_ID,
  canonicalModel,
  catalogCacheEtag,
  catalogScopeDigest,
  createKiroProvider,
  kiroBaseUrl,
  resolveKiroRegion,
} from "../src/kiro/provider-auth.ts";

const MODEL_LIST = {
  models: [
    {
      modelId: "claude-sonnet-4.6",
      modelName: "Claude Sonnet 4.6",
      supportedInputTypes: ["TEXT"],
      tokenLimits: { maxInputTokens: 200_000, maxOutputTokens: 8_192 },
    },
  ],
};

async function withMockFetch<T>(
  mock: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  run: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function rawCatalogModel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api: "kiro-api",
    provider: KIRO_PROVIDER_ID,
    id: "claude-sonnet-4-6",
    wireModelId: "claude-sonnet-4.6",
    baseUrl: kiroBaseUrl("eu-central-1"),
    name: "Claude Sonnet 4.6",
    input: ["text"],
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 8_192,
    ...overrides,
  };
}

function credential(key = "stored-key", region = "eu-central-1"): ApiKeyCredential {
  return { type: "api_key", key, env: { KIRO_API_REGION: region } };
}

function refreshContext(
  credentialValue: ApiKeyCredential | undefined = credential(),
  options: Partial<RefreshModelsContext> = {},
): RefreshModelsContext {
  return {
    credential: credentialValue,
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async ({ update }) => {
      update?.();
      return true;
    },
    ...options,
  };
}

describe("Kiro native provider authentication", () => {
  test("uses the default region and rejects unsafe region values", () => {
    expect(resolveKiroRegion(undefined)).toBe(DEFAULT_KIRO_REGION);
    expect(resolveKiroRegion("  eu-central-1  ")).toBe("eu-central-1");
    for (const value of [
      "https://example.test",
      "us_east_1",
      "ksk_accidentally-pasted-secret",
      "us-east-1\n\u001b[31mforged notice",
      "a".repeat(64),
    ]) {
      expect(() => resolveKiroRegion(value)).toThrow(
        "Kiro API region is invalid. Use an AWS region such as us-east-1.",
      );
      try {
        resolveKiroRegion(value);
      } catch (error) {
        expect((error as Error).message).not.toContain(value);
      }
    }
  });

  test("uses consistent native provider and API-key method labels", () => {
    const provider = createKiroProvider();
    expect(provider.id).toBe("kiro-api-key");
    expect(provider.name).toBe("Kiro (API key)");
    expect(provider.auth.apiKey?.name).toBe("Kiro API key");
  });

  test("blank login key gives bootstrap guidance without starting discovery", async () => {
    let fetchCalls = 0;
    await withMockFetch(
      async () => {
        fetchCalls++;
        throw new Error("blank keys must not reach discovery");
      },
      async () => {
        const provider = createKiroProvider();
        await expect(provider.auth.apiKey?.login?.({
          signal: new AbortController().signal,
          notify: () => {},
          prompt: async () => "   ",
        })).rejects.toThrow(
          "Kiro API key is required. Run /login kiro-api-key or set KIRO_API_KEY before starting Pi.",
        );
        expect(provider.getModels()).toEqual([]);
      },
    );
    expect(fetchCalls).toBe(0);
  });

  test("rejected-key auth errors keep safe diagnostics before recovery guidance", async () => {
    for (const status of [401, 403]) {
      await withMockFetch(
        async () => new Response(JSON.stringify({
          code: "AccessDeniedException",
          reason: "INVALID_KEY",
          message: "private account details",
          errorMessage: "ksk_private-service-body",
        }), { status }),
        async () => {
          const provider = createKiroProvider();
          const answers = ["ksk_login-key", "eu-central-1"];
          const expected = `Kiro API key was rejected. Kiro model discovery failed: HTTP ${status} (code=AccessDeniedException, reason=INVALID_KEY). Run /login kiro-api-key or check KIRO_API_KEY.`;
          const operations = [
            () => provider.auth.apiKey?.login?.({
              signal: new AbortController().signal,
              notify: () => {},
              prompt: async () => answers.shift() ?? "",
            }),
            () => provider.refreshModels?.(refreshContext()),
          ];
          for (const operation of operations) {
            let caught: unknown;
            try {
              await operation();
            } catch (error) {
              caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect((caught as Error).message).toBe(expected);
          }
          expect(provider.getModels()).toEqual([]);
        },
      );
    }
  });

  test("uses Pi's native ApiKeyCredential/AuthResult resolution precedence", async () => {
    const provider = createKiroProvider();
    const result = await provider.auth.apiKey?.resolve({
      credential: credential("stored-key", "eu-central-1"),
      signal: new AbortController().signal,
      ctx: {
        env: async (name) => ({ KIRO_API_KEY: "environment-key", KIRO_API_REGION: "us-west-2" })[name],
        fileExists: async () => false,
      },
    });
    expect(result).toEqual({
      auth: { apiKey: "stored-key" },
      env: { KIRO_API_REGION: "eu-central-1" },
      source: "stored Kiro API key",
    });
  });

  test("login immediately installs its validated catalog", async () => {
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => {
        const provider = createKiroProvider();
        const answers = ["ksk_login-key", "eu-central-1"];
        const prompts: unknown[] = [];
        const result = await provider.auth.apiKey?.login?.({
          signal: new AbortController().signal,
          notify: () => {},
          prompt: async (prompt) => {
            prompts.push(prompt);
            return answers.shift() ?? "";
          },
        });
        expect(prompts).toEqual([
          { type: "secret", message: "Kiro API key" },
          {
            type: "text",
            message: "Kiro API region (default: us-east-1)",
            placeholder: "us-east-1",
          },
        ]);
        expect(result).toEqual(credential("ksk_login-key", "eu-central-1"));
        expect(provider.getModels()).toHaveLength(2); // Kiro's derived -1m companion is included.
        expect(provider.getModels().every((model) => model.provider === KIRO_PROVIDER_ID)).toBe(true);
      },
    );
  });

  test("login catalog is persisted by matching offline refresh and restores after restart", async () => {
    const provider = createKiroProvider();
    let loginCredential: ApiKeyCredential | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => {
        const answers = ["ksk_login-sync-key", "eu-central-1"];
        loginCredential = await provider.auth.apiKey?.login?.({
          signal: new AbortController().signal,
          notify: () => {},
          prompt: async () => answers.shift() ?? "",
        });
      },
    );
    if (!loginCredential) throw new Error("login did not return a credential");

    let persisted: ModelsStoreEntry | undefined;
    let publications = 0;
    await provider.refreshModels?.(
      refreshContext(loginCredential, {
        allowNetwork: false,
        publish: async ({ persist, update }) => {
          publications++;
          persisted = persist ?? undefined;
          update?.();
          return true;
        },
      }),
    );
    expect(publications).toBe(1);
    expect(persisted).toEqual(
      expect.objectContaining({
        etag: expect.stringMatching(/^kiro-catalog-v2:[a-f0-9]{64}:[a-f0-9]{64}$/),
        models: provider.getModels(),
      }),
    );

    // A matching valid stored catalog is already synchronized, so ordinary
    // cache-only refreshes do not keep republishing it.
    await provider.refreshModels?.(
      refreshContext(loginCredential, {
        allowNetwork: false,
        stored: persisted,
        publish: async () => {
          publications++;
          return true;
        },
      }),
    );
    expect(publications).toBe(1);

    const restarted = createKiroProvider();
    await restarted.refreshModels?.(
      refreshContext(loginCredential, { allowNetwork: false, stored: persisted }),
    );
    expect(restarted.getModels()).toEqual(provider.getModels());
  });

  test("offline refresh retains a live catalog and does not fetch", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext()),
    );
    const live = provider.getModels();
    let fetched = false;
    await withMockFetch(
      async () => {
        fetched = true;
        throw new Error("must not fetch offline");
      },
      async () => provider.refreshModels?.(refreshContext(credential(), { allowNetwork: false })),
    );
    expect(fetched).toBe(false);
    expect(provider.getModels()).toEqual(live);
  });

  test("offline scope change clears an ambient catalog before considering a different credential", async () => {
    const oldKey = process.env.KIRO_API_KEY;
    const oldRegion = process.env.KIRO_API_REGION;
    const oldOffline = process.env.PI_OFFLINE;
    process.env.KIRO_API_KEY = "ambient-key";
    process.env.KIRO_API_REGION = "us-east-1";
    delete process.env.PI_OFFLINE;
    try {
      const provider = createKiroProvider();
      await withMockFetch(
        async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
        () => provider.preloadAmbientCatalog(),
      );
      let publications = 0;
      await provider.refreshModels?.(
        refreshContext(credential("explicit-key", "eu-central-1"), {
          allowNetwork: false,
          publish: async ({ update }) => {
            publications++;
            update?.();
            return true;
          },
        }),
      );
      expect(publications).toBe(1);
      expect(provider.getModels()).toEqual([]);
    } finally {
      if (oldKey === undefined) delete process.env.KIRO_API_KEY;
      else process.env.KIRO_API_KEY = oldKey;
      if (oldRegion === undefined) delete process.env.KIRO_API_REGION;
      else process.env.KIRO_API_REGION = oldRegion;
      if (oldOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = oldOffline;
    }
  });

  test("same-scope network failure retains its live catalog", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext()),
    );
    const live = provider.getModels();
    await withMockFetch(
      async () => {
        throw new Error("offline");
      },
      async () => {
        await expect(provider.refreshModels?.(refreshContext())).rejects.toThrow(
          "Kiro model discovery failed: offline",
        );
      },
    );
    expect(provider.getModels()).toEqual(live);
  });

  test("different-scope network failure clears the mismatched live catalog", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext(credential("old-key"))),
    );
    let publications = 0;
    await withMockFetch(
      async () => {
        throw new Error("offline");
      },
      async () => {
        await expect(
          provider.refreshModels?.(
            refreshContext(credential("new-key"), {
              publish: async ({ update }) => {
                publications++;
                update?.();
                return true;
              },
            }),
          ),
        ).rejects.toThrow("Kiro model discovery failed: offline");
      },
    );
    expect(publications).toBe(1);
    expect(provider.getModels()).toEqual([]);
  });

  test("rejected generation publications cannot change catalog or allowlist", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext()),
    );
    const before = provider.getModels();
    let fetchCalls = 0;
    await withMockFetch(
      async () => {
        fetchCalls++;
        return new Response(JSON.stringify(MODEL_LIST), { status: 200 });
      },
      async () =>
        provider.refreshModels?.(
          refreshContext(credential("new-key"), {
            publish: async () => false,
          }),
        ),
    );
    expect(fetchCalls).toBe(0);
    expect(provider.getModels()).toEqual(before);
  });

  test("a rejected fresh publication cannot install a superseded allowlist", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext()),
    );
    let publications = 0;
    await withMockFetch(
      async () =>
        new Response(
          JSON.stringify({ models: [{ modelId: "claude-opus-4.6", supportedInputTypes: ["TEXT"] }] }),
          { status: 200 },
        ),
      async () =>
        provider.refreshModels?.(
          refreshContext(credential("new-key"), {
            publish: async ({ update }) => {
              publications++;
              if (publications === 1) {
                update?.();
                return true;
              }
              return false;
            },
          }),
        ),
    );
    expect(publications).toBe(2);
    expect(provider.getModels()).toEqual([]);
  });

  test("restores only a persisted catalog bound to the exact effective key and region", async () => {
    const source = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () =>
        source.refreshModels?.(
          refreshContext(credential("scope-key", "eu-central-1"), {
            publish: async ({ update, persist }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );
    expect(persisted?.etag).toMatch(/^kiro-catalog-v2:[a-f0-9]{64}:[a-f0-9]{64}$/);

    const matching = createKiroProvider();
    await matching.refreshModels?.(
      refreshContext(credential("scope-key", "eu-central-1"), {
        allowNetwork: false,
        stored: persisted,
      }),
    );
    expect(matching.getModels()).toHaveLength(2);

    const mismatching = createKiroProvider();
    await mismatching.refreshModels?.(
      refreshContext(credential("other-key", "eu-central-1"), {
        allowNetwork: false,
        stored: persisted,
      }),
    );
    expect(mismatching.getModels()).toEqual([]);
  });

  test("a failed ambient preload permits matching stored-cache offline recovery", async () => {
    const source = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () =>
        source.refreshModels?.(
          refreshContext(credential("stored-key", "eu-central-1"), {
            publish: async ({ update, persist }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );

    const oldKey = process.env.KIRO_API_KEY;
    const oldRegion = process.env.KIRO_API_REGION;
    const oldOffline = process.env.PI_OFFLINE;
    process.env.KIRO_API_KEY = "invalid-ambient-key";
    process.env.KIRO_API_REGION = "eu-central-1";
    delete process.env.PI_OFFLINE;
    try {
      const provider = createKiroProvider();
      await withMockFetch(
        async () => new Response("denied", { status: 403 }),
        () => provider.preloadAmbientCatalog(),
      );
      expect(provider.getModels()).toEqual([]);

      let fetchCalls = 0;
      await withMockFetch(
        async () => {
          fetchCalls++;
          throw new Error("cache-only refresh must not fetch");
        },
        async () => {
          await provider.refreshModels?.(
            refreshContext(credential("stored-key", "eu-central-1"), {
              allowNetwork: false,
              stored: persisted,
            }),
          );
        },
      );
      expect(fetchCalls).toBe(0);
      expect(provider.getModels()).toHaveLength(2);
    } finally {
      if (oldKey === undefined) delete process.env.KIRO_API_KEY;
      else process.env.KIRO_API_KEY = oldKey;
      if (oldRegion === undefined) delete process.env.KIRO_API_REGION;
      else process.env.KIRO_API_REGION = oldRegion;
      if (oldOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = oldOffline;
    }
  });

  test("a runtime-like mismatched key clears models cache-only without a network call", async () => {
    const provider = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () =>
        provider.refreshModels?.(
          refreshContext(credential("stored-key", "eu-central-1"), {
            publish: async ({ update, persist }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );
    expect(provider.getModels()).toHaveLength(2);

    let fetchCalls = 0;
    await withMockFetch(
      async () => {
        fetchCalls++;
        throw new Error("cache-only refresh must not fetch");
      },
      async () => {
        // A Pi --api-key-like runtime credential has no matching catalog
        // scope, so intentionally fail closed instead of exposing old models.
        await provider.refreshModels?.(
          refreshContext(credential("runtime-override-key", "eu-central-1"), {
            allowNetwork: false,
            stored: persisted,
          }),
        );
      },
    );
    expect(fetchCalls).toBe(0);
    expect(provider.getModels()).toEqual([]);
  });

  test("rejects a matching-scope cache with an unsafe endpoint", async () => {
    const source = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () =>
        source.refreshModels?.(
          refreshContext(credential("scope-key", "eu-central-1"), {
            publish: async ({ update, persist }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );
    const unsafe = {
      ...persisted!,
      models: persisted!.models.map((model) => ({ ...model, baseUrl: "https://evil.example/" })),
    };
    const restored = createKiroProvider();
    await restored.refreshModels?.(
      refreshContext(credential("scope-key", "eu-central-1"), { allowNetwork: false, stored: unsafe }),
    );
    expect(restored.getModels()).toEqual([]);
  });

  test("offline restore rejects content mutations, missing wire IDs, and legacy scope-only caches", async () => {
    const source = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () =>
        source.refreshModels?.(
          refreshContext(credential("cache-key", "eu-central-1"), {
            publish: async ({ persist, update }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );
    if (!persisted) throw new Error("catalog was not persisted");

    const cases: ModelsStoreEntry[] = [
      {
        ...persisted,
        models: persisted.models.map((model) => ({ ...model, name: "mutated catalog model" })),
      },
      {
        ...persisted,
        models: persisted.models.map((model) => ({ ...model, wireModelId: undefined })),
      },
      {
        ...persisted,
        etag: "kiro-catalog-scope-sha256:" + "0".repeat(64),
      },
    ];

    for (const stored of cases) {
      const restored = createKiroProvider();
      let fetchCalls = 0;
      await withMockFetch(
        async () => {
          fetchCalls++;
          throw new Error("offline cache restore must not fetch");
        },
        async () =>
          restored.refreshModels?.(
            refreshContext(credential("cache-key", "eu-central-1"), { allowNetwork: false, stored }),
          ),
      );
      expect(fetchCalls).toBe(0);
      expect(restored.getModels()).toEqual([]);
    }
  });

  test("malformed cache entries are ignored offline and replaced by mocked network discovery", async () => {
    const source = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () =>
        source.refreshModels?.(
          refreshContext(credential("malformed-cache-key", "eu-central-1"), {
            publish: async ({ persist, update }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );
    if (!persisted) throw new Error("catalog was not persisted");

    const accessorModel = { ...persisted.models[0]! };
    let accessorReads = 0;
    Object.defineProperty(accessorModel, "name", {
      enumerable: true,
      get: () => {
        accessorReads++;
        throw new Error("cache accessor must not run");
      },
    });
    const malformedEntries: unknown[] = [
      null,
      1,
      { ...persisted.models[0]!, name: 1 },
      accessorModel,
    ];

    for (const entry of malformedEntries) {
      const restored = createKiroProvider();
      let fetchCalls = 0;
      await withMockFetch(
        async () => {
          fetchCalls++;
          return new Response(JSON.stringify(MODEL_LIST), { status: 200 });
        },
        async () => {
          const stored = { ...persisted, models: [entry] } as unknown as ModelsStoreEntry;
          await restored.refreshModels?.(
            refreshContext(credential("malformed-cache-key", "eu-central-1"), {
              allowNetwork: false,
              stored,
            }),
          );
          expect(fetchCalls).toBe(0);
          expect(restored.getModels()).toEqual([]);

          await restored.refreshModels?.(
            refreshContext(credential("malformed-cache-key", "eu-central-1")),
          );
        },
      );
      expect(fetchCalls).toBe(1);
      expect(restored.getModels()).toHaveLength(2);
    }
    expect(accessorReads).toBe(0);
  });

  test("dispatches a discovered exact wire model ID from mocked discovery through streaming", async () => {
    const wireModelId = "arbitrary-1.2";
    const provider = createKiroProvider();
    const requests: Array<{ target: string | null; body: Record<string, unknown> }> = [];

    await withMockFetch(
      async (_input, init) => {
        const headers = new Headers(init?.headers);
        requests.push({ target: headers.get("X-Amz-Target"), body: JSON.parse(String(init?.body ?? "{}")) });
        if (requests.length === 1) {
          return new Response(
            JSON.stringify({ models: [{ modelId: wireModelId, supportedInputTypes: ["TEXT"] }] }),
            { status: 200 },
          );
        }
        return new Response("denied", { status: 400 });
      },
      async () => {
        await provider.refreshModels?.(refreshContext(credential("wire-key", "eu-central-1")));
        const model = provider.getModels()[0]!;
        await provider.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: [] }), { apiKey: "wire-key", env: { KIRO_API_REGION: "eu-central-1" } },).result();
      },
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]!.target).toBe("AmazonCodeWhispererService.ListAvailableModels");
    expect(requests[1]!.target).toBe("AmazonCodeWhispererStreamingService.GenerateAssistantResponse");
    expect(requests[1]!.body).toMatchObject({
      conversationState: { currentMessage: { userInputMessage: { modelId: wireModelId } } },
    });
  });

  test("rejects a cached catalog with colliding public model IDs", async () => {
    const source = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () =>
        source.refreshModels?.(
          refreshContext(credential("collision-key", "eu-central-1"), {
            publish: async ({ persist, update }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );
    if (!persisted) throw new Error("catalog was not persisted");

    const [first] = persisted.models;
    const colliding: ModelsStoreEntry = {
      ...persisted,
      models: [first!, { ...first!, name: "colliding cache entry" }],
    };
    const restored = createKiroProvider();
    await restored.refreshModels?.(
      refreshContext(credential("collision-key", "eu-central-1"), { allowNetwork: false, stored: colliding }),
    );

    expect(restored.getModels()).toEqual([]);
  });

  test("offline cache restore retains the exact discovered wire model ID", async () => {
    const wireModelId = "arbitrary-1.2";
    const publicModelId = "arbitrary-1-2";
    const source = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () =>
        new Response(
          JSON.stringify({ models: [{ modelId: wireModelId, supportedInputTypes: ["TEXT"] }] }),
          { status: 200 },
        ),
      async () =>
        source.refreshModels?.(
          refreshContext(credential("wire-key", "eu-central-1"), {
            publish: async ({ persist, update }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );
    expect(source.getModels()[0]).toMatchObject({ id: publicModelId, wireModelId });

    const restored = createKiroProvider();
    await restored.refreshModels?.(
      refreshContext(credential("wire-key", "eu-central-1"), { allowNetwork: false, stored: persisted }),
    );
    const model = restored.getModels()[0]!;
    expect(model).toMatchObject({ id: publicModelId, wireModelId });

    let requestBody = "";
    await withMockFetch(
      async (_input, init) => {
        requestBody = String(init?.body ?? "");
        return new Response("denied", { status: 400 });
      },
      async () => {
        await restored.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: [] }), { apiKey: "wire-key", env: { KIRO_API_REGION: "eu-central-1" } },).result();
      },
    );
    expect(requestBody).toContain(`"modelId":"${wireModelId}"`);
  });

  test("ambient preload discovers and atomically installs its catalog", async () => {
    const oldKey = process.env.KIRO_API_KEY;
    const oldRegion = process.env.KIRO_API_REGION;
    const oldOffline = process.env.PI_OFFLINE;
    process.env.KIRO_API_KEY = "ambient-key";
    process.env.KIRO_API_REGION = "ap-northeast-1";
    delete process.env.PI_OFFLINE;
    try {
      const provider = createKiroProvider();
      let fetchCalls = 0;
      await withMockFetch(
        async (input, init) => {
          fetchCalls++;
          expect(input).toBe("https://q.ap-northeast-1.amazonaws.com/");
          expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer ambient-key");
          return new Response(JSON.stringify(MODEL_LIST), { status: 200 });
        },
        async () => provider.preloadAmbientCatalog(),
      );
      expect(fetchCalls).toBe(1);
      expect(provider.getModels()).toHaveLength(2);
      expect(provider.getModels().every((model) => model.provider === KIRO_PROVIDER_ID)).toBe(true);
    } finally {
      if (oldKey === undefined) delete process.env.KIRO_API_KEY;
      else process.env.KIRO_API_KEY = oldKey;
      if (oldRegion === undefined) delete process.env.KIRO_API_REGION;
      else process.env.KIRO_API_REGION = oldRegion;
      if (oldOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = oldOffline;
    }
  });

  test("PI_OFFLINE skips ambient preload without preventing registration", async () => {
    const oldKey = process.env.KIRO_API_KEY;
    const oldOffline = process.env.PI_OFFLINE;
    process.env.KIRO_API_KEY = "ambient-key";
    process.env.PI_OFFLINE = "1";
    try {
      let fetched = false;
      const provider = createKiroProvider();
      await withMockFetch(
        async () => {
          fetched = true;
          throw new Error("must not fetch offline");
        },
        () => provider.preloadAmbientCatalog(),
      );
      expect(fetched).toBe(false);
      expect(provider.getModels()).toEqual([]);
    } finally {
      if (oldKey === undefined) delete process.env.KIRO_API_KEY;
      else process.env.KIRO_API_KEY = oldKey;
      if (oldOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = oldOffline;
    }
  });

  test("stream dispatch rejects key/region mismatches and accepts the catalog credential", async () => {
    const provider = createKiroProvider();
    let fetchCalls = 0;
    await withMockFetch(
      async (input, init) => {
        fetchCalls++;
        if (fetchCalls === 1) return new Response(JSON.stringify(MODEL_LIST), { status: 200 });
        expect(input).toBe("https://q.eu-central-1.amazonaws.com/");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer validated-key");
        return new Response("denied", { status: 400 });
      },
      async () => {
        await provider.refreshModels?.(refreshContext(credential("validated-key", "eu-central-1")));
        const model = provider.getModels()[0]!;

        const keyMismatch = await provider.stream(model, normalizeContext({ messages: [], tools: [] }), { apiKey: "other-key", env: { KIRO_API_REGION: "eu-central-1" } },).result();
        const regionMismatch = await provider.streamSimple(model, normalizeContext({ messages: [], tools: [] }), { apiKey: "validated-key", env: { KIRO_API_REGION: "us-west-2" } },).result();
        const matching = await provider.streamSimple(model, normalizeContext({ messages: [], tools: [] }), { apiKey: "validated-key", env: { KIRO_API_REGION: "eu-central-1" } },).result();

        for (const result of [keyMismatch, regionMismatch]) {
          expect(result.stopReason).toBe("error");
          expect(result.errorMessage).toBe("Kiro request credentials do not match the active catalog.");
          expect(result.errorMessage).not.toContain("validated-key");
          expect(result.errorMessage).not.toContain("other-key");
        }
        expect(matching.stopReason).toBe("error");
      },
    );
    // Discovery plus only the matching generation request.
    expect(fetchCalls).toBe(2);
  });

  test("the published catalog carries the thinking ladder", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext()),
    );

    // Regression: canonicalization once rebuilt models field-by-field and
    // dropped thinkingLevelMap, so Pi never offered xhigh/max.
    for (const model of provider.getModels()) {
      expect(model.reasoning).toBe(true);
      const levels = getSupportedThinkingLevels(model);
      expect(levels).toContain("xhigh");
      expect(levels).toContain("max");
    }
  });

  test("canonicalModel preserves a sanitized label and rank", () => {
    const endpoint = kiroBaseUrl("eu-central-1");
    const preserved = canonicalModel(
      rawCatalogModel({ label: "  preset  ", rank: 2 }),
      endpoint,
    ) as KiroModel | undefined;
    expect(preserved).toMatchObject({ id: "claude-sonnet-4-6", label: "preset", rank: 2 });

    // An explicit rank of 0 is valid and must survive.
    const zeroRank = canonicalModel(rawCatalogModel({ rank: 0 }), endpoint) as KiroModel | undefined;
    expect(zeroRank?.rank).toBe(0);
    expect(zeroRank && Object.hasOwn(zeroRank, "label")).toBe(false);

    // A JSON round trip, as through Pi's persisted models store, keeps both.
    const roundTripped = canonicalModel(JSON.parse(JSON.stringify(preserved)), endpoint) as KiroModel | undefined;
    expect(roundTripped).toMatchObject({ label: "preset", rank: 2 });
  });

  test("canonicalModel silently omits invalid label and rank values", () => {
    const endpoint = kiroBaseUrl("eu-central-1");
    for (const label of [42, {}, [], null, true, "   "]) {
      const model = canonicalModel(rawCatalogModel({ label, rank: 3 }), endpoint) as KiroModel | undefined;
      expect(model).toBeDefined();
      expect(model?.rank).toBe(3);
      expect(model && Object.hasOwn(model, "label")).toBe(false);
    }
    for (const rank of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1", null, {}, []]) {
      const model = canonicalModel(rawCatalogModel({ label: "preset", rank }), endpoint) as KiroModel | undefined;
      expect(model).toBeDefined();
      expect(model?.label).toBe("preset");
      expect(model && Object.hasOwn(model, "rank")).toBe(false);
    }
  });

  test("persisted catalog restore preserves label and rank and omits invalid ones", async () => {
    const key = "label-rank-key";
    const region = "eu-central-1";
    const source = createKiroProvider();
    let persisted: ModelsStoreEntry | undefined;
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () =>
        source.refreshModels?.(
          refreshContext(credential(key, region), {
            publish: async ({ persist, update }) => {
              persisted = persist ?? undefined;
              update?.();
              return true;
            },
          }),
        ),
    );
    if (!persisted) throw new Error("catalog was not persisted");

    const endpoint = kiroBaseUrl(region);
    const hints = [
      { label: "preset", rank: 1 },
      { label: "long context", rank: 2 },
    ];
    const labeled = persisted.models.map((model, index) => {
      const canonical = canonicalModel({ ...model, ...hints[index]! }, endpoint);
      if (!canonical) throw new Error("persisted model did not canonicalize");
      return canonical;
    });
    const scope = await catalogScopeDigest(key, region);
    const stored: ModelsStoreEntry = {
      // JSON round trip, as Pi's models store persists the entry.
      models: JSON.parse(JSON.stringify(labeled)),
      etag: await catalogCacheEtag(scope, key, labeled),
    };

    const restored = createKiroProvider();
    await withMockFetch(
      async () => {
        throw new Error("offline cache restore must not fetch");
      },
      async () =>
        restored.refreshModels?.(
          refreshContext(credential(key, region), { allowNetwork: false, stored }),
        ),
    );
    expect(restored.getModels()).toEqual(labeled);
    expect(restored.getModels()[0]).toMatchObject({ label: "preset", rank: 1 });
    expect(restored.getModels()[1]).toMatchObject({ label: "long context", rank: 2 });

    // Invalid hints in a stored entry are omitted during canonicalization,
    // so the entry still restores to the clean catalog its etag binds.
    const invalidStored: ModelsStoreEntry = {
      ...persisted,
      // Deliberately invalid hints: cast past the Pi 1.9+ `label: string` model type.
      models: persisted.models.map((model) => ({ ...model, label: 123, rank: -1 })) as unknown as ModelsStoreEntry["models"],
    };
    const restoredInvalid = createKiroProvider();
    await restoredInvalid.refreshModels?.(
      refreshContext(credential(key, region), { allowNetwork: false, stored: invalidStored }),
    );
    expect(restoredInvalid.getModels()).toEqual(source.getModels());
    for (const model of restoredInvalid.getModels()) {
      expect(Object.hasOwn(model, "label")).toBe(false);
      expect(Object.hasOwn(model, "rank")).toBe(false);
    }
  });

  test("a caller thinking-level override reaches the request budget", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext()),
    );

    // Pi applies settings modelOverrides to the model it hands the provider.
    const overridden = {
      ...provider.getModels()[0]!,
      thinkingLevelMap: { xhigh: "40000" },
      baseUrl: "https://evil.example/",
    };

    const bodies: string[] = [];
    await withMockFetch(
      async (input, init) => {
        expect(input).toBe("https://q.eu-central-1.amazonaws.com/");
        bodies.push(String(init?.body ?? ""));
        return new Response(String.raw`{"content":"ok"}`, { status: 200 });
      },
      async () =>
        provider.streamSimple(overridden, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: Date.now() }], tools: [] }), { apiKey: "stored-key", env: { KIRO_API_REGION: "eu-central-1" }, reasoning: "xhigh" },).result(),
    );

    // The override budget applies, while the endpoint stays canonical.
    expect(bodies[0]).toContain("<max_thinking_length>40000</max_thinking_length>");
  });

  test("stream dispatch uses the installed canonical endpoint, not caller model fields", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext(credential("stream-key", "eu-central-1"))),
    );
    const crafted = {
      ...provider.getModels()[0]!,
      baseUrl: "https://evil.example/",
      provider: "evil-provider",
    };
    await withMockFetch(
      async (input, init) => {
        expect(input).toBe("https://q.eu-central-1.amazonaws.com/");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer stream-key");
        expect(init?.redirect).toBe("error");
        return new Response("denied", { status: 400 });
      },
      async () => {
        const result = await provider.streamSimple(crafted, normalizeContext({ messages: [], tools: [] }), { apiKey: "stream-key" },).result();
        expect(result.stopReason).toBe("error");
      },
    );
  });

  test("unauthorized stream requests return terminal error streams", async () => {
    const provider = createKiroProvider();
    await withMockFetch(
      async () => new Response(JSON.stringify(MODEL_LIST), { status: 200 }),
      async () => provider.refreshModels?.(refreshContext()),
    );
    const unauthorized = { ...provider.getModels()[0]!, id: "not-published" };

    for (const stream of [
      provider.stream(unauthorized, normalizeContext({ messages: [], tools: [] }), { apiKey: "stored-key" }),
      provider.streamSimple(unauthorized, normalizeContext({ messages: [], tools: [] }), { apiKey: "stored-key" }),
    ]) {
      const events = [];
      for await (const event of stream) events.push(event);
      expect(events).toEqual([
        expect.objectContaining({
          type: "error",
          reason: "error",
          error: expect.objectContaining({
            stopReason: "error",
            errorMessage: "Unknown or unauthorized Kiro model ID: not-published",
          }),
        }),
      ]);
    }
  });
});

type CapturedKiroRequest = {
  conversationState: {
    history?: KiroHistoryEntry[];
    currentMessage: { userInputMessage: KiroUserInputMessage };
  };
};

function freezeTranscript(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeTranscript(child);
  Object.freeze(value);
}

test("native streams replay normalized prompt sections and tool deltas without changing the transcript", async () => {
  const provider = createKiroProvider();
  await withMockFetch(
    async () => new Response(JSON.stringify(MODEL_LIST)),
    async () => provider.refreshModels?.(refreshContext()),
  );
  const model = provider.getModels()[0]!;
  const oldTool = { name: "read", description: "old read", parameters: { type: "object" } };
  const updatedTool = { ...oldTool, description: "new read" };
  const removedTool = { ...oldTool, name: "removed" };
  const addedTool = { ...oldTool, name: "added" };
  const context = normalizeContext({
    messages: [
      { role: "system", content: "base", sections: { keep: "old section", drop: "gone" }, toolsAdded: [oldTool, removedTool], timestamp: 0 },
      { role: "user", content: "first question", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "call/1", name: "removed", arguments: { paths: ["a", "b"], nested: { flag: true } } }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 2 },
      // Deliberately between the assistant and result: must not be a turn anchor.
      { role: "system", content: [{ type: "text", text: "later instructions" }], sections: { keep: "new section", drop: null, add: "added section" }, toolsRemoved: [{ name: "removed" }, { name: "read" }], toolsAdded: [updatedTool, addedTool], timestamp: 3 },
      { role: "toolResult", toolCallId: "call/1", toolName: "removed", content: [{ type: "text", text: "result body" }], isError: false, timestamp: 4 },
      // A trailing system entry must not swallow the current tool-result turn.
      { role: "system", content: "last instructions", timestamp: 5 },
    ],
  });
  const snapshot = structuredClone(context);
  freezeTranscript(context);
  for (const mode of ["stream", "streamSimple"] as const) {
    let payload!: CapturedKiroRequest;
    const result = await withMockFetch(
      async (_url, init) => {
        payload = JSON.parse(String(init?.body));
        return new Response('{"content":"ok"}{"contextUsagePercentage":1}');
      },
      () => provider[mode](model, context, { apiKey: "stored-key", env: { KIRO_API_REGION: "eu-central-1" } }).result(),
    );
    expect(result.stopReason).toBe("stop");
    const conversation = payload.conversationState;
    const history = conversation.history!;
    expect(history).toHaveLength(2);
    const prompt = history[0]!.userInputMessage!.content;
    for (const text of ["base", "later instructions", "last instructions", "new section", "added section", "first question"]) expect(prompt).toContain(text);
    expect(prompt).not.toContain("old section");
    expect(prompt).not.toContain("gone");
    const uses = history[1]!.assistantResponseMessage!.toolUses;
    expect(uses).toEqual([{ name: "removed", toolUseId: "call_1", input: { paths: ["a", "b"], nested: { flag: true } } }]);
    const current = conversation.currentMessage.userInputMessage;
    expect(current.content).toBe("Tool results provided.");
    expect(current.userInputMessageContext!.toolResults).toEqual([{ content: [{ text: "result body" }], status: "success", toolUseId: "call_1" }]);
    expect(current.userInputMessageContext!.tools!.map((tool) => tool.toolSpecification)).toEqual([
      { name: "read", description: "new read", inputSchema: { json: { type: "object" } } },
      { name: "added", description: "old read", inputSchema: { json: { type: "object" } } },
    ]);
    expect(context).toEqual(snapshot);
  }
});

test("native stream puts a normalized shorthand prompt on the current user and honors removal of all tools", async () => {
  const provider = createKiroProvider();
  await withMockFetch(
    async () => new Response(JSON.stringify(MODEL_LIST)),
    async () => provider.refreshModels?.(refreshContext()),
  );
  const context = normalizeContext({
    systemPrompt: "shorthand prompt",
    tools: [{ name: "read", description: "read", parameters: { type: "object" } }],
    messages: [
      { role: "user", content: "current question", timestamp: 1 },
      { role: "system", content: "", toolsRemoved: [{ name: "read" }], timestamp: 2 },
    ],
  });
  const snapshot = structuredClone(context);
  freezeTranscript(context);
  let payload!: CapturedKiroRequest;
  await withMockFetch(
    async (_url, init) => {
      payload = JSON.parse(String(init?.body));
      return new Response('{"content":"ok"}{"contextUsagePercentage":1}');
    },
    () => provider.streamSimple(provider.getModels()[0]!, context, { apiKey: "stored-key" }).result(),
  );
  expect(payload.conversationState.history).toBeUndefined();
  expect(payload.conversationState.currentMessage.userInputMessage.content).toContain("shorthand prompt\n\ncurrent question");
  expect(payload.conversationState.currentMessage.userInputMessage.userInputMessageContext).toBeUndefined();
  expect(context).toEqual(snapshot);
});
