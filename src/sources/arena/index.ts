import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import sharp from "sharp";
import type Database from "better-sqlite3";

const execFileAsync = promisify(execFile);

import { createLogger } from "../../logger.ts";
import { sourceAssetsDir, sourceThumbsDir } from "../../paths.ts";
import type { SourceDefinition, SearchResult } from "../../types.ts";
import { withRetry } from "../../retry.ts";
import { fetchWithDeadline, describeFetchError } from "../../http.ts";
import { assertDeletionSafe, parseWithSchema } from "../../validation.ts";
import { z } from "zod";

const log = createLogger("arena");

const ASSETS_PATH = sourceAssetsDir("arena");
const THUMBS_PATH = sourceThumbsDir("arena");
const THUMB_SIZE = 400;

const API_BASE = "https://api.are.na/v3";
const PER_PAGE = 100;

const globalId = (blockId: number): string => `arena:${blockId}`;

const ArenaRichTextSchema = z.object({
  markdown: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  plain: z.string().nullable().optional(),
});

export type ArenaRichText = z.infer<typeof ArenaRichTextSchema>;

export const ArenaMeSchema = z.object({
  slug: z.string().min(1),
});

export const ArenaChannelSchema = z.object({
  id: z.number(),
  type: z.literal("Channel"),
  title: z.string(),
  slug: z.string().min(1),
  counts: z.object({
    blocks: z.number(),
    contents: z.number(),
  }),
});

export type ArenaChannel = z.infer<typeof ArenaChannelSchema>;

export const ArenaBlockSchema = z.object({
  id: z.number(),
  type: z.enum(["Image", "Text", "Link", "Media", "Attachment"]),
  base_type: z.literal("Block"),
  title: z.string().nullable().optional(),
  description: z.union([z.string(), ArenaRichTextSchema, z.null()]).optional(),
  content: z.union([z.string(), ArenaRichTextSchema, z.null()]).optional(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
  source: z
    .object({
      url: z.string(),
      title: z.string().nullable().optional(),
      provider: z
        .object({
          name: z.string().nullable().optional(),
          url: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  image: z
    .object({
      src: z.string().url(),
      width: z.number().nullable().optional(),
      height: z.number().nullable().optional(),
      content_type: z.string().nullable().optional(),
      filename: z.string().nullable().optional(),
      file_size: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
  attachment: z
    .object({
      url: z.string().url(),
      content_type: z.string().nullable().optional(),
      filename: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  connection: z
    .object({
      connected_at: z.string().min(1),
    })
    .nullable()
    .optional(),
});

export type ArenaBlock = z.infer<typeof ArenaBlockSchema>;

export const ArenaContentsPageSchema = z.object({
  data: z.array(z.record(z.string(), z.unknown())),
  meta: z.object({
    has_more_pages: z.boolean(),
  }),
});

const richTextToPlain = (
  value: string | ArenaRichText | null | undefined,
): string | null => {
  if (value == null) return null;
  if (typeof value === "string") return value || null;
  return value.plain || value.markdown || null;
};

interface ArenaMetadata {
  title: string | null;
  description: string | null;
  content: string | null;
  source_url: string | null;
  block_class: string;
  connected_at: string;
  channels: string;
}

interface ArenaDbRow extends ArenaMetadata {
  global_id: string;
  block_id: number;
  filename: string | null;
  width: number;
  height: number;
}

interface CrawledBlock {
  block: ArenaBlock;
  channels: Set<string>;
  connectedAt: string;
}

const buildMetadata = (entry: CrawledBlock): ArenaMetadata => ({
  title: entry.block.title || null,
  description: richTextToPlain(entry.block.description),
  content: richTextToPlain(entry.block.content),
  source_url: entry.block.source?.url || null,
  block_class: entry.block.type,
  connected_at: entry.connectedAt,
  channels: [...entry.channels].sort().join("\t"),
});

const metadataChanged = (row: ArenaDbRow, next: ArenaMetadata): boolean =>
  row.title !== next.title ||
  row.description !== next.description ||
  row.content !== next.content ||
  row.source_url !== next.source_url ||
  row.block_class !== next.block_class ||
  row.connected_at !== next.connected_at ||
  row.channels !== next.channels;

const buildEmbeddingText = (
  row: Pick<
    ArenaMetadata,
    "title" | "description" | "content" | "source_url" | "channels"
  >,
): string =>
  [row.title, row.description, row.content, row.source_url, row.channels]
    .filter(Boolean)
    .join(" ");

const thumbPathForFilename = (filename: string): string =>
  path.join(THUMBS_PATH, path.parse(filename).name + ".png");

const downloadBlockAsset = async (
  blockId: number,
  block: ArenaBlock,
): Promise<{ filename: string; width: number; height: number } | null> => {
  const isVideo = block.attachment?.content_type?.startsWith("video/");
  if (isVideo && block.attachment) {
    const gif = await downloadAttachmentAsGif(block.attachment.url, blockId);
    if (gif) return gif;
  }
  if (block.image?.src) {
    return downloadImage(block.image.src, blockId);
  }
  return null;
};

const API_ATTEMPTS = 6;
const DOWNLOAD_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 2000;

// Deadlines are sized by payload rather than shared: a page of json has no
// business taking half a minute, while an attachment is a screen recording that
// legitimately takes minutes on a slow line. Each is a backstop against a peer
// that stops sending, not a latency target.
const API_TIMEOUT_MS = 30_000;
const IMAGE_TIMEOUT_MS = 120_000;
const ATTACHMENT_TIMEOUT_MS = 300_000;

const apiFetch = async (
  endpoint: string,
  token: string,
  params?: Record<string, string | number>,
): Promise<any> => {
  const url = new URL(`${API_BASE}${endpoint}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
  }

  // An error thrown here propagates past every caller and aborts the whole
  // source for the run, so transient connection failures are retried.
  return withRetry(
    {
      label: endpoint,
      attempts: API_ATTEMPTS,
      backoff: { kind: "exponential", baseMs: BACKOFF_BASE_MS },
      log,
    },
    async () => {
      let res: Response;
      try {
        res = await fetchWithDeadline(url.toString(), API_TIMEOUT_MS, {
          headers: { Authorization: `Bearer ${token}` },
        });
      } catch (e: any) {
        return {
          kind: "retry",
          reason: describeFetchError(e, API_TIMEOUT_MS),
        };
      }

      if (res.status === 429) {
        const reset = res.headers.get("X-RateLimit-Reset");
        const waitMs = reset
          ? Math.max(0, Number(reset) * 1000 - Date.now())
          : 60_000;
        return {
          kind: "retry-after",
          reason: "rate limited",
          waitMs: waitMs + 1000,
        };
      }

      if (res.status >= 500) {
        return { kind: "retry", reason: `API ${res.status}: ${endpoint}` };
      }

      if (!res.ok) {
        return { kind: "fail", reason: `API ${res.status}: ${endpoint}` };
      }

      // the deadline is still armed here, so a body that stalls part-way
      // through aborts rather than leaving the response open
      try {
        return { kind: "done", value: await res.json() };
      } catch (e: any) {
        return {
          kind: "retry",
          reason: describeFetchError(e, API_TIMEOUT_MS),
        };
      }
    },
  );
};

const fetchChannels = async (
  userSlug: string,
  token: string,
): Promise<ArenaChannel[]> => {
  const channels: ArenaChannel[] = [];
  let page = 1;

  while (true) {
    const raw = await apiFetch(`/users/${userSlug}/contents`, token, {
      page,
      per: PER_PAGE,
    });
    const data = parseWithSchema(
      ArenaContentsPageSchema,
      raw,
      `arena /users/${userSlug}/contents`,
    );

    for (const item of data.data) {
      if (item.type === "Channel") {
        channels.push(
          parseWithSchema(ArenaChannelSchema, item, "arena channel"),
        );
      }
    }

    if (!data.meta.has_more_pages) break;
    page++;
  }

  return channels;
};

const fetchChannelBlocks = async (
  channel: ArenaChannel,
  token: string,
): Promise<ArenaBlock[]> => {
  const blocks: ArenaBlock[] = [];
  let page = 1;
  let rawCount = 0;

  while (true) {
    const raw = await apiFetch(`/channels/${channel.slug}/contents`, token, {
      page,
      per: PER_PAGE,
    });
    const data = parseWithSchema(
      ArenaContentsPageSchema,
      raw,
      `arena /channels/${channel.slug}/contents`,
    );

    for (const item of data.data) {
      rawCount++;
      if (item.base_type === "Block") {
        blocks.push(
          parseWithSchema(
            ArenaBlockSchema,
            item,
            `arena block in ${channel.slug}`,
          ),
        );
      }
    }

    if (!data.meta.has_more_pages) break;
    page++;
  }

  if (channel.counts.blocks > 0 && blocks.length === 0) {
    throw new Error(
      `arena channel "${channel.slug}" schema drifted: channel reports ${channel.counts.blocks} blocks (${rawCount} raw items returned) but 0 items matched base_type="Block"`,
    );
  }

  return blocks;
};

const downloadImage = async (
  url: string,
  blockId: number,
): Promise<{ filename: string; width: number; height: number } | null> => {
  try {
    return await withRetry(
      {
        label: `image for block ${blockId}`,
        attempts: DOWNLOAD_ATTEMPTS,
        backoff: { kind: "exponential", baseMs: BACKOFF_BASE_MS },
        log,
      },
      async () => {
        let buf: Buffer;
        try {
          const res = await fetchWithDeadline(url, IMAGE_TIMEOUT_MS);
          if (res.status >= 500) {
            return { kind: "retry", reason: `HTTP ${res.status}` };
          }
          if (!res.ok) {
            return { kind: "fail", reason: `HTTP ${res.status}` };
          }
          // read inside the deadline so a stalled body aborts too
          buf = Buffer.from(await res.arrayBuffer());
        } catch (e: any) {
          return {
            kind: "retry",
            reason: describeFetchError(e, IMAGE_TIMEOUT_MS),
          };
        }

        let width: number;
        let height: number;
        try {
          const meta = await sharp(buf).metadata();
          if (!meta.width || !meta.height) {
            return {
              kind: "retry",
              reason: "decoded image has no dimensions",
            };
          }
          width = meta.width;
          height = meta.height;
        } catch (e: any) {
          return {
            kind: "retry",
            reason: `invalid image data: ${e?.message ?? String(e)}`,
          };
        }

        const ext = path.extname(new URL(url).pathname).split("?")[0] || ".jpg";
        const filename = `${blockId}${ext}`;
        const dest = path.join(ASSETS_PATH, filename);

        fs.writeFileSync(dest, buf);

        return {
          kind: "done",
          value: {
            filename,
            width,
            height,
          },
        };
      },
    );
  } catch (e: any) {
    // A null filename is recorded and reconsidered on the next run, so giving
    // up here costs an hour rather than the block's image.
    log.error("download failed for block %d: %s", blockId, e.message);
    return null;
  }
};

const downloadAttachmentAsGif = async (
  url: string,
  blockId: number,
): Promise<{ filename: string; width: number; height: number } | null> => {
  const mp4Path = path.join(ASSETS_PATH, `${blockId}.mp4`);
  const palettePath = path.join(ASSETS_PATH, `${blockId}.palette.png`);
  const gifFilename = `${blockId}.gif`;
  const gifPath = path.join(ASSETS_PATH, gifFilename);

  // cap width so palettegen on long, high-res screen recordings doesn't OOM;
  // 1920 keeps perceived quality high while bounding the per-frame memory cost
  const scaleFilter = "scale='min(1920,iw)':-2:flags=lanczos";
  const fpsFilter = "fps=15";

  try {
    // only the download is retried; a failed transcode means an unusable file,
    // and re-running ffmpeg on it is expensive and would fail the same way
    await withRetry(
      {
        label: `attachment for block ${blockId}`,
        attempts: DOWNLOAD_ATTEMPTS,
        backoff: { kind: "exponential", baseMs: BACKOFF_BASE_MS },
        log,
      },
      async () => {
        let buf: Buffer;
        try {
          const res = await fetchWithDeadline(url, ATTACHMENT_TIMEOUT_MS);
          if (res.status >= 500) {
            return { kind: "retry", reason: `HTTP ${res.status}` };
          }
          if (!res.ok) {
            return { kind: "fail", reason: `HTTP ${res.status}` };
          }
          // read inside the deadline so a stalled body aborts too
          buf = Buffer.from(await res.arrayBuffer());
        } catch (e: any) {
          return {
            kind: "retry",
            reason: describeFetchError(e, ATTACHMENT_TIMEOUT_MS),
          };
        }

        fs.writeFileSync(mp4Path, buf);
        return { kind: "done", value: null };
      },
    );

    // two-pass: palettegen is the memory hot spot; running it standalone (no
    // split filter holding both branches in flight) keeps peak RSS much lower
    await execFileAsync("ffmpeg", [
      "-i",
      mp4Path,
      "-vf",
      `${fpsFilter},${scaleFilter},palettegen=max_colors=256:stats_mode=diff`,
      "-update",
      "1",
      "-y",
      palettePath,
    ]);

    await execFileAsync("ffmpeg", [
      "-i",
      mp4Path,
      "-i",
      palettePath,
      "-lavfi",
      `${fpsFilter},${scaleFilter}[x];[x][1:v]paletteuse=dither=sierra2_4a`,
      "-y",
      gifPath,
    ]);

    fs.unlinkSync(mp4Path);
    fs.unlinkSync(palettePath);

    try {
      const meta = await sharp(gifPath).metadata();
      return {
        filename: gifFilename,
        width: meta.width || 0,
        height: meta.height || 0,
      };
    } catch {
      return { filename: gifFilename, width: 0, height: 0 };
    }
  } catch (e: any) {
    log.error("attachment->gif failed for block %d: %s", blockId, e.message);
    for (const p of [mp4Path, palettePath, gifPath]) {
      try {
        fs.unlinkSync(p);
      } catch {}
    }
    return null;
  }
};

const createThumbnails = async (db: Database.Database) => {
  fs.mkdirSync(THUMBS_PATH, { recursive: true });

  const rows = db
    .prepare("SELECT filename FROM arena WHERE filename IS NOT NULL")
    .all() as {
    filename: string;
  }[];

  for (const { filename } of rows) {
    const inputPath = path.join(ASSETS_PATH, filename);
    if (!fs.existsSync(inputPath)) continue;

    const outputPath = thumbPathForFilename(filename);

    if (!fs.existsSync(outputPath)) {
      log.info(`making thumbnail for ${inputPath} -> ${outputPath}`);
      try {
        const meta = await sharp(inputPath).metadata();
        const w = meta.width || 0;
        const h = meta.height || 0;
        // Always re-encode. libvips selects its loader from the file extension,
        // so copying e.g. heic bytes to a .png name yields an unreadable thumb.
        const image = sharp(inputPath);
        if (w > THUMB_SIZE || h > THUMB_SIZE) image.resize(THUMB_SIZE);
        await image.png().toFile(outputPath);
      } catch (e: any) {
        log.error("error making thumbnail for: %s %s", inputPath, String(e));
      }
    }
  }
};

const arena: SourceDefinition<"arena"> = {
  kind: "arena",

  dataTable: "arena",
  ftsTable: "arena_fts",
  tableSql: `CREATE TABLE IF NOT EXISTS arena (
    global_id TEXT PRIMARY KEY,
    block_id INTEGER NOT NULL UNIQUE,
    title TEXT,
    description TEXT,
    content TEXT,
    source_url TEXT,
    block_class TEXT NOT NULL,
    connected_at DATETIME,
    channels TEXT,
    filename TEXT,
    width INTEGER DEFAULT 0,
    height INTEGER DEFAULT 0
  )`,
  timeColumn: "connected_at",
  ftsColumns: [
    "global_id",
    "title",
    "description",
    "content",
    "source_url",
    "channels",
  ],
  tagSpec: { kind: "delimited", column: "channels", delimiter: "\t" },

  async fetch(db, config) {
    if (!config.accessToken) throw new Error("accessToken not provided");

    fs.mkdirSync(ASSETS_PATH, { recursive: true });
    fs.mkdirSync(THUMBS_PATH, { recursive: true });

    // get user slug from userId
    const rawMe = await apiFetch("/me", config.accessToken);
    const { slug: userSlug } = parseWithSchema(
      ArenaMeSchema,
      rawMe,
      "arena /me",
    );

    const channels = await fetchChannels(userSlug, config.accessToken);
    log.info(`found ${channels.length} channels`);

    const dbRows = db.prepare("SELECT * FROM arena").all() as ArenaDbRow[];
    if (dbRows.length > 0 && channels.length === 0) {
      throw new Error(
        `arena API returned 0 channels for user "${userSlug}" while ${dbRows.length} blocks exist in DB; aborting to prevent data loss`,
      );
    }

    // fetch all blocks with their channel membership
    const crawled = new Map<number, CrawledBlock>();

    for (const channel of channels) {
      log.info(
        `fetching channel: ${channel.title} (${channel.counts.contents} blocks)`,
      );
      const blocks = await fetchChannelBlocks(channel, config.accessToken);

      for (const block of blocks) {
        // A block in multiple channels carries a different connection timestamp
        // per channel. Keep the latest so connected_at stays deterministic across
        // channel ordering changes.
        const connectedAt = block.connection?.connected_at || block.created_at;
        const entry = crawled.get(block.id);
        if (entry) {
          entry.channels.add(channel.title);
          if (connectedAt > entry.connectedAt) entry.connectedAt = connectedAt;
        } else {
          crawled.set(block.id, {
            block,
            channels: new Set([channel.title]),
            connectedAt,
          });
        }
      }
    }

    log.info(`total unique blocks: ${crawled.size}`);

    const existingById = new Map(dbRows.map((r) => [r.block_id, r]));

    // remove blocks no longer in any channel unless appendOnly is enabled
    let removedCount = 0;
    if (config.appendOnly) {
      log.info("appendOnly mode, skipping removals");
    } else {
      const removedRows = dbRows.filter((r) => !crawled.has(r.block_id));
      if (removedRows.length > 0) {
        assertDeletionSafe("arena", dbRows.length, removedRows.length);
        const removeBlock = db.prepare("DELETE FROM arena WHERE block_id = ?");
        const removeImgEmb = db.prepare(
          "DELETE FROM embeddings WHERE global_id = ?",
        );
        const removeTxtEmb = db.prepare(
          "DELETE FROM text_embeddings WHERE global_id = ?",
        );
        db.transaction((rows: ArenaDbRow[]) => {
          for (const row of rows) {
            removeBlock.run(row.block_id);
            removeImgEmb.run(row.global_id);
            removeTxtEmb.run(row.global_id);
          }
        })(removedRows);
        for (const row of removedRows) {
          if (row.filename) {
            const filePath = path.join(ASSETS_PATH, row.filename);
            if (fs.existsSync(filePath)) {
              log.info(`unlinking ${filePath}`);
              fs.unlinkSync(filePath);
            }
            const thumb = thumbPathForFilename(row.filename);
            if (fs.existsSync(thumb)) fs.unlinkSync(thumb);
          }
        }
        removedCount = removedRows.length;
        log.info(`removed ${removedCount} blocks`);
      }
    }

    // A block whose download failed is stored with a null filename, so blocks
    // that should carry an asset but have none are retried on later runs
    // instead of staying imageless for good.
    const expectsAsset = (block: ArenaBlock): boolean =>
      !!block.image?.src ||
      !!block.attachment?.content_type?.startsWith("video/");
    const hasAsset = (row: ArenaDbRow): boolean =>
      Boolean(
        row.filename && fs.existsSync(path.join(ASSETS_PATH, row.filename)),
      );

    const downloadQueue: [number, ArenaBlock][] = [];
    let freshCount = 0;
    let retryCount = 0;

    for (const [blockId, { block }] of crawled) {
      const existing = existingById.get(blockId);
      if (!existing) {
        freshCount++;
        if (expectsAsset(block)) downloadQueue.push([blockId, block]);
      } else if (expectsAsset(block) && !hasAsset(existing)) {
        retryCount++;
        downloadQueue.push([blockId, block]);
      }
    }

    log.info(
      `new blocks to fetch: ${freshCount} / retrying missing assets: ${retryCount}`,
    );

    const downloadedAssets = new Map<
      number,
      { filename: string; width: number; height: number }
    >();
    const concurrency = config.concurrency ?? 5;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (downloadQueue.length > 0) {
          const [blockId, block] = downloadQueue.shift()!;
          const asset = await downloadBlockAsset(blockId, block);
          if (asset) downloadedAssets.set(blockId, asset);
        }
      }),
    );

    const writeOps: {
      row: ArenaDbRow;
      clearImgEmb: boolean;
      clearTxtEmb: boolean;
    }[] = [];
    const staleThumbs: string[] = [];
    let insertedCount = 0;
    let updatedCount = 0;
    let retriedAssetCount = 0;

    for (const [blockId, entry] of crawled) {
      const existing = existingById.get(blockId);
      const next = buildMetadata(entry);
      const asset = downloadedAssets.get(blockId);

      if (!existing) {
        insertedCount++;
        writeOps.push({
          row: {
            global_id: globalId(blockId),
            block_id: blockId,
            ...next,
            filename: asset?.filename ?? null,
            width: asset?.width ?? 0,
            height: asset?.height ?? 0,
          },
          clearImgEmb: false,
          clearTxtEmb: false,
        });
        continue;
      }

      const metaChanged = metadataChanged(existing, next);
      if (!metaChanged && !asset) continue;

      if (metaChanged) updatedCount++;
      if (asset) {
        retriedAssetCount++;
        staleThumbs.push(thumbPathForFilename(asset.filename));
      }

      writeOps.push({
        row: {
          global_id: existing.global_id,
          block_id: blockId,
          ...next,
          filename: asset ? asset.filename : existing.filename,
          width: asset ? asset.width : existing.width,
          height: asset ? asset.height : existing.height,
        },
        clearImgEmb: Boolean(asset),
        clearTxtEmb:
          metaChanged &&
          buildEmbeddingText(existing) !== buildEmbeddingText(next),
      });
    }

    if (writeOps.length > 0) {
      const upsert = db.prepare(
        `INSERT INTO arena (global_id, block_id, title, description, content, source_url, block_class, connected_at, channels, filename, width, height)
         VALUES (:global_id, :block_id, :title, :description, :content, :source_url, :block_class, :connected_at, :channels, :filename, :width, :height)
         ON CONFLICT(global_id) DO UPDATE SET
           title = excluded.title,
           description = excluded.description,
           content = excluded.content,
           source_url = excluded.source_url,
           block_class = excluded.block_class,
           connected_at = excluded.connected_at,
           channels = excluded.channels,
           filename = excluded.filename,
           width = excluded.width,
           height = excluded.height`,
      );
      const removeImgEmb = db.prepare(
        "DELETE FROM embeddings WHERE global_id = ?",
      );
      const removeTxtEmb = db.prepare(
        "DELETE FROM text_embeddings WHERE global_id = ?",
      );
      db.transaction((ops: typeof writeOps) => {
        for (const { row, clearImgEmb, clearTxtEmb } of ops) {
          upsert.run(row);
          if (clearImgEmb) removeImgEmb.run(row.global_id);
          if (clearTxtEmb) removeTxtEmb.run(row.global_id);
        }
      })(writeOps);
      for (const thumb of staleThumbs) {
        if (fs.existsSync(thumb)) fs.unlinkSync(thumb);
      }
      if (updatedCount > 0) {
        log.info(`updated metadata for ${updatedCount} blocks`);
      }
    }

    await createThumbnails(db);

    log.info(
      `reconciled arena: inserted ${insertedCount}, updated ${updatedCount}, retried assets ${retriedAssetCount}, removed ${removedCount}`,
    );
  },

  toSearchResult(row): SearchResult {
    const r = row as Record<string, any>;
    const hasImage = r.filename != null;

    let img = "";
    let thumbImg = "";
    if (hasImage) {
      img = path.join(ASSETS_PATH, r.filename);
      thumbImg = thumbPathForFilename(r.filename);
    }

    const link = r.source_url || `https://www.are.na/block/${r.block_id}`;

    return {
      img,
      thumbImg,
      id: r.global_id,
      link,
      time: r.connected_at,
      width: r.width || 0,
      height: r.height || 0,
      meta: {
        source: "arena",
        title: r.title || undefined,
        note:
          [r.description, r.content].filter(Boolean).join("\n\n") || undefined,
        tags: r.channels ? r.channels.split("\t").filter(Boolean) : [],
      },
    };
  },

  embeddingText(row): string {
    return buildEmbeddingText(row as unknown as ArenaMetadata);
  },

  thumbPath(row): string {
    const r = row as Record<string, any>;
    if (!r.filename) return "";
    return thumbPathForFilename(r.filename);
  },
};

export default arena;
