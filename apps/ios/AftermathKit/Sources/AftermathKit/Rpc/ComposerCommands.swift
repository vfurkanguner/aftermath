import Foundation

/// AFT-587: one command of a chat's "/" menu (`packages/contracts/src/commands.ts`,
/// `ComposerCommand`): the agent's own (built-in, project, personal, plugin, skill) or Aftermath's
/// fill-in for one it lacks. Sent as the message text (`/name args`), as the agent's CLI runs it.
public struct ComposerCommand: Decodable, Sendable, Hashable, Identifiable {
    public let name: String
    public let description: String
    public let argumentHint: String
    /// `builtin`, `project`, `personal`, `plugin`, `skill` or `fill-in`; an unknown one is kept.
    public let source: String

    public var id: String { "\(source):\(name)" }

    public init(name: String, description: String, argumentHint: String, source: String) {
        self.name = name
        self.description = description
        self.argumentHint = argumentHint
        self.source = source
    }

    enum CodingKeys: String, CodingKey { case name, description, argumentHint, source }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        description = (try? c.decode(String.self, forKey: .description)) ?? ""
        argumentHint = (try? c.decode(String.self, forKey: .argumentHint)) ?? ""
        source = (try? c.decode(String.self, forKey: .source)) ?? "builtin"
    }
}

public enum ComposerCommands {
    /// The menu's group headings (`COMMAND_SOURCE_LABELS`).
    public static func label(of source: String) -> String {
        switch source {
        case "builtin": "Built-in"
        case "project": "Project"
        case "personal": "Personal"
        case "plugin": "Plugin"
        case "skill": "Skills"
        case "fill-in": "Aftermath"
        default: source.capitalized
        }
    }

    /// The name being typed while the draft is "/" and a command name with no space yet
    /// (`commandQuery`); nil when the menu stays shut.
    public static func query(_ draft: String) -> String? {
        guard draft.hasPrefix("/") else { return nil }
        let rest = draft.dropFirst()
        if rest.contains(where: { $0.isWhitespace || $0 == "/" }) { return nil }
        return String(rest)
    }

    /// Ranks `commands` for `query` as the desktop does (`filterCommands`): a name starting with it,
    /// then a plugin's part after the colon, then a name containing it, then the description. "/skills" also lists
    /// every skill, a plugin's included, last.
    public static func filter(_ commands: [ComposerCommand], query: String) -> [ComposerCommand] {
        let q = query.lowercased()
        if q.isEmpty { return commands }
        let allSkills = q == "skill" || q == "skills"
        func rank(_ c: ComposerCommand) -> Int? {
            let name = c.name.lowercased()
            if name.hasPrefix(q) { return 0 }
            if name.contains(":\(q)") { return 1 }
            if name.contains(q) { return 2 }
            if c.description.lowercased().contains(q) { return 3 }
            if allSkills && c.source == "skill" { return 4 }
            return nil
        }
        return commands.enumerated()
            .compactMap { i, c in rank(c).map { (c, $0, i) } }
            .sorted { $0.1 != $1.1 ? $0.1 < $1.1 : $0.2 < $1.2 }
            .map(\.0)
    }

    /// The draft once a command is picked: `/name ` (`completeCommand`).
    public static func complete(_ command: ComposerCommand) -> String { "/\(command.name) " }

    /// The chat's catalog (`ListComposerCommands`). An older Mac without it: no menu.
    public static func list(threadId: String, via client: RpcClient) async -> [ComposerCommand] {
        struct Catalog: Decodable { let commands: [ComposerCommand] }
        let payload: JSONValue = .object(["threadId": .string(threadId)])
        return (try? await client.call("ListComposerCommands", payload, as: Catalog.self).commands) ?? []
    }
}
