import type { ImageProcessor, ImageTransformOptions, ImageTransformResult } from "../../ports/index.js";

type PhotonModule = typeof import("@cf-wasm/photon/node");

let photonPromise: Promise<PhotonModule> | null = null;

async function loadPhoton(): Promise<PhotonModule> {
  if (!photonPromise) {
    photonPromise = import("@cf-wasm/photon/node");
  }
  return photonPromise;
}

export class WasmImageProcessor implements ImageProcessor {
  readonly available = true;

  async resize(
    input: Uint8Array,
    contentType: string,
    options: ImageTransformOptions
  ): Promise<ImageTransformResult | null> {
    if (
      contentType !== "image/jpeg" &&
      contentType !== "image/png" &&
      contentType !== "image/webp"
    ) {
      return null;
    }

    try {
      const photon = await loadPhoton();
      const source = photon.PhotonImage.new_from_byteslice(input);
      try {
        const srcW = source.get_width();
        const srcH = source.get_height();
        if (srcW <= 0 || srcH <= 0) return null;

        let targetW = srcW;
        let targetH = srcH;
        const maxW = options.maxWidth;
        const maxH = options.maxHeight ?? options.maxWidth;

        if (targetW > maxW || targetH > maxH) {
          const ratio = Math.min(maxW / targetW, maxH / targetH);
          targetW = Math.max(1, Math.round(targetW * ratio));
          targetH = Math.max(1, Math.round(targetH * ratio));
        }

        const resized =
          targetW !== srcW || targetH !== srcH
            ? photon.resize(source, targetW, targetH, photon.SamplingFilter.Lanczos3)
            : null;
        const img = resized ?? source;

        try {
          const format = options.format ?? "image/webp";
          const data =
            format === "image/jpeg"
              ? img.get_bytes_jpeg(Math.min(100, Math.max(1, Math.round(options.quality ?? 82))))
              : img.get_bytes_webp();
          return {
            data: new Uint8Array(data),
            contentType: format,
            width: img.get_width(),
            height: img.get_height(),
          };
        } finally {
          resized?.free();
        }
      } finally {
        source.free();
      }
    } catch {
      return null;
    }
  }
}
