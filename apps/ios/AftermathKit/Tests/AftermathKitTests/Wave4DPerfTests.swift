import Foundation
import XCTest
@testable import AftermathKit

final class Wave4DPerfTests: XCTestCase {
    func testJSONValueDecodeDataDistinguishesBoolFromNumbers() throws {
        let raw = Data(#"{"t":true,"f":false,"zero":0,"one":1,"pi":3.5,"n":null,"arr":[true,0,"x"]}"#.utf8)
        let decoded = try XCTUnwrap(JSONValue.decodeData(raw))
        XCTAssertEqual(decoded["t"], .bool(true))
        XCTAssertEqual(decoded["f"], .bool(false))
        XCTAssertEqual(decoded["zero"], .number(0))
        XCTAssertEqual(decoded["one"], .number(1))
        XCTAssertEqual(decoded["pi"], .number(3.5))
        XCTAssertEqual(decoded["n"], .null)
        XCTAssertEqual(decoded["arr"], .array([.bool(true), .number(0), .string("x")]))
    }

    func testMarkdownSplitStreamingPreservesBlocksAndRespectsOpenFences() {
        let multi = "First paragraph.\n\n```swift\nlet a = 1\n\nlet b = 2\n```\n\nTrailing live line"
        let (stable, tail) = Markdown.splitStreaming(multi)
        XCTAssertEqual(tail, "Trailing live line")
        XCTAssertEqual(Markdown.blocks(stable) + Markdown.blocks(tail), Markdown.blocks(multi))

        let openFence = "Intro\n\n```swift\nline 1\n\nstill streaming"
        let (s2, t2) = Markdown.splitStreaming(openFence)
        XCTAssertEqual(s2, "Intro\n\n")
        XCTAssertEqual(t2, "```swift\nline 1\n\nstill streaming")
        XCTAssertEqual(Markdown.blocks(s2) + Markdown.blocks(t2), Markdown.blocks(openFence))

        let trailingBlank = "One\n\nTwo\n\n"
        let (s3, t3) = Markdown.splitStreaming(trailingBlank)
        XCTAssertEqual(s3, trailingBlank)
        XCTAssertEqual(t3, "")

        // CRLF line endings (a single Swift Character under UAX #29) must split accurately too.
        let crlf = "# Heading\r\n\r\n- item 1\r\n- item 2\r\n\r\nTrailing\r\nline"
        let (s4, t4) = Markdown.splitStreaming(crlf)
        XCTAssertEqual(s4, "# Heading\r\n\r\n- item 1\r\n- item 2\r\n\r\n")
        XCTAssertEqual(t4, "Trailing\r\nline")
        XCTAssertEqual(Markdown.blocks(s4) + Markdown.blocks(t4), Markdown.blocks(crlf))
        let crlfBlocks = Markdown.blocks("# Title\r\n\r\n- a\r\n- b")
        XCTAssertEqual(crlfBlocks.count, 2)
    }

    func testLossyArraySkipsNullAndInvalidItems() throws {
        struct Item: Decodable, Equatable { let id: Int }
        let raw = Data(#"[{"id":1},null,{"bad":true},{"id":2}]"#.utf8)
        let decoded = try JSONDecoder().decode(LossyArray<Item>.self, from: raw)
        XCTAssertEqual(decoded.elements, [Item(id: 1), Item(id: 2)])
    }

    func testStreamReaderIncrementalUntilAndCompaction() async throws {
        final class ChunkedStream: ByteStream, @unchecked Sendable {
            private var chunks: [Data]
            private var index = 0
            init(_ chunks: [Data]) { self.chunks = chunks }
            func send(_ data: Data) {}
            func receive() async throws -> Data {
                guard index < chunks.count else { return Data() }
                defer { index += 1 }
                return chunks[index]
            }
            func close() {}
        }

        // Split `\r\n\r\n` across chunks, then stream >128 KB to exercise compaction.
        let big = Data(repeating: 0x41, count: 140 * 1024)
        let stream = ChunkedStream([
            Data("HTTP/1.1 200 OK\r\nContent-Length: 4\r".utf8),
            Data("\n\r".utf8),
            Data("\nbody".utf8),
            big,
        ])
        let reader = StreamReader(stream)
        let head = try await reader.until(Data("\r\n\r\n".utf8), max: 1024)
        XCTAssertEqual(head, Data("HTTP/1.1 200 OK\r\nContent-Length: 4".utf8))
        let body = try await reader.exactly(4)
        XCTAssertEqual(body, Data("body".utf8))
        let firstHalf = try await reader.exactly(80 * 1024)
        let secondHalf = try await reader.exactly(60 * 1024)
        XCTAssertEqual(firstHalf.count + secondHalf.count, big.count)
        XCTAssertEqual(reader.available, 0)
    }
}
