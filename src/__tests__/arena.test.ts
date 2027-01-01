import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";

const testDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "archivist-arena-test-"),
);

// Isolate env-paths across Linux and macOS (darwin ignores XDG_DATA_HOME).
vi.doMock("env-paths", () => ({
  default: () => ({
    data: testDataDir,
    config: testDataDir,
    cache: testDataDir,
  }),
}));

const [{ openDb }, { search }, { default: arena }] = await Promise.all([
  import("../db.ts"),
  import("../search.ts"),
  import("../sources/arena/index.ts"),
]);

const pngBytes = await sharp({
  create: {
    width: 16,
    height: 12,
    channels: 3,
    background: { r: 20, g: 40, b: 80 },
  },
})
  .png()
  .toBuffer();

const assetsDir = path.join(testDataDir, "arena", "assets");
const thumbsDir = path.join(testDataDir, "arena", "thumbs");

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const makeChannel = (
  id: number,
  slug: string,
  title: string,
  count: number,
) => ({
  id,
  type: "Channel",
  title,
  slug,
  counts: { blocks: count, contents: count },
});

const makeBlock = (
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  type: "Image",
  base_type: "Block",
  title: `Block ${id}`,
  created_at: "2026-12-30T10:00:00Z",
  updated_at: "2026-12-30T10:00:00Z",
  connection: { connected_at: "2026-12-30T10:00:00Z" },
  ...overrides,
});

interface MockArenaState {
  channels: ReturnType<typeof makeChannel>[];
  contents: Record<string, Record<string, unknown>[]>;
  imageStatus?: Record<string, number>;
}

const mockArenaFetch = (state: MockArenaState) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));

    if (url.hostname === "api.are.na") {
      if (url.pathname === "/v3/me") return jsonResponse({ slug: "tester" });
      if (url.pathname === "/v3/users/tester/contents") {
        return jsonResponse({
          data: state.channels,
          meta: { has_more_pages: false },
        });
      }
      const match = url.pathname.match(/^\/v3\/channels\/([^/]+)\/contents$/);
      if (match) {
        return jsonResponse({
          data: state.contents[match[1]] ?? [],
          meta: { has_more_pages: false },
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    }

    if (url.hostname === "cdn.test") {
      const status = state.imageStatus?.[url.pathname] ?? 200;
      if (status !== 200) return new Response("Not Found", { status });
      return new Response(new Uint8Array(pngBytes), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }

    throw new Error(`unexpected fetch URL: ${url.toString()}`);
  });

const fakeBlob = Buffer.alloc(16, 1);

const seedEmbeddings = (db: Database.Database, ids: string[]): void => {
  const insImg = db.prepare(
    "INSERT INTO embeddings (global_id, embedding) VALUES (?, ?)",
  );
  const insTxt = db.prepare(
    "INSERT INTO text_embeddings (global_id, embedding) VALUES (?, ?)",
  );
  for (const id of ids) {
    insImg.run(id, fakeBlob);
    insTxt.run(id, fakeBlob);
  }
};

const hasEmbedding = (
  db: Database.Database,
  table: "embeddings" | "text_embeddings",
  globalId: string,
): boolean =>
  Boolean(
    db.prepare(`SELECT 1 FROM ${table} WHERE global_id = ?`).get(globalId),
  );

const assertArenaFtsIntegrity = (db: Database.Database): void => {
  db.exec(
    `INSERT INTO arena_fts(arena_fts, rank) VALUES('integrity-check', 1)`,
  );
};

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

describe("arena reconciliation", () => {
  it("reconciles inserts, metadata updates, asset retries, and removals across fetches", async () => {
    const db = openDb(path.join(testDataDir, "reconcile.db"));

    const block101 = makeBlock(101, {
      title: "live-search",
      created_at: "2026-12-31T11:15:00Z",
      image: { src: "https://cdn.test/101.png" },
      connection: { connected_at: "2026-12-31T11:15:00Z" },
    });
    const block102Ui = makeBlock(102, {
      type: "Text",
      title: "Multi-channel note",
      content: { plain: "initial body", markdown: "initial body" },
      connection: { connected_at: "2026-12-01T10:00:00Z" },
    });
    const block102Notes = {
      ...block102Ui,
      connection: { connected_at: "2026-12-05T10:00:00Z" },
    };
    const block103 = makeBlock(103, {
      title: "Retry candidate",
      image: { src: "https://cdn.test/103.png" },
      connection: { connected_at: "2026-12-02T10:00:00Z" },
    });
    const block104 = makeBlock(104, {
      title: "Will be removed",
      image: { src: "https://cdn.test/104.png" },
      connection: { connected_at: "2026-12-03T10:00:00Z" },
    });

    const uiChannel = makeChannel(1, "ui", "UI", 4);
    const notesChannel = makeChannel(2, "notes", "Notes", 1);

    const state: MockArenaState = {
      channels: [uiChannel, notesChannel],
      contents: {
        ui: [block101, block102Ui, block103, block104],
        notes: [block102Notes],
      },
      imageStatus: { "/103.png": 404 },
    };
    mockArenaFetch(state);

    // Pass 1: initial fetch
    await arena.fetch(db, { accessToken: "tok", concurrency: 2 });
    assertArenaFtsIntegrity(db);

    expect(
      db
        .prepare(
          "SELECT channels, connected_at FROM arena WHERE block_id = 102",
        )
        .get(),
    ).toEqual({
      channels: "Notes\tUI",
      connected_at: "2026-12-05T10:00:00Z",
    });
    expect(fs.existsSync(path.join(assetsDir, "101.png"))).toBe(true);
    expect(fs.existsSync(path.join(thumbsDir, "101.png"))).toBe(true);
    expect(fs.existsSync(path.join(assetsDir, "104.png"))).toBe(true);
    expect(fs.existsSync(path.join(thumbsDir, "104.png"))).toBe(true);

    seedEmbeddings(db, ["arena:101", "arena:102", "arena:103", "arena:104"]);

    // Pass 2: reverse channel order, edit 101, keep 102 unchanged,
    // fix 103 image and title, remove 104, and insert 105
    const block101Edited = {
      ...block101,
      title: '"Ocarina: loglines in context of use"',
      description: {
        plain: "https://thesephist.com/posts/loglines/",
        markdown: "https://thesephist.com/posts/loglines/",
      },
      source: { url: "https://thesephist.com/posts/loglines/" },
    };
    const block105 = makeBlock(105, {
      type: "Link",
      title: "Dual text block",
      description: { plain: "desc text" },
      content: { plain: "body text" },
      source: { url: "https://example.test/dual" },
      connection: { connected_at: "2026-12-31T12:00:00Z" },
    });

    state.channels = [notesChannel, uiChannel];
    state.contents = {
      notes: [block102Notes],
      ui: [
        block101Edited,
        block102Ui,
        { ...block103, title: "Retry succeeded" },
        block105,
      ],
    };
    state.imageStatus = { "/103.png": 200 };

    await arena.fetch(db, { accessToken: "tok", concurrency: 2 });
    assertArenaFtsIntegrity(db);

    // 101: metadata updated, FTS synced, text embedding invalidated, image embedding kept
    const row101 = db
      .prepare(
        "SELECT title, description, source_url FROM arena WHERE block_id = 101",
      )
      .get();
    expect(row101).toEqual({
      title: '"Ocarina: loglines in context of use"',
      description: "https://thesephist.com/posts/loglines/",
      source_url: "https://thesephist.com/posts/loglines/",
    });
    expect(
      search(db, { text: "ocarina", limit: 10, offset: 0 }).items.map(
        (i) => i.id,
      ),
    ).toEqual(["arena:101"]);
    expect(
      search(db, { text: "live-search", limit: 10, offset: 0 }).items,
    ).toEqual([]);
    expect(hasEmbedding(db, "text_embeddings", "arena:101")).toBe(false);
    expect(hasEmbedding(db, "embeddings", "arena:101")).toBe(true);

    // 102: channel order reversed in API response, row and embeddings stay untouched
    expect(
      db
        .prepare(
          "SELECT channels, connected_at FROM arena WHERE block_id = 102",
        )
        .get(),
    ).toEqual({
      channels: "Notes\tUI",
      connected_at: "2026-12-05T10:00:00Z",
    });
    expect(hasEmbedding(db, "text_embeddings", "arena:102")).toBe(true);

    // 103: missing asset retried and title updated, both embeddings invalidated
    expect(
      db
        .prepare(
          "SELECT filename, width, height, title FROM arena WHERE block_id = 103",
        )
        .get(),
    ).toEqual({
      filename: "103.png",
      width: 16,
      height: 12,
      title: "Retry succeeded",
    });
    expect(fs.existsSync(path.join(assetsDir, "103.png"))).toBe(true);
    expect(fs.existsSync(path.join(thumbsDir, "103.png"))).toBe(true);
    expect(hasEmbedding(db, "embeddings", "arena:103")).toBe(false);
    expect(hasEmbedding(db, "text_embeddings", "arena:103")).toBe(false);

    // 104: removed from DB, FTS, embeddings, and disk
    expect(
      db.prepare("SELECT 1 FROM arena WHERE block_id = 104").get(),
    ).toBeUndefined();
    expect(hasEmbedding(db, "embeddings", "arena:104")).toBe(false);
    expect(hasEmbedding(db, "text_embeddings", "arena:104")).toBe(false);
    expect(fs.existsSync(path.join(assetsDir, "104.png"))).toBe(false);
    expect(fs.existsSync(path.join(thumbsDir, "104.png"))).toBe(false);
    expect(search(db, { text: "removed", limit: 10, offset: 0 }).items).toEqual(
      [],
    );

    // 105: inserted with both description and content preserved in search result note
    const res105 = search(db, { text: "dual", limit: 10, offset: 0 }).items;
    expect(res105).toHaveLength(1);
    expect(res105[0].meta.note).toBe("desc text\n\nbody text");

    // Pass 3: connected_at-only change updates DB without invalidating text embedding
    db.prepare(
      "INSERT INTO text_embeddings (global_id, embedding) VALUES (?, ?)",
    ).run("arena:101", fakeBlob);
    state.contents.ui[0] = {
      ...block101Edited,
      connection: { connected_at: "2026-12-31T13:00:00Z" },
    };
    await arena.fetch(db, { accessToken: "tok", concurrency: 2 });
    assertArenaFtsIntegrity(db);

    expect(
      (
        db
          .prepare("SELECT connected_at FROM arena WHERE block_id = 101")
          .get() as { connected_at: string }
      ).connected_at,
    ).toBe("2026-12-31T13:00:00Z");
    expect(hasEmbedding(db, "text_embeddings", "arena:101")).toBe(true);

    db.close();
  });

  it("adds and edits blocks while keeping deleted blocks when appendOnly is true", async () => {
    const db = openDb(path.join(testDataDir, "append-only.db"));

    const block201 = makeBlock(201, {
      title: "Original title",
      image: { src: "https://cdn.test/201.png" },
    });
    const block202 = makeBlock(202, {
      title: "Deleted on Arena later",
      description: { plain: "keep me locally" },
      image: { src: "https://cdn.test/202.png" },
      connection: { connected_at: "2026-12-30T11:00:00Z" },
    });

    const state: MockArenaState = {
      channels: [makeChannel(10, "ui", "UI", 2)],
      contents: { ui: [block201, block202] },
    };
    mockArenaFetch(state);

    // Pass 1: archive blocks 201 and 202
    await arena.fetch(db, {
      accessToken: "tok",
      concurrency: 2,
      appendOnly: true,
    });
    assertArenaFtsIntegrity(db);
    seedEmbeddings(db, ["arena:201", "arena:202"]);

    // Pass 2: edit 201, remove 202 from Are.na, add 203
    state.contents.ui = [
      {
        ...block201,
        title: "Edited title",
        description: { plain: "added description" },
      },
      makeBlock(203, {
        type: "Text",
        title: "Added in appendOnly",
        content: { plain: "fresh block" },
        connection: { connected_at: "2026-12-31T12:00:00Z" },
      }),
    ];

    await arena.fetch(db, {
      accessToken: "tok",
      concurrency: 2,
      appendOnly: true,
    });
    assertArenaFtsIntegrity(db);

    // 201 edited and text embedding invalidated
    expect(
      db
        .prepare("SELECT title, description FROM arena WHERE block_id = 201")
        .get(),
    ).toEqual({
      title: "Edited title",
      description: "added description",
    });
    expect(hasEmbedding(db, "text_embeddings", "arena:201")).toBe(false);

    // 202 preserved in DB, FTS, embeddings, and on disk despite disappearing upstream
    expect(
      db.prepare("SELECT title FROM arena WHERE block_id = 202").get(),
    ).toEqual({ title: "Deleted on Arena later" });
    expect(
      search(db, { text: "keep me locally", limit: 10, offset: 0 }).items.map(
        (i) => i.id,
      ),
    ).toEqual(["arena:202"]);
    expect(hasEmbedding(db, "embeddings", "arena:202")).toBe(true);
    expect(hasEmbedding(db, "text_embeddings", "arena:202")).toBe(true);
    expect(fs.existsSync(path.join(assetsDir, "202.png"))).toBe(true);
    expect(fs.existsSync(path.join(thumbsDir, "202.png"))).toBe(true);

    // 203 inserted
    expect(
      search(db, { text: "fresh block", limit: 10, offset: 0 }).items.map(
        (i) => i.id,
      ),
    ).toEqual(["arena:203"]);

    db.close();
  });
});
