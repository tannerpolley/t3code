/** The fork's device preferences for the Boring sidebar. */
export interface ForkBoringSidebarPreferences {
  /** Unset means on: folder threads render with the configured Thread rows card layout. */
  readonly boringSidebarCustomRowLayout?: boolean;
  readonly boringSidebarSectionsEnabled?: boolean;
  /** Unset means on: projects using the folder icon open while expanded. */
  readonly boringSidebarDynamicFolderIcons?: boolean;
}

const KEYS = [
  "boringSidebarCustomRowLayout",
  "boringSidebarSectionsEnabled",
  "boringSidebarDynamicFolderIcons",
] as const satisfies ReadonlyArray<keyof ForkBoringSidebarPreferences>;

/** Keeps only the stored values that are booleans. */
export function sanitizeForkBoringSidebarPreferences(
  parsed: ForkBoringSidebarPreferences,
): ForkBoringSidebarPreferences {
  return Object.fromEntries(
    KEYS.flatMap((key) => (typeof parsed[key] === "boolean" ? [[key, parsed[key]]] : [])),
  );
}
