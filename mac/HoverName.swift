import AppKit

// Move only the cell's drawing. The field retains its hit area, accessibility
// value and layout constraints, including when an outline row is reused.
final class HoverName: NSTextField {
    private var motion: Task<Void, Never>?
    private var hovering = false
    private var offset: CGFloat = 0

    convenience init() {
        self.init(labelWithString: "")
        maximumNumberOfLines = 1
        lineBreakMode = .byTruncatingTail
        allowsDefaultTighteningForTruncation = false
        allowsExpansionToolTips = false
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    override func mouseEntered(with event: NSEvent) { setHovering(true) }
    override func mouseExited(with event: NSEvent) { setHovering(false) }
    override func viewDidHide() { super.viewDidHide(); setHovering(false) }
    override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); setHovering(false) }

    override var stringValue: String {
        didSet { if hovering && oldValue != stringValue { setHovering(true) } }
    }

    override func setFrameSize(_ size: NSSize) {
        let width = bounds.width
        super.setFrameSize(size)
        if hovering && width != bounds.width { setHovering(true) }
    }

    // Intrinsic width omits the cell's alignment insets. Drawing at that
    // width can still replace the extension with an ellipsis.
    // Round to a backing pixel, not a point. A Retina layout can fit in 112.5 pt.
    private var fullWidth: CGFloat {
        let scale = window?.backingScaleFactor ?? 1
        return ceil((cell?.cellSize.width ?? 0) * scale) / scale
    }

    private func setHovering(_ active: Bool) {
        hovering = active
        motion?.cancel()
        motion = nil
        if offset != 0 { offset = 0; needsDisplay = true }
        guard active else { return }
        let distance = fullWidth - bounds.width
        guard distance > 0, bounds.width > 0, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        motion = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(600))
            let start = CACurrentMediaTime()
            while !Task.isCancelled, let self {
                self.offset = min(distance, (CACurrentMediaTime() - start) * 48)
                self.needsDisplay = true
                if self.offset == distance { return }
                try? await Task.sleep(for: .milliseconds(16))
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard offset > 0, let cell else { super.draw(dirtyRect); return }
        NSGraphicsContext.saveGraphicsState()
        bounds.clip()
        var frame = bounds
        frame.origin.x -= offset
        frame.size.width = fullWidth
        cell.draw(withFrame: frame, in: self)
        NSGraphicsContext.restoreGraphicsState()
    }
}
