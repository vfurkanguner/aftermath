import AftermathDesign
import AftermathKit
import SwiftUI

/// A thread moved by hand in Pinned and Threads. The list is always as it would be if the thread
/// were let go now: a slot stands where it goes, and the other rows make room for it.
///
/// The drag starts with SwiftUI's `onDrag`, which shares the long press with the row's menu. The
/// drop is UIKit's, on a clear view over the whole window: SwiftUI's drop targets never say that a
/// drag was given up, and a target on the list loses the drag to every row under the finger.
@MainActor
@Observable
final class ThreadDrag: NSObject, UIDropInteractionDelegate {
    /// What moves as one in the list: a part's heading, or a thread with what is open under it.
    struct Block: Equatable {
        /// nil: a heading.
        var id: String?
        var pinned: Bool
        var rows = 1
    }

    /// Where the thread in hand would go; nil while none is.
    private(set) var place: ThreadPlace?
    private(set) var steps = 0
    private(set) var drops = 0

    /// The list's rows after its header, as they are shown.
    @ObservationIgnored var blocks: [Block] = []
    @ObservationIgnored var reduceMotion = false
    /// Where a thread can go that is held over a place.
    @ObservationIgnored private var resolve: (ThreadPlace) -> ThreadPlace? = { $0 }
    @ObservationIgnored private var drop: (ThreadPlace) -> Void = { _ in }
    @ObservationIgnored private var lifted: String?
    @ObservationIgnored private var origin: ThreadPlace?
    @ObservationIgnored private var landing = false
    /// The finger, in the window.
    @ObservationIgnored private var finger: CGPoint?
    @ObservationIgnored private var start: CGFloat = 0
    /// The finger went somewhere: before that, one that starts near an edge does not scroll.
    @ObservationIgnored private var scrolls = false
    @ObservationIgnored private var link: CADisplayLink?
    @ObservationIgnored private var lastTick: CFTimeInterval = 0
    @ObservationIgnored private var settled: CFTimeInterval = 0
    @ObservationIgnored fileprivate weak var list: UICollectionView?
    /// Each drag has its own: the one before may still be landing when the next begins.
    @ObservationIgnored private var cover: UIView?

    /// Takes drags only: touches go to what is under it (the row's menu may have opened instead).
    private final class Cover: UIView {
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
            event?.type == .touches ? nil : super.hitTest(point, with: event)
        }
    }

    private static let type = "ai.aftermath.ios.thread"
    /// How near the list's edge it scrolls, and how fast at most (points, points a second).
    private static let edge: CGFloat = 80
    private static let speed: CGFloat = 1400
    /// How long rows get to make room before they are asked again.
    private static let settle: CFTimeInterval = 0.12

    /// A row was pressed long: it is dragged once the finger moves, or its menu opens.
    func lift(_ id: String, resolve: @escaping (ThreadPlace) -> ThreadPlace?, drop: @escaping (ThreadPlace) -> Void) -> NSItemProvider {
        // One still landing takes its layer away itself.
        if landing { finish() } else { cover?.removeFromSuperview() }
        lifted = id
        self.resolve = resolve
        self.drop = drop
        if let window = list?.window {
            let cover = Cover()
            cover.addInteraction(UIDropInteraction(delegate: self))
            self.cover = cover
            cover.frame = window.bounds
            cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            window.addSubview(cover)
        }
        let provider = NSItemProvider()
        // For this app only: other apps have no use for a thread.
        provider.registerDataRepresentation(forTypeIdentifier: Self.type, visibility: .ownProcess) { done in
            done(Data(id.utf8), nil)
            return nil
        }
        return provider
    }

    // MARK: the drop

    private func isCurrent(_ interaction: UIDropInteraction) -> Bool { interaction.view != nil && interaction.view === cover }

    func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
        lifted != nil && isCurrent(interaction) && session.localDragSession != nil && session.hasItemsConforming(toTypeIdentifiers: [Self.type])
    }

    func dropInteraction(_: UIDropInteraction, sessionDidEnter session: UIDropSession) {
        follow(session)
        start = finger?.y ?? 0
        scrolls = false
        landing = false
        home()
        guard link == nil else { return }
        let link = CADisplayLink(target: Ticker(self), selector: #selector(Ticker.tick))
        link.add(to: .main, forMode: .common)
        lastTick = CACurrentMediaTime()
        self.link = link
    }

    func dropInteraction(_: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
        follow(session)
        return UIDropProposal(operation: place == nil ? .cancel : .move)
    }

    func dropInteraction(_: UIDropInteraction, sessionDidExit _: UIDropSession) {
        finger = nil
        home()
    }

    func dropInteraction(_: UIDropInteraction, performDrop _: UIDropSession) {
        guard let place else { return }
        stop()
        landing = true
        drops += 1
        drop(place)
        // Should the system never say that the thread has landed, its row shows all the same.
        let number = drops
        Task {
            try? await Task.sleep(for: .seconds(1))
            if landing, number == drops { finish() }
        }
    }

    /// The thread flies from the finger into its slot.
    func dropInteraction(_: UIDropInteraction, previewForDropping _: UIDragItem, withDefault preview: UITargetedDragPreview) -> UITargetedDragPreview? {
        guard let list, let window = list.window, let slot = blocks.firstIndex(where: { $0.id == place?.id }), let frame = frame(slot, in: list) else { return preview }
        let target = list.convert(frame, to: window)
        guard window.bounds.intersects(target) else { return preview }
        return preview.retargetedPreview(with: UIDragPreviewTarget(container: window, center: CGPoint(x: target.midX, y: target.midY)))
    }

    func dropInteraction(_ interaction: UIDropInteraction, concludeDrop _: UIDropSession) {
        if isCurrent(interaction), landing { finish() }
    }

    /// Dropped or given up.
    func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd _: UIDropSession) {
        guard isCurrent(interaction) else {
            interaction.view?.removeFromSuperview()
            return
        }
        stop()
        cover?.removeFromSuperview()
        lifted = nil
        if !landing { animate { place = nil } }
    }

    private func finish() {
        landing = false
        animate { place = nil }
    }

    private func stop() {
        link?.invalidate()
        link = nil
        finger = nil
    }

    private func animate(_ change: () -> Void) {
        withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion, change)
    }

    // MARK: the finger

    /// The display link keeps its target: this one lets go of the drag.
    private final class Ticker {
        private weak var drag: ThreadDrag?
        init(_ drag: ThreadDrag) { self.drag = drag }
        @MainActor @objc func tick(_ link: CADisplayLink) {
            guard let drag else { return link.invalidate() }
            drag.tick()
        }
    }

    private func follow(_ session: UIDropSession) {
        guard let window = list?.window else { return }
        finger = session.location(in: window)
    }

    /// The thread is where it was before it was lifted.
    private func home() {
        if place == nil {
            guard let lifted, let i = blocks.firstIndex(where: { $0.id == lifted }) else { return }
            origin = ThreadPlace(id: lifted, pinned: blocks[i].pinned, before: i + 1 < blocks.count ? blocks[i + 1].id : nil)
        }
        animate { place = origin }
    }

    private func tick() {
        let now = CACurrentMediaTime()
        let passed = min(now - lastTick, 0.05)
        lastTick = now
        guard let list, let finger else { return }
        if abs(finger.y - start) > 12 { scrolls = true }
        if scrolls { scroll(list, finger, passed) }
        guard now - settled >= Self.settle, let held = target(in: list, y: list.convert(finger, from: nil).y),
              let next = resolve(held), next != place else { return }
        settled = now
        steps += 1
        animate { place = next }
    }

    private func scroll(_ list: UICollectionView, _ finger: CGPoint, _ passed: CFTimeInterval) {
        let inset = list.adjustedContentInset
        let seen = list.convert(list.bounds.inset(by: inset), to: nil)
        let up = Self.edge - (finger.y - seen.minY)
        let down = Self.edge - (seen.maxY - finger.y)
        guard up > 0 || down > 0 else { return }
        let near = min(max(up, down) / Self.edge, 1)
        let step = near * near * Self.speed * passed * (up > down ? -1 : 1)
        let top = -inset.top
        let bottom = max(top, list.contentSize.height + inset.bottom - list.bounds.height)
        let y = min(max(list.contentOffset.y + step, top), bottom)
        if y != list.contentOffset.y { list.contentOffset.y = y }
    }

    /// The place under the finger, `y` in the list's content. A neighbour makes room once the finger
    /// is past its middle; having made room its middle is on the other side, so nothing flickers.
    private func target(in list: UICollectionView, y: CGFloat) -> ThreadPlace? {
        guard let place, let slot = blocks.firstIndex(where: { $0.id == place.id }),
              list.numberOfSections == 1, list.numberOfItems(inSection: 0) == 1 + blocks.reduce(0, { $0 + $1.rows }) else { return nil }
        // Nothing goes over the Pinned heading; over Threads', with nothing pinned, Pinned begins.
        let first = blocks[0].pinned ? 1 : 0
        var at = slot
        var i = slot - 1
        while i >= first, let frame = frame(i, in: list), y < frame.midY {
            at = i
            i -= 1
        }
        if at == slot {
            i = slot + 1
            while i < blocks.count, let frame = frame(i, in: list), y > frame.midY {
                at = i + 1
                i += 1
            }
        }
        // All are pinned: under the last one Threads begins.
        if !blocks.contains(where: { !$0.pinned }), let last = frame(blocks.count - 1, in: list), y > last.maxY + Theme.Space.s6 {
            return ThreadPlace(id: place.id, pinned: false, before: nil)
        }
        if at == slot { return place }
        let heading = blocks[..<at].last { $0.id == nil }
        return ThreadPlace(id: place.id, pinned: heading?.pinned ?? true, before: at < blocks.count ? blocks[at].id : nil)
    }

    /// A block's frame in the list's content. The list is one section: the header, then the blocks.
    private func frame(_ block: Int, in list: UICollectionView) -> CGRect? {
        let first = 1 + blocks[..<block].reduce(0) { $0 + $1.rows }
        func item(_ i: Int) -> CGRect? { list.layoutAttributesForItem(at: IndexPath(item: i, section: 0))?.frame }
        guard let top = item(first), let bottom = item(first + blocks[block].rows - 1) else { return nil }
        return top.union(bottom)
    }
}

/// Finds the list's own view from inside its first row.
struct ThreadDropProbe: UIViewRepresentable {
    let drag: ThreadDrag

    func makeUIView(context: Context) -> Probe { Probe() }

    func updateUIView(_ view: Probe, context: Context) {
        view.drag = drag
        view.find()
    }

    final class Probe: UIView {
        weak var drag: ThreadDrag?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            find()
        }

        func find() {
            guard window != nil else { return }
            var up = superview
            while let view = up {
                if let list = view as? UICollectionView {
                    drag?.list = list
                    return
                }
                up = view.superview
            }
        }
    }
}

extension View {
    /// The row of the thread in hand: an empty slot where it will land.
    func threadSlot(_ held: Bool) -> some View {
        opacity(held ? 0 : 1)
            .background {
                if held {
                    RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous)
                        .fill(Theme.hover)
                        .padding(.horizontal, Theme.Space.s2)
                        .transition(.opacity)
                }
            }
    }
}
