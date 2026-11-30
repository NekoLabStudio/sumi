import Foundation
import JPEGTurbo
import PNGCodec
import WebP
#if canImport(CoreGraphics) && canImport(ImageIO)
import CoreGraphics
import ImageIO
#endif

enum ImageEncoder {
    static func isSupportedImage(_ url: URL) -> Bool {
        let ext = url.pathExtension.lowercased()
        if ["jpg", "jpeg", "png", "webp"].contains(ext) {
            return true
        }
        #if canImport(CoreGraphics) && canImport(ImageIO)
        return ext == "avif"
        #else
        return false
        #endif
    }

    @discardableResult
    static func optimizeImage(at url: URL, options: ImageOptimizationOptions) throws -> Bool {
        let original = try Data(contentsOf: url)
        guard let encoded = try encodeOptimizedImage(url: url, original: original, options: options) else {
            return false
        }
        if encoded.count < original.count {
            try encoded.write(to: url, options: .atomic)
        }
        return true
    }

    static func optimizedImageData(from url: URL, options: ImageOptimizationOptions) throws -> Data {
        let original = try Data(contentsOf: url)
        guard let encoded = try encodeOptimizedImage(url: url, original: original, options: options) else {
            return original
        }
        return encoded.count < original.count ? encoded : original
    }

    private static func encodeOptimizedImage(url: URL, original: Data, options: ImageOptimizationOptions) throws -> Data? {
        if let data = try? RasterImageEncoder.encodeOptimizedImage(at: url, original: original, options: options) {
            return data
        }
        #if canImport(CoreGraphics) && canImport(ImageIO)
        return try PlatformImageEncoder.encodeImage(
            source: url,
            maxWidth: options.maxWidth,
            maxHeight: options.maxHeight,
            quality: Double(options.quality) / 100.0,
            forceJPEG: false
        )
        #else
        return nil
        #endif
    }

    static func dimensions(of url: URL) throws -> ImageDimensions? {
        if let dimensions = try? RasterImageEncoder.dimensions(of: url) {
            return dimensions
        }
        #if canImport(CoreGraphics) && canImport(ImageIO)
        return PlatformImageEncoder.dimensions(of: url)
        #else
        return nil
        #endif
    }

    static func webpDimensions(in data: Data) -> ImageDimensions? {
        WebPHeader.dimensions(in: data)
    }

    static func prepareForSyndication(source: URL, limit: MediaLimit) throws -> PreparedMedia? {
        let maxDimension = limit.maxDimension ?? 4096
        if let scaled = try? RasterImageEncoder.decodeScaled(source: source, maxWidth: maxDimension, maxHeight: maxDimension) {
            let rgb = TurboJPEGImageEncoder.flattenToRGB(scaled)
            for quality in [88, 82, 76, 70, 64, 58, 52, 46, 40] {
                if let data = try? TurboJPEGImageEncoder.encodeRGB(width: scaled.width, height: scaled.height, rgb: rgb, quality: quality),
                   data.count <= limit.maxBytes {
                    let url = FileManager.default.temporaryDirectory.appendingPathComponent("sumi-media-\(UUID().uuidString).jpg")
                    try data.write(to: url, options: .atomic)
                    return PreparedMedia(path: url, bytes: data, mimeType: "image/jpeg", filename: url.lastPathComponent, generated: true)
                }
            }
        }
        #if canImport(CoreGraphics) && canImport(ImageIO)
        if let rendered = PlatformImageEncoder.prepareRenderedImage(source: source, maxWidth: maxDimension, maxHeight: maxDimension, forceOpaque: true) {
            for quality in [0.88, 0.82, 0.76, 0.70, 0.64, 0.58, 0.52, 0.46, 0.40] {
                guard let data = PlatformImageEncoder.encodeRenderedImage(rendered, outputType: "public.jpeg" as CFString, quality: quality) else {
                    return nil
                }
                if data.count <= limit.maxBytes {
                    let url = FileManager.default.temporaryDirectory.appendingPathComponent("sumi-media-\(UUID().uuidString).jpg")
                    try data.write(to: url, options: .atomic)
                    return PreparedMedia(path: url, bytes: data, mimeType: "image/jpeg", filename: url.lastPathComponent, generated: true)
                }
            }
        }
        return nil
        #else
        _ = source
        _ = limit
        return nil
        #endif
    }
}

private struct RGBAPixel {
    var r: UInt8
    var g: UInt8
    var b: UInt8
    var a: UInt8
}

private struct DecodedImage {
    var width: Int
    var height: Int
    var pixels: [RGBAPixel]

    func scaledToFit(maxWidth: Int, maxHeight: Int) -> DecodedImage {
        let scale = min(1.0, Double(maxWidth) / Double(width), Double(maxHeight) / Double(height))
        let outputWidth = max(1, Int(Double(width) * scale))
        let outputHeight = max(1, Int(Double(height) * scale))
        guard outputWidth != width || outputHeight != height else { return self }

        var output: [RGBAPixel] = []
        output.reserveCapacity(outputWidth * outputHeight)
        for y in 0..<outputHeight {
            let sourceY = (Double(y) + 0.5) * Double(height) / Double(outputHeight) - 0.5
            for x in 0..<outputWidth {
                let sourceX = (Double(x) + 0.5) * Double(width) / Double(outputWidth) - 0.5
                output.append(interpolatedPixel(x: sourceX, y: sourceY))
            }
        }
        return DecodedImage(width: outputWidth, height: outputHeight, pixels: output)
    }

    func oriented(_ orientation: Int?) -> DecodedImage {
        guard let orientation, orientation != 1 else { return self }
        let swapsAxes = [5, 6, 7, 8].contains(orientation)
        let outputWidth = swapsAxes ? height : width
        let outputHeight = swapsAxes ? width : height
        var output = Array(repeating: RGBAPixel(r: 0, g: 0, b: 0, a: 0), count: outputWidth * outputHeight)

        for y in 0..<height {
            for x in 0..<width {
                let destination: (x: Int, y: Int)
                switch orientation {
                case 2:
                    destination = (width - 1 - x, y)
                case 3:
                    destination = (width - 1 - x, height - 1 - y)
                case 4:
                    destination = (x, height - 1 - y)
                case 5:
                    destination = (y, x)
                case 6:
                    destination = (height - 1 - y, x)
                case 7:
                    destination = (height - 1 - y, width - 1 - x)
                case 8:
                    destination = (y, width - 1 - x)
                default:
                    destination = (x, y)
                }
                output[destination.y * outputWidth + destination.x] = pixels[y * width + x]
            }
        }
        return DecodedImage(width: outputWidth, height: outputHeight, pixels: output)
    }

    private func interpolatedPixel(x: Double, y: Double) -> RGBAPixel {
        let x0 = max(0, min(width - 1, Int(floor(x))))
        let y0 = max(0, min(height - 1, Int(floor(y))))
        let x1 = max(0, min(width - 1, x0 + 1))
        let y1 = max(0, min(height - 1, y0 + 1))
        let tx = max(0.0, min(1.0, x - Double(x0)))
        let ty = max(0.0, min(1.0, y - Double(y0)))

        let topLeft = pixels[y0 * width + x0]
        let topRight = pixels[y0 * width + x1]
        let bottomLeft = pixels[y1 * width + x0]
        let bottomRight = pixels[y1 * width + x1]

        return RGBAPixel(
            r: interpolate(topLeft.r, topRight.r, bottomLeft.r, bottomRight.r, tx: tx, ty: ty),
            g: interpolate(topLeft.g, topRight.g, bottomLeft.g, bottomRight.g, tx: tx, ty: ty),
            b: interpolate(topLeft.b, topRight.b, bottomLeft.b, bottomRight.b, tx: tx, ty: ty),
            a: interpolate(topLeft.a, topRight.a, bottomLeft.a, bottomRight.a, tx: tx, ty: ty)
        )
    }

    private func interpolate(_ topLeft: UInt8, _ topRight: UInt8, _ bottomLeft: UInt8, _ bottomRight: UInt8, tx: Double, ty: Double) -> UInt8 {
        let top = Double(topLeft) * (1.0 - tx) + Double(topRight) * tx
        let bottom = Double(bottomLeft) * (1.0 - tx) + Double(bottomRight) * tx
        return UInt8(max(0, min(255, Int((top * (1.0 - ty) + bottom * ty).rounded()))))
    }
}

private func rgbaBytes(of image: DecodedImage) -> [UInt8] {
    var rgba: [UInt8] = []
    rgba.reserveCapacity(image.pixels.count * 4)
    for pixel in image.pixels {
        rgba.append(pixel.r)
        rgba.append(pixel.g)
        rgba.append(pixel.b)
        rgba.append(pixel.a)
    }
    return rgba
}

private func rgbaPixels(from rgba: [UInt8], width: Int, height: Int) -> [RGBAPixel] {
    var pixels: [RGBAPixel] = []
    pixels.reserveCapacity(width * height)
    for index in stride(from: 0, to: rgba.count, by: 4) {
        pixels.append(RGBAPixel(
            r: rgba[index],
            g: rgba[index + 1],
            b: rgba[index + 2],
            a: rgba[index + 3]
        ))
    }
    return pixels
}

private enum RasterImageEncoder {
    static func encodeOptimizedImage(at url: URL, original: Foundation.Data, options: ImageOptimizationOptions) throws -> Foundation.Data? {
        let ext = url.pathExtension.lowercased()
        if ext == "jpg" || ext == "jpeg" {
            return try TurboJPEGImageEncoder.encodeJPEG(bytes: [UInt8](original), maxWidth: options.maxWidth, maxHeight: options.maxHeight, quality: options.quality)
        }
        if ext == "png" {
            return try encodePNG(bytes: [UInt8](original), maxWidth: options.maxWidth, maxHeight: options.maxHeight)
        }
        if ext == "webp" {
            return try encodeWebP(bytes: [UInt8](original), maxWidth: options.maxWidth, maxHeight: options.maxHeight, quality: options.quality)
        }
        return nil
    }

    static func dimensions(of url: URL) throws -> ImageDimensions? {
        let ext = url.pathExtension.lowercased()
        if ext == "jpg" || ext == "jpeg" {
            return try TurboJPEGImageEncoder.dimensions(of: url)
        }
        if ext == "png" {
            if let header = readHeaderBytes(from: url, count: 24),
               let dimensions = pngHeaderDimensions(in: header) {
                return dimensions
            }
            let dimensions = try PNGCodec.dimensions(of: [UInt8](Foundation.Data(contentsOf: url)))
            return ImageDimensions(width: dimensions.width, height: dimensions.height)
        }
        if ext == "webp" {
            if let header = readHeaderBytes(from: url, count: 64),
               let dimensions = WebPHeader.dimensions(in: header) {
                return dimensions
            }
            return try decodeWebP(url).map { ImageDimensions(width: $0.width, height: $0.height) }
        }
        return nil
    }

    static func decodeScaled(source: URL, maxWidth: Int, maxHeight: Int) throws -> DecodedImage? {
        let ext = source.pathExtension.lowercased()
        let decoded: DecodedImage?
        if ext == "jpg" || ext == "jpeg" {
            decoded = try TurboJPEGImageEncoder.decode(source)
        } else if ext == "png" {
            decoded = try decodePNG(source)
        } else if ext == "webp" {
            decoded = try decodeWebP(source)
        } else {
            return nil
        }
        return decoded?.scaledToFit(maxWidth: maxWidth, maxHeight: maxHeight)
    }

    private static func readHeaderBytes(from url: URL, count: Int) -> Foundation.Data? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        return try? handle.read(upToCount: count)
    }

    private static func pngHeaderDimensions(in data: Foundation.Data) -> ImageDimensions? {
        data.withUnsafeBytes { rawBuffer in
            let bytes = rawBuffer.bindMemory(to: UInt8.self)
            guard bytes.count >= 24,
                  bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47,
                  bytes[4] == 0x0D, bytes[5] == 0x0A, bytes[6] == 0x1A, bytes[7] == 0x0A,
                  bytes[12] == 0x49, bytes[13] == 0x48, bytes[14] == 0x44, bytes[15] == 0x52 else {
                return nil
            }
            let width = Int(bytes[16]) << 24 | Int(bytes[17]) << 16 | Int(bytes[18]) << 8 | Int(bytes[19])
            let height = Int(bytes[20]) << 24 | Int(bytes[21]) << 16 | Int(bytes[22]) << 8 | Int(bytes[23])
            guard width > 0, height > 0 else { return nil }
            return ImageDimensions(width: width, height: height)
        }
    }

    private static func encodePNG(bytes: [UInt8], maxWidth: Int, maxHeight: Int) throws -> Foundation.Data? {
        guard let image = try decodePNG(bytes: bytes)?.scaledToFit(maxWidth: maxWidth, maxHeight: maxHeight) else {
            return nil
        }
        return Foundation.Data(try PNGCodec.encodeRGBA(width: image.width, height: image.height, rgba: rgbaBytes(of: image)))
    }

    private static func encodeWebP(bytes: [UInt8], maxWidth: Int, maxHeight: Int, quality: Int) throws -> Foundation.Data? {
        guard let image = try decodeWebP(bytes: bytes)?.scaledToFit(maxWidth: maxWidth, maxHeight: maxHeight) else {
            return nil
        }
        let webp = WebP(width: image.width, height: image.height, rgba: rgbaBytes(of: image))
        return Foundation.Data(try webp.encode(quality: Float(max(1, min(100, quality)))))
    }

    private static func decodePNG(_ url: URL) throws -> DecodedImage? {
        try decodePNG(bytes: [UInt8](Foundation.Data(contentsOf: url)))
    }

    private static func decodePNG(bytes: [UInt8]) throws -> DecodedImage? {
        let image = try PNGCodec.decode(bytes)
        return DecodedImage(
            width: image.width,
            height: image.height,
            pixels: rgbaPixels(from: image.rgba, width: image.width, height: image.height)
        )
    }

    private static func decodeWebP(_ url: URL) throws -> DecodedImage? {
        try decodeWebP(bytes: [UInt8](Foundation.Data(contentsOf: url)))
    }

    private static func decodeWebP(bytes: [UInt8]) throws -> DecodedImage? {
        let image = try WebP.decode(bytes)
        return DecodedImage(
            width: image.width,
            height: image.height,
            pixels: rgbaPixels(from: image.rgba, width: image.width, height: image.height)
        )
    }
}

private enum WebPHeader {
    static func dimensions(in data: Foundation.Data) -> ImageDimensions? {
        data.withUnsafeBytes { rawBuffer in
            let bytes = rawBuffer.bindMemory(to: UInt8.self)
            guard bytes.count >= 25,
                  bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
                  bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 else {
                return nil
            }
            let c0 = bytes[12], c1 = bytes[13], c2 = bytes[14], c3 = bytes[15]
            if c0 == 0x56, c1 == 0x50, c2 == 0x38, c3 == 0x20 {
                // VP8 lossy bitstream
                guard bytes.count >= 30,
                      (bytes[20] & 0x01) == 0,
                      bytes[23] == 0x9D, bytes[24] == 0x01, bytes[25] == 0x2A else {
                    return nil
                }
                let width = (Int(bytes[26]) | (Int(bytes[27]) << 8)) & 0x3FFF
                let height = (Int(bytes[28]) | (Int(bytes[29]) << 8)) & 0x3FFF
                guard width > 0, height > 0 else { return nil }
                return ImageDimensions(width: width, height: height)
            }
            if c0 == 0x56, c1 == 0x50, c2 == 0x38, c3 == 0x4C {
                // VP8L lossless bitstream
                guard bytes.count >= 25, bytes[20] == 0x2F else { return nil }
                let bits = UInt32(bytes[21])
                    | (UInt32(bytes[22]) << 8)
                    | (UInt32(bytes[23]) << 16)
                    | (UInt32(bytes[24]) << 24)
                let width = Int(bits & 0x3FFF) + 1
                let height = Int((bits >> 14) & 0x3FFF) + 1
                return ImageDimensions(width: width, height: height)
            }
            if c0 == 0x56, c1 == 0x50, c2 == 0x38, c3 == 0x58 {
                // VP8X extended container
                guard bytes.count >= 30 else { return nil }
                let width = (Int(bytes[24]) | (Int(bytes[25]) << 8) | (Int(bytes[26]) << 16)) + 1
                let height = (Int(bytes[27]) | (Int(bytes[28]) << 8) | (Int(bytes[29]) << 16)) + 1
                return ImageDimensions(width: width, height: height)
            }
            return nil
        }
    }
}

private enum TurboJPEGImageEncoder {
    static func dimensions(of url: URL) throws -> ImageDimensions? {
        let bytes = [UInt8](try Foundation.Data(contentsOf: url))
        let dimensions = try JPEGTurbo.dimensions(of: bytes)
        if let orientation = JPEGMetadataReader.orientation(in: bytes),
           [5, 6, 7, 8].contains(orientation) {
            return ImageDimensions(width: dimensions.height, height: dimensions.width)
        }
        return ImageDimensions(width: dimensions.width, height: dimensions.height)
    }

    static func encodeJPEG(bytes: [UInt8], maxWidth: Int, maxHeight: Int, quality: Int) throws -> Foundation.Data? {
        guard let image = try decode(bytes: bytes)?.scaledToFit(maxWidth: maxWidth, maxHeight: maxHeight) else {
            return nil
        }
        return try encodeRGB(width: image.width, height: image.height, rgb: flattenToRGB(image), quality: quality)
    }

    static func decode(_ url: URL) throws -> DecodedImage? {
        try decode(bytes: [UInt8](try Foundation.Data(contentsOf: url)))
    }

    static func decode(bytes: [UInt8]) throws -> DecodedImage? {
        let image = try JPEGTurbo.decode(bytes)
        guard image.rgba.count == image.width * image.height * 4 else {
            throw JPEGTurboError.invalidPixelBuffer
        }
        return DecodedImage(
            width: image.width,
            height: image.height,
            pixels: rgbaPixels(from: image.rgba, width: image.width, height: image.height)
        ).oriented(JPEGMetadataReader.orientation(in: bytes))
    }

    static func flattenToRGB(_ image: DecodedImage) -> [UInt8] {
        var rgb: [UInt8] = []
        rgb.reserveCapacity(image.width * image.height * 3)
        for pixel in image.pixels {
            if pixel.a == 255 {
                rgb.append(pixel.r)
                rgb.append(pixel.g)
                rgb.append(pixel.b)
            } else if pixel.a == 0 {
                rgb.append(255)
                rgb.append(255)
                rgb.append(255)
            } else {
                let alpha = Double(pixel.a) / 255.0
                let invAlpha = 255.0 * (1.0 - alpha)
                rgb.append(UInt8((Double(pixel.r) * alpha + invAlpha).rounded()))
                rgb.append(UInt8((Double(pixel.g) * alpha + invAlpha).rounded()))
                rgb.append(UInt8((Double(pixel.b) * alpha + invAlpha).rounded()))
            }
        }
        return rgb
    }

    static func encodeRGB(width: Int, height: Int, rgb: [UInt8], quality: Int) throws -> Foundation.Data {
        Foundation.Data(try JPEGTurbo.encodeRGB(width: width, height: height, rgb: rgb, quality: quality))
    }
}

private enum JPEGMetadataReader {
    private static let startOfImage: UInt8 = 0xD8
    private static let startOfScan: UInt8 = 0xDA
    private static let endOfImage: UInt8 = 0xD9

    private static let standaloneMarkers: Set<UInt8> = [0x01, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7]

    static func orientation(in bytes: [UInt8]) -> Int? {
        guard bytes.count >= 4,
              bytes[0] == 0xFF,
              bytes[1] == startOfImage else {
            return nil
        }

        var index = 2
        while index < bytes.count {
            while index < bytes.count, bytes[index] == 0xFF {
                index += 1
            }
            guard index < bytes.count else { return nil }

            let marker = bytes[index]
            index += 1

            if marker == endOfImage || marker == startOfScan {
                return nil
            }
            if standaloneMarkers.contains(marker) {
                continue
            }
            guard index + 1 < bytes.count else { return nil }
            let segmentLength = Int(bytes[index]) << 8 | Int(bytes[index + 1])
            guard segmentLength >= 2 else { return nil }
            let segmentStart = index + 2
            let segmentEnd = segmentStart + segmentLength - 2
            guard segmentEnd <= bytes.count else { return nil }

            if marker == 0xE1, let orientation = exifOrientation(in: bytes, start: segmentStart, end: segmentEnd) {
                return orientation
            }

            index = segmentEnd
        }
        return nil
    }

    private static func exifOrientation(in bytes: [UInt8], start: Int, end: Int) -> Int? {
        let signature = [UInt8]("Exif\0\0".utf8)
        guard end - start >= signature.count + 8,
              bytes[start..<(start + signature.count)].elementsEqual(signature) else {
            return nil
        }
        let tiffStart = start + signature.count
        let littleEndian: Bool
        if bytes[tiffStart] == 0x49, bytes[tiffStart + 1] == 0x49 {
            littleEndian = true
        } else if bytes[tiffStart] == 0x4D, bytes[tiffStart + 1] == 0x4D {
            littleEndian = false
        } else {
            return nil
        }
        guard readUInt16(bytes, at: tiffStart + 2, end: end, littleEndian: littleEndian) == 42,
              let ifdOffset = readUInt32(bytes, at: tiffStart + 4, end: end, littleEndian: littleEndian) else {
            return nil
        }
        let ifdStart = tiffStart + Int(ifdOffset)
        guard let entryCount = readUInt16(bytes, at: ifdStart, end: end, littleEndian: littleEndian) else {
            return nil
        }
        for entryIndex in 0..<Int(entryCount) {
            let entry = ifdStart + 2 + entryIndex * 12
            guard entry + 12 <= end,
                  let tag = readUInt16(bytes, at: entry, end: end, littleEndian: littleEndian),
                  let type = readUInt16(bytes, at: entry + 2, end: end, littleEndian: littleEndian),
                  let count = readUInt32(bytes, at: entry + 4, end: end, littleEndian: littleEndian),
                  tag == 0x0112,
                  type == 3,
                  count >= 1 else {
                continue
            }
            return readUInt16(bytes, at: entry + 8, end: end, littleEndian: littleEndian).map(Int.init)
        }
        return nil
    }

    private static func readUInt16(_ bytes: [UInt8], at index: Int, end: Int, littleEndian: Bool) -> UInt16? {
        guard index >= 0, index + 1 < end else { return nil }
        if littleEndian {
            return UInt16(bytes[index]) | UInt16(bytes[index + 1]) << 8
        }
        return UInt16(bytes[index]) << 8 | UInt16(bytes[index + 1])
    }

    private static func readUInt32(_ bytes: [UInt8], at index: Int, end: Int, littleEndian: Bool) -> UInt32? {
        guard index >= 0, index + 3 < end else { return nil }
        if littleEndian {
            return UInt32(bytes[index]) |
                UInt32(bytes[index + 1]) << 8 |
                UInt32(bytes[index + 2]) << 16 |
                UInt32(bytes[index + 3]) << 24
        }
        return UInt32(bytes[index]) << 24 |
            UInt32(bytes[index + 1]) << 16 |
            UInt32(bytes[index + 2]) << 8 |
            UInt32(bytes[index + 3])
    }
}

#if canImport(CoreGraphics) && canImport(ImageIO)
private enum PlatformImageEncoder {
    static func dimensions(of url: URL) -> ImageDimensions? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int else {
            return nil
        }
        return ImageDimensions(width: width, height: height)
    }

    static func encodeImage(source url: URL, maxWidth: Int, maxHeight: Int, quality: Double, forceJPEG: Bool) throws -> Foundation.Data? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCache: false] as CFDictionary),
              let sourceType = CGImageSourceGetType(source) else {
            return nil
        }
        let outputType = forceJPEG ? "public.jpeg" as CFString : sourceType
        let scale = min(1.0, Double(maxWidth) / Double(image.width), Double(maxHeight) / Double(image.height))
        let outputWidth = max(1, Int(Double(image.width) * scale))
        let outputHeight = max(1, Int(Double(image.height) * scale))
        guard let rendered = render(image: image, width: outputWidth, height: outputHeight, forceOpaque: forceJPEG || outputType as String == "public.jpeg") else {
            return nil
        }
        return encodeRenderedImage(rendered, outputType: outputType, quality: quality)
    }

    static func prepareRenderedImage(source url: URL, maxWidth: Int, maxHeight: Int, forceOpaque: Bool) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCache: false] as CFDictionary) else {
            return nil
        }
        let scale = min(1.0, Double(maxWidth) / Double(image.width), Double(maxHeight) / Double(image.height))
        let outputWidth = max(1, Int(Double(image.width) * scale))
        let outputHeight = max(1, Int(Double(image.height) * scale))
        return render(image: image, width: outputWidth, height: outputHeight, forceOpaque: forceOpaque)
    }

    static func encodeRenderedImage(_ rendered: CGImage, outputType: CFString, quality: Double) -> Foundation.Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, outputType, 1, nil) else {
            return nil
        }
        var properties: [CFString: Any] = [:]
        if outputType as String == "public.jpeg" {
            properties[kCGImageDestinationLossyCompressionQuality] = max(0.0, min(1.0, quality))
        }
        CGImageDestinationAddImage(destination, rendered, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            return nil
        }
        return data as Foundation.Data
    }

    private static func render(image: CGImage, width: Int, height: Int, forceOpaque: Bool) -> CGImage? {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let alphaInfo: CGImageAlphaInfo = forceOpaque ? .noneSkipLast : .premultipliedLast
        guard let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: alphaInfo.rawValue
        ) else {
            return nil
        }
        context.interpolationQuality = .high
        if forceOpaque {
            context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return context.makeImage()
    }
}
#endif
