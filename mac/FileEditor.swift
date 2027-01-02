import AppKit
import WebKit

// Each web view gets only its document's preferences. Neither the document ID
// nor the preference keys come from the page.
@MainActor
private final class FileViewPreferences: NSObject, WKScriptMessageHandlerWithReply {
    private let modeKey: String
    private let positionKey: String

    private var reviewState: String?

    init(documentID: String, reviewState: String?, editing: Bool) {
        self.reviewState = reviewState
        modeKey = "files.mode." + documentID
        positionKey = "files.position." + documentID
        super.init()
        if editing { self[modeKey] = "edit" }
    }

    #if FORMA_TEST
    private static var temporary = [String: Any]()
    private subscript(key: String) -> Any? {
        get { Self.temporary[key] }
        set { Self.temporary[key] = newValue }
    }
    #else
    private subscript(key: String) -> Any? {
        get { UserDefaults.standard.object(forKey: key) }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }
    #endif

    // Validate reads too. A stale or malformed preference must not prevent
    // opening the document. WebKit bridges both numbers and booleans to NSNumber.
    private static func position(_ body: Any?) -> [String: Double]? {
        guard let fields = body as? [String: NSNumber],
              fields.count == (fields["imageRatio"] == nil ? 4 : 5),
              fields.values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() && $0.doubleValue.isFinite }),
              let cursor = fields["cursor"]?.doubleValue, let anchor = fields["anchor"]?.doubleValue,
              let offset = fields["offset"]?.doubleValue, let top = fields["top"]?.doubleValue,
              // UTF-16 indices cannot exceed the service's 8 MiB UTF-8 file limit.
              [cursor, anchor].allSatisfy({ $0 >= 0 && $0 <= 8 * 1024 * 1024 && $0.rounded() == $0 }),
              top >= 0, top <= 100_000_000, abs(offset) <= 100_000_000 else { return nil }
        var result = ["cursor": cursor, "anchor": anchor, "offset": offset, "top": top]
        if let ratio = fields["imageRatio"]?.doubleValue {
            guard (0...1).contains(ratio) else { return nil }
            result["imageRatio"] = ratio
        }
        return result
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame else { return replyHandler(nil, "仅限主窗口。") }
        if message.name == "formaReviewState" {
            guard message.body is NSNull else { return replyHandler(nil, "无效的审阅请求。") }
            // The new per-file view consumes the handoff once, never from disk.
            let value: Any? = reviewState
            reviewState = nil
            return replyHandler(value ?? NSNull(), nil)
        }
        if message.name == "formaFilePosition" {
            if message.body is NSNull {
                let saved: Any? = Self.position(self[positionKey])
                return replyHandler(saved ?? NSNull(), nil)
            }
            guard let position = Self.position(message.body) else {
                return replyHandler(nil, "无效的文档位置。")
            }
            self[positionKey] = position
            return replyHandler(position, nil)
        }
        if message.body is NSNull {
            return replyHandler(self[modeKey] as? String ?? "read", nil)
        }
        guard let choice = message.body as? String, ["read", "edit", "source"].contains(choice) else {
            return replyHandler(nil, "无效的显示模式。")
        }
        self[modeKey] = choice == "read" ? nil : choice
        replyHandler(choice, nil)
    }
}

/// The native catalog opens only the per-file workbench served by Forma.
/// A document never gets access to the catalog or the native command channel.
@MainActor
final class FileEditor: NSView, WKNavigationDelegate, WKUIDelegate {
    private let message = NSTextField(wrappingLabelWithString: "")
    private var browser: WKWebView?
    private var page: URL?
    private(set) var documentID: String?
    var hasEditor: Bool { browser != nil }

    override init(frame: NSRect) {
        super.init(frame: frame)
        message.textColor = .secondaryLabelColor
        message.font = .systemFont(ofSize: 14)
        message.alignment = .center
        message.translatesAutoresizingMaskIntoConstraints = false
        addSubview(message)
        NSLayoutConstraint.activate([
            message.centerYAnchor.constraint(equalTo: centerYAnchor),
            message.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 24),
            message.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -24)
        ])
        reset()
    }

    required init?(coder: NSCoder) { fatalError() }

    func reset(_ text: String = "从侧边栏选择一篇文档，或按 ⌘F 搜索。") {
        browser?.navigationDelegate = nil
        browser?.uiDelegate = nil
        browser?.stopLoading()
        browser?.removeFromSuperview()
        browser = nil
        page = nil
        documentID = nil
        message.isHidden = false
        message.stringValue = text
    }

    func display(address: String, id: String, reviewState: String? = nil, editing: Bool = false) {
        guard address.range(of: #"^http://127\.0\.0\.1:[0-9]{1,5}/d/[\w-]{32}/$"#, options: .regularExpression) != nil,
              let url = URL(string: address + "?surface=files") else {
            reset("文档地址无效，请刷新文件列表后重试。")
            return
        }
        if page == url, documentID == id { return }
        reset("正在打开文档…")
        documentID = id
        page = url
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let preferences = FileViewPreferences(documentID: id, reviewState: reviewState, editing: editing)
        for name in ["formaFileMode", "formaFilePosition", "formaReviewState"] {
            config.userContentController.addScriptMessageHandler(preferences, contentWorld: .page, name: name)
        }
        let web = WKWebView(frame: bounds, configuration: config)
        web.autoresizingMask = [.width, .height]
        web.navigationDelegate = self
        web.uiDelegate = self
        web.setAccessibilityLabel("文档编辑器")
        browser = web
        addSubview(web)
        web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    // An unload notification is too late to await an asynchronous save in WebKit.
    func save() async -> Bool {
        guard let web = browser else { return true }
        let failure: String
        do {
            let result = try await web.callAsyncJavaScript("""
                if (window.formaSaveFile) return await window.formaSaveFile()
                return document.querySelector('.cm-content') ? '请先保存当前文档。' : ''
                """, arguments: [:], in: nil, contentWorld: .page)
            guard !Task.isCancelled, web === browser else { return false }
            if let problem = result as? String, problem.isEmpty { return true }
            failure = result as? String ?? "无法确认保存状态，请核对当前文档后重试。"
        } catch {
            guard !Task.isCancelled, web === browser else { return false }
            failure = "无法确认保存状态，请在右侧核对当前文档后重试。"
        }
        let alert = NSAlert()
        alert.messageText = "已保留当前文档"
        alert.informativeText = failure
        alert.addButton(withTitle: "返回文档")
        alert.runModal()
        return false
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let page, let url = action.request.url, let target = action.targetFrame else {
            decisionHandler(.cancel)
            return
        }
        // Allow only Forma's isolated HTML previews in child frames.
        let preview = url.scheme == page.scheme && url.host == page.host && url.port == page.port &&
            url.path.range(of: #"^/preview/[\w-]{32}$"#, options: .regularExpression) != nil
        decisionHandler((target.isMainFrame ? url == page : preview) ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        message.isHidden = true
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled {
            reset("无法打开文档。请检查 Forma 本地服务，再选择文档重试。")
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        reset("编辑器意外关闭。请重新选择文档并核对最近的修改。")
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage text: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard frame.isMainFrame, let window else { completionHandler(false); return }
        let panel = NSAlert()
        panel.messageText = text
        panel.addButton(withTitle: "取消")
        panel.addButton(withTitle: "确认")
        panel.beginSheetModal(for: window) { result in completionHandler(result == .alertSecondButtonReturn) }
    }
}
