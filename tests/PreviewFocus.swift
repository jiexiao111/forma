// Opt-in AppKit regression. Launch from tests/images.test.mjs with --native-focus.
// Only the temporary windows receive events. Never type into the real Codex app.
import AppKit
import WebKit

@main @MainActor
enum PreviewFocusTest {
    static var front: NSRunningApplication? { NSWorkspace.shared.frontmostApplication }
    static func check(_ ok: Bool, _ message: String) throws {
        if !ok { throw NSError(domain: "PreviewFocus", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
    }
    static func wait(_ message: String, until condition: () async throws -> Bool) async throws {
        for _ in 0..<100 {
            if try await condition() { return }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try check(false, message)
    }

    // Compare identities only. Do not fetch window titles, text or selection.
    static func focus(_ app: NSRunningApplication, _ attribute: String) -> CFTypeRef? {
        guard AXIsProcessTrusted() else { return nil }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.5)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return value
    }

    static func run(_ events: [Response], _ files: NSWindow) async throws {
        guard let codex = front, codex.bundleIdentifier == "com.openai.codex" else {
            try check(false, "请先将 Codex 切到前台再验证。")
            return
        }
        let window = focus(codex, kAXFocusedWindowAttribute)
        let control = focus(codex, kAXFocusedUIElementAttribute)
        // A late activation could be missed by checking only the last frame.
        let center = NSWorkspace.shared.notificationCenter
        var activations = 0
        let observer = center.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                          object: nil, queue: .main) { note in
            if note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication == codex {
                activations += 1
            }
        }
        defer { center.removeObserver(observer) }
        func returned(_ scenario: String) async throws {
            try await wait("关闭后未返回 Codex") { front == codex && codex.isActive }
            try await Task.sleep(nanoseconds: 350_000_000)
            try check(front == codex, "焦点未停留在 Codex")
            if let window {
                try check(CFEqual(window, focus(codex, kAXFocusedWindowAttribute)), "Codex 焦点窗口已变")
            }
            if let control {
                try check(CFEqual(control, focus(codex, kAXFocusedUIElementAttribute)), "Codex 焦点控件已变")
            }
            print("PASS", scenario, "Codex", window == nil ? "AX window unavailable" : "same window",
                  control == nil ? "AX control unavailable" : "same control")
        }
        func open(_ index: Int, replacing old: PreviewWindow? = nil) async throws -> PreviewWindow {
            try check(front == codex || front == .current, "验证期间前台已切换，停止测试")
            guard let preview = PreviewWindow.open(events[index], replacing: old),
                  let web = preview.contentView as? WKWebView else { throw CocoaError(.fileReadCorruptFile) }
            preview.setFrame(NSRect(x: 80, y: 90, width: 560, height: 360), display: true)
            try await wait("预览未获得键盘焦点") { preview.isKeyWindow && front == .current }
            // isLoading alone can be false before the module installs the dialog.
            try await wait("预览未显示测试内容") {
                guard !web.isLoading, web.url?.absoluteString == events[index].url else { return false }
                if events[index].event == "fileWindow" {
                    return try await web.evaluateJavaScript(
                        "document.getElementById('fileReader')?.textContent.includes('预览测试') === true"
                    ) as? Bool == true
                }
                return try await web.evaluateJavaScript(
                    "(document.querySelector('#imageViewer[open] img:not([hidden])')?.naturalWidth ?? 0) > 0"
                ) as? Bool == true
            }
            return preview
        }
        // Keep another window behind the preview. AppKit could otherwise
        // reactivate Codex by itself and conceal a missing return request.
        files.orderBack(nil)
        let first = try await open(0)
        guard let web = first.contentView as? WKWebView else { throw CocoaError(.fileReadCorruptFile) }
        _ = try await web.evaluateJavaScript("document.getElementById('closeImage').click()")
        try await returned("关闭图片按钮")
        try check(!first.isVisible, "点击后窗口仍然可见")

        let escape = try await open(1)
        let key = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: 0, windowNumber: escape.windowNumber, context: nil, characters: "\u{1b}",
            charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)!
        escape.sendEvent(key)
        try await returned("Esc")
        try check(!escape.isVisible, "Esc 后窗口仍然可见")

        let titleBar = try await open(0)
        titleBar.standardWindowButton(.closeButton)?.performClick(nil)
        try await returned("标题栏关闭")
        try check(!titleBar.isVisible, "点击标题栏关闭后窗口仍然可见")

        let original = try await open(0)
        let before = activations
        let replacement = try await open(1, replacing: original)
        try check(!original.isVisible, "旧窗口没有关闭")
        original.close() // A delayed second close must not affect the replacement.
        try await Task.sleep(nanoseconds: 350_000_000)
        try check(replacement.isKeyWindow && front == .current && activations == before, "换图时焦点提前返回")
        let commandW = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command,
            timestamp: 0, windowNumber: replacement.windowNumber, context: nil, characters: "w",
            charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13)!
        try check(replacement.performKeyEquivalent(with: commandW), "⌘W 未处理")
        try await returned("换图后 ⌘W")
        try check(!replacement.isVisible, "⌘W 后窗口仍然可见")

        let background = try await open(0)
        files.makeKeyAndOrderFront(nil)
        try await wait("辅助窗口未激活") { files.isKeyWindow }
        background.close()
        try await Task.sleep(nanoseconds: 350_000_000)
        try check(front == .current && files.isKeyWindow, "后台预览抢走了同应用窗口的焦点")
        print("PASS 其他窗口在前台")

        func backToCodex() async throws {
            try check(front == .current, "当前前台已变，停止测试")
            codex.activate(options: [])
            try await wait("无法准备下一项验证") { front == codex }
        }
        for index in [2, 3] {
            try await backToCodex()
            let side = try await open(0)
            let other = try await open(index, replacing: side)
            other.performClose(nil)
            try await Task.sleep(nanoseconds: 350_000_000)
            try check(!other.isVisible && front == .current, "不相关预览继承了焦点")
            print("PASS", index == 2 ? "所有文件图片" : "非图片预览")
        }

        try await backToCodex()
        let last = try await open(1)
        let switches = activations
        let helper = Process()
        helper.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
        helper.arguments = ["--other"]
        try helper.run()
        defer { if helper.isRunning { helper.terminate() } }
        try await wait("其他应用未激活") { front?.processIdentifier == helper.processIdentifier && !NSApp.isActive }
        last.close()
        try await Task.sleep(nanoseconds: 600_000_000)
        try check(!last.isVisible && front?.processIdentifier == helper.processIdentifier &&
                  switches == activations, "关窗后抢走其他应用的焦点")
        print("PASS 用户已切换应用")
    }

    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let files = NSWindow(contentRect: NSRect(x: 50, y: 80, width: 400, height: 180),
                             styleMask: [.titled], backing: .buffered, defer: false)
        files.title = "Forma · 焦点测试"
        Task { @MainActor in
            if CommandLine.arguments[1] == "--other" {
                app.activate(ignoringOtherApps: true)
                files.makeKeyAndOrderFront(nil)
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                exit(0)
            }
            do {
                let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
                try await run(JSONDecoder().decode([Response].self, from: data), files)
                exit(0)
            } catch {
                fputs("预览焦点验证失败　" + error.localizedDescription + "\n", stderr)
                exit(1)
            }
        }
        app.run()
    }
}
