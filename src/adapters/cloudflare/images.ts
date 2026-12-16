import type { ImagesBinding } from "../../env.js";
import type { ImageProcessor, ImageTransformOptions, ImageTransformResult } from "../../ports/index.js";

export class CloudflareImageProcessor implements ImageProcessor {
  readonly available: boolean;

  constructor(private readonly binding?: ImagesBinding) {
    this.available = Boolean(binding);
  }

  async resize(
    input: Uint8Array,
    _contentType: string,
    options: ImageTransformOptions
  ): Promise<ImageTransformResult | null> {
    if (!this.binding) return null;
    const format = options.format ?? "image/webp";
    const quality = options.quality ?? 82;
    const buf = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer;
    const transformed = await this.binding
      .input(buf)
      .transform({
        width: options.maxWidth,
        ...(options.maxHeight ? { height: options.maxHeight } : {}),
        fit: "scale-down",
      })
      .output({ format, quality });
    const response = transformed.response();
    const out = new Uint8Array(await response.arrayBuffer());
    return {
      data: out,
      contentType: format,
    };
  }
}
