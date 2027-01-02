@testable import AftermathKit
import XCTest

final class BotsTests: XCTestCase {
    private func json(_ text: String) -> JSONValue { JSONValue.decodeData(Data(text.utf8))! }

    private func bot(_ more: String = "", step: String = "done", people: String = "[]") -> Bot {
        Bot(json(#"{"id":"b","projectId":"p","threadId":"t","name":"Otto","role":"Bug triage","look":{"shape":"arcs","hue":52},"job":"Sort","asks":{"code":true,"issues":false,"people":true,"keys":true},"on":true,"github":true,"keys":[],"keyWish":null,"setup":{"step":"\#(step)","wishes":[{"kind":"issue"}],"backlog":2,"problem":null},"starts":[{"id":"s","event":{"kind":"issue"},"words":"A new issue comes in","nextRunAt":null,"problem":null}],"memory":[],"last":"","lastAt":1000,"people":\#(people)\#(more)}"#))!
    }

    private func thread(_ status: ThreadStatus, _ waiting: ThreadWaiting? = nil) -> ThreadSummary {
        ThreadSummary(id: "t", projectId: "p", title: "Otto", status: status, updatedAt: "2026-12-30T10:00:00Z", bot: "b", waiting: waiting)
    }

    private func call(_ name: String, _ input: String, output: String? = "ok") -> PartView {
        .tool(ToolPart(toolCallId: name, name: "mcp__aftermath-bot__\(name)", input: json(input), output: output, isError: false, parent: nil, app: nil))
    }

    private func ask(_ name: String, _ input: String) -> ApprovalPart {
        ApprovalPart(requestId: "r", toolName: "mcp__aftermath-bot__\(name)", input: json(input), reason: "", path: nil, allowAlways: .no, folder: nil, decision: nil, decidedBy: nil, answers: nil, planMode: nil, feedback: nil, app: false)
    }

    private func turn(_ id: String, _ parts: [PartView] = [], _ state: TurnState = .completed, said: String = "", cause: String? = nil) -> TurnView {
        var t = TurnView(turnId: id)
        t.parts = parts
        t.state = state
        t.userText = said
        t.cause = cause.map { BotCause(kind: $0) }
        return t
    }

    func testItsLineSaysWhatItNeedsFirst() {
        XCTAssertEqual(bot().line(nil), BotLine("Waiting for new issues"))
        XCTAssertEqual(bot().line(thread(.running)), BotLine("Working", .working))
        XCTAssertEqual(bot().line(thread(.awaitingApproval, ThreadWaiting(text: "Wants to close #4", by: "Mina Koc"))), BotLine("Mina wants to close #4", .needsYou))
        XCTAssertEqual(bot(#","owner":{"name":"Deniz Ak"}"#).line(thread(.awaitingApproval)), BotLine("Waiting for Deniz"))
        XCTAssertEqual(["name", "job"].map { bot(step: $0).under }, ["Needs a name", "Needs a job"])
        XCTAssertEqual(bot(people: #"[{"accountId":"1","name":"Mina K","can":"ask"},{"accountId":"2","name":"Tom R","can":"work"}]"#).under, "You, Mina and Tom")
        XCTAssertEqual([bot().asks.short(hasKeys: false), bot().uses, bot().startsShort], ["Code, People", "GitHub", "New issues"])
        XCTAssertNil(Bot(json(#"{"id":"b"}"#)))
        XCTAssertEqual(botNames(taken: ["otto", "Pip"]), ["Milo", "Iris", "Juno"])
    }

    func testItsConversationIsNotAmongTheThreads() throws {
        let ws = try json(#"{"projects":[{"project":{"id":"p","name":"web"},"threads":[{"id":"t","projectId":"p","status":"awaiting-approval","bot":"b","title":"Otto","waiting":{"text":"Wants to close #4","by":"Mina"}},{"id":"u","projectId":"p","status":"idle","title":"Mine"}]}]}"#).decode(Workspace.self)
        XCTAssertEqual(ThreadList.nodes(ws).map(\.id), ["u"])
        XCTAssertEqual(ws.sections.flatMap(\.threads).map(\.id), ["u"])
        XCTAssertEqual(ws.projects[0].threads[0].waiting?.by, "Mina")
    }

    func testAKeysRequestIsAlwaysShownAsItIs() {
        let q = ask("use_key", #"{"key":"Stripe","method":"POST","path":"/v1/refunds","what":"Refund  $24.00 ?","yes":"Refund","body":"a=1"}"#).botQuestion
        XCTAssertEqual([q?.title, q?.yes, q?.request, q?.body], ["Refund $24.00?", "Refund", "POST /v1/refunds", "a=1"])
        XCTAssertEqual(ask("use_key", #"{"key":"Stripe","method":"steal","path":"/"}"#).botQuestion?.title, "Change something with your Stripe key?")
        XCTAssertEqual(ask("close_issue", #"{"number":"483"}"#).botQuestion?.by("Mina Koc"), "Mina wants to close #483")
        let slack = ask("answer_in_slack", #"{"text":"On Monday."}"#).botQuestion
        XCTAssertEqual([slack?.title, slack?.line, slack?.yes], ["Send this answer in Slack?", "On Monday.", "Send it"])
    }

    func testWhatItShowsUsedAndWasStartedBy() {
        let shows = call("show_items", #"{"items":"[{\"title\":\"Crash\",\"kind\":\"bug\",\"number\":4,\"level\":\"High\"}]"}"#)
        let first = turn("1", [shows, call("use_key", #"{"key":"Stripe","method":"GET"}"#), call("hand_over", #"{"to":"Milo","title":"Fix it"}"#), call("say_done", "{}"), .text(partId: "x", text: "Done.", parent: nil)], said: "Sort")
        XCTAssertEqual(first.botItems, [BotItem(title: "Crash", kind: "bug", number: 4, note: nil, level: "High")])
        XCTAssertEqual(first.botItems[0].end, "High · Bug")
        XCTAssertEqual(first.keysUsed, ["Stripe"])
        XCTAssertEqual(first.handed, [BotGift(to: "Milo", title: "Fix it")])
        guard case let .steps(_, steps) = first.blocks[0] else { return XCTFail() }
        XCTAssertEqual(steps.rows(running: false).map(\.label), ["Looked in Stripe", "Handed over"])

        var view = ThreadView()
        view.fold(ThreadEvent(seq: 1, turnId: "z", body: EventBody.parse(json(#"{"type":"user-message","text":"Go","cause":{"kind":"issue","title":"Crash","number":4,"more":2}}"#))))
        XCTAssertEqual(view.turns[0].cause?.words(from: nil), "#4 Crash and 2 more")

        let all = [first, turn("2", cause: "try")]
        let places = [turn("0"), turn("1", [call("plan_job", "{}")]), turn("2", cause: "try"), turn("3")].botPlaces(setUp: true)
        XCTAssertEqual(places, [
            BotPlace(talk: true, settled: false, ready: false, last: false), BotPlace(talk: true, settled: true, ready: false, last: false),
            BotPlace(talk: false, settled: false, ready: true, last: false), BotPlace(talk: false, settled: false, ready: false, last: true),
        ])
        XCTAssertEqual([first].botPlaces(setUp: false), [BotPlace(talk: true, settled: false, ready: false, last: true)])
        XCTAssertEqual([first].botPlaces(setUp: false, stands: true), [BotPlace(talk: true, settled: true, ready: true, last: true)])
        XCTAssertEqual(all.issueTitle(4), "Crash")
        XCTAssertEqual([turn("3", [call("list_issues", "{}", output: "#5 Slow page (bug, by ada)\n#6 Other")])].issueTitle(5), "Slow page")
    }

    func testTheRowsOfItsConversation() {
        func ids(_ bot: Bot?, _ turns: [TurnView]) -> [String] { TranscriptBuilder().build(turns: turns, queueStopped: false, agentName: "Otto", bot: bot).map(\.id) }
        let plan = turn("1", [call("plan_job", "{}"), .text(partId: "x", text: "Got it.", parent: nil)], said: "Sort new issues")
        let talk = turn("0", [.text(partId: "x", text: "Which issues?", parent: nil)], said: "Help")
        XCTAssertEqual(ids(bot(step: "job"), [talk]), ["u:0", "m:0:0:0"])
        XCTAssertEqual(ids(bot(step: "reading"), [turn("0", [], .running, said: "Help")]), ["u:0", "b:0:thinks"])
        XCTAssertEqual(ids(bot(step: "tried"), [plan]).suffix(1), ["b:1:after"])
        XCTAssertFalse(ids(bot(step: "tried"), [plan]).contains { $0.hasPrefix("w:") })
        let tried = turn("2", [.text(partId: "x", text: "One bug.", parent: nil)], said: "Try", cause: "try")
        XCTAssertEqual(ids(bot(step: "tried"), [plan, tried]), ["u:1", "m:1:1:0", "b:1:after", "m:2:0:0", "e:2", "b:2:after"])
        let asks = turn("3", [.approval(ask("close_issue", #"{"number":4}"#))], .running, said: "Close it", cause: "issue")
        XCTAssertEqual(ids(bot(), [plan, tried, asks]).suffix(2), ["b:3:cause", "w:3:-2"])
        let shared = bot(#","owner":{"name":"Deniz"}"#)
        XCTAssertEqual(ids(shared, [plan, turn("4", said: "Hi")]), ["b:1:who", "u:1", "m:1:1:0", "b:4:who", "u:4"])
        XCTAssertEqual(ids(nil, [turn("4", said: "Hi")]), ["u:4"])
    }

    func testAMonthOfRuns() {
        let u = BotUsage(json(#"[{"day":"2026-11-30","runs":9},{"day":"2026-12-01","runs":1},{"day":"2026-12-03","runs":8}]"#))
        XCTAssertEqual([u.runs, u.days.count, u.length, u.before], [9, 3, 31, 1])
        XCTAssertEqual(u.month, "December")
        XCTAssertEqual((0 ..< 4).map(u.level), [1, 0, 4, 0])
    }

    func testCalls() {
        func sent(_ call: BotCall) -> String { let r = call.request("b", timezone: "Europe/Istanbul"); return "\(r.tag) \(r.payload.compactText)" }
        XCTAssertEqual(sent(.name(" Otto ")), #"NameBot {"botId":"b","name":"Otto"}"#)
        XCTAssertEqual(sent(.wishes([BotWish("issue"), BotWish("time", "Every Monday at 9:00")])), #"SetBotWishes {"botId":"b","wishes":[{"kind":"issue"},{"kind":"time","text":"Every Monday at 9:00"}]}"#)
        XCTAssertEqual(sent(.look(BotLook(shape: "arcs", hue: 52), keep: true)), #"SetBotLook {"botId":"b","keep":true,"look":{"hue":52,"shape":"arcs"}}"#)
        XCTAssertEqual(sent(.addTime("Every day")), #"AddBotStart {"botId":"b","start":{"text":"Every day"},"timezone":"Europe/Istanbul"}"#)
        XCTAssertEqual(sent(.delete), #"DeleteBot {"botId":"b"}"#)
        XCTAssertEqual(sent(.person("1", can: nil)), #"SetBotPerson {"accountId":"1","botId":"b","can":null}"#)
    }

    func testFiguresAreDrawnInsideTheirSquare() {
        for shape in BotFigures.shapes {
            for piece in BotFigures.pieces(BotLook(shape: shape, hue: 162)) {
                let strokes = piece.strokes
                XCTAssertEqual(strokes.last, .close, shape)
                var ends: [CGPoint] = []
                for s in strokes {
                    switch s {
                    case let .move(p), let .line(p): ends.append(p)
                    case let .curve(_, _, p): ends.append(p)
                    case .close: break
                    }
                }
                XCTAssertGreaterThan(ends.count, 1, shape)
                XCTAssertTrue(ends.allSatisfy { (14 ... 86).contains($0.x) && (14 ... 86).contains($0.y) }, "\(shape) \(piece.path)")
            }
        }
        // A half circle over its line goes through its top.
        let half = BotPiece(tone: "l", path: "M0 10A10 10 0 0 1 20 10Z").strokes
        guard case let .curve(_, _, top) = half[1] else { return XCTFail() }
        XCTAssertEqual(top.x, 10, accuracy: 0.001)
        XCTAssertEqual(top.y, 0, accuracy: 0.001)
        XCTAssertEqual(BotFace(name: "Mina van Koc", seed: "1").letters, "MK")
    }
}
