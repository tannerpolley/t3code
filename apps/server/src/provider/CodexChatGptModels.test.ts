import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { chatGptModels } from "./CodexChatGptModels.ts";

it.effect(
  "uses each selected profile's token and the server's visible catalog order and names",
  () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          assert.strictEqual(request.url, "https://api.openai.com/v1/models");
          requests.push(request.headers.authorization!);
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                models:
                  request.headers.authorization === "Bearer account-a"
                    ? [
                        {
                          slug: "second",
                          display_name: "Second from OpenAI",
                          visibility: "list",
                          default_reasoning_level: "low",
                          supported_reasoning_levels: [
                            { effort: "low", description: "Fast" },
                            { effort: "high", description: "Deep" },
                          ],
                        },
                        {
                          slug: "wide",
                          display_name: "Wide from OpenAI",
                          visibility: "list",
                          context_window: 500_000,
                          effective_context_window_percent: 95,
                          default_reasoning_level: "medium",
                          supported_reasoning_levels: [
                            { effort: "medium", description: "Balanced" },
                          ],
                        },
                        {
                          slug: "hidden",
                          display_name: "Hidden",
                          visibility: "hidden",
                          default_reasoning_level: null,
                          supported_reasoning_levels: null,
                        },
                        {
                          slug: "first",
                          display_name: "First from OpenAI",
                          visibility: "list",
                          default_reasoning_level: "high",
                          supported_reasoning_levels: [{ effort: "high", description: "Deep" }],
                        },
                      ]
                    : [
                        {
                          slug: "account-b-only",
                          display_name: "B",
                          visibility: "list",
                          default_reasoning_level: null,
                          supported_reasoning_levels: null,
                        },
                      ],
              }),
            ),
          );
        }),
      );
      const native = [
        {
          slug: "first",
          name: "Cached first",
          isCustom: false,
          supportsAudioInput: true,
          capabilities: { optionDescriptors: [] },
        },
        { slug: "not-entitled", name: "Cached other", isCustom: false, capabilities: null },
      ];
      const a = yield* chatGptModels("account-a", native, "high").pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      assert.deepEqual(
        a.map((model) => [model.slug, model.name]),
        [
          ["second", "Second from OpenAI"],
          ["wide", "Wide from OpenAI"],
          ["first", "First from OpenAI"],
        ],
      );
      assert.deepEqual(a[2]!.capabilities, native[0]!.capabilities);
      assert.isNotTrue(a[2]!.supportsAudioInput);
      assert.deepEqual(a[0]!.capabilities?.optionDescriptors, [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
          currentValue: "high",
        },
        {
          id: "autoCompactLimit",
          label: "Auto-Compact",
          type: "select",
          options: [
            { id: "default", label: "Default", description: "Model default", isDefault: true },
            { id: "120k", label: "120k" },
            { id: "180k", label: "180k" },
            { id: "240k", label: "240k" },
          ],
          currentValue: "default",
        },
      ]);
      const wideAutoCompact = a[1]!.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "autoCompactLimit",
      );
      assert.strictEqual(wideAutoCompact?.type, "select");
      assert.deepEqual(
        wideAutoCompact?.type === "select"
          ? wideAutoCompact.options.map((option) => option.id)
          : undefined,
        ["default", "120k", "180k", "240k", "360k", "450k"],
      );
      const b = yield* chatGptModels("account-b", native, "high").pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      assert.deepEqual(
        b.map((model) => model.slug),
        ["account-b-only"],
      );
      assert.isNull(b[0]!.capabilities);
      assert.deepEqual(requests, ["Bearer account-a", "Bearer account-b"]);
    }),
);
