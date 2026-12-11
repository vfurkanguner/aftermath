@testable import AftermathKit
import Foundation
import XCTest

/// Any file from the phone: the declared kind, icon, size and refusal copy (mirroring the desktop's
/// `attachment-kind.ts` and `rejectionCopy`), and a non-media file's upload streamed from disk with
/// the commit's kind and secrets read back.
final class AnyFileTests: XCTestCase {
    func testDeclaredKindByMimeThenName() {
        XCTAssertEqual(AttachmentKinds.declared(mime: "image/jpeg", name: "Photo.jpg"), "image")
        XCTAssertEqual(AttachmentKinds.declared(mime: "video/mp4", name: "a.mp4"), "video")
        // Not on the media allow-list: a file, whatever its prefix says.
        XCTAssertEqual(AttachmentKinds.declared(mime: "video/quicktime", name: "a.mov"), "file")
        XCTAssertEqual(AttachmentKinds.declared(mime: "application/pdf", name: "spec"), "pdf")
        XCTAssertEqual(AttachmentKinds.declared(mime: "application/octet-stream", name: "Spec.PDF"), "pdf")
        XCTAssertEqual(AttachmentKinds.declared(mime: "application/json", name: "x"), "text")
        XCTAssertEqual(AttachmentKinds.declared(mime: "application/octet-stream", name: "main.rs"), "text")
        XCTAssertEqual(AttachmentKinds.declared(mime: "application/octet-stream", name: "Dockerfile"), "text")
        XCTAssertEqual(AttachmentKinds.declared(mime: "application/zip", name: "logs.zip"), "file")
    }

    func testMimeByName() {
        XCTAssertEqual(AttachmentKinds.mime(forName: "report.pdf"), "application/pdf")
        XCTAssertEqual(AttachmentKinds.mime(forName: "data.json"), "application/json")
        XCTAssertEqual(AttachmentKinds.mime(forName: "no-extension"), "application/octet-stream")
    }

    func testGlyphByKindAndName() {
        XCTAssertEqual(AttachmentKinds.glyph(kind: "pdf", name: "a.pdf"), .filePdf)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "image", name: "a.png"), .fileImage)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "video", name: "a.mp4"), .fileVideo)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "text", name: "package.json"), .fileData)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "text", name: "README.md"), .fileText)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "text", name: ".env"), .fileText)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "text", name: "main.swift"), .fileCode)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "file", name: "logs.tar.gz"), .fileZip)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "file", name: "deck.key"), .file)
        XCTAssertEqual(AttachmentKinds.glyph(kind: "something-new", name: "x"), .file)
        XCTAssertEqual(AttachmentKinds.glyph(kind: nil, name: "x"), .file)
    }

    func testSizesAsTheDesktopShowsThem() {
        XCTAssertEqual(AttachmentKinds.formatBytes(12), "12 B")
        XCTAssertEqual(AttachmentKinds.formatBytes(3_482), "3.4 KB")
        XCTAssertEqual(AttachmentKinds.formatBytes(10_240), "10 KB")
        XCTAssertEqual(AttachmentKinds.formatBytes(1_048_576), "1 MB")
        XCTAssertEqual(AttachmentKinds.formatBytes(26_214_400), "25 MB")
        XCTAssertEqual(AttachmentKinds.formatBytes(104_857_600), "100 MB")
    }

    func testTooLargeNamesTheCap() {
        func rejected(_ e: [String: JSONValue]) -> RpcFailure {
            var o = e
            o["_tag"] = .string("AttachmentRejected")
            return .fail(tag: "AttachmentRejected", error: .object(o))
        }
        let pdf = rejected(["reason": .string("too-large"), "kind": .string("pdf"), "maxBytes": .number(26_214_400)])
        XCTAssertEqual(AttachmentRejection(pdf)?.maxBytes, 26_214_400)
        XCTAssertEqual(NewChat.words(pdf, hostName: "Mac"), "Too large — PDFs up to 25 MB")
        XCTAssertEqual(NewChat.words(rejected(["reason": .string("too-large"), "kind": .string("text"), "maxBytes": .number(1_048_576)]), hostName: "Mac"), "Too large — text files up to 1 MB")
        XCTAssertEqual(NewChat.words(rejected(["reason": .string("too-large"), "kind": .string("image")]), hostName: "Mac"), "Too large — images up to 3.75 MB")
        XCTAssertEqual(NewChat.words(rejected(["reason": .string("too-large"), "kind": .null]), hostName: "Mac"), "Too large")
        XCTAssertNil(AttachmentRejection(RpcFailure.disconnected))
    }

    func testSecretWarning() {
        XCTAssertEqual(
            AttachmentKinds.secretWarning(name: ".env", secrets: [AttachmentSecretHit(kind: "aws-key", masked: "AKIA…XYZ")]),
            ".env looks like it holds a secret (aws-key AKIA…XYZ)"
        )
    }

    func testOldDraftsWithoutASizeStillDecode() throws {
        let old = #"{"id":"1","file":"1.jpg","name":"Photo.jpg","mime":"image/jpeg"}"#
        let a = try JSONDecoder().decode(DraftAttachment.self, from: Data(old.utf8))
        XCTAssertNil(a.size)
        XCTAssertTrue(a.isImage)
        XCTAssertFalse(DraftAttachment(file: "2.pdf", name: "Spec.pdf", mime: "application/pdf", size: 3).isImage)
    }

    // MARK: upload

    func client(_ answer: @escaping @Sendable (String, JSONValue, String) -> JSONValue) async -> (RpcClient, FakeSocket) {
        let socket = FakeSocket()
        socket.onSend = { text in
            guard let v = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)), let id = v["id"]?.stringValue, let tag = v["tag"]?.stringValue else { return }
            socket.push(answer(tag, v["payload"] ?? .null, id))
        }
        let c = RpcClient(socket: socket, pingInterval: nil)
        await c.start()
        return (c, socket)
    }

    func testANonMediaFileUploadsFromDiskWithItsNameAndMime() async throws {
        let size = AttachmentUpload.chunkBytes + 100
        var bytes = Data("%PDF-1.7\n".utf8)
        bytes.append(Data((0 ..< size - bytes.count).map { UInt8($0 % 251) }))
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).pdf")
        try bytes.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        let (c, socket) = await client { tag, _, id in
            switch tag {
            case "BeginAttachment": return FakeHost.success(id, .object(["attachmentId": .string("f1")]))
            case "CommitAttachment":
                return FakeHost.success(id, .object(["id": .string("f1"), "name": .string("Spec.pdf"), "mime": .string("application/pdf"), "kind": .string("pdf"), "size": .number(Double(size))]))
            default: return FakeHost.success(id, .null)
            }
        }
        let ref = try await AttachmentUpload.upload(file: url, name: "Spec.pdf", mime: AttachmentKinds.mime(forName: "Spec.pdf"), via: c)
        XCTAssertEqual(ref, CommittedAttachment(id: "f1", kind: "pdf", size: size))

        let sent = socket.sentJSON
        XCTAssertEqual(sent.map { $0["tag"]?.stringValue ?? "" }, ["BeginAttachment", "AppendAttachmentChunk", "AppendAttachmentChunk", "CommitAttachment"])
        XCTAssertEqual(sent[0]["payload"], AttachmentUpload.beginPayload(name: "Spec.pdf", mime: "application/pdf", size: size))
        // The chunks put back together are the file's bytes, in order.
        let joined = sent.filter { $0["tag"]?.stringValue == "AppendAttachmentChunk" }
            .compactMap { $0["payload"]?["bytes"]?.stringValue.flatMap { Data(base64Encoded: $0) } }
            .reduce(Data(), +)
        XCTAssertEqual(joined, bytes)
    }

    func testTheCommitsSecretsAreReadBack() async throws {
        let (c, _) = await client { tag, _, id in
            switch tag {
            case "BeginAttachment": return FakeHost.success(id, .object(["attachmentId": .string("t1")]))
            case "CommitAttachment":
                return FakeHost.success(id, .object([
                    "id": .string("t1"), "name": .string(".env"), "mime": .string("text/plain"), "kind": .string("text"), "size": .number(20),
                    "secrets": .array([.object(["kind": .string("aws-key"), "masked": .string("AKIA…XYZ")]), .string("junk")]),
                ]))
            default: return FakeHost.success(id, .null)
            }
        }
        let ref = try await AttachmentUpload.upload(Data(repeating: 65, count: 20), name: ".env", mime: "text/plain", via: c)
        XCTAssertEqual(ref.kind, "text")
        XCTAssertEqual(ref.secrets, [AttachmentSecretHit(kind: "aws-key", masked: "AKIA…XYZ")])
    }

    func testATooLargeFileIsDiscardedAndNamesTheCap() async throws {
        let (c, socket) = await client { tag, _, id in
            guard tag == "BeginAttachment" else { return FakeHost.success(id, .null) }
            return .object(["_tag": .string("Exit"), "requestId": .string(id), "exit": .object(["_tag": .string("Failure"), "cause": .array([.object(["_tag": .string("Fail"), "error": .object([
                "_tag": .string("AttachmentRejected"), "reason": .string("too-large"), "kind": .string("pdf"), "maxBytes": .number(26_214_400),
            ])])])])])
        }
        do {
            _ = try await AttachmentUpload.upload(Data(count: 10), name: "Big.pdf", mime: "application/pdf", via: c)
            XCTFail("should fail")
        } catch {
            XCTAssertEqual(AttachmentRejection(error)?.words, "Too large — PDFs up to 25 MB")
        }
        // Refused at Begin: no id, nothing to discard.
        XCTAssertEqual(socket.sentJSON.map { $0["tag"]?.stringValue ?? "" }, ["BeginAttachment"])
    }

    /// A picked document's copy: the bytes and their size; a source that can't be read gives nil and
    /// leaves nothing behind; a refused coordination copies nothing.
    func testPickedFileCopyKeepsTheBytesAndCleansUpAFailure() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let bytes = Data("# Notes\nhello\n".utf8)
        let source = dir.appendingPathComponent("README.md")
        try bytes.write(to: source)
        let plain: PickedFile.Coordinate = { url, body in body(url); return nil }

        let dest = dir.appendingPathComponent("kept.md")
        XCTAssertEqual(PickedFile.copy(source, to: dest, coordinate: plain), bytes.count)
        XCTAssertEqual(try Data(contentsOf: dest), bytes)

        let missing = dir.appendingPathComponent("gone.md")
        let nowhere = dir.appendingPathComponent("never.md")
        XCTAssertNil(PickedFile.copy(missing, to: nowhere, coordinate: plain))
        XCTAssertFalse(FileManager.default.fileExists(atPath: nowhere.path), "a failed copy leaves no file")

        // A file already at the destination is never removed by a failed copy.
        XCTAssertNil(PickedFile.copy(missing, to: dest, coordinate: plain))
        XCTAssertEqual(try Data(contentsOf: dest), bytes, "a failed copy never removes a file it didn't write")

        // The coordinator refused (an iCloud file that couldn't be downloaded): nothing copied.
        let refused: PickedFile.Coordinate = { _, _ in NSError(domain: NSCocoaErrorDomain, code: NSFileReadUnknownError) }
        XCTAssertNil(PickedFile.copy(source, to: nowhere, coordinate: refused))
        XCTAssertFalse(FileManager.default.fileExists(atPath: nowhere.path))
    }

    /// The real coordinator, where the system's file coordination is reachable (a sandbox that
    /// blocks its service skips this).
    func testPickedFileCopiesThroughTheRealCoordinator() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let source = dir.appendingPathComponent("a.txt")
        try Data("hi".utf8).write(to: source)
        var reachable = false
        _ = PickedFile.coordinatedRead(source) { _ in reachable = true }
        try XCTSkipUnless(reachable, "file coordination is unavailable here")
        let dest = dir.appendingPathComponent("b.txt")
        XCTAssertEqual(PickedFile.copy(source, to: dest), 2)
        XCTAssertEqual(try Data(contentsOf: dest), Data("hi".utf8))
    }

    private func tempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }
}
