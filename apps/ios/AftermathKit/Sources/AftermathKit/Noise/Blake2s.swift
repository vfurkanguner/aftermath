import Foundation

/// BLAKE2s-256 (RFC 7693), unkeyed, and HMAC over it (RFC 2104, block 64): the hash Noise's
/// `Noise_IK_25519_ChaChaPoly_BLAKE2s` needs and CryptoKit lacks. Checked against RFC 7693's
/// vectors and, through Noise, against the cacophony vector the host uses (`noise-vectors.json`).
public enum Blake2s {
    public static let outputBytes = 32
    public static let blockBytes = 64

    static let iv: [UInt32] = [
        0x6A09_E667, 0xBB67_AE85, 0x3C6E_F372, 0xA54F_F53A,
        0x510E_527F, 0x9B05_688C, 0x1F83_D9AB, 0x5BE0_CD19,
    ]

    static let sigma: [[Int]] = [
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
        [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
        [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
        [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
        [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
        [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
        [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
        [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
        [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
    ]

    /// An incremental BLAKE2s-256.
    public struct Hasher {
        var h: [UInt32]
        var buffer: [UInt8] = []
        var counter: UInt64 = 0

        public init() {
            h = Blake2s.iv
            // Parameter block: digest length 32, key length 0, fanout 1, depth 1.
            h[0] ^= 0x0101_0000 ^ UInt32(Blake2s.outputBytes)
        }

        public mutating func update<D: DataProtocol>(_ data: D) {
            for byte in data {
                // The last block is compressed only in `finalize` (it carries the final flag).
                if buffer.count == Blake2s.blockBytes {
                    counter &+= UInt64(Blake2s.blockBytes)
                    compress(final: false)
                    buffer.removeAll(keepingCapacity: true)
                }
                buffer.append(byte)
            }
        }

        public mutating func finalize() -> Data {
            counter &+= UInt64(buffer.count)
            buffer += [UInt8](repeating: 0, count: Blake2s.blockBytes - buffer.count)
            compress(final: true)
            var out = Data(capacity: Blake2s.outputBytes)
            for word in h {
                withUnsafeBytes(of: word.littleEndian) { out.append(contentsOf: $0) }
            }
            return out
        }

        mutating func compress(final: Bool) {
            var m = [UInt32](repeating: 0, count: 16)
            for i in 0 ..< 16 {
                let b = i * 4
                m[i] = UInt32(buffer[b]) | UInt32(buffer[b + 1]) << 8 | UInt32(buffer[b + 2]) << 16 | UInt32(buffer[b + 3]) << 24
            }
            var v = h + Blake2s.iv
            v[12] ^= UInt32(truncatingIfNeeded: counter)
            v[13] ^= UInt32(truncatingIfNeeded: counter >> 32)
            if final { v[14] = ~v[14] }

            @inline(__always) func g(_ a: Int, _ b: Int, _ c: Int, _ d: Int, _ x: UInt32, _ y: UInt32) {
                v[a] = v[a] &+ v[b] &+ x
                v[d] = (v[d] ^ v[a]).rotatedRight(16)
                v[c] = v[c] &+ v[d]
                v[b] = (v[b] ^ v[c]).rotatedRight(12)
                v[a] = v[a] &+ v[b] &+ y
                v[d] = (v[d] ^ v[a]).rotatedRight(8)
                v[c] = v[c] &+ v[d]
                v[b] = (v[b] ^ v[c]).rotatedRight(7)
            }

            for round in 0 ..< 10 {
                let s = Blake2s.sigma[round]
                g(0, 4, 8, 12, m[s[0]], m[s[1]])
                g(1, 5, 9, 13, m[s[2]], m[s[3]])
                g(2, 6, 10, 14, m[s[4]], m[s[5]])
                g(3, 7, 11, 15, m[s[6]], m[s[7]])
                g(0, 5, 10, 15, m[s[8]], m[s[9]])
                g(1, 6, 11, 12, m[s[10]], m[s[11]])
                g(2, 7, 8, 13, m[s[12]], m[s[13]])
                g(3, 4, 9, 14, m[s[14]], m[s[15]])
            }
            for i in 0 ..< 8 { h[i] ^= v[i] ^ v[i + 8] }
        }
    }

    /// BLAKE2s-256 of the parts, concatenated.
    public static func hash(_ parts: Data...) -> Data {
        var hasher = Hasher()
        for p in parts { hasher.update(p) }
        return hasher.finalize()
    }

    /// HMAC-BLAKE2s-256(key, parts…).
    public static func hmac(key: Data, _ parts: Data...) -> Data {
        var k = key.count > blockBytes ? hash(key) : key
        k += Data(repeating: 0, count: blockBytes - k.count)
        var inner = Hasher()
        inner.update(Data(k.map { $0 ^ 0x36 }))
        for p in parts { inner.update(p) }
        let innerDigest = inner.finalize()
        var outer = Hasher()
        outer.update(Data(k.map { $0 ^ 0x5C }))
        outer.update(innerDigest)
        k.resetBytes(in: 0 ..< k.count)
        return outer.finalize()
    }
}

extension UInt32 {
    @inline(__always) func rotatedRight(_ n: UInt32) -> UInt32 { (self >> n) | (self << (32 - n)) }
}
