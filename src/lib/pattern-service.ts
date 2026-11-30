import { BOOKMARK_ASPECT_RATIO, BOOKMARK_STITCH_WIDTH, type DetailLevelId } from "@/lib/constants";
import { generatePattern, type CropPercent, type PatternResult } from "@/lib/pattern-engine";
import { parseOverlayDraftForServer } from "@/lib/overlay-draft";
import type { TextOverlaySpec } from "@/lib/canvas-crop-text";
import { buildPatternZipArchive } from "@/lib/zip-package";
import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { STORAGE_BUCKETS } from "@/lib/buckets";
import sharp from "sharp";

export type PatternSettings = {
  title: string;
  crop: CropPercent;
  /** Requested finished-grid width / height, selected in the crop editor. */
  aspectRatio?: number;
  stitchWidth: number;
  detailLevel: DetailLevelId;
  fabricCount: number;
  /**
   * Optional explicit overlay spec — used by callers that don't carry a DB row, e.g. the admin
   * sample-pack builders. When `row` is also supplied to runPatternGeneration, the row's
   * overlay_draft wins (that's the "real" pattern's saved title); this only fills the gap when no
   * row exists.
   */
  overlay?: TextOverlaySpec | null;
};

export type PatternRowForGeneration = {
  original_image_url: string | null;
  overlay_draft?: unknown;
};

export async function downloadOriginalBuffer(path: string): Promise<Buffer> {
  const supabase = createServiceRoleClient();
  const { data, error } = await supabase.storage.from(STORAGE_BUCKETS.originals).download(path);
  if (error || !data) {
    throw new Error(error?.message ?? "Failed to download original image");
  }
  return Buffer.from(await data.arrayBuffer());
}

/**
 * Returns the raw original raster. Overlay text is no longer merged here — generation merges it after
 * cropping so the overlay coordinates (% of crop frame) line up with what the user saw in the editor and
 * survive re-cropping on resume.
 */
export async function downloadOriginalBufferForGeneration(row: PatternRowForGeneration): Promise<Buffer> {
  if (!row.original_image_url) throw new Error("Original image path missing");
  return downloadOriginalBuffer(row.original_image_url as string);
}

export async function runPatternGeneration(
  originalBuffer: Buffer,
  settings: PatternSettings,
  row?: PatternRowForGeneration,
): Promise<PatternResult> {
  const rowOverlay = row ? parseOverlayDraftForServer(row.overlay_draft) : null;
  /**
   * Surface silent dropouts where the row carries an overlay_draft blob but it failed to parse
   * (wrong shape, missing version, empty text after trim) — the user would otherwise see a preview
   * with the title silently missing and no error to chase.
   */
  if (row?.overlay_draft && !rowOverlay) {
    console.warn("[pattern-service] overlay_draft present but parse returned null", {
      raw: row.overlay_draft,
    });
  }
  /** Row-derived overlay wins (saved by the customer); fall back to caller-provided settings.overlay (admin sample builder). */
  const overlaySpec = rowOverlay ?? settings.overlay ?? null;
  return generatePattern({
    imageBuffer: originalBuffer,
    crop: settings.crop,
    aspectRatio:
      Number.isFinite(settings.aspectRatio) && (settings.aspectRatio ?? 0) > 0
        ? settings.aspectRatio!
        : Math.max(0.1, settings.crop.width / settings.crop.height),
    stitchWidth: settings.stitchWidth,
    detailLevel: settings.detailLevel,
    fabricCount: settings.fabricCount,
    enhance: settings.detailLevel === "expert",
    overlaySpec,
  });
}

export async function uploadPreviewPng(patternId: string, png: Buffer): Promise<string> {
  const supabase = createServiceRoleClient();
  const path = `${patternId}/preview.png`;
  const { error } = await supabase.storage.from(STORAGE_BUCKETS.previews).upload(path, png, {
    contentType: "image/png",
    upsert: true,
  });
  if (error) throw new Error(error.message);
  return path;
}

export async function uploadCompositionPng(patternId: string, png: Buffer): Promise<string> {
  const supabase = createServiceRoleClient();
  const path = `${patternId}/composition.png`;
  const { error } = await supabase.storage.from(STORAGE_BUCKETS.previews).upload(path, png, {
    contentType: "image/png",
    upsert: true,
  });
  if (error) throw new Error(error.message);
  return path;
}

export async function uploadZipPackage(patternId: string, zip: Buffer): Promise<string> {
  const supabase = createServiceRoleClient();
  const path = `${patternId}/StitchMint-Pattern.zip`;
  const { error } = await supabase.storage.from(STORAGE_BUCKETS.packages).upload(path, zip, {
    contentType: "application/zip",
    upsert: true,
  });
  if (error) throw new Error(error.message);
  return path;
}

export async function createSignedDownloadUrl(bucket: string, path: string, expiresSeconds = 3600) {
  const supabase = createServiceRoleClient();
  const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, expiresSeconds);
  if (error || !data?.signedUrl) throw new Error(error?.message ?? "Could not sign download URL");
  return data.signedUrl;
}

export function hydratePatternFromSnapshot(
  snapshot: {
    grid: number[][];
    palette: PatternResult["palette"];
    stitchWidth: number;
    stitchHeight: number;
    fabricCount: number;
    totalStitches: number;
    colorCount: number;
    stitchabilityScore: number;
    difficultyLabel: string;
    isolatedStitches: number;
    avgBlockSize: number;
  },
  previewPng: Buffer,
): PatternResult {
  return {
    grid: snapshot.grid,
    palette: snapshot.palette,
    stitchWidth: snapshot.stitchWidth,
    stitchHeight: snapshot.stitchHeight,
    fabricCount: snapshot.fabricCount,
    previewPng,
    simulatedPng: previewPng,
    totalStitches: snapshot.totalStitches,
    colorCount: snapshot.colorCount,
    stitchabilityScore: snapshot.stitchabilityScore,
    difficultyLabel: snapshot.difficultyLabel,
    isolatedStitches: snapshot.isolatedStitches,
    avgBlockSize: snapshot.avgBlockSize,
  };
}

export type StoredPatternRowForZip = PatternRowForGeneration & {
  title?: unknown;
  preview_image_url?: unknown;
  grid_json?: unknown;
  crop?: unknown;
  stitch_width?: unknown;
  stitch_height?: unknown;
  stitch_width_setting?: unknown;
  difficulty_mode?: unknown;
  fabric_count?: unknown;
};

/**
 * True when a stored pattern row is a bookmark (its generated grid has the 1/3 aspect) whose
 * grid predates the fixed bookmark grid — its stored width is anything other than 32. Such rows
 * exist for patterns created between the Bookmark shape's launch and the fixed-grid rule: their
 * snapshot is a tier-width grid (80 × 240, 120 × 360, 200 × 600) even though the pattern's shape
 * is Bookmark. The row itself is never rewritten; ZIP builders regenerate instead (below).
 */
export function isStaleBookmarkRow(row: { stitch_width?: unknown; stitch_height?: unknown }): boolean {
  const w = Number(row.stitch_width);
  const h = Number(row.stitch_height);
  return (
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0 &&
    w / h === BOOKMARK_ASPECT_RATIO &&
    w !== BOOKMARK_STITCH_WIDTH
  );
}

/**
 * Regenerates a stale bookmark row's grid from its original image on the fixed 32 × 96 grid, so
 * a ZIP built from the row exports at the bookmark size no matter when the pattern was created.
 * Returns null when the row is not a stale bookmark (callers then use the stored snapshot), when
 * the saved crop is unusable, or when regeneration fails — a failed regeneration falls back to
 * the stored snapshot rather than breaking the download/purchase outright.
 */
export async function regenerateStaleBookmarkPattern(
  row: StoredPatternRowForZip,
  original: Buffer,
): Promise<PatternResult | null> {
  if (!isStaleBookmarkRow(row)) return null;
  const crop = row.crop as PatternSettings["crop"] | undefined;
  if (
    !crop ||
    typeof crop.x !== "number" ||
    typeof crop.y !== "number" ||
    typeof crop.width !== "number" ||
    typeof crop.height !== "number"
  ) {
    return null;
  }
  try {
    return await runPatternGeneration(
      original,
      {
        title: String(row.title ?? "My Pattern"),
        crop,
        aspectRatio: BOOKMARK_ASPECT_RATIO,
        stitchWidth: BOOKMARK_STITCH_WIDTH,
        detailLevel: (row.difficulty_mode as PatternSettings["detailLevel"]) ?? "balanced",
        fabricCount: Number(row.fabric_count ?? 14),
      },
      row,
    );
  } catch (e) {
    console.warn("[pattern-service] stale bookmark regeneration failed; using stored snapshot", e);
    return null;
  }
}

/** Builds the normal single-pattern ZIP from the exact grid snapshot saved for a preview. */
export async function buildStoredPatternZip(row: StoredPatternRowForZip): Promise<Buffer> {
  const snap = row.grid_json as Record<string, unknown> | null;
  if (!snap || !Array.isArray(snap.grid) || !Array.isArray(snap.palette)) {
    throw new Error("Pattern snapshot missing — generate a preview before downloading.");
  }
  if (!row.preview_image_url || !row.original_image_url) {
    throw new Error("Missing stored assets for this pattern.");
  }

  const original = await downloadOriginalBufferForGeneration(row);
  const currentWidth = Number(row.stitch_width);
  const currentHeight = Number(row.stitch_height);
  const settings: PatternSettings = {
    title: String(row.title ?? "My Pattern"),
    crop: row.crop as PatternSettings["crop"],
    aspectRatio:
      Number.isFinite(currentWidth) && Number.isFinite(currentHeight) && currentWidth > 0 && currentHeight > 0
        ? currentWidth / currentHeight
        : undefined,
    stitchWidth: Number(row.stitch_width_setting ?? row.stitch_width ?? 120),
    detailLevel: (row.difficulty_mode as PatternSettings["detailLevel"]) ?? "balanced",
    fabricCount: Number(row.fabric_count ?? 14),
  };

  /**
   * A bookmark pattern created before the fixed 32 × 96 grid shipped has a wider stored
   * snapshot; exporting that snapshot would deliver the wrong size, so regenerate the grid
   * from the original (the engine enforces the bookmark width) and package the fresh result.
   */
  const regenerated = await regenerateStaleBookmarkPattern(row, original);
  if (regenerated) return buildZipForPattern(original, settings, regenerated);

  const supabase = createServiceRoleClient();
  const previewFile = await supabase.storage
    .from(STORAGE_BUCKETS.previews)
    .download(row.preview_image_url as string);
  if (previewFile.error || !previewFile.data) {
    throw new Error(previewFile.error?.message ?? "Preview download failed");
  }
  const previewPng = Buffer.from(await previewFile.data.arrayBuffer());

  const hydrated = hydratePatternFromSnapshot(
    {
      grid: snap.grid as number[][],
      palette: snap.palette as PatternResult["palette"],
      stitchWidth: Number(snap.stitchWidth),
      stitchHeight: Number(snap.stitchHeight),
      fabricCount: Number(snap.fabricCount),
      totalStitches: Number(snap.totalStitches),
      colorCount: Number(snap.colorCount),
      stitchabilityScore: Number(snap.stitchabilityScore),
      difficultyLabel: String(snap.difficultyLabel),
      isolatedStitches: Number(snap.isolatedStitches),
      avgBlockSize: Number(snap.avgBlockSize),
    },
    previewPng,
  );

  return buildZipForPattern(original, settings, hydrated);
}

export async function buildZipForPattern(
  originalBuffer: Buffer,
  settings: PatternSettings,
  pattern: PatternResult,
): Promise<Buffer> {
  /**
   * Prefer the WYSIWYG composition (cropped + overlay text baked in, pre-quantization) for the
   * "Your photo" thumb on the PDF cover. The stitched preview on the right is necessarily a tiny
   * quantized DMC grid where small titles vanish, so without this the user's composed title
   * disappears from every PDF in the pack — looks like the overlay never made it through.
   *
   * Fall back to a thumb of the raw uncropped original only when no composition was generated
   * (e.g. resumed from a snapshot that predates compositionPng).
   */
  const sourceForThumb: Buffer = pattern.compositionPng ?? originalBuffer;
  let originalThumb: Buffer | undefined;
  try {
    originalThumb = await sharp(sourceForThumb)
      .rotate()
      .resize({ width: 400, height: 400, fit: "inside" })
      .jpeg({ quality: 82 })
      .toBuffer();
  } catch {
    originalThumb = undefined;
  }
  return buildPatternZipArchive({
    title: settings.title,
    pattern,
    originalImage: originalThumb,
  });
}
