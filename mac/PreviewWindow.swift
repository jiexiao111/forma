import AppKit
import WebKit

// Only the two trusted viewer pages can occupy the main frame. An HTML
// document is confined to a sandboxed subframe with a one-use local URL.
@MainActor
final class PreviewWindow: NSWindow, WKScriptMessageHandler, WKNavigationDelegate {
    private let viewerURL: URL
    private var titleChange: NSKeyValueObservation?

    init?(address: String, name: String) {
        guard let url = URL(string: address),
              address.range(of: #"^http://127\.0\.0\.1:[0-9]{1,5}/d/[\w-]{32}/(zoom\.html\?id=[\w-]{43}|reader\.html\?id=[\w-]{32})$"#,
                            options: .regularExpression) != nil,
              let screen = NSScreen.screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) }) ?? NSScreen.main
        else { return nil }
        viewerURL = url
        let area = screen.visibleFrame
        let frame = area.insetBy(dx: area.width * 0.025, dy: area.height * 0.03).integral
        let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        super.init(contentRect: NSWindow.contentRect(forFrameRect: frame, styleMask: style),
                   styleMask: style, backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        collectionBehavior = [.moveToActiveSpace, .fullScreenPrimary]
        contentMinSize = NSSize(width: 360, height: 220)
        title = name
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(self, name: "closePreview")
        let browser = WKWebView(frame: .zero, configuration: configuration)
        browser.navigationDelegate = self
        if url.lastPathComponent == "reader.html" {
            // Nested Markdown links reuse this window, not the workbench.
            titleChange = browser.observe(\.title) { [weak self] web, _ in
                if let title = web.title, !title.isEmpty { self?.title = title }
            }
        }
        contentView = browser
        initialFirstResponder = browser
        browser.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let target = navigationAction.targetFrame else {
            decisionHandler(.cancel)
            return
        }
        if target.isMainFrame {
            decisionHandler(url == viewerURL ? .allow : .cancel)
            return
        }
        let embedded = viewerURL.lastPathComponent == "reader.html" &&
            url.scheme == viewerURL.scheme && url.host == viewerURL.host && url.port == viewerURL.port &&
            url.path.range(of: #"^/preview/[\w-]{32}$"#, options: .regularExpression) != nil
        decisionHandler(embedded ? .allow : .cancel)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "closePreview" && message.frameInfo.isMainFrame { close() }
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.contains(.command), event.charactersIgnoringModifiers == "w" {
            performClose(nil)
            return true
        }
        // Route history shortcuts to the reader even when the diagram has focus.
        if viewerURL.lastPathComponent == "reader.html",
           event.modifierFlags.intersection([.command, .control, .option, .shift]) == .command,
           let key = event.charactersIgnoringModifiers, key == "[" || key == "]",
           let browser = contentView as? WKWebView {
            let button = key == "[" ? "backFile" : "forwardFile"
            browser.evaluateJavaScript("""
                if (!document.querySelector('#imageViewer[open]')) {
                    document.getElementById('\(button)')?.click()
                }
                """)
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func close() {
        titleChange = nil
        if let browser = contentView as? WKWebView {
            browser.configuration.userContentController.removeScriptMessageHandler(forName: "closePreview")
            browser.stopLoading()
            contentView = nil
        }
        super.close()
    }
}
