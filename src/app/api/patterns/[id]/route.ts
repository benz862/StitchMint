import { NextResponse } from "next/server";
import type { DetailLevelId } from "@/lib/constants";
import { BOOKMARK_ASPECT_RATIO, BOOKMARK_STITCH_WIDTH, DETAIL_LEVELS } from "@/lib/constants";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { createServiceRoleClient } from "@/lib/supabase/service-role";
import {
  downloadOriginalBufferForGeneration,
  runPatternGeneration,
  uploadCompositionPng,
  uploadPreviewPng,
  type PatternSettings,
} from "@/lib/pattern-service";
import type { CropPercent } from "@/lib/pattern-engine";
import { getPricingTierById, inferPricingTierFromEngine, normalizePricingTierId } from "@/config/pricing";
import { STORAGE_BUCKETS } from "@/lib/buckets";
import { checkoutSummaryForPatternRow } from "@/lib/pricing-checkout";
import { difficultyLabel } from "@/lib/stitchability";
import { isOwnerEmail } from "@/lib/auth-owner";

export const runtime = "nodejs";
export const maxDuration = 120;

function isDetailLevel(v: string): v is DetailLevelId {
  return v in DETAIL_LEVELS;
}

const ORIENTATION_PRESETS = [1 / 3, 3 / 4, 1, 4 / 3] as const;

/**
 * Accept older create-flow pages that do not send `aspectRatio` yet. Those pages can report a square crop
 * while the visible selector remains Portrait, so their safe default must be the create flow's Portrait preset.
 */
function normalizeOrientation(aspectRatio: unknown): number {
  const requested = Number(aspectRatio);
  const source = Number.isFinite(requested) && requested > 0 ? requested : 3 / 4;

  return ORIENTATION_PRESETS.reduce((closest, preset) =>
    Math.abs(Math.log(source / preset)) < Math.abs(Math.log(source / closest)) ? preset : closest,
  );
}

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    return await handleGet(ctx);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unexpected server error";
    console.error("[GET /api/patterns/[id]]", e);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function handleGet(ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data, error } = await supabase.from("patterns").select("*").eq("id", id).maybeSingle();
  if (error || !data) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (data.user_id !== user.id) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const ownerAccess = isOwnerEmail(user.email);
  const admin = createServiceRoleClient();
  let previewUrl: string | null = null;
  if (data.preview_image_url) {
    const { data: signed } = await admin.storage
      .from("previews")
      .createSignedUrl(data.preview_image_url, 60 * 30);
    previewUrl = signed?.signedUrl ?? null;
  }

  let compositionUrl: string | null = null;
  if (data.composition_image_url) {
    const { data: signedComp } = await admin.storage
      .from("previews")
      .createSignedUrl(data.composition_image_url as string, 60 * 30);
    compositionUrl = signedComp?.signedUrl ?? null;
  }

  /** Lets the owner re-open the create flow to adjust crop/tier before purchase. */
  let originalImageUrl: string | null = null;
  const paid = String(data.payment_status ?? "") === "paid";
  if (!paid && data.original_image_url) {
    const { data: signedOrig } = await admin.storage
      .from(STORAGE_BUCKETS.originals)
      .createSignedUrl(data.original_image_url as string, 60 * 30);
    originalImageUrl = signedOrig?.signedUrl ?? null;
  }

  const { data: colorRows } = await supabase
    .from("pattern_colors")
    .select("dmc_number, dmc_name, hex, stitch_count")
    .eq("pattern_id", id)
    .order("stitch_count", { ascending: false })
    .limit(12);

  const palettePreview =
    colorRows?.map((c) => ({
      dmcNumber: c.dmc_number,
      dmcName: c.dmc_name,
      hex: c.hex,
      stitchCount: c.stitch_count,
    })) ?? [];

  const score = typeof data.stitchability_score === "number" ? data.stitchability_score : 0;

  const { grid_json: _grid, ...safe } = data as Record<string, unknown> & { grid_json?: unknown };
  void _grid;
  return NextResponse.json({
    pattern: safe,
    ownerAccess,
    unlocked: paid || ownerAccess,
    previewUrl,
    compositionUrl,
    originalImageUrl,
    palettePreview,
    stats: { difficultyLabel: difficultyLabel(score) },
    checkout: checkoutSummaryForPatternRow(data),
  });
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    return await handlePatch(request, ctx);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unexpected server error";
    console.error("[PATCH /api/patterns/[id]]", e);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function handlePatch(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data: row, error: loadErr } = await supabase.from("patterns").select("*").eq("id", id).maybeSingle();
  if (loadErr || !row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (row.user_id !== user.id) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!row.original_image_url) {
    return NextResponse.json({ error: "Original image missing" }, { status: 400 });
  }

  if (String(row.payment_status ?? "") === "paid") {
    return NextResponse.json(
      { error: "This pattern is already unlocked. Download it from your preview or My patterns." },
      { status: 403 },
    );
  }

  const body = (await request.json()) as Partial<PatternSettings> & { title?: string; pricingTier?: string };
  const title = (body.title ?? row.title ?? "My Pattern").toString().slice(0, 120);
  const crop = body.crop as CropPercent | undefined;
  const fabricCount = body.fabricCount ?? row.fabric_count ?? 14;

  let stitchWidth: number;
  let detailLevel: string;
  let pricingTierId: string;

  const normalizedPricingTier =
    body.pricingTier != null && body.pricingTier !== "" ? normalizePricingTierId(body.pricingTier) : null;

  if (normalizedPricingTier) {
    const tierDef = getPricingTierById(normalizedPricingTier);
    if (!tierDef) return NextResponse.json({ error: "Invalid pricing tier" }, { status: 400 });
    stitchWidth = tierDef.engine.stitchWidth;
    detailLevel = tierDef.engine.detailLevel;
    pricingTierId = normalizedPricingTier;
  } else {
    stitchWidth = Number(body.stitchWidth ?? row.stitch_width_setting ?? 120);
    detailLevel = (body.detailLevel as string) || row.difficulty_mode || "balanced";
    if (!isDetailLevel(detailLevel)) {
      return NextResponse.json({ error: "Invalid detail level" }, { status: 400 });
    }
    pricingTierId = inferPricingTierFromEngine(detailLevel, stitchWidth);
  }

  if (!crop || typeof crop.x !== "number") {
    return NextResponse.json({ error: "Crop is required" }, { status: 400 });
  }
  if (!isDetailLevel(detailLevel)) {
    return NextResponse.json({ error: "Invalid detail level" }, { status: 400 });
  }
  if (![14, 16, 18].includes(fabricCount)) {
    return NextResponse.json({ error: "Invalid fabric count" }, { status: 400 });
  }
  const aspectRatio = normalizeOrientation(body.aspectRatio);

  /**
   * Bookmark shape: the grid is always 32 × 96 (2" × 6" on 16-count), whatever tier was chosen —
   * the engine derives the 96 height from the 1/3 aspect. The tier still sets the price (already
   * resolved above, before this override) and the detail level; only the stitch width is fixed.
   */
  if (aspectRatio === BOOKMARK_ASPECT_RATIO) {
    stitchWidth = BOOKMARK_STITCH_WIDTH;
  }

  const settings: PatternSettings = {
    title,
    crop,
    aspectRatio,
    stitchWidth: Number(stitchWidth),
    detailLevel: detailLevel as DetailLevelId,
    fabricCount: Number(fabricCount),
  };

  const admin = createServiceRoleClient();

  try {
    const generationRow = row as { original_image_url: string; overlay_draft?: unknown };
    const original = await downloadOriginalBufferForGeneration(generationRow);
    const pattern = await runPatternGeneration(original, settings, generationRow);
    const previewPath = await uploadPreviewPng(id, pattern.previewPng);
    const compositionPath = pattern.compositionPng
      ? await uploadCompositionPng(id, pattern.compositionPng)
      : null;

    const gridPayload = {
      grid: pattern.grid,
      palette: pattern.palette,
      stitchWidth: pattern.stitchWidth,
      stitchHeight: pattern.stitchHeight,
      fabricCount: pattern.fabricCount,
      totalStitches: pattern.totalStitches,
      colorCount: pattern.colorCount,
      stitchabilityScore: pattern.stitchabilityScore,
      difficultyLabel: pattern.difficultyLabel,
      isolatedStitches: pattern.isolatedStitches,
      avgBlockSize: pattern.avgBlockSize,
    };

    const clearStaleCheckout =
      String(row.payment_status ?? "") === "pending_payment"
        ? { stripe_session_id: null as string | null, payment_status: "draft" as const }
        : {};

    const { error: upPatternErr } = await admin
      .from("patterns")
      .update({
        title: settings.title,
        preview_image_url: previewPath,
        composition_image_url: compositionPath,
        stitch_width: pattern.stitchWidth,
        stitch_height: pattern.stitchHeight,
        fabric_count: settings.fabricCount,
        color_count: pattern.colorCount,
        difficulty_mode: settings.detailLevel,
        stitch_width_setting: settings.stitchWidth,
        total_stitches: pattern.totalStitches,
        stitchability_score: pattern.stitchabilityScore,
        pricing_tier: pricingTierId,
        crop: settings.crop as unknown as Record<string, number>,
        grid_json: gridPayload as unknown as Record<string, unknown>,
        generation_error: null,
        ...clearStaleCheckout,
      })
      .eq("id", id);

    if (upPatternErr) {
      return NextResponse.json({ error: upPatternErr.message }, { status: 500 });
    }

    await admin.from("pattern_colors").delete().eq("pattern_id", id);
    const colorRows = pattern.palette.map((c) => ({
      pattern_id: id,
      dmc_number: c.dmcNumber,
      dmc_name: c.dmcName,
      hex: c.hex,
      symbol: c.symbol,
      stitch_count: c.stitchCount,
      estimated_skeins: c.estimatedSkeins,
    }));
    if (colorRows.length) {
      const { error: colErr } = await admin.from("pattern_colors").insert(colorRows);
      if (colErr) {
        return NextResponse.json({ error: colErr.message }, { status: 500 });
      }
    }

    const { data: signed } = await admin.storage.from("previews").createSignedUrl(previewPath, 60 * 30);

    return NextResponse.json({
      previewUrl: signed?.signedUrl,
      stats: {
        stitchWidth: pattern.stitchWidth,
        stitchHeight: pattern.stitchHeight,
        colorCount: pattern.colorCount,
        totalStitches: pattern.totalStitches,
        stitchabilityScore: pattern.stitchabilityScore,
        difficultyLabel: pattern.difficultyLabel,
        fabricCount: settings.fabricCount,
      },
      palettePreview: pattern.palette.slice(0, 12),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Generation failed";
    await admin.from("patterns").update({ generation_error: message }).eq("id", id);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
