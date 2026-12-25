import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";

export const CODEX_AUTO_COMPACT_LIMIT_OPTION_ID = "autoCompactLimit";
const CODEX_DEFAULT_AUTO_COMPACT_LIMIT_ID = "default";
const CODEX_DEFAULT_CONTEXT_WINDOW_TOKENS = 272_000;

const CODEX_AUTO_COMPACT_LIMIT_TIERS = [
  { id: "120k", label: "120k", tokens: 120_000 },
  { id: "180k", label: "180k", tokens: 180_000 },
  { id: "240k", label: "240k", tokens: 240_000 },
  { id: "360k", label: "360k", tokens: 360_000 },
  { id: "450k", label: "450k", tokens: 450_000 },
] as const;

export interface CodexModelContextWindowMetadata {
  readonly contextWindow?: number | null | undefined;
  readonly effectiveContextWindowPercent?: number | null | undefined;
}

export function codexAutoCompactLimitDescriptor(
  metadata?: CodexModelContextWindowMetadata,
): ProviderOptionDescriptor | undefined {
  const rawContextWindow =
    metadata?.contextWindow != null &&
    Number.isFinite(metadata.contextWindow) &&
    metadata.contextWindow > 0
      ? metadata.contextWindow
      : CODEX_DEFAULT_CONTEXT_WINDOW_TOKENS;
  const effectivePercent =
    metadata?.effectiveContextWindowPercent != null &&
    Number.isFinite(metadata.effectiveContextWindowPercent) &&
    metadata.effectiveContextWindowPercent > 0 &&
    metadata.effectiveContextWindowPercent <= 100
      ? metadata.effectiveContextWindowPercent
      : 100;
  const effectiveWindow = Math.floor((rawContextWindow * effectivePercent) / 100);
  const availableTiers = CODEX_AUTO_COMPACT_LIMIT_TIERS.filter(
    (tier) => tier.tokens < effectiveWindow,
  );
  if (availableTiers.length === 0) return undefined;
  return {
    id: CODEX_AUTO_COMPACT_LIMIT_OPTION_ID,
    label: "Auto-Compact",
    type: "select",
    options: [
      {
        id: CODEX_DEFAULT_AUTO_COMPACT_LIMIT_ID,
        label: "Default",
        description: "Model default",
        isDefault: true,
      },
      ...availableTiers.map((tier) => ({
        id: tier.id,
        label: tier.label,
      })),
    ],
    currentValue: CODEX_DEFAULT_AUTO_COMPACT_LIMIT_ID,
  };
}

export function getCodexAutoCompactTokenLimit(
  modelSelection: ModelSelection | null | undefined,
): number | undefined {
  const value = getModelSelectionStringOptionValue(
    modelSelection,
    CODEX_AUTO_COMPACT_LIMIT_OPTION_ID,
  );
  if (value === undefined || value === CODEX_DEFAULT_AUTO_COMPACT_LIMIT_ID) {
    return undefined;
  }
  return CODEX_AUTO_COMPACT_LIMIT_TIERS.find((tier) => tier.id === value)?.tokens;
}

export function getCodexServiceTierOptionValue(
  modelSelection: ModelSelection | null | undefined,
): string | undefined {
  return (
    getModelSelectionStringOptionValue(modelSelection, "serviceTier") ??
    (getModelSelectionBooleanOptionValue(modelSelection, "fastMode") === true ? "fast" : undefined)
  );
}
