import { Effect, Schema } from "effect";

export const DispatchEnabled = Schema.Boolean.pipe(
  Schema.withDecodingDefault(Effect.succeed(true)),
);

export function isDispatchEnabled(
  config: { readonly settings?: { readonly dispatchEnabled?: boolean } } | null | undefined,
): boolean {
  return config?.settings?.dispatchEnabled !== false;
}
