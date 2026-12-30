import PhosphorSwift
import SwiftUI

/// Every icon by meaning (design system § Icons): the same names as the desktop's `<Icon name>`,
/// the phone's subset plus a few it needs (marked "phone"). A new meaning: add the case and its
/// glyph in `glyph`, then add it to the design-system spec. Views never name a glyph.
public enum IconName: String, CaseIterable, Sendable {
    // Board, pipeline and shell (shared with the desktop)
    case approve, deny, branch, board, card, terminal, chat, settings
    case merge, review, test, backlog, todo, inProgress, done
    case warning, danger, info, success, running, failed, error
    case agent, account, phone, remote, worktree, lock, trusted, ask, auto, approveFolder, plan, goal
    // Actions
    case add, close, check, edit, delete, copy, search, send, stop, refresh, discard
    case attach, addImage, more, compose, queue, ai, clock
    // Navigation
    case chevronDown, chevronRight, chevronLeft, arrowUp, arrowDown, dot, spinner
    // Things
    case folder, file, fileText, image, code, web, tool, computer, model
    case fileCode, fileData, fileImage, fileVideo, filePdf, fileZip
    // Phone
    /// The camera (new chat).
    case camera
    /// A question from Claude (`AskUserQuestion`).
    case question
    /// Claude's thinking (reasoning parts).
    case thinking
    /// A LAN route.
    case lan, offline
    /// Scanning the Mac's pairing code.
    case scan
    /// Unpairing this iPhone.
    case unpair
    /// Notifications.
    case notifications
    /// "Update Aftermath".
    case update
    /// A radio option, off / on.
    case radio, radioOn
    /// A checkbox option, off / on.
    case checkbox, checkboxOn
    /// Account sign-in: Continue with Apple / Google, Email me a link.
    case appleSignIn, googleSignIn, emailSignIn
    /// Sign out of the account.
    case signOut
    /// A paused queue (the thread's "Paused: …" line).
    case pause
    /// Voice (phone): dictation's mic, voice mode's mute, its entry, and back to the keyboard.
    case mic, micOff, waveform, keyboard
    /// The iPhone redesign: Pinned, the filter, a suggested next message, the text size, Archive.
    case thread, asleep, group, calendar, share
    case pin, unpin, filter, suggestion, textSize, archive
    /// Bots: what starts one, what it shows, asks and uses (the desktop's names where it has them).
    case github, pullRequest, slack, webhook, play, key, bug, tip, shapeNote, tag, usage, hide
    case people, starts, palm, uses

    /// The Phosphor glyph (`Ph`) this meaning draws.
    public var glyph: Ph {
        switch self {
        case .approve: return .check
        case .deny: return .x
        case .branch: return .gitBranch
        case .board: return .kanban
        case .card: return .cards
        case .terminal: return .terminalWindow
        case .chat: return .chat
        case .thread: return .chatCircle
        case .settings: return .gear
        case .merge: return .gitMerge
        case .review: return .eye
        case .test: return .flask
        case .backlog: return .tray
        case .todo: return .circleDashed
        case .inProgress: return .circleHalf
        case .done: return .checkCircle
        case .warning: return .warning
        case .danger: return .warningOctagon
        case .info: return .info
        case .success: return .checkCircle
        case .running: return .circleNotch
        case .failed: return .xCircle
        case .error: return .warningCircle
        case .agent: return .robot
        case .account: return .user
        case .phone: return .deviceMobile
        case .remote: return .cellTower
        case .worktree: return .gitFork
        case .lock: return .lock
        case .trusted: return .shieldCheck
        case .ask: return .hand
        case .auto: return .shieldCheck
        case .approveFolder: return .folderOpen
        case .plan: return .clipboardText
        case .goal: return .target
        case .add: return .plus
        case .close: return .x
        case .check: return .check
        case .edit: return .pencilSimple
        case .delete: return .trash
        case .copy: return .copy
        case .search: return .magnifyingGlass
        case .send: return .paperPlaneTilt
        case .stop: return .stop
        case .refresh: return .arrowsClockwise
        case .discard: return .arrowUUpLeft
        case .attach: return .paperclip
        case .addImage: return .imageSquare
        case .more: return .dotsThree
        case .compose: return .notePencil
        case .queue: return .listNumbers
        case .ai: return .sparkle
        case .clock: return .clock
        case .pause: return .pause
        case .chevronDown: return .caretDown
        case .chevronRight: return .caretRight
        case .chevronLeft: return .caretLeft
        case .arrowDown: return .arrowDown
        case .arrowUp: return .arrowUp
        case .dot: return .circle
        case .spinner: return .circleNotch
        case .folder: return .folder
        case .file: return .file
        case .fileText: return .fileText
        case .fileCode: return .fileCode
        case .fileData: return .bracketsCurly
        case .fileImage: return .fileImage
        case .fileVideo: return .fileVideo
        case .filePdf: return .filePdf
        case .fileZip: return .fileZip
        case .image: return .image
        case .code: return .code
        case .web: return .globe
        case .tool: return .wrench
        case .computer: return .laptop
        case .model: return .cpu
        case .camera: return .camera
        case .question: return .question
        case .thinking: return .brain
        case .lan: return .wifiHigh
        case .offline: return .wifiSlash
        case .scan: return .qrCode
        case .unpair: return .linkBreak
        case .notifications: return .bell
        case .update: return .arrowsClockwise
        case .radio: return .circle
        case .radioOn: return .radioButton
        case .checkbox: return .square
        case .checkboxOn: return .checkSquare
        case .appleSignIn: return .appleLogo
        case .googleSignIn: return .googleLogo
        case .emailSignIn: return .envelope
        case .signOut: return .signOut
        case .mic: return .microphone
        case .micOff: return .microphoneSlash
        case .waveform: return .waveform
        case .keyboard: return .keyboard
        case .asleep: return .moon
        case .group: return .folder
        case .calendar: return .calendarBlank
        case .share: return .export
        case .pin: return .pushPin
        case .unpin: return .pushPinSlash
        case .filter: return .funnelSimple
        case .suggestion: return .arrowElbowDownRight
        case .textSize: return .textAa
        case .archive: return .archive
        case .github: return .githubLogo
        case .pullRequest: return .gitPullRequest
        case .slack: return .slackLogo
        case .webhook: return .webhooksLogo
        case .play: return .play
        case .key: return .key
        case .bug: return .bug
        case .tip: return .lightbulb
        case .shapeNote: return .note
        case .tag: return .tag
        case .usage: return .chartBar
        case .hide: return .eyeSlash
        case .people: return .usersThree
        case .starts: return .lightning
        case .palm: return .handPalm
        case .uses: return .plugs
        }
    }
}

/// The icon sizes (points): `sm` 16 inline with meta, `md` 20 the default, `lg` 24 in toolbars and
/// buttons, `tab` 26 the icon-only tab bar, `illustration` for an empty state. Scaled
/// with Dynamic Type.
public enum IconSize: CGFloat, CaseIterable, Sendable {
    case sm = 16
    case md = 20
    case lg = 24
    case tab = 26
    case illustration = 48
}

/// One weight per role: `regular`; `fill` for the selected/active state; `duotone` for empty-state
/// illustrations. No thin/light/bold.
public enum IconWeight: CaseIterable, Sendable {
    case regular, fill, duotone

    var phosphor: Ph.IconWeight {
        switch self {
        case .regular: return .regular
        case .fill: return .fill
        case .duotone: return .duotone
        }
    }
}

/// Every icon in the app: `Icon(.branch)`, `Icon(.approve, size: .lg, weight: .fill)`. Decorative
/// (hidden from VoiceOver) unless it gets a `label`. Colour comes from the foreground style: give it
/// a `Theme` colour.
public struct Icon: View {
    let name: IconName
    let weight: IconWeight
    let label: String?
    @ScaledMetric private var side: CGFloat

    public init(_ name: IconName, size: IconSize = .md, weight: IconWeight = .regular, label: String? = nil) {
        self.name = name
        self.weight = weight
        self.label = label
        _side = ScaledMetric(wrappedValue: size.rawValue, relativeTo: .body)
    }

    public var body: some View {
        let image = name.glyph.weight(weight.phosphor)
            .renderingMode(.template)
            .aspectRatio(contentMode: .fit)
            .frame(width: side, height: side)
        if let label {
            image.accessibilityLabel(label)
        } else {
            image.accessibilityHidden(true)
        }
    }
}
