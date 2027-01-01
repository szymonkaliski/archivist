import type Database from "better-sqlite3";

export type SourceKind = "pinboard" | "pinterest" | "screenshot" | "arena";

export interface PinboardConfig {
  apiKey: string;
  concurrency?: number;
}

export interface PinterestConfig {
  profile: string;
  loginMethod: "cookies" | "password";
  username?: string;
  password?: string;
  concurrency?: number;
  appendOnly?: boolean;
}

export interface ScreenshotConfig {
  directory: string;
  concurrency?: number;
}

export interface ArenaConfig {
  accessToken: string;
  concurrency?: number;
  appendOnly?: boolean;
}

export type SourceConfigMap = {
  pinboard: PinboardConfig;
  pinterest: PinterestConfig;
  screenshot: ScreenshotConfig;
  arena: ArenaConfig;
};

export type AppConfig = {
  [K in SourceKind]?: SourceConfigMap[K];
};

export interface SearchResult {
  img: string;
  thumbImg: string;
  id: string;
  link?: string;
  time: string;
  width: number;
  height: number;
  meta: {
    source: SourceKind;
    title?: string;
    note?: string;
    tags?: string[];
    static?: string;
  };
}

export type TagSpec =
  | { kind: "delimited"; column: string; delimiter: string }
  | { kind: "exact"; column: string };

export interface SourceDefinition<K extends SourceKind = SourceKind> {
  kind: K;
  dataTable: string;
  ftsTable: string;
  tableSql: string;
  timeColumn: string;
  ftsColumns: readonly string[];
  tagSpec?: TagSpec;
  selectColumns?: string;
  fetch(db: Database.Database, config: SourceConfigMap[K]): Promise<void>;
  toSearchResult(row: Record<string, unknown>): SearchResult;
  embeddingText(row: Record<string, unknown>): string;
  thumbPath(row: Record<string, unknown>): string;
}
