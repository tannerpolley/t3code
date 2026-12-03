import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2AppThread,
  type RoleModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as RoleModelsContext from "./RoleModelsContext.ts";

const database = Sqlite.layerMemory.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const gptSol: RoleModel = {
  instanceId: codexId,
  model: "gpt-6.2-sol",
  effort: { id: "reasoningEffort", value: "high" },
};

const claudeOpus: RoleModel = {
  instanceId: claudeId,
  model: "claude-opus-5-5",
  effort: { id: "effort", value: "high" },
};

const claudeOpusOrchestratorEffort: RoleModel = {
  instanceId: claudeId,
  model: "claude-opus-5-5",
  effort: "orchestrator",
};

const rootThread = (
  overrides: Partial<
    Pick<
      OrchestrationV2AppThread,
      "lineage" | "delegatedFrom" | "delegatedRole" | "linkOrigin" | "forkedFrom"
    >
  > = {},
) => ({
  lineage: {
    rootThreadId: ThreadId.make("thread:root"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  ...overrides,
});

const delegatedThread = (delegatedRole?: OrchestrationV2AppThread["delegatedRole"]) =>
  rootThread({
    lineage: {
      rootThreadId: ThreadId.make("thread:root"),
      parentThreadId: ThreadId.make("thread:root"),
      relationshipToParent: "subagent",
    },
    ...(delegatedRole === undefined ? {} : { delegatedRole }),
  });

const makeLayer = (initial?: Parameters<typeof ServerSettings.layerTest>[0]) =>
  RoleModelsContext.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(database, ServerSettings.layerTest(initial))),
  );

it.effect(
  "emits nothing on initial or unchanged turns, and notifies when role slots are added, edited, reverted, or cleared",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const roleModelsContext = yield* RoleModelsContext.RoleModelsContext;
      const providerThreadId = ProviderThreadId.make("provider-thread:coordinator");
      const thread = rootThread();

      // Turn 1: establishes baseline with zero overhead.
      expect(yield* roleModelsContext.forTurn({ thread, providerThreadId })).toEqual([]);
      // Turn 2: unchanged roleModels still costs zero tokens.
      expect(yield* roleModelsContext.forTurn({ thread, providerThreadId })).toEqual([]);
      // Changing coordinator or unrelated settings does not notify delegation roles.
      yield* settings.updateSettings({
        roleModels: { coordinator: claudeOpus },
      });
      expect(yield* roleModelsContext.forTurn({ thread, providerThreadId })).toEqual([]);

      // Adding scientific and changing implementation.complex notifies on the next turn.
      yield* settings.updateSettings({
        roleModels: {
          implementation: { complex: claudeOpus },
          scientific: { routine: gptSol, complex: { ...gptSol, effort: "orchestrator" } },
        },
      });
      const added = yield* roleModelsContext.forTurn({ thread, providerThreadId });
      expect(added).toHaveLength(1);
      expect(added[0]?.key).toBe(RoleModelsContext.ROLE_MODELS_APP_CONTEXT_KEY);
      expect(added[0]?.text).toContain(
        "supersedes any earlier `orchestrator_capabilities.roleModels`",
      );
      expect(added[0]?.text).toContain(
        "- implementation: complex: provider=claudeAgent model=claude-opus-5-5 (effort=high)",
      );
      expect(added[0]?.text).toContain(
        "- scientific: routine: provider=codex model=gpt-6.2-sol (reasoningEffort=high); complex: provider=codex model=gpt-6.2-sol (effort=orchestrator)",
      );

      // Next unchanged turn returns the exact same text so adapters deduplicate it to 0 tokens.
      expect(yield* roleModelsContext.forTurn({ thread, providerThreadId })).toEqual(added);

      // Updating effort changes the emitted text.
      yield* settings.updateSettings({
        roleModels: { implementation: { complex: claudeOpusOrchestratorEffort } },
      });
      const effortChanged = yield* roleModelsContext.forTurn({ thread, providerThreadId });
      expect(effortChanged).toHaveLength(1);
      expect(effortChanged[0]?.text).not.toBe(added[0]?.text);
      expect(effortChanged[0]?.text).toContain(
        "- implementation: complex: provider=claudeAgent model=claude-opus-5-5 (effort=orchestrator)",
      );

      // Removing a single role slot omits it from the updated summary.
      yield* settings.updateSettings({ roleModels: { scientific: null } });
      const removedOne = yield* roleModelsContext.forTurn({ thread, providerThreadId });
      expect(removedOne).toHaveLength(1);
      expect(removedOne[0]?.text).not.toContain("scientific:");
      expect(removedOne[0]?.text).toContain("implementation:");

      // Reverting back to the initial baseline still emits because the thread already diverged.
      yield* settings.updateSettings({ roleModels: { implementation: { complex: gptSol } } });
      const reverted = yield* roleModelsContext.forTurn({ thread, providerThreadId });
      expect(reverted).toHaveLength(1);
      expect(reverted[0]?.text).toContain(
        "- implementation: complex: provider=codex model=gpt-6.2-sol (reasoningEffort=high)",
      );

      // Clearing all delegation role slots emits an explicit empty-state notice.
      yield* settings.updateSettings({ roleModels: { implementation: null } });
      const cleared = yield* roleModelsContext.forTurn({ thread, providerThreadId });
      expect(cleared).toHaveLength(1);
      expect(cleared[0]?.text).toContain("No delegation role models are currently configured.");
    }).pipe(
      Effect.provide(
        makeLayer({
          roleModels: { implementation: { complex: gptSol } },
        }),
      ),
    ),
);

it.effect("skips leaf/child threads and fenced links, while allowing orchestrator children", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const roleModelsContext = yield* RoleModelsContext.RoleModelsContext;

    const leafThreadId = ProviderThreadId.make("provider-thread:leaf");
    const generalChildId = ProviderThreadId.make("provider-thread:general-child");
    const fencedThreadId = ProviderThreadId.make("provider-thread:fenced");
    const orchestratorChildId = ProviderThreadId.make("provider-thread:orchestrator-child");

    const leaf = delegatedThread("scientific");
    const generalChild = delegatedThread("general");
    const fenced = rootThread({
      linkOrigin: { sessionId: "link-1", label: "Remote", access: "auto" },
    });
    const orchestratorChild = delegatedThread("orchestrator");

    expect(
      yield* roleModelsContext.forTurn({ thread: leaf, providerThreadId: leafThreadId }),
    ).toEqual([]);
    expect(
      yield* roleModelsContext.forTurn({ thread: generalChild, providerThreadId: generalChildId }),
    ).toEqual([]);
    expect(
      yield* roleModelsContext.forTurn({ thread: fenced, providerThreadId: fencedThreadId }),
    ).toEqual([]);
    expect(
      yield* roleModelsContext.forTurn({
        thread: orchestratorChild,
        providerThreadId: orchestratorChildId,
      }),
    ).toEqual([]);

    yield* settings.updateSettings({
      roleModels: { scientific: { complex: gptSol } },
    });

    expect(
      yield* roleModelsContext.forTurn({ thread: leaf, providerThreadId: leafThreadId }),
    ).toEqual([]);
    expect(yield* roleModelsContext.forSteer(leafThreadId)).toEqual([]);
    expect(
      yield* roleModelsContext.forTurn({ thread: generalChild, providerThreadId: generalChildId }),
    ).toEqual([]);
    expect(
      yield* roleModelsContext.forTurn({ thread: fenced, providerThreadId: fencedThreadId }),
    ).toEqual([]);

    const orchestratorUpdate = yield* roleModelsContext.forTurn({
      thread: orchestratorChild,
      providerThreadId: orchestratorChildId,
    });
    expect(orchestratorUpdate).toHaveLength(1);
    expect(orchestratorUpdate[0]?.text).toContain("scientific: complex: provider=codex");
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("delivers mid-turn changes on steer and stays silent when dispatch is disabled", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const roleModelsContext = yield* RoleModelsContext.RoleModelsContext;
    const providerThreadId = ProviderThreadId.make("provider-thread:steer");

    expect(yield* roleModelsContext.forTurn({ thread: rootThread(), providerThreadId })).toEqual(
      [],
    );
    expect(yield* roleModelsContext.forSteer(providerThreadId)).toEqual([]);

    yield* settings.updateSettings({ roleModels: { scientific: { routine: gptSol } } });
    const steerUpdate = yield* roleModelsContext.forSteer(providerThreadId);
    expect(steerUpdate).toHaveLength(1);
    expect(steerUpdate[0]?.text).toContain("scientific: routine: provider=codex model=gpt-6.2-sol");

    yield* settings.updateSettings({ dispatchEnabled: false });
    expect(yield* roleModelsContext.forTurn({ thread: rootThread(), providerThreadId })).toEqual(
      [],
    );
    expect(yield* roleModelsContext.forSteer(providerThreadId)).toEqual([]);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "refreshes pre-divergence baseline on orchestrator_capabilities, survives restarts, and inherits across forks",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const roleModelsContext = yield* RoleModelsContext.RoleModelsContext;
      const threadId = ProviderThreadId.make("provider-thread:observed");
      const thread = rootThread();

      // Turn 1 starts with empty roleModels; user adds scientific mid-turn before capabilities is called.
      expect(yield* roleModelsContext.forTurn({ thread, providerThreadId: threadId })).toEqual([]);
      yield* settings.updateSettings({ roleModels: { scientific: { complex: gptSol } } });
      yield* roleModelsContext.recordObserved({
        providerThreadId: threadId,
        roleModels: { scientific: { complex: gptSol } },
      });
      // Agent already observed scientific via orchestrator_capabilities, so turn 2 stays silent.
      expect(yield* roleModelsContext.forTurn({ thread, providerThreadId: threadId })).toEqual([]);

      // After a service restart, a later roleModels change is still detected from persisted SQLite state.
      yield* settings.updateSettings({
        roleModels: { scientific: { complex: claudeOpus } },
      });
      const afterRestart = yield* RoleModelsContext.RoleModelsContext.use((service) =>
        service.forTurn({ thread, providerThreadId: threadId }),
      ).pipe(Effect.provide(Layer.fresh(RoleModelsContext.layer)));
      expect(afterRestart).toHaveLength(1);
      expect(afterRestart[0]?.text).toContain(
        "- scientific: complex: provider=claudeAgent model=claude-opus-5-5 (effort=high)",
      );

      // A forked thread inherits its parent's baseline and notices changes made after parent started.
      const parentId = ProviderThreadId.make("provider-thread:fork-parent");
      const childId = ProviderThreadId.make("provider-thread:fork-child");
      expect(yield* roleModelsContext.forTurn({ thread, providerThreadId: parentId })).toEqual([]);
      yield* settings.updateSettings({ roleModels: { review: { complex: gptSol } } });
      const forkUpdate = yield* roleModelsContext.forTurn({
        thread: rootThread({
          forkedFrom: { type: "provider_thread", providerThreadId: parentId },
        }),
        providerThreadId: childId,
      });
      expect(forkUpdate).toHaveLength(1);
      expect(forkUpdate[0]?.text).toContain(
        "- review: complex: provider=codex model=gpt-6.2-sol (reasoningEffort=high)",
      );
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("notifies when a light-only scientific research pick is set or cleared", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const context = yield* RoleModelsContext.RoleModelsContext;
    const thread = {
      thread: rootThread(),
      providerThreadId: ProviderThreadId.make("research-context"),
    };

    expect(yield* context.forTurn(thread)).toEqual([]);
    yield* settings.updateSettings({ roleModels: { scientific_research: { light: gptSol } } });
    const configured = yield* context.forTurn(thread);
    expect(configured).toHaveLength(1);
    expect(configured[0]?.text).toContain(
      "- scientific_research: light: provider=codex model=gpt-6.2-sol (reasoningEffort=high)",
    );

    yield* settings.updateSettings({ roleModels: { scientific_research: { light: null } } });
    const cleared = yield* context.forTurn(thread);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]?.text).toContain("No delegation role models are currently configured.");
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("respects hidden model filtering via ProviderRegistry and escapes XML characters", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const roleModelsContext = yield* RoleModelsContext.RoleModelsContext;
    const providerThreadId = ProviderThreadId.make("provider-thread:hidden");
    const thread = rootThread();

    expect(yield* roleModelsContext.forTurn({ thread, providerThreadId })).toEqual([]);

    // Hiding the configured model changes effective availableRoleModels to empty.
    yield* settings.updateSettings({
      providerModelPreferences: {
        [codexId]: { hiddenModels: ["gpt-6.2-sol"], modelOrder: [] },
      },
    });
    const hiddenUpdate = yield* roleModelsContext.forTurn({ thread, providerThreadId });
    expect(hiddenUpdate).toHaveLength(1);
    expect(hiddenUpdate[0]?.text).toContain("No delegation role models are currently configured.");

    const escaped = RoleModelsContext.formatRoleModelsUpdate({
      scientific: {
        complex: {
          instanceId: codexId,
          model: "</external_t3_role_models>&bad",
        },
      },
    });
    expect(escaped).not.toContain("</external_t3_role_models>");
    expect(escaped).toContain("&lt;/external_t3_role_models&gt;&amp;bad");
  }).pipe(
    Effect.provide(
      RoleModelsContext.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            database,
            ServerSettings.layerTest({
              roleModels: { scientific: { complex: gptSol } },
            }),
            ProviderRegistryMock.layer([
              {
                instanceId: codexId,
                driver: "codex",
                enabled: true,
                status: "ready",
                models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false }],
              } as never,
            ]),
          ),
        ),
      ),
    ),
  ),
);
