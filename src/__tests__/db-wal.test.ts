import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { checkpointDb, openDb } from "../db.ts";

describe("WAL checkpointing", () => {
  it("truncates the WAL file to 0 bytes while an idle connection stays open", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archivist-wal-test-"));
    const dbPath = path.join(dir, "test.db");
    const reader = openDb(dbPath);
    const writer = openDb(dbPath);
    try {
      const insert = writer.prepare(
        "INSERT INTO embeddings (global_id, embedding) VALUES (?, ?)",
      );
      const payload = Buffer.alloc(4096, 1);
      writer.transaction(() => {
        for (let i = 0; i < 32; i++) {
          insert.run(`item:${i}`, payload);
        }
      })();

      const walPath = `${dbPath}-wal`;
      expect(fs.statSync(walPath).size).toBeGreaterThan(0);

      checkpointDb(writer);
      expect(fs.statSync(walPath).size).toBe(0);
    } finally {
      writer.close();
      reader.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
