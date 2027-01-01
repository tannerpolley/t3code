import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RegistryContext } from "@effect/atom-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("../lib/runtime", async () => {
  const Layer = await import("effect/Layer");
  return {
    runtime: { runPromise: vi.fn() },
    layer: Layer.empty,
  };
});

import { createMobilePreferencesState } from "./preferences";
import { useAtomCommand } from "./use-atom-command";
import * as MobileDatabase from "../persistence/mobile-database";
import * as MobilePreferences from "../persistence/mobile-preferences";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

function makePreferencesState(
  service: Omit<MobilePreferences.MobilePreferencesStore["Service"], "update"> &
    Partial<Pick<MobilePreferences.MobilePreferencesStore["Service"], "update">>,
) {
  const completeService = MobilePreferences.MobilePreferencesStore.of({
    ...service,
    update:
      service.update ??
      ((transform) =>
        service.load.pipe(
          Effect.flatMap((current) => service.savePatch(transform(current))),
          Effect.mapError((cause) =>
            cause._tag === "MobilePreferencesSaveError"
              ? cause
              : new MobilePreferences.MobilePreferencesSaveError({ cause }),
          ),
        )),
  });
  return createMobilePreferencesState(
    Atom.runtime(Layer.succeed(MobilePreferences.MobilePreferencesStore, completeService)),
  );
}

describe("mobile preferences state", () => {
  it.effect("keeps both favorites when the React command sends updates before a render", () =>
    Effect.gen(function* () {
      let persisted: MobilePreferences.Preferences = { modelFavorites: [] };
      const state = makePreferencesState({
        load: Effect.succeed(persisted),
        savePatch: (patch) =>
          Effect.sync(() => {
            persisted = { ...persisted, ...patch };
            return persisted;
          }),
        saveNoticed: () => Effect.void,
        update: (transform) =>
          Effect.sync(() => {
            persisted = { ...persisted, ...transform(persisted) };
            return persisted;
          }),
      });
      const registry = AtomRegistry.make();
      const unmountPreferences = registry.mount(state.preferencesAtom);
      yield* AtomRegistry.getResult(registry, state.preferencesAtom, { suspendOnWaiting: true });

      function useSavePreferences() {
        return useAtomCommand(state.savePreferences, { reportFailure: false });
      }
      const setters: Array<ReturnType<typeof useSavePreferences>> = [];
      function CaptureSetter() {
        setters.push(useSavePreferences());
        return null;
      }
      renderToString(
        createElement(RegistryContext.Provider, { value: registry }, createElement(CaptureSetter)),
      );
      const savePreferences = setters[0]!;
      const provider = ProviderInstanceId.make("codex");
      const first = savePreferences({
        transform: (current) => ({
          modelFavorites: [...(current.modelFavorites ?? []), { provider, model: "astra" }],
        }),
      });
      const second = savePreferences({
        transform: (current) => ({
          modelFavorites: [...(current.modelFavorites ?? []), { provider, model: "sol" }],
        }),
      });
      yield* Effect.promise(() => Promise.all([first, second]));

      expect(persisted.modelFavorites).toEqual([
        { provider, model: "astra" },
        { provider, model: "sol" },
      ]);

      yield* Effect.promise(() =>
        savePreferences({
          transform: (current) => ({
            modelFavorites: (current.modelFavorites ?? []).filter(
              (favorite) => favorite.model !== "astra",
            ),
          }),
        }),
      );
      expect(persisted.modelFavorites).toEqual([{ provider, model: "sol" }]);

      expect(persisted.streamingHapticsEnabled).toBeUndefined();
      yield* Effect.promise(() => savePreferences({ streamingHapticsEnabled: true }));
      expect(persisted.streamingHapticsEnabled).toBe(true);
      yield* Effect.promise(() => savePreferences({ streamingHapticsEnabled: false }));
      expect(persisted.streamingHapticsEnabled).toBe(false);

      unmountPreferences();
      registry.dispose();
    }),
  );

  it.effect(
    "round-trips boringSidebarDynamicFolderIcons and boringSidebarCustomRowLayout through MobilePreferencesStore",
    () =>
      Effect.gen(function* () {
        let stored: Option.Option<MobileDatabase.StoredPreferencesJson> = Option.some({
          payload: JSON.stringify({ boringSidebarEnabled: true }),
          updatedAt: 1,
        });
        const secureValues = new Map<string, string>();
        const databaseLayer = Layer.succeed(
          MobileDatabase.MobileDatabase,
          MobileDatabase.MobileDatabase.of({
            loadCache: () => Effect.succeedNone,
            loadCacheRow: () => Effect.succeedNone,
            readAhead: () => {},
            cacheRevision: () => 0,
            clearCount: () => 0,
            saveCaches: () => Effect.succeed(true),
            addHomeRow: () => Effect.void,
            listCache: () => Effect.succeed([]),
            saveCache: () => Effect.void,
            removeCache: () => Effect.void,
            clearCacheKind: () => Effect.void,
            clearEnvironmentCache: () => Effect.void,
            clearAllCaches: Effect.void,
            inspectCaches: Effect.succeed([]),
            loadPreferencesJson: Effect.sync(() => stored),
            savePreferencesJson: (payload, updatedAt) =>
              Effect.sync(() => {
                stored = Option.some({ payload, updatedAt });
              }),
          }),
        );
        const secureStorageLayer = Layer.succeed(
          MobileSecureStorage.MobileSecureStorage,
          MobileSecureStorage.MobileSecureStorage.of({
            getItem: (key) => Effect.sync(() => secureValues.get(key) ?? null),
            setItem: (key, value) =>
              Effect.sync(() => {
                secureValues.set(key, value);
              }),
            removeItem: (key) =>
              Effect.sync(() => {
                secureValues.delete(key);
              }),
          }),
        );
        const store = yield* MobilePreferences.MobilePreferencesStore.pipe(
          Effect.provide(
            MobilePreferences.layer.pipe(
              Layer.provide(Layer.merge(databaseLayer, secureStorageLayer)),
            ),
          ),
        );

        const initial = yield* store.load;
        expect(initial.boringSidebarDynamicFolderIcons).toBeUndefined();
        expect(initial.boringSidebarCustomRowLayout).toBeUndefined();

        yield* store.savePatch({
          boringSidebarDynamicFolderIcons: false,
          boringSidebarCustomRowLayout: false,
        });
        const disabled = yield* store.load;
        expect(disabled.boringSidebarDynamicFolderIcons).toBe(false);
        expect(disabled.boringSidebarCustomRowLayout).toBe(false);

        yield* store.savePatch({
          boringSidebarDynamicFolderIcons: true,
          boringSidebarCustomRowLayout: true,
        });
        const enabled = yield* store.load;
        expect(enabled.boringSidebarDynamicFolderIcons).toBe(true);
        expect(enabled.boringSidebarCustomRowLayout).toBe(true);
      }),
  );
});
