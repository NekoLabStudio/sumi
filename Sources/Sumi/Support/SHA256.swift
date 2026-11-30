import Foundation
#if canImport(CommonCrypto)
import CommonCrypto
#endif

enum SHA256 {
    private static let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

    static func hex(_ data: Data) -> String {
        let bytes = digestBytes(data)
        var chars: [UInt8] = []
        chars.reserveCapacity(bytes.count * 2)
        for byte in bytes {
            chars.append(hexDigits[Int(byte >> 4)])
            chars.append(hexDigits[Int(byte & 0x0f)])
        }
        return String(decoding: chars, as: UTF8.self)
    }

    static func digestBytes(_ data: Data) -> [UInt8] {
        #if canImport(CommonCrypto)
        var context = CC_SHA256_CTX()
        CC_SHA256_Init(&context)
        data.withUnsafeBytes { rawBuffer in
            guard let baseAddress = rawBuffer.baseAddress else { return }
            var remaining = rawBuffer.count
            var offset = 0
            let maxChunk = Int(CC_LONG.max)
            while remaining > 0 {
                let chunk = min(remaining, maxChunk)
                CC_SHA256_Update(&context, baseAddress.advanced(by: offset), CC_LONG(chunk))
                offset += chunk
                remaining -= chunk
            }
        }
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        CC_SHA256_Final(&digest, &context)
        return digest
        #else
        return pureSwiftDigestBytes(data)
        #endif
    }

    static func pureSwiftDigestBytes(_ data: Data) -> [UInt8] {
        var h0: UInt32 = 0x6a09e667
        var h1: UInt32 = 0xbb67ae85
        var h2: UInt32 = 0x3c6ef372
        var h3: UInt32 = 0xa54ff53a
        var h4: UInt32 = 0x510e527f
        var h5: UInt32 = 0x9b05688c
        var h6: UInt32 = 0x1f83d9ab
        var h7: UInt32 = 0x5be0cd19

        var words = [UInt32](repeating: 0, count: 64)

        func compressBlock(_ block: UnsafePointer<UInt8>) {
            words.withUnsafeMutableBufferPointer { w in
                for index in 0..<16 {
                    let offset = index &* 4
                    w[index] =
                        (UInt32(block[offset]) << 24) |
                        (UInt32(block[offset &+ 1]) << 16) |
                        (UInt32(block[offset &+ 2]) << 8) |
                        UInt32(block[offset &+ 3])
                }
                for index in 16..<64 {
                    let w15 = w[index &- 15]
                    let w2 = w[index &- 2]
                    let s0 = rotateRight(w15, by: 7) ^ rotateRight(w15, by: 18) ^ (w15 >> 3)
                    let s1 = rotateRight(w2, by: 17) ^ rotateRight(w2, by: 19) ^ (w2 >> 10)
                    w[index] = w[index &- 16] &+ s0 &+ w[index &- 7] &+ s1
                }

                var a = h0
                var b = h1
                var c = h2
                var d = h3
                var e = h4
                var f = h5
                var g = h6
                var h = h7

                constants.withUnsafeBufferPointer { k in
                    for index in 0..<64 {
                        let s1 = rotateRight(e, by: 6) ^ rotateRight(e, by: 11) ^ rotateRight(e, by: 25)
                        let ch = (e & f) ^ ((~e) & g)
                        let temp1 = h &+ s1 &+ ch &+ k[index] &+ w[index]
                        let s0 = rotateRight(a, by: 2) ^ rotateRight(a, by: 13) ^ rotateRight(a, by: 22)
                        let maj = (a & b) ^ (a & c) ^ (b & c)
                        let temp2 = s0 &+ maj

                        h = g
                        g = f
                        f = e
                        e = d &+ temp1
                        d = c
                        c = b
                        b = a
                        a = temp1 &+ temp2
                    }
                }

                h0 = h0 &+ a
                h1 = h1 &+ b
                h2 = h2 &+ c
                h3 = h3 &+ d
                h4 = h4 &+ e
                h5 = h5 &+ f
                h6 = h6 &+ g
                h7 = h7 &+ h
            }
        }

        let totalLength = data.count
        let fullBlocksLength = totalLength & ~63
        let remaining = totalLength &- fullBlocksLength

        data.withUnsafeBytes { rawBuffer in
            let bytes = rawBuffer.bindMemory(to: UInt8.self)
            if let base = bytes.baseAddress {
                var offset = 0
                while offset < fullBlocksLength {
                    compressBlock(base.advanced(by: offset))
                    offset &+= 64
                }
            }

            var tail = [UInt8](repeating: 0, count: 128)
            if remaining > 0, let base = bytes.baseAddress {
                for index in 0..<remaining {
                    tail[index] = base[fullBlocksLength &+ index]
                }
            }
            tail[remaining] = 0x80
            let paddedLength = remaining < 56 ? 64 : 128
            let bitLength = UInt64(totalLength) &* 8
            for index in 0..<8 {
                tail[paddedLength &- 8 &+ index] = UInt8((bitLength >> UInt64((7 &- index) &* 8)) & 0xff)
            }
            tail.withUnsafeBufferPointer { tailBuffer in
                guard let tailBase = tailBuffer.baseAddress else { return }
                compressBlock(tailBase)
                if paddedLength == 128 {
                    compressBlock(tailBase.advanced(by: 64))
                }
            }
        }

        var output: [UInt8] = []
        output.reserveCapacity(32)
        for word in [h0, h1, h2, h3, h4, h5, h6, h7] {
            output.append(UInt8((word >> 24) & 0xff))
            output.append(UInt8((word >> 16) & 0xff))
            output.append(UInt8((word >> 8) & 0xff))
            output.append(UInt8(word & 0xff))
        }
        return output
    }

    @inline(__always)
    private static func rotateRight(_ value: UInt32, by amount: UInt32) -> UInt32 {
        (value >> amount) | (value << (32 - amount))
    }

    private static let constants: [UInt32] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
        0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
        0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
        0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
        0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
        0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]
}
