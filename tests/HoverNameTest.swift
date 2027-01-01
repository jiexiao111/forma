// Opt-in AppKit regression. Compile mac/HoverName.swift and tests/HoverNameTest.swift
// together with swiftc. The window stays offscreen and receives only synthetic events.
import AppKit

@main @MainActor
enum HoverNameTest {
    static func check(_ result: Bool, _ message: String) {
        guard !result else { return }
        fputs("FAIL " + message + "\n", stderr)
        exit(1)
    }

    static func pixels(_ field: HoverName, trailing: CGFloat? = nil) -> Data {
        var rect = field.bounds
        if let trailing {
            rect.origin.x = rect.maxX - trailing
            rect.size.width = trailing
        }
        let bitmap = field.bitmapImageRepForCachingDisplay(in: rect)!
        field.cacheDisplay(in: rect, to: bitmap)
        return bitmap.representation(using: .png, properties: [:])!
    }

    static func main() async throws {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 130),
                              styleMask: [.titled], backing: .buffered, defer: false)
        func name(_ text: String, y: CGFloat, fitted: Bool = false) -> HoverName {
            let label = HoverName()
            label.stringValue = text
            label.font = .systemFont(ofSize: 13)
            label.frame = NSRect(x: 10, y: y, width: 146, height: 20)
            window.contentView!.addSubview(label)
            if fitted {
                label.translatesAutoresizingMaskIntoConstraints = false
                label.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 10).isActive = true
                label.bottomAnchor.constraint(equalTo: window.contentView!.bottomAnchor, constant: -y).isActive = true
                label.heightAnchor.constraint(equalToConstant: 20).isActive = true
                window.contentView!.layoutSubtreeIfNeeded()
            }
            return label
        }
        func event(_ type: NSEvent.EventType) -> NSEvent {
            NSEvent.enterExitEvent(with: type, location: .zero, modifierFlags: [], timestamp: 0,
                                   windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                   trackingNumber: 0, userData: nil)!
        }
        let enter = event(.mouseEntered), leave = event(.mouseExited)
        let prefix = "超长文件名仅末尾不同的设计评审稿-"
        let a = name(prefix + "v12.md", y: 90), b = name(prefix + "v13.markdown", y: 60)
        // Auto Layout can fit the entire name in a fractional point width on Retina.
        let short = name("测试v2.markdown", y: 30, fitted: true)
        let start = pixels(a), still = pixels(short)
        check(start == pixels(b), "长名称起始位置应相同")
        let narrow = a.frame
        short.mouseEntered(with: enter)
        a.mouseEntered(with: enter)
        try await Task.sleep(for: .milliseconds(250))
        a.mouseExited(with: leave)
        try await Task.sleep(for: .milliseconds(700))
        check(start == pixels(a) && still == pixels(short), "快速划过或完整名称不应滚动")
        short.mouseExited(with: leave)

        a.mouseEntered(with: enter)
        try await Task.sleep(for: .milliseconds(950))
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            check(start == pixels(a), "减少动态效果时应保持静止")
            print("PASS 减少动态效果，跳过滚动验证")
            return
        }
        check(start != pixels(a) && a.frame == narrow, "只应移动文本")
        a.mouseExited(with: leave)
        b.mouseEntered(with: enter)
        try await Task.sleep(for: .milliseconds(400))
        check(start == pixels(a) && start == pixels(b), "移开应复位，另一项重新等待")

        // Compare the actual rendered extension to an untruncated field.
        let full = name(b.stringValue, y: 0, fitted: true)
        try await Task.sleep(for: .seconds(5))
        check(pixels(b, trailing: 72) == pixels(full, trailing: 72), "滚动应显示完整版本号和扩展名")
        b.setFrameSize(full.frame.size)
        try await Task.sleep(for: .milliseconds(900))
        check(pixels(b) == pixels(full), "宽度足够时应回到开头并保持静止")
        print("PASS 快速划过、短名称、切换复位、查看后缀、放宽窗口")
    }
}
