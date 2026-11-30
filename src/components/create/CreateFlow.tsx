"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Cropper, { Area, type MediaSize } from "react-easy-crop";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { PRICING_TIERS, type PricingTierId } from "@/config/pricing";
import { tierCardFacts } from "@/lib/pricing-display";
import { BOOKMARK_ASPECT_RATIO, BOOKMARK_STITCH_HEIGHT, BOOKMARK_STITCH_WIDTH, FABRIC_COUNTS } from "@/lib/constants";
import { STORAGE_BUCKETS } from "@/lib/buckets";
import type { TextTypography } from "@/lib/canvas-crop-text";
import {
  defaultTextTypography,
  FONT_SIZE_SCALE_MAX,
  FONT_SIZE_SCALE_MIN,
  OVERLAY_FONT_OPTIONS,
} from "@/lib/canvas-crop-text";
import { CropTextLiveOverlay } from "@/components/create/CropTextLiveOverlay";
import { encodeImageFileToWebpBlob } from "@/lib/encode-original-client";
import { finishedSizeInches, inchesToCm } from "@/lib/measurements";
import type { CropPercent } from "@/lib/pattern-engine";
import { buildOverlayDraftV1, parseOverlayDraftForServer } from "@/lib/overlay-draft";
import { getPricingTierIdFromPatternRow } from "@/lib/pricing-checkout";
import { readApiJson } from "@/lib/read-api-json";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";

const ASPECT_PRESETS = [
  { id: "portrait", label: "Portrait", value: 3 / 4 },
  { id: "landscape", label: "Landscape", value: 4 / 3 },
  { id: "square", label: "Square", value: 1 },
  { id: "bookmark", label: "Bookmark", value: 1 / 3 },
] as const;

/** A small, intentionally illustrative stitch grid shown before a customer chooses their detail tier. */
const STITCH_EXAMPLE_COLORS = [
  "#e8dac2", "#d7b58a", "#a76d54", "#6e8979", "#405d60", "#d9d0bd", "#bb8a6f", "#81624e",
  "#e8dac2", "#c99c78", "#9d644e", "#78958a", "#41666a", "#d9d0bd", "#c99c78", "#8e705c",
  "#ddc7aa", "#b57b5e", "#704e43", "#66867d", "#325258", "#d0c2ad", "#b87960", "#775342",
  "#e8dac2", "#d7b58a", "#a76d54", "#6e8979", "#405d60", "#d9d0bd", "#bb8a6f", "#81624e",
  "#e8dac2", "#c99c78", "#9d644e", "#78958a", "#41666a", "#d9d0bd", "#c99c78", "#8e705c",
  "#ddc7aa", "#b57b5e", "#704e43", "#66867d", "#325258", "#d0c2ad", "#b87960", "#775342",
  "#e8dac2", "#d7b58a", "#a76d54", "#6e8979", "#405d60", "#d9d0bd", "#bb8a6f", "#81624e",
  "#e8dac2", "#c99c78", "#9d644e", "#78958a", "#41666a", "#d9d0bd", "#c99c78", "#8e705c",
  "#ddc7aa", "#b57b5e", "#704e43", "#66867d", "#325258", "#d0c2ad", "#b87960", "#775342",
  "#e8dac2", "#d7b58a", "#a76d54", "#6e8979", "#405d60", "#d9d0bd", "#bb8a6f", "#81624e",
  "#e8dac2", "#c99c78", "#9d644e", "#78958a", "#41666a", "#d9d0bd", "#c99c78", "#8e705c",
  "#ddc7aa", "#b57b5e", "#704e43", "#66867d", "#325258", "#d0c2ad", "#b87960", "#775342",
] as const;

function StitchSimulationExample({
  aspect,
  fabricCount,
  tier,
  title,
}: {
  aspect: number;
  fabricCount: number;
  tier: (typeof PRICING_TIERS)[number];
  title: string;
}) {
  const columns = tier.id === "basic" ? 8 : tier.id === "plus" ? 12 : 16;
  const rows = Math.max(6, Math.round(columns / aspect));
  const cells = Array.from({ length: columns * rows }, (_, index) => STITCH_EXAMPLE_COLORS[index % STITCH_EXAMPLE_COLORS.length]!);
  /** Bookmark shape: the fixed 32 × 96 grid applies at every tier. */
  const gridWidth = aspect === BOOKMARK_ASPECT_RATIO ? BOOKMARK_STITCH_WIDTH : tier.engine.stitchWidth;
  const gridHeight = aspect === BOOKMARK_ASPECT_RATIO ? BOOKMARK_STITCH_HEIGHT : Math.round(tier.engine.stitchWidth / aspect);
  const { widthIn, heightIn } = finishedSizeInches(gridWidth, gridHeight, fabricCount);

  return (
    <div className="grid gap-3 rounded-xl border border-line/80 bg-cream/55 p-3 sm:grid-cols-[104px_1fr] sm:items-center">
        <div
          className="relative mx-auto w-full max-w-[104px] overflow-hidden rounded-lg border border-line bg-cream shadow-sm"
          style={{ aspectRatio: String(aspect) }}
          aria-hidden="true"
        >
          <div className="grid h-full" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
            {cells.map((color, index) => (
              <span key={index} className="border-[0.5px] border-black/[0.035]" style={{ backgroundColor: color }} />
            ))}
          </div>
          <span className="absolute inset-x-1.5 top-1/2 -translate-y-1/2 rounded bg-ink/75 px-1 py-0.5 text-center font-serif text-xs leading-tight text-cream shadow-sm">
            {title}
          </span>
        </div>
        <div>
          <p className="text-xs font-medium text-ink">Example simulation: {gridWidth} × {gridHeight} stitches</p>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            About {widthIn.toFixed(2)} × {heightIn.toFixed(2)} in on {fabricCount}-count Aida. More stitches retain more detail from your photo.
          </p>
        </div>
    </div>
  );
}

/** react-easy-crop: below 1 shows more of the image in the frame; above 1 crops tighter. */
const CROP_MIN_ZOOM = 0.28;
const CROP_MAX_ZOOM = 3;

type Step = 1 | 2 | 3 | 4 | 5;

function clampPercent(n: number) {
  return Math.max(0, Math.min(100, n));
}

function parsePatternRowCrop(row: Record<string, unknown>): CropPercent | null {
  const c = row.crop;
  if (!c || typeof c !== "object") return null;
  const o = c as Record<string, unknown>;
  if (
    typeof o.x !== "number" ||
    typeof o.y !== "number" ||
    typeof o.width !== "number" ||
    typeof o.height !== "number"
  ) {
    return null;
  }
  /** Values can be outside [0, 100] when the user zoomed out for margin; we preserve them so resume restores the same framing. */
  return { x: o.x, y: o.y, width: Math.max(0.5, o.width), height: Math.max(0.5, o.height) };
}

function cropPercentToInitialArea(c: CropPercent): Area {
  return { x: c.x, y: c.y, width: c.width, height: c.height };
}

/** Match saved pattern stitch grid to the closest create-flow aspect preset. */
function nearestAspectPreset(stitchW: number, stitchH: number): (typeof ASPECT_PRESETS)[number]["value"] {
  if (!Number.isFinite(stitchW) || !Number.isFinite(stitchH) || stitchW < 1 || stitchH < 1) return 3 / 4;
  const r = stitchW / stitchH;
  let best: (typeof ASPECT_PRESETS)[number]["value"] = ASPECT_PRESETS[0]!.value;
  let bestScore = Infinity;
  for (const p of ASPECT_PRESETS) {
    const s = Math.abs(Math.log(r / p.value));
    if (s < bestScore) {
      bestScore = s;
      best = p.value;
    }
  }
  return best;
}

function hexForColorInput(c: string) {
  const t = c.trim();
  if (/^#[0-9a-f]{6}$/i.test(t)) return t;
  if (/^#[0-9a-f]{3}$/i.test(t)) {
    const s = t.slice(1);
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`;
  }
  return "#ffffff";
}

export function CreateFlow() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const resumeHydratedRef = useRef<string | null>(null);
  /** Last `${imageUrl}|${aspect}` we applied wide-photo auto zoom for (avoid fighting user after they adjust). */
  const autoCropZoomKeyRef = useRef<string | null>(null);
  /** After resuming from preview, skip one wide-photo auto-zoom pass so we do not fight restored crop/aspect. */
  const resumeSkipWideAutoZoomRef = useRef(false);
  const [step, setStep] = useState<Step>(1);
  /** Prevent a saved draft from briefly showing the new-upload screen while its original is restored. */
  const [isLoadingResume, setIsLoadingResume] = useState(() => Boolean(searchParams.get("resume")?.trim()));
  const [file, setFile] = useState<File | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [patternId, setPatternId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [crop, setCrop] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [croppedAreaPixels, setCroppedAreaPixels] = useState<Area | null>(null);
  /**
   * react-easy-crop emits two callbacks for the same crop event: `area` is in percent and CAN exceed [0, 100]
   * when the user zooms below 1 (margin-around-subject); `pixels` is clamped to the source. We persist the raw
   * percent area so margins survive into the server pipeline (which pads out-of-bounds with white).
   */
  const [croppedAreaPercent, setCroppedAreaPercent] = useState<Area | null>(null);
  /**
   * True once the user has actually dragged or zoomed in the cropper. Until then we ignore the cropper's
   * emitted crop (which often comes back top-aligned even with the requested aspect, chopping feet/heads off
   * subjects) and use a deterministic centered "cover" crop computed against the photo's natural dimensions.
   */
  const [userTouchedCrop, setUserTouchedCrop] = useState(false);
  const [aspect, setAspect] = useState<(typeof ASPECT_PRESETS)[number]["value"]>(3 / 4);
  const [mediaSize, setMediaSize] = useState<MediaSize | null>(null);
  /**
   * react-easy-crop's onMediaLoaded callback can fail to fire after HMR or in some Turbopack reloads, leaving
   * `mediaSize` null and the percentCrop() fallback unable to compute a sane default. We probe the imageUrl
   * ourselves with a vanilla Image() load so the natural dimensions are always available client-side, even if
   * the cropper never calls back.
   */
  const [imageNaturalSize, setImageNaturalSize] = useState<{ width: number; height: number } | null>(null);
  /** When set, Cropper remounts with this initial crop (percentages) — used when resuming from preview. */
  const [resumeInitialCropPct, setResumeInitialCropPct] = useState<Area | null>(null);
  const [cropperBootId, setCropperBootId] = useState(0);

  const [overlayText, setOverlayText] = useState("");
  const [patternTitle, setPatternTitle] = useState("My Pattern");
  const [textAnchorX, setTextAnchorX] = useState(50);
  const [textAnchorY, setTextAnchorY] = useState(82);
  const [textTypography, setTextTypography] = useState<TextTypography>(() => defaultTextTypography());
  const [textColor, setTextColor] = useState("#ffffff");

  const cropWrapRef = useRef<HTMLDivElement>(null);
  /**
   * Inner element sized + positioned to exactly match the crop frame inside the cropper container.
   * The text overlay lives inside this element so anchorX/Y are percentages of the *crop frame*
   * (the same coord system the server uses when rasterizing the overlay onto the crop buffer).
   * Without this, drags were measured against the outer container, so a position the user perceived
   * as "above the subject's head" got saved as a value that the server later applied somewhere
   * inside the image (e.g., over the face) once the crop frame became smaller than the container.
   */
  const cropFrameRef = useRef<HTMLDivElement>(null);
  const textAnchorRef = useRef({ x: 50, y: 82 });
  const textDragRef = useRef<{ id: number; ox: number; oy: number; sx: number; sy: number } | null>(null);
  /**
   * Live pixel size of the crop frame element (the actual square/portrait/landscape inside the
   * cropper container). We feed this into the live text overlay so its font size matches the
   * server's rasterizer output proportionally — without it, the editor renders the title in tiny
   * CSS clamp() pixels while the server renders it 3-5x larger, so what you visually drag in the
   * editor lands somewhere unexpected once the bigger server text is centered on the same anchor.
   */
  const [cropFrameSize, setCropFrameSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const el = cropFrameRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const rect = entry.contentRect;
      setCropFrameSize({ width: rect.width, height: rect.height });
    });
    ro.observe(el);
    /** Seed once synchronously so first paint already has a real size. */
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) setCropFrameSize({ width: r.width, height: r.height });
    return () => ro.disconnect();
  }, [aspect, imageUrl]);

  useEffect(() => {
    textAnchorRef.current = { x: textAnchorX, y: textAnchorY };
  }, [textAnchorX, textAnchorY]);

  const onTextDragDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const a = textAnchorRef.current;
    textDragRef.current = { id: e.pointerId, ox: a.x, oy: a.y, sx: e.clientX, sy: e.clientY };
  }, []);

  const onTextDragMove = useCallback((e: React.PointerEvent) => {
    const d = textDragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const target = cropFrameRef.current ?? cropWrapRef.current;
    if (!target) return;
    const r = target.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const dx = ((e.clientX - d.sx) / r.width) * 100;
    const dy = ((e.clientY - d.sy) / r.height) * 100;
    setTextAnchorX(Math.min(97, Math.max(3, d.ox + dx)));
    setTextAnchorY(Math.min(97, Math.max(3, d.oy + dy)));
  }, []);

  const onTextDragUp = useCallback((e: React.PointerEvent) => {
    if (textDragRef.current?.id === e.pointerId) textDragRef.current = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* not captured */
    }
  }, []);

  const textDragHandlers = useMemo(
    () => ({
      onPointerDown: onTextDragDown,
      onPointerMove: onTextDragMove,
      onPointerUp: onTextDragUp,
      onPointerCancel: onTextDragUp,
    }),
    [onTextDragDown, onTextDragMove, onTextDragUp],
  );

  const [pricingTierId, setPricingTierId] = useState<PricingTierId>("plus");
  const [fabric, setFabric] = useState<14 | 16 | 18>(16);

  useEffect(() => {
    const rid = searchParams.get("resume")?.trim();
    if (!rid) {
      setIsLoadingResume(false);
      return;
    }
    if (resumeHydratedRef.current === rid) return;
    let cancelled = false;

    void (async () => {
      setIsLoadingResume(true);
      setBusy(true);
      setError(null);
      try {
        const res = await fetch(`/api/patterns/${rid}`);
        const json = await readApiJson<{
          error?: string;
          pattern?: Record<string, unknown>;
          originalImageUrl?: string | null;
        }>(res);
        if (cancelled) return;
        if (!res.ok) throw new Error(json.error ?? "Could not load pattern to edit");
        const row = json.pattern;
        if (!row) throw new Error("Could not load pattern to edit");
        setPatternTitle(typeof row.title === "string" && row.title.trim() ? row.title.slice(0, 120) : "My Pattern");
        if (String(row.payment_status ?? "") === "paid") {
          router.replace(`/preview/${rid}`);
          return;
        }
        const origUrl = json.originalImageUrl;
        if (!origUrl) throw new Error("Original photo is missing for this pattern.");

        const imgRes = await fetch(origUrl);
        if (!imgRes.ok) throw new Error("Could not download your photo for editing.");
        const blob = await imgRes.blob();
        if (cancelled) return;
        const mime = blob.type?.includes("webp")
          ? "image/webp"
          : blob.type?.includes("png")
            ? "image/png"
            : "image/jpeg";
        const ext = mime === "image/webp" ? "webp" : mime === "image/png" ? "png" : "jpg";
        const f = new File([blob], `pattern-${rid}.${ext}`, { type: mime });

        setFile(f);
        setImageUrl((prevUrl) => {
          if (prevUrl) URL.revokeObjectURL(prevUrl);
          return URL.createObjectURL(blob);
        });
        const overlaySpec = parseOverlayDraftForServer(row.overlay_draft);
        if (overlaySpec) {
          setOverlayText(overlaySpec.text);
          setTextAnchorX(overlaySpec.anchorX);
          setTextAnchorY(overlaySpec.anchorY);
          setTextTypography(overlaySpec.typography);
          setTextColor(overlaySpec.color);
        } else {
          setOverlayText("");
          setTextAnchorX(50);
          setTextAnchorY(82);
          setTextTypography(defaultTextTypography());
          setTextColor("#ffffff");
        }

        const sw = Number(row.stitch_width);
        const sh = Number(row.stitch_height);
        if (Number.isFinite(sw) && Number.isFinite(sh) && sw > 0 && sh > 0) {
          setAspect(nearestAspectPreset(sw, sh));
        }

        const savedCrop = parsePatternRowCrop(row);
        setResumeInitialCropPct(savedCrop ? cropPercentToInitialArea(savedCrop) : null);
        setCropperBootId((k) => k + 1);
        resumeSkipWideAutoZoomRef.current = true;

        setCrop({ x: 0, y: 0 });
        setZoom(1);
        setCroppedAreaPixels(null);
        /**
         * Seed the percent-area state with the saved crop so a "step through without touching the cropper"
         * resume still PATCHes the user's framing instead of falling back to {0,0,100,100} (full image). The
         * cropper will overwrite this if the user actually drags/zooms.
         */
        setCroppedAreaPercent(
          savedCrop
            ? { x: savedCrop.x, y: savedCrop.y, width: savedCrop.width, height: savedCrop.height }
            : null,
        );
        /** A resumed draft has a saved crop the user already approved — treat it as "user-touched". */
        setUserTouchedCrop(!!savedCrop);
        setMediaSize(null);
        autoCropZoomKeyRef.current = null;

        const tier = getPricingTierIdFromPatternRow({
          pricing_tier: row.pricing_tier as string | null | undefined,
          difficulty_mode: row.difficulty_mode as string | null | undefined,
          stitch_width_setting: row.stitch_width_setting as number | null | undefined,
          stitch_width: row.stitch_width as number | null | undefined,
          stitch_height: row.stitch_height as number | null | undefined,
          color_count: row.color_count as number | null | undefined,
          total_stitches: row.total_stitches as number | null | undefined,
        });
        setPricingTierId(tier);

        const fc = Number(row.fabric_count);
        if (fc === 14 || fc === 16 || fc === 18) setFabric(fc);

        if (cancelled) return;
        setPatternId(rid);
        setStep(2);
        resumeHydratedRef.current = rid;
        router.replace("/create", { scroll: false });
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : "Could not resume editing");
          setStep(1);
        }
      } finally {
        if (!cancelled) {
          setBusy(false);
          setIsLoadingResume(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [searchParams, router]);

  /**
   * Belt-and-braces: probe the imageUrl directly with a vanilla Image() so we always know the photo's natural
   * width/height client-side, independent of whether react-easy-crop's onMediaLoaded callback fires. This
   * powers the deterministic crop fallback inside percentCrop() so a click-through Build always carries a
   * meaningful framing instead of {0,0,100,100}.
   */
  useEffect(() => {
    if (!imageUrl) {
      setImageNaturalSize(null);
      return;
    }
    let cancelled = false;
    const img = new window.Image();
    img.onload = () => {
      if (cancelled) return;
      setImageNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      if (cancelled) return;
      setImageNaturalSize(null);
    };
    img.src = imageUrl;
    return () => {
      cancelled = true;
    };
  }, [imageUrl]);

  /**
   * Stop fighting the user: we used to auto-zoom-out wide photos to "show more" on portrait frames. That dropped
   * the cropper below 1 and the resulting crop region extended outside the image, which the server later padded —
   * net effect was the subject getting scaled to fill the frame on rebuild. We now leave the zoom at 1 (cover)
   * and the user can drag/zoom-out themselves; padding is honored server-side when they do.
   */
  useEffect(() => {
    if (step !== 2 || !imageUrl || !mediaSize?.naturalWidth || !mediaSize?.naturalHeight) return;
    const key = `${imageUrl}|${aspect}`;
    autoCropZoomKeyRef.current = key;
    resumeSkipWideAutoZoomRef.current = false;
  }, [step, imageUrl, mediaSize?.naturalWidth, mediaSize?.naturalHeight, aspect]);

  const stitchWidth = useMemo(() => {
    /** Bookmark shape: the fixed 32-wide grid applies at every tier (the server enforces the same rule). */
    if (aspect === BOOKMARK_ASPECT_RATIO) return BOOKMARK_STITCH_WIDTH;
    const tier = PRICING_TIERS.find((t) => t.id === pricingTierId);
    return tier?.engine.stitchWidth ?? 120;
  }, [pricingTierId, aspect]);
  const stitchHeightGuess = useMemo(() => {
    if (aspect === BOOKMARK_ASPECT_RATIO) return BOOKMARK_STITCH_HEIGHT;
    return Math.max(40, Math.round(stitchWidth / aspect));
  }, [aspect, stitchWidth]);

  /**
   * Photo upload handler. When `patternId` is already set (user came in via Edit pattern / ?resume=) we keep
   * the same pattern row and just swap its photo, so Build preview rebuilds the SAME preview URL the user came
   * from. Previously we cleared `patternId` and silently started a brand-new draft, which left the user looking
   * at the old preview while the new build sat at a different /preview/[id] they never opened.
   */
  const onSelectFile = (f: File | null) => {
    setError(null);
    if (!f) return;
    setFile(f);
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    setImageUrl(URL.createObjectURL(f));
    setCrop({ x: 0, y: 0 });
    setZoom(1);
    setCroppedAreaPixels(null);
    setCroppedAreaPercent(null);
    setUserTouchedCrop(false);
    autoCropZoomKeyRef.current = null;
    resumeSkipWideAutoZoomRef.current = false;
    setResumeInitialCropPct(null);
    setCropperBootId((k) => k + 1);
    setOverlayText("");
    setTextAnchorX(50);
    setTextAnchorY(82);
    setTextTypography(defaultTextTypography());
    setTextColor("#ffffff");
    setStep(2);
  };

  const startFreshFromUpload = () => {
    setError(null);
    setPatternId(null);
    setFile(null);
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    setImageUrl(null);
    setCrop({ x: 0, y: 0 });
    setZoom(1);
    setCroppedAreaPixels(null);
    setCroppedAreaPercent(null);
    setUserTouchedCrop(false);
    setMediaSize(null);
    autoCropZoomKeyRef.current = null;
    resumeSkipWideAutoZoomRef.current = false;
    setResumeInitialCropPct(null);
    setCropperBootId((k) => k + 1);
    setOverlayText("");
    setTextAnchorX(50);
    setTextAnchorY(82);
    setTextTypography(defaultTextTypography());
    setTextColor("#ffffff");
    setStep(1);
  };

  const onCropComplete = useCallback((area: Area, pixels: Area) => {
    setCroppedAreaPixels(pixels);
    setCroppedAreaPercent(area);
  }, []);

  /**
   * Computes the centered "cover" crop for `aspect` against an image of `imgW x imgH`. Used as a deterministic
   * fallback when react-easy-crop hasn't fired onCropComplete by the time we PATCH (e.g. user opened Edit
   * pattern and clicked through Continue → Build without ever interacting with the cropper). Without this we
   * fall back to {0,0,100,100} which collapses the user's framing to "use the whole uncropped original".
   */
  const computeDefaultCropPct = useCallback((imgW: number, imgH: number, aspectRatio: number): CropPercent => {
    if (!Number.isFinite(imgW) || !Number.isFinite(imgH) || imgW <= 0 || imgH <= 0) {
      return { x: 0, y: 0, width: 100, height: 100 };
    }
    const imgAspect = imgW / imgH;
    if (imgAspect > aspectRatio) {
      const cropW = imgH * aspectRatio;
      const x = (imgW - cropW) / 2;
      return { x: (x / imgW) * 100, y: 0, width: (cropW / imgW) * 100, height: 100 };
    }
    const cropH = imgW / aspectRatio;
    const y = (imgH - cropH) / 2;
    return { x: 0, y: (y / imgH) * 100, width: 100, height: (cropH / imgH) * 100 };
  }, []);

  /**
   * Sanity check: a crop reported by the cropper should produce the SELECTED aspect ratio. react-easy-crop
   * sometimes reports the entire image (full width × full height) as the crop on first mount, before its
   * aspect constraint kicks in, and then never re-fires onCropComplete to correct itself. If the reported
   * crop's ratio drifts more than 5% from the requested aspect, we treat the percent value as bogus.
   */
  const cropPercentMatchesAspect = useCallback(
    (pct: CropPercent, naturalW: number, naturalH: number, target: number): boolean => {
      if (pct.width <= 0 || pct.height <= 0) return false;
      const cropPxW = (pct.width / 100) * naturalW;
      const cropPxH = (pct.height / 100) * naturalH;
      if (cropPxH <= 0) return false;
      const ratio = cropPxW / cropPxH;
      return Math.abs(ratio - target) / target < 0.05;
    },
    [],
  );

  /**
   * Returns the crop region in % of the source image. Order of preference:
   *   1. If the user has actually dragged/zoomed the cropper (or resumed a saved framing), trust whatever the
   *      cropper reports — its percent area first (preserves zoom-out margins outside [0, 100]), then its
   *      pixel rect normalized to %. Each is sanity-checked against the selected aspect.
   *   2. Otherwise (fresh upload, no interaction yet) compute a deterministic centered cover crop from the
   *      photo's natural dimensions. This avoids the cropper's habit of emitting a top-aligned default that
   *      chops off feet/heads on tall subjects.
   *   3. Final fallback {0,0,100,100} only when no media has loaded at all.
   */
  const percentCrop = useCallback((): CropPercent => {
    const naturalW = mediaSize?.naturalWidth ?? imageNaturalSize?.width ?? 0;
    const naturalH = mediaSize?.naturalHeight ?? imageNaturalSize?.height ?? 0;

    if (userTouchedCrop) {
      if (croppedAreaPercent) {
        const candidate: CropPercent = {
          x: croppedAreaPercent.x,
          y: croppedAreaPercent.y,
          width: croppedAreaPercent.width,
          height: croppedAreaPercent.height,
        };
        if (naturalW > 0 && naturalH > 0) {
          if (cropPercentMatchesAspect(candidate, naturalW, naturalH, aspect)) {
            return candidate;
          }
        } else {
          return candidate;
        }
      }

      if (mediaSize?.naturalWidth && mediaSize?.naturalHeight && croppedAreaPixels) {
        const nw = mediaSize.naturalWidth;
        const nh = mediaSize.naturalHeight;
        const candidate: CropPercent = {
          x: (croppedAreaPixels.x / nw) * 100,
          y: (croppedAreaPixels.y / nh) * 100,
          width: (croppedAreaPixels.width / nw) * 100,
          height: (croppedAreaPixels.height / nh) * 100,
        };
        if (cropPercentMatchesAspect(candidate, nw, nh, aspect)) {
          return candidate;
        }
      }
    }

    if (naturalW > 0 && naturalH > 0) {
      return computeDefaultCropPct(naturalW, naturalH, aspect);
    }
    return { x: 0, y: 0, width: 100, height: 100 };
  }, [
    userTouchedCrop,
    croppedAreaPercent,
    croppedAreaPixels,
    mediaSize,
    imageNaturalSize,
    aspect,
    computeDefaultCropPct,
    cropPercentMatchesAspect,
  ]);

  const pickTextColorFromScreen = async () => {
    type EyeCtor = new () => { open: () => Promise<{ sRGBHex: string }> };
    const Eye = (typeof window !== "undefined" ? (window as unknown as { EyeDropper?: EyeCtor }).EyeDropper : undefined) as
      | EyeCtor
      | undefined;
    if (!Eye) {
      window.alert("Color picking from the screen needs a supported browser (e.g. Chrome or Edge) and a secure (https) page.");
      return;
    }
    try {
      const { sRGBHex } = await new Eye().open();
      setTextColor(sRGBHex);
    } catch {
      /* user cancelled */
    }
  };

  const upload = async () => {
    if (!file) return;
    const trimmedOverlay = overlayText.trim();
    const useTextOverlay = trimmedOverlay.length > 0;
    if (useTextOverlay && (!imageUrl || !croppedAreaPixels)) {
      setError("Adjust the crop frame slightly so the preview can lock in, then try again.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      let draftId: string;
      if (!patternId) {
        const draftRes = await fetch("/api/patterns", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: patternTitle.trim() || "My Pattern" }),
        });
        const draft = await readApiJson<{ error?: string; id?: string }>(draftRes);
        if (!draftRes.ok) throw new Error(draft.error ?? "Could not start upload");
        if (!draft.id) throw new Error("Could not start upload");
        draftId = draft.id;
      } else {
        draftId = patternId;
      }

      const supabase = createSupabaseBrowserClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error("You need to be signed in to upload.");

      /**
       * Always upload the FULL original photo (not the crop). The server applies the saved crop and overlay
       * text at generate time, so resuming from preview can re-frame the photo (e.g. recover a clipped nose)
       * without losing pixels we already threw away.
       */
      const webpBlob: Blob = await encodeImageFileToWebpBlob(file);

      const contentType = webpBlob.type === "image/webp" ? "image/webp" : "image/jpeg";
      const ext = contentType === "image/webp" ? "webp" : "jpg";
      const storagePath = `${user.id}/${draftId}/original.${ext}`;

      const { error: upErr } = await supabase.storage
        .from(STORAGE_BUCKETS.originals)
        .upload(storagePath, webpBlob, { contentType, upsert: true });
      if (upErr) throw new Error(upErr.message ?? "Upload to storage failed");

      const overlayDraft =
        useTextOverlay && trimmedOverlay.length > 0
          ? buildOverlayDraftV1({
              text: trimmedOverlay,
              anchorX: textAnchorX,
              anchorY: textAnchorY,
              typography: textTypography,
              color: textColor,
            })
          : null;

      const { error: updErr } = await supabase
        .from("patterns")
        .update({ original_image_url: storagePath, overlay_draft: overlayDraft })
        .eq("id", draftId);
      if (updErr) throw new Error(updErr.message ?? "Could not attach image to pattern");

      setPatternId(draftId);
      setStep(3);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setBusy(false);
    }
  };

  const generatePreview = async () => {
    if (!patternId) return;
    const cropPct = percentCrop();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/patterns/${patternId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: patternTitle.trim() || "My Pattern",
          crop: cropPct,
          aspectRatio: aspect,
          pricingTier: pricingTierId,
          fabricCount: fabric,
        }),
      });
      const json = await readApiJson<{ error?: string }>(res);
      if (!res.ok) throw new Error(json.error ?? "Could not build preview");
      router.push(`/preview/${patternId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not build preview");
    } finally {
      setBusy(false);
    }
  };

  const { widthIn, heightIn } = finishedSizeInches(stitchWidth, stitchHeightGuess, fabric);

  return (
    <div className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
      <div className="mb-8 flex items-center justify-between gap-4">
        <div>
          <p className="text-xs uppercase tracking-[0.2em] text-muted">Step {step} of 5</p>
          <h1 className="font-serif text-3xl text-ink sm:text-4xl">Create your pattern</h1>
        </div>
        <Link href="/" className="text-sm text-muted hover:text-ink">
          Exit
        </Link>
      </div>

      <div className="rounded-3xl border border-line bg-card/90 p-6 shadow-sm sm:p-8">
        {error ? (
          <p className="mb-4 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">{error}</p>
        ) : null}

        {isLoadingResume ? (
          <div className="flex min-h-52 items-center justify-center text-sm text-muted">Opening your saved pattern…</div>
        ) : (
          <>
        {patternId ? (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-cream/70 px-4 py-3 text-sm">
            <span className="text-ink">
              Editing your existing draft. <span className="text-muted">Build preview will rebuild the same pattern.</span>
            </span>
            <button
              type="button"
              onClick={startFreshFromUpload}
              className="rounded-full border border-line bg-card px-3 py-1 text-xs font-medium text-ink hover:bg-cream-deep/80"
            >
              Start a brand-new pattern instead
            </button>
          </div>
        ) : null}

        {step === 1 && (
          <div className="space-y-6">
            <p className="text-muted">
              For best results, use a clear, well-lit photo with the subject close to the camera.
            </p>
            <label className="flex min-h-[220px] cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-accent-soft/70 bg-cream/60 px-6 py-16 text-center transition hover:border-accent hover:bg-cream">
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={(e) => onSelectFile(e.target.files?.[0] ?? null)}
              />
              <span className="font-medium text-ink">{patternId ? "Tap to replace photo" : "Tap to upload"}</span>
              <span className="mt-2 text-sm text-muted">JPG, PNG, or WEBP · up to 20 MB</span>
            </label>
          </div>
        )}

        {step === 2 && imageUrl && (
          <div className="space-y-6">
            <div>
              <label htmlFor="pattern-title" className="text-sm font-medium text-ink">Name your pattern</label>
              <p className="mt-1 text-xs text-muted">This is how it will appear in My Patterns and on your PDFs.</p>
              <input
                id="pattern-title"
                value={patternTitle}
                maxLength={120}
                onChange={(e) => setPatternTitle(e.target.value)}
                placeholder="e.g. Chester in the Snow"
                className="mt-2 w-full rounded-xl border border-line bg-card px-3 py-2 text-sm text-ink outline-none focus:border-ink"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              {ASPECT_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setAspect(p.value);
                    setCrop({ x: 0, y: 0 });
                    setZoom(1);
                    setCroppedAreaPixels(null);
                    setCroppedAreaPercent(null);
                    setUserTouchedCrop(false);
                    autoCropZoomKeyRef.current = null;
                    setResumeInitialCropPct(null);
                    setCropperBootId((k) => k + 1);
                  }}
                  className={`rounded-full px-4 py-2 text-sm ${
                    aspect === p.value ? "bg-ink text-cream" : "bg-cream-deep/80 text-ink hover:bg-cream-deep"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div
              ref={cropWrapRef}
              onPointerDown={() => setUserTouchedCrop(true)}
              className="relative h-[320px] w-full overflow-hidden rounded-2xl bg-black/5 sm:h-[420px]"
            >
              <Cropper
                key={`${imageUrl}-${cropperBootId}`}
                image={imageUrl}
                crop={crop}
                zoom={zoom}
                minZoom={CROP_MIN_ZOOM}
                maxZoom={CROP_MAX_ZOOM}
                aspect={aspect}
                /**
                 * restrictPosition=false: lets the user zoom below 1 (frame extends past the image edges) and
                 * makes react-easy-crop report croppedArea values OUTSIDE [0, 100]. The server then pads those
                 * out-of-bounds regions with white via extractRequestedCrop, so the user's "fit subject with
                 * margins" framing round-trips intact instead of being silently clamped to the image edges.
                 */
                restrictPosition={false}
                initialCroppedAreaPercentages={resumeInitialCropPct ?? undefined}
                onCropChange={(c) => {
                  setCrop(c);
                  setUserTouchedCrop(true);
                }}
                onZoomChange={(z) => {
                  setZoom(z);
                  setUserTouchedCrop(true);
                }}
                onCropComplete={onCropComplete}
                onMediaLoaded={setMediaSize}
                showGrid={false}
              />
              {/**
                * Crop-frame overlay layer: a transparent wrapper sized exactly to the crop frame
                * (same aspect ratio as the cropper, fit-inside the container, centered). The text
                * overlay positions itself with `left/top: %` against THIS wrapper, so the saved
                * anchorX/Y are in crop-frame coords — the same space the server uses when drawing
                * the overlay onto the cropped image buffer. pointer-events-none on the wrapper
                * keeps cropper drags working everywhere except over the overlay itself.
                */}
              <div className="pointer-events-none absolute inset-0 z-[24] flex items-center justify-center">
                <div
                  ref={cropFrameRef}
                  className="pointer-events-none relative"
                  style={{
                    /**
                     * Sizing trick: set ONLY height: 100% + aspect-ratio + max-width: 100%.
                     * The browser computes width = aspect * height, then if that exceeds the
                     * container width, max-width: 100% caps width and aspect-ratio recomputes
                     * the height. Net effect: the largest rectangle of the requested aspect
                     * that fits inside the container, centered (via the flex parent).
                     */
                    height: "100%",
                    aspectRatio: `${aspect}`,
                    maxWidth: "100%",
                  }}
                >
                  {overlayText.trim().length > 0 ? (
                    <CropTextLiveOverlay
                      text={overlayText}
                      anchorX={textAnchorX}
                      anchorY={textAnchorY}
                      typography={textTypography}
                      color={textColor}
                      dragHandlers={textDragHandlers}
                      frameSize={cropFrameSize}
                    />
                  ) : null}
                </div>
              </div>
            </div>
            <div>
              <label className="text-sm text-muted">Zoom in or out</label>
              <p className="mt-1 text-xs text-muted">
                Drag left to see more of your photo in the frame, right to zoom in tighter. If the subject looks cut off
                on one side, drag the photo inside the frame or zoom out until it fits.
              </p>
              <input
                type="range"
                min={CROP_MIN_ZOOM}
                max={CROP_MAX_ZOOM}
                step={0.01}
                value={zoom}
                onChange={(e) => {
                  setZoom(Number(e.target.value));
                  setUserTouchedCrop(true);
                }}
                className="mt-2 w-full accent-ink"
              />
            </div>

            <div className="rounded-2xl border border-line bg-cream/50 p-4 sm:p-5">
              <h2 className="text-sm font-medium text-ink">Text on your photo (optional)</h2>
              <p className="mt-1 text-xs text-muted">
                Type below — a live preview appears on the crop. Drag the text block to position it; what you see in the
                frame (crop + text) is what we send to the pattern engine.
              </p>
              <div className="mt-4 grid gap-4 text-left sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label htmlFor="stitchmint-overlay-text" className="text-sm text-muted">
                    Text
                  </label>
                  <textarea
                    id="stitchmint-overlay-text"
                    value={overlayText}
                    onChange={(e) => setOverlayText(e.target.value)}
                    maxLength={200}
                    rows={3}
                    placeholder="e.g. Happy Birthday, a name, or a date"
                    className="mt-2 w-full resize-y rounded-xl border border-line bg-card px-3 py-2 text-sm text-ink placeholder:text-muted"
                  />
                </div>
                <div>
                  <p className="text-sm text-muted">Quick position</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setTextAnchorX(50);
                        setTextAnchorY(12);
                      }}
                      className="rounded-full bg-cream-deep/80 px-4 py-2 text-sm text-ink hover:bg-cream-deep"
                    >
                      Top center
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTextAnchorX(50);
                        setTextAnchorY(50);
                      }}
                      className="rounded-full bg-cream-deep/80 px-4 py-2 text-sm text-ink hover:bg-cream-deep"
                    >
                      Center
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTextAnchorX(50);
                        setTextAnchorY(82);
                      }}
                      className="rounded-full bg-cream-deep/80 px-4 py-2 text-sm text-ink hover:bg-cream-deep"
                    >
                      Bottom center
                    </button>
                  </div>
                </div>
                <div>
                  <label htmlFor="stitchmint-font-family" className="text-sm text-muted">
                    Font
                  </label>
                  <select
                    id="stitchmint-font-family"
                    value={textTypography.fontId}
                    onChange={(e) => setTextTypography((t) => ({ ...t, fontId: e.target.value }))}
                    className="mt-2 w-full rounded-xl border border-line bg-card px-3 py-2 text-sm text-ink"
                  >
                    {OVERLAY_FONT_OPTIONS.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="stitchmint-font-weight" className="text-sm text-muted">
                    Weight
                  </label>
                  <select
                    id="stitchmint-font-weight"
                    value={textTypography.fontWeight}
                    onChange={(e) => setTextTypography((t) => ({ ...t, fontWeight: Number(e.target.value) }))}
                    className="mt-2 w-full rounded-xl border border-line bg-card px-3 py-2 text-sm text-ink"
                  >
                    {(
                      [
                        [300, "Light"],
                        [400, "Regular"],
                        [500, "Medium"],
                        [600, "Semibold"],
                        [700, "Bold"],
                        [800, "Extra bold"],
                      ] as const
                    ).map(([w, label]) => (
                      <option key={w} value={w}>
                        {label} ({w})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="stitchmint-font-size-scale" className="text-sm text-muted">
                    Font size — {Math.round(textTypography.sizeScale * 100)}% of auto-fit
                  </label>
                  <input
                    id="stitchmint-font-size-scale"
                    type="range"
                    min={FONT_SIZE_SCALE_MIN}
                    max={FONT_SIZE_SCALE_MAX}
                    step={0.05}
                    value={textTypography.sizeScale}
                    onChange={(e) =>
                      setTextTypography((t) => ({ ...t, sizeScale: Number(e.target.value) }))
                    }
                    className="mt-2 w-full accent-ink"
                  />
                  <p className="mt-1 flex flex-wrap justify-between gap-2 text-xs text-muted">
                    <span>35% (tiny)</span>
                    <button
                      type="button"
                      className="rounded-full border border-line bg-card px-2 py-0.5 text-ink hover:bg-cream-deep/80"
                      onClick={() => setTextTypography((t) => ({ ...t, sizeScale: 1 }))}
                    >
                      Reset to 100%
                    </button>
                    <span>250% (huge)</span>
                  </p>
                </div>
                <div className="sm:col-span-2">
                  <p className="text-sm text-muted">Style</p>
                  <div className="mt-2 flex flex-wrap gap-4">
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-ink">
                      <input
                        type="checkbox"
                        checked={textTypography.italic}
                        onChange={(e) => setTextTypography((t) => ({ ...t, italic: e.target.checked }))}
                        className="rounded border-line accent-ink"
                      />
                      Italic
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-ink">
                      <input
                        type="checkbox"
                        checked={textTypography.underline}
                        onChange={(e) => setTextTypography((t) => ({ ...t, underline: e.target.checked }))}
                        className="rounded border-line accent-ink"
                      />
                      Underline
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-ink">
                      <input
                        type="checkbox"
                        checked={textTypography.outline}
                        onChange={(e) => setTextTypography((t) => ({ ...t, outline: e.target.checked }))}
                        className="rounded border-line accent-ink"
                      />
                      Outline
                    </label>
                  </div>
                  <p className="mt-1 text-xs text-muted">
                    Outline adds a thin contrasting edge — useful when your text sits over a busy or similar-colored area.
                  </p>
                </div>
                <div className="sm:col-span-2">
                  <p className="text-sm text-muted">Color</p>
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <input
                      type="color"
                      value={hexForColorInput(textColor)}
                      onChange={(e) => setTextColor(e.target.value)}
                      className="h-10 w-14 cursor-pointer rounded-lg border border-line bg-card p-1"
                      aria-label="Text color"
                    />
                    <button
                      type="button"
                      onClick={() => void pickTextColorFromScreen()}
                      className="rounded-full border border-line bg-card px-4 py-2 text-xs font-medium text-ink hover:bg-cream-deep/80"
                    >
                      Eyedropper (screen)
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-muted">
                    Eyedropper: supported in Chrome and Edge on https — samples any pixel on screen after you click.
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:justify-between">
              <button type="button" className="rounded-full px-5 py-3 text-sm text-muted hover:bg-cream-deep/80" onClick={() => setStep(1)}>
                Back
              </button>
              <button
                type="button"
                disabled={busy || (overlayText.trim().length > 0 && !croppedAreaPixels)}
                onClick={upload}
                className="rounded-full bg-ink px-6 py-3 text-sm font-medium text-cream shadow disabled:opacity-50"
              >
                {busy ? "Uploading…" : "Continue"}
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-4">
            <p className="text-muted">
              Choose your pattern tier. This is what you will pay when you unlock the full chart. Sizes below are rough guides
              for 14-count Aida — your exact inches are shown on the next step after you pick fabric.
            </p>
            <div className="grid gap-3 sm:grid-cols-1">
              {PRICING_TIERS.map((tier) => (
                <button
                  key={tier.id}
                  type="button"
                  onClick={() => setPricingTierId(tier.id)}
                  className={`rounded-2xl border px-4 py-4 text-left transition ${
                    pricingTierId === tier.id
                      ? "border-ink bg-cream shadow-sm ring-1 ring-ink/10"
                      : tier.featured
                        ? "border-accent-soft/80 bg-cream/50 hover:border-accent-soft"
                        : "border-line bg-cream/40 hover:border-accent-soft"
                  }`}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-medium text-ink">{tier.name}</p>
                    <p className="font-serif text-lg text-ink">{tier.priceLabel}</p>
                  </div>
                  {tier.featured ? (
                    <p className="mt-1 text-xs font-medium uppercase tracking-wide text-accent-soft">Most popular</p>
                  ) : null}
                  <p className="mt-2 text-sm text-muted">{tier.description}</p>
                  <div className="mt-3">
                    <StitchSimulationExample
                      aspect={aspect}
                      fabricCount={fabric}
                      tier={tier}
                      title={overlayText.trim().slice(0, 28) || "Your title"}
                    />
                  </div>
                  <dl className="mt-3 space-y-2 rounded-xl border border-line/80 bg-cream/60 px-3 py-3 text-xs">
                    {tierCardFacts(tier, fabric, aspect).map((fact) => (
                      <div key={fact.label}>
                        <dt className="font-medium text-ink">{fact.label}</dt>
                        <dd className="mt-0.5 text-muted">{fact.value}</dd>
                      </div>
                    ))}
                  </dl>
                  <ul className="mt-3 list-inside list-disc space-y-1 text-xs text-muted">
                    {tier.features.map((f) => (
                      <li key={f}>{f}</li>
                    ))}
                  </ul>
                </button>
              ))}
            </div>
            <div className="flex justify-between pt-4">
              <button type="button" className="rounded-full px-5 py-3 text-sm text-muted hover:bg-cream-deep/80" onClick={() => setStep(2)}>
                Back
              </button>
              <button type="button" className="rounded-full bg-ink px-6 py-3 text-sm text-cream" onClick={() => setStep(4)}>
                Continue
              </button>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <p className="text-muted">Choose your fabric. We will show the finished size.</p>
            <div className="grid gap-3">
              {FABRIC_COUNTS.map((f) => (
                <button
                  key={f.count}
                  type="button"
                  onClick={() => setFabric(f.count)}
                  className={`rounded-2xl border px-4 py-4 text-left ${
                    fabric === f.count ? "border-ink bg-cream shadow-sm" : "border-line bg-cream/40 hover:border-accent-soft"
                  }`}
                >
                  <p className="font-medium text-ink">{f.label}</p>
                  <p className="mt-1 text-sm text-muted">
                    About {widthIn.toFixed(2)} × {heightIn.toFixed(2)} in · {inchesToCm(widthIn).toFixed(1)} ×{" "}
                    {inchesToCm(heightIn).toFixed(1)} cm
                  </p>
                </button>
              ))}
            </div>
            <div className="flex justify-between pt-4">
              <button type="button" className="rounded-full px-5 py-3 text-sm text-muted hover:bg-cream-deep/80" onClick={() => setStep(3)}>
                Back
              </button>
              <button type="button" className="rounded-full bg-ink px-6 py-3 text-sm text-cream" onClick={() => setStep(5)}>
                Continue
              </button>
            </div>
          </div>
        )}

        {step === 5 && (
          <div className="space-y-4">
            <p className="text-muted">We will stitch your preview quietly on our servers. This can take a moment.</p>
            <ul className="space-y-2 rounded-2xl border border-line bg-cream/50 px-4 py-4 text-sm text-muted">
              <li>
                <span className="text-ink">Tier:</span> {PRICING_TIERS.find((t) => t.id === pricingTierId)?.name} (
                {PRICING_TIERS.find((t) => t.id === pricingTierId)?.priceLabel})
              </li>
              <li>
                <span className="text-ink">Chart width:</span> {stitchWidth} stitches
              </li>
              <li>
                <span className="text-ink">Fabric:</span> {fabric}-count Aida
              </li>
            </ul>
            <div className="flex justify-between pt-4">
              <button type="button" className="rounded-full px-5 py-3 text-sm text-muted hover:bg-cream-deep/80" onClick={() => setStep(4)}>
                Back
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={generatePreview}
                className="rounded-full bg-ink px-6 py-3 text-sm font-medium text-cream shadow disabled:opacity-50"
              >
                {busy ? "Stitching preview…" : "Build preview"}
              </button>
            </div>
          </div>
        )}
          </>
        )}
      </div>
    </div>
  );
}
