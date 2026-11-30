import Foundation

enum BLAKE3 {
    private static let blockLength = 64
    private static let chunkLength = 1024
    private static let outputLength = 32

    private static let chunkStart: UInt32 = 1 << 0
    private static let chunkEnd: UInt32 = 1 << 1
    private static let parent: UInt32 = 1 << 2
    private static let root: UInt32 = 1 << 3

    private static let iv = Words8(
        w0: 0x6A09E667, w1: 0xBB67AE85, w2: 0x3C6EF372, w3: 0xA54FF53A,
        w4: 0x510E527F, w5: 0x9B05688C, w6: 0x1F83D9AB, w7: 0x5BE0CD19
    )

    private static let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

    static func hash(_ data: Data) -> Data {
        data.withUnsafeBytes { rawBuffer in
            let bytes = rawBuffer.bindMemory(to: UInt8.self)
            let count = bytes.count
            let chunkCount = max(1, (count + chunkLength - 1) / chunkLength)
            var stack: [Words8] = []
            stack.reserveCapacity(64)
            var currentOutput: Output?

            for chunkIndex in 0..<chunkCount {
                let start = chunkIndex * chunkLength
                let end = min(start + chunkLength, count)
                let output = chunkOutput(
                    base: bytes.baseAddress,
                    start: start,
                    length: end - start,
                    chunkCounter: UInt64(chunkIndex)
                )
                if chunkIndex == chunkCount - 1 {
                    currentOutput = output
                } else {
                    addChunkChainingValue(output.chainingValue(), totalChunks: UInt64(chunkIndex + 1), stack: &stack)
                }
            }

            var output = currentOutput ?? chunkOutput(base: nil, start: 0, length: 0, chunkCounter: 0)
            while let left = stack.popLast() {
                output = parentOutput(left: left, right: output.chainingValue())
            }
            return output.rootBytes()
        }
    }

    static func hex(_ data: Data) -> String {
        let digest = hash(data)
        var chars: [UInt8] = []
        chars.reserveCapacity(digest.count * 2)
        for byte in digest {
            chars.append(hexDigits[Int(byte >> 4)])
            chars.append(hexDigits[Int(byte & 0x0f)])
        }
        return String(decoding: chars, as: UTF8.self)
    }

    private static func addChunkChainingValue(_ cv: Words8, totalChunks: UInt64, stack: inout [Words8]) {
        var current = cv
        var chunks = totalChunks
        while chunks & 1 == 0 {
            current = parentOutput(left: stack.removeLast(), right: current).chainingValue()
            chunks >>= 1
        }
        stack.append(current)
    }

    private static func chunkOutput(
        base: UnsafePointer<UInt8>?,
        start: Int,
        length: Int,
        chunkCounter: UInt64
    ) -> Output {
        var cv = iv
        var offset = start
        var remaining = length
        var blocksCompressed = 0

        if let base {
            while remaining > blockLength {
                let flags = blocksCompressed == 0 ? chunkStart : 0
                let blockWords = loadFullBlock(base.advanced(by: offset))
                cv = compress(
                    chainingValue: cv,
                    blockWords: blockWords,
                    counter: chunkCounter,
                    blockLength: UInt32(blockLength),
                    flags: flags
                ).firstHalf
                blocksCompressed += 1
                offset += blockLength
                remaining -= blockLength
            }
        }

        let finalFlags = chunkEnd | (blocksCompressed == 0 ? chunkStart : 0)
        let finalWords: Words16
        if let base, remaining == blockLength {
            finalWords = loadFullBlock(base.advanced(by: offset))
        } else {
            finalWords = loadPartialBlock(base: base, offset: offset, count: remaining)
        }
        return Output(
            inputChainingValue: cv,
            blockWords: finalWords,
            counter: chunkCounter,
            blockLength: UInt32(remaining),
            flags: finalFlags
        )
    }

    private static func parentOutput(left: Words8, right: Words8) -> Output {
        Output(
            inputChainingValue: iv,
            blockWords: Words16(first: left, second: right),
            counter: 0,
            blockLength: UInt32(blockLength),
            flags: parent
        )
    }

    @inline(__always)
    private static func loadLE32(_ ptr: UnsafePointer<UInt8>, _ offset: Int) -> UInt32 {
        UInt32(ptr[offset])
            | (UInt32(ptr[offset &+ 1]) << 8)
            | (UInt32(ptr[offset &+ 2]) << 16)
            | (UInt32(ptr[offset &+ 3]) << 24)
    }

    @inline(__always)
    private static func loadFullBlock(_ ptr: UnsafePointer<UInt8>) -> Words16 {
        Words16(
            w0: loadLE32(ptr, 0), w1: loadLE32(ptr, 4), w2: loadLE32(ptr, 8), w3: loadLE32(ptr, 12),
            w4: loadLE32(ptr, 16), w5: loadLE32(ptr, 20), w6: loadLE32(ptr, 24), w7: loadLE32(ptr, 28),
            w8: loadLE32(ptr, 32), w9: loadLE32(ptr, 36), w10: loadLE32(ptr, 40), w11: loadLE32(ptr, 44),
            w12: loadLE32(ptr, 48), w13: loadLE32(ptr, 52), w14: loadLE32(ptr, 56), w15: loadLE32(ptr, 60)
        )
    }

    private static func loadPartialBlock(base: UnsafePointer<UInt8>?, offset: Int, count: Int) -> Words16 {
        var padded: (UInt64, UInt64, UInt64, UInt64, UInt64, UInt64, UInt64, UInt64) = (0, 0, 0, 0, 0, 0, 0, 0)
        return withUnsafeMutableBytes(of: &padded) { raw in
            let dst = raw.bindMemory(to: UInt8.self).baseAddress!
            if count > 0, let base {
                dst.update(from: base.advanced(by: offset), count: count)
            }
            return loadFullBlock(UnsafePointer(dst))
        }
    }

    private static func compress(
        chainingValue: Words8,
        blockWords: Words16,
        counter: UInt64,
        blockLength: UInt32,
        flags: UInt32
    ) -> Words16 {
        var s0 = chainingValue.w0
        var s1 = chainingValue.w1
        var s2 = chainingValue.w2
        var s3 = chainingValue.w3
        var s4 = chainingValue.w4
        var s5 = chainingValue.w5
        var s6 = chainingValue.w6
        var s7 = chainingValue.w7
        var s8 = iv.w0
        var s9 = iv.w1
        var s10 = iv.w2
        var s11 = iv.w3
        var s12 = UInt32(truncatingIfNeeded: counter)
        var s13 = UInt32(truncatingIfNeeded: counter >> 32)
        var s14 = blockLength
        var s15 = flags

        var m0 = blockWords.w0
        var m1 = blockWords.w1
        var m2 = blockWords.w2
        var m3 = blockWords.w3
        var m4 = blockWords.w4
        var m5 = blockWords.w5
        var m6 = blockWords.w6
        var m7 = blockWords.w7
        var m8 = blockWords.w8
        var m9 = blockWords.w9
        var m10 = blockWords.w10
        var m11 = blockWords.w11
        var m12 = blockWords.w12
        var m13 = blockWords.w13
        var m14 = blockWords.w14
        var m15 = blockWords.w15

        for roundIndex in 0..<7 {
            mix(&s0, &s4, &s8, &s12, m0, m1)
            mix(&s1, &s5, &s9, &s13, m2, m3)
            mix(&s2, &s6, &s10, &s14, m4, m5)
            mix(&s3, &s7, &s11, &s15, m6, m7)
            mix(&s0, &s5, &s10, &s15, m8, m9)
            mix(&s1, &s6, &s11, &s12, m10, m11)
            mix(&s2, &s7, &s8, &s13, m12, m13)
            mix(&s3, &s4, &s9, &s14, m14, m15)

            if roundIndex < 6 {
                (m0, m1, m2, m3, m4, m5, m6, m7, m8, m9, m10, m11, m12, m13, m14, m15) =
                    (m2, m6, m3, m10, m7, m0, m4, m13, m1, m11, m12, m5, m9, m14, m15, m8)
            }
        }

        return Words16(
            w0: s0 ^ s8,
            w1: s1 ^ s9,
            w2: s2 ^ s10,
            w3: s3 ^ s11,
            w4: s4 ^ s12,
            w5: s5 ^ s13,
            w6: s6 ^ s14,
            w7: s7 ^ s15,
            w8: s8 ^ chainingValue.w0,
            w9: s9 ^ chainingValue.w1,
            w10: s10 ^ chainingValue.w2,
            w11: s11 ^ chainingValue.w3,
            w12: s12 ^ chainingValue.w4,
            w13: s13 ^ chainingValue.w5,
            w14: s14 ^ chainingValue.w6,
            w15: s15 ^ chainingValue.w7
        )
    }

    @inline(__always)
    private static func mix(
        _ a: inout UInt32,
        _ b: inout UInt32,
        _ c: inout UInt32,
        _ d: inout UInt32,
        _ x: UInt32,
        _ y: UInt32
    ) {
        a = a &+ b &+ x
        d = rotateRight(d ^ a, by: 16)
        c = c &+ d
        b = rotateRight(b ^ c, by: 12)
        a = a &+ b &+ y
        d = rotateRight(d ^ a, by: 8)
        c = c &+ d
        b = rotateRight(b ^ c, by: 7)
    }

    @inline(__always)
    private static func rotateRight(_ value: UInt32, by shift: UInt32) -> UInt32 {
        (value >> shift) | (value << (32 - shift))
    }

    private struct Words8 {
        var w0, w1, w2, w3, w4, w5, w6, w7: UInt32
    }

    private struct Words16 {
        var w0, w1, w2, w3, w4, w5, w6, w7: UInt32
        var w8, w9, w10, w11, w12, w13, w14, w15: UInt32

        init(
            w0: UInt32, w1: UInt32, w2: UInt32, w3: UInt32,
            w4: UInt32, w5: UInt32, w6: UInt32, w7: UInt32,
            w8: UInt32, w9: UInt32, w10: UInt32, w11: UInt32,
            w12: UInt32, w13: UInt32, w14: UInt32, w15: UInt32
        ) {
            self.w0 = w0; self.w1 = w1; self.w2 = w2; self.w3 = w3
            self.w4 = w4; self.w5 = w5; self.w6 = w6; self.w7 = w7
            self.w8 = w8; self.w9 = w9; self.w10 = w10; self.w11 = w11
            self.w12 = w12; self.w13 = w13; self.w14 = w14; self.w15 = w15
        }

        init(first: Words8, second: Words8) {
            self.w0 = first.w0; self.w1 = first.w1; self.w2 = first.w2; self.w3 = first.w3
            self.w4 = first.w4; self.w5 = first.w5; self.w6 = first.w6; self.w7 = first.w7
            self.w8 = second.w0; self.w9 = second.w1; self.w10 = second.w2; self.w11 = second.w3
            self.w12 = second.w4; self.w13 = second.w5; self.w14 = second.w6; self.w15 = second.w7
        }

        var firstHalf: Words8 {
            Words8(w0: w0, w1: w1, w2: w2, w3: w3, w4: w4, w5: w5, w6: w6, w7: w7)
        }

        func appendLittleEndianBytes(to bytes: inout [UInt8]) {
            func appendWord(_ word: UInt32) {
                bytes.append(UInt8(truncatingIfNeeded: word))
                bytes.append(UInt8(truncatingIfNeeded: word >> 8))
                bytes.append(UInt8(truncatingIfNeeded: word >> 16))
                bytes.append(UInt8(truncatingIfNeeded: word >> 24))
            }
            appendWord(w0); appendWord(w1); appendWord(w2); appendWord(w3)
            appendWord(w4); appendWord(w5); appendWord(w6); appendWord(w7)
            appendWord(w8); appendWord(w9); appendWord(w10); appendWord(w11)
            appendWord(w12); appendWord(w13); appendWord(w14); appendWord(w15)
        }
    }

    private struct Output {
        var inputChainingValue: Words8
        var blockWords: Words16
        var counter: UInt64
        var blockLength: UInt32
        var flags: UInt32

        func chainingValue() -> Words8 {
            BLAKE3.compress(
                chainingValue: inputChainingValue,
                blockWords: blockWords,
                counter: counter,
                blockLength: blockLength,
                flags: flags
            ).firstHalf
        }

        func rootBytes(length: Int = BLAKE3.outputLength) -> Data {
            var bytes: [UInt8] = []
            bytes.reserveCapacity(((length + 63) / 64) * 64)
            var outputCounter: UInt64 = 0
            while bytes.count < length {
                let words = BLAKE3.compress(
                    chainingValue: inputChainingValue,
                    blockWords: blockWords,
                    counter: outputCounter,
                    blockLength: blockLength,
                    flags: flags | BLAKE3.root
                )
                words.appendLittleEndianBytes(to: &bytes)
                outputCounter += 1
            }
            return Data(bytes.prefix(length))
        }
    }
}
