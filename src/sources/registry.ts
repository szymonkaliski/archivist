import type { SourceKind, SourceDefinition } from "../types.ts";
import pinboard from "./pinboard/index.ts";
import pinterest from "./pinterest/index.ts";
import screenshot from "./screenshot/index.ts";
import arena from "./arena/index.ts";

export const SOURCES: Record<SourceKind, SourceDefinition> = {
  pinboard,
  pinterest,
  screenshot,
  arena,
};
