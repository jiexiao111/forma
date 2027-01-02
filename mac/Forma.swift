import AppKit
import UniformTypeIdentifiers

@main
private enum Forma {
    @MainActor
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        #if !FORMA_TEST
        if !(ProcessInfo.processInfo.environment["FORMA_HOME"] ?? "").isEmpty ||
            CommandLine.arguments.contains(where: { $0.hasPrefix("--smoke-") || $0.hasPrefix("--test-") }) {
            fputs("请使用 Forma Test.app 运行隔离测试。\n", stderr)
            exit(1)
        }
        #endif
        let app = NSApplication.shared
        do {
            let lock = try LibraryLock()
            app.setActivationPolicy(.regular)
            let delegate = MenuController(directory: lock.directory)
            app.delegate = delegate
            withExtendedLifetime((delegate, lock)) { app.run() }
        } catch ServiceError.duplicate {
            fputs("同一份文档库已有 Forma 正在运行。\n", stderr)
        } catch {
            let dialog = NSAlert()
            dialog.messageText = "无法打开 Forma 文档库"
            dialog.informativeText = error.localizedDescription
            app.activate(ignoringOtherApps: true)
            dialog.runModal()
        }
    }
}

struct MenuPath {
    let directory: String?
    let name: String

    static func drafts(at path: String?) -> MenuPath {
        guard let path else { return MenuPath(directory: nil, name: "草稿箱") }
        let root = URL(fileURLWithPath: path, isDirectory: true)
        if root.lastPathComponent == "Drafts" { return MenuPath(directory: nil, name: "本机草稿箱") }
        return MenuPath(directory: root.deletingLastPathComponent().lastPathComponent, name: root.lastPathComponent)
    }

    private var prefix: String {
        guard let directory, !directory.isEmpty else { return "" }
        return directory == "/" ? "/" : directory + "/"
    }
    var fullName: String { prefix + name }

    @MainActor
    func show(on item: NSMenuItem) {
        guard let directory, !directory.isEmpty else {
            item.title = name
            return
        }
        let font = NSFont.menuFont(ofSize: 0)
        func width(_ text: String) -> CGFloat {
            (text as NSString).size(withAttributes: [.font: font]).width
        }
        // Leave room for both the project and the filename, even on long paths.
        func fit(_ text: String, in space: CGFloat) -> String {
            guard width(text) > space else { return text }
            var low = 0, high = text.count
            func shortened(_ n: Int) -> String {
                String(text.prefix((n + 1) / 2)) + "…" + text.suffix(n / 2)
            }
            while low + 1 < high {
                let mid = (low + high) / 2
                if width(shortened(mid)) <= space { low = mid } else { high = mid }
            }
            return shortened(low)
        }
        let limit: CGFloat = 440
        var path = prefix
        let parts = directory.split(separator: "/")
        if parts.count > 2, width(prefix + name) > limit {
            path = "\(parts[0])/…/\(parts[parts.count - 1])/"
        }
        let file = fit(name, in: max(limit / 2, limit - width(path)))
        path = fit(path, in: limit - width(file))
        let label = NSMutableAttributedString(string: path, attributes: [
            .font: font, .foregroundColor: NSColor.secondaryLabelColor
        ])
        label.append(NSAttributedString(string: file, attributes: [.font: font]))
        item.attributedTitle = label
        item.setAccessibilityLabel(fullName)
    }
}

@MainActor
final class ProjectPicker: NSObject {
    let menu = NSMenu(title: "选择 Codex 工程")
    private var selection: String?
    private let expires: Date

    init(_ prompt: ProjectChoice) {
        expires = Date(timeIntervalSince1970: prompt.expiresAt / 1000)
        super.init()
        let folder = (prompt.folder as NSString).lastPathComponent
        let title = "为「\(folder)」选择工程（仅本次）"
        menu.addItem(withTitle: title, action: nil, keyEquivalent: "").toolTip = prompt.folder
        let names = Dictionary(grouping: prompt.projects, by: \.name)
        for project in prompt.projects {
            var label = project.name
            if let matches = names[label], matches.count > 1 {
                let suffix = String(project.id.suffix(6))
                let duplicate = matches.contains { $0.id != project.id && $0.id.hasSuffix(suffix) }
                label += " · " + (duplicate ? project.id : suffix)
            }
            let item = menu.addItem(withTitle: label, action: #selector(select(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = project.id
            item.image = NSImage(systemSymbolName: "folder", accessibilityDescription: nil)
            if let path = project.path {
                let detail = (path as NSString).abbreviatingWithTildeInPath
                if #available(macOS 14.4, *) { item.subtitle = detail }
                else { item.title += " · " + detail }
                item.toolTip = path
                item.setAccessibilityLabel(label + "，" + detail)
            }
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: "取消", action: #selector(select(_:)), keyEquivalent: "").target = self
    }

    @objc private func select(_ sender: NSMenuItem) {
        selection = sender.representedObject as? String
    }

    @objc private func expire(_ timer: Timer) {
        menu.cancelTracking()
    }

    func choose(at button: NSButton? = nil) -> String? {
        guard expires.timeIntervalSinceNow > 0 else { return nil }
        let timer = Timer(fireAt: expires, interval: 0, target: self, selector: #selector(expire(_:)),
                          userInfo: nil, repeats: false)
        RunLoop.main.add(timer, forMode: .eventTracking)
        defer { timer.invalidate() }
        let point = button.map { NSPoint(x: $0.bounds.maxX - menu.size.width, y: $0.bounds.maxY + 4) }
        menu.popUp(positioning: nil, at: point ?? NSEvent.mouseLocation, in: button)
        return selection
    }
}

@MainActor
final class MenuController: NSObject, NSApplicationDelegate, NSMenuDelegate, NSMenuItemValidation {
    private let service: LocalService
    private let appName = ProcessInfo.processInfo.processName

    init(directory: URL) {
        service = LocalService(directory: directory)
        super.init()
        #if FORMA_TEST
        if CommandLine.arguments.contains("--test-control") {
            FileHandle.standardOutput.write(Data((directory.path + "\n").utf8))
        }
        #endif
    }
    private var previewWindow: PreviewWindow?
    private var filesWindow: FilesWindow?
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu(title: "Forma")
    private let draftsMenu = NSMenu(title: "草稿箱")
    private let recentMenu = NSMenu(title: "最近打开")
    private let projectMenu = NSMenu(title: "默认会话工程")
    private var projects: [CodexProject]?
    private var defaultProject: CodexProject?
    private var defaultSessionMode: SessionMode = .readonly
    private var projectError: String?
    private var trackingProjects = false
    private var drafts = [Document]()
    private var recent = [Document]()
    private var draftsPath: String?
    private var currentId: String?
    private var current: Document? { (recent + drafts).first { $0.id == currentId } }
    private var pending = [Int: Command]()
    private var fileActions = [Int: FileRequest]()
    private var ready = false
    private var problem: String?
    private var warning: String?
    private var launchAction = true
    private var opening: Bool { pending.values.contains { $0.opensDocument } }
    private var fallbackShown = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMainMenu()
        for m in [menu, draftsMenu, recentMenu, projectMenu] {
            m.delegate = self
            m.autoenablesItems = false
        }
        item.menu = menu
        if let button = item.button {
            let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
                guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
                Mark.draw(in: ctx, filled: false)
                return true
            }
            image.isTemplate = true
            button.image = image
            button.title = " " + appName
            button.imagePosition = .imageLeading
            button.setAccessibilityLabel(appName)
        }
        service.onResponse = { [weak self] reply in self?.receive(reply) }
        service.onStop = { [weak self] error in self?.failed(error) }
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(didActivateApp(_:)),
            name: NSWorkspace.didActivateApplicationNotification, object: nil)
        let args = CommandLine.arguments
        #if FORMA_TEST
        // Only the parent that owns this pipe can end this exact test run.
        if args.contains("--test-control") {
            DispatchQueue.global().async {
                _ = FileHandle.standardInput.readDataToEndOfFile()
                // AppKit may enter a nested loop waiting for the editor's save.
                // Keep the main dispatch queue available to complete that save.
                RunLoop.main.perform { MainActor.assumeIsolated { NSApp.terminate(nil) } }
            }
        }
        if let i = args.firstIndex(of: "--smoke-quit-after"), i + 1 < args.count,
           let seconds = Double(args[i+1]), seconds.isFinite, seconds > 0, seconds < 3600 {
            Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { _ in
                MainActor.assumeIsolated { NSApp.terminate(nil) }
            }
        }
        #endif
        // Service updates and the Codex CLI must leave the user's app in front.
        if !args.contains("--background") && !args.contains(where: { $0.hasPrefix("--smoke-") }) {
            showFiles()
        }
        start()
    }

    private func installMainMenu() {
        let bar = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let menu = NSMenu(title: title)
            bar.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = menu
            return menu
        }
        let app = submenu(appName)
        app.addItem(withTitle: "隐藏 " + appName, action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "隐藏其他应用", action: #selector(NSApplication.hideOtherApplications(_:)),
                    keyEquivalent: "h").keyEquivalentModifierMask = [.command, .option]
        app.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "退出 " + appName, action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let file = submenu("文件")
        add(file, "新建文档", nil, #selector(create), key: "n")
        // The file tree already uses ⌘O to open the selected row.
        add(file, "打开文档…", nil, #selector(openFile))
        file.addItem(.separator())
        file.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        let edit = submenu("编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let window = submenu("窗口")
        window.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(.separator())
        add(window, "所有文件", nil, #selector(showFiles))
        NSApp.mainMenu = bar
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(create) || item.action == #selector(openFile) {
            return ready && !opening
        }
        return true
    }

    // A sidebar can stay visible without ever receiving a web focus event.
    @objc private func didActivateApp(_ notification: Notification) {
        guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
              app.bundleIdentifier == "com.openai.codex" else { return }
        service.codexActivated()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let window = filesWindow, window.documentID != nil else { return .terminateNow }
        window.prepareToClose { saved in sender.reply(toApplicationShouldTerminate: saved) }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        service.shutdown()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        // Command-Tab can activate the app without sending a Dock reopen.
        // Let AppKit finish choosing a key window (including previews and panels).
        DispatchQueue.main.async { [weak self] in
            guard NSApp.isActive, NSApp.keyWindow == nil, NSApp.modalWindow == nil else { return }
            self?.showFiles()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        // A visible preview is not a substitute for the main window.
        showFiles()
        return false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    @objc private func start() {
        problem = nil
        warning = nil
        refreshStatus()
        do {
            try service.start(codexApp: NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.openai.codex"))
        } catch { failed(error) }
    }

    private func failed(_ error: Error) {
        service.stop()
        filesWindow?.showError(error.localizedDescription)
        ready = false
        pending.removeAll()
        fileActions.removeAll()
        problem = error.localizedDescription
        refreshStatus()
        alert("无法连接 Forma 本地服务", error.localizedDescription)
    }

    private func refreshStatus() {
        item.button?.title = " " + appName + ((opening || (!ready && problem == nil)) ? "…" : "")
        item.button?.toolTip = problem ?? warning ?? current?.path ?? appName
    }

    private func request(_ action: Command, path: String? = nil, docId: String? = nil, projectId: String? = nil,
                         mode: SessionMode? = nil, decision: FolderDecision? = nil, file: FileRequest? = nil) {
        guard ready, action == .manageFile || !pending.values.contains(action), !action.opensDocument || !opening else { return }
        do {
            let id = try service.send(action, path: path, docId: docId, projectId: projectId,
                                      mode: mode, decision: decision, file: file)
            pending[id] = action
            if let file { fileActions[id] = file }
            if action.opensDocument {
                warning = nil
                refreshStatus()
            }
        } catch { failed(error) }
    }

    private func receive(_ response: Response) {
        if response.event == "chooseProject", let prompt = response.projectChoice {
            service.chooseProject(prompt) {
                let picker = ProjectPicker(prompt)
                if let id = prompt.docId { return filesWindow?.chooseProject(picker, for: id) }
                return picker.choose()
            }
            return
        }
        if response.event == "checkSidebar", let check = response.sidebar {
            service.checkSidebar(check)
            return
        }
        if response.event == "moveConversation", let move = response.conversation {
            guard pending.values.contains(.resolveFolder) else { return }
            service.moveConversation(move)
            return
        }
        if response.event == "imageWindow" || response.event == "fileWindow" {
            if let preview = PreviewWindow.open(response, replacing: previewWindow) {
                previewWindow = preview
            }
            return
        }
        if response.event == "startupError", let message = response.message {
            failed(NSError(domain: "Forma", code: 1, userInfo: [NSLocalizedDescriptionKey: message]))
            return
        }
        if response.event == "renamed" {
            request(.list)
            refreshFiles()
            return
        }
        if response.event == "reviewFile" {
            filesWindow?.openReview(response)
            return
        }
        if response.event == "chooseMove", let prompt = response.move {
            chooseMove(prompt)
            return
        }
        if response.event == "confirmRename", let prompt = response.rename {
            confirmRename(prompt)
            return
        }
        if response.event == "confirmTrash", let prompt = response.trash {
            confirmTrash(prompt)
            return
        }
        if response.event == "chooseFolder" {
            guard let id = response.docId, !id.isEmpty else {
                alert("无法选择任务文件夹", "请重新打开工作台后再试。")
                return
            }
            chooseFolder(for: id, path: response.path, message: response.message)
            return
        }
        if response.event == "revealMaterials" {
            revealMaterials(at: response.path)
            return
        }
        if response.event == "fallback" {
            if response.docId == currentId && !opening {
                offerBrowser(response.browserUrl, message: response.message)
            }
            return
        }

        let isReady = response.event == "ready"
        // Opening from an existing Codex chat has no pending menu request.
        let fromChat = response.event == "openWorkbench"
        let command = response.event == nil ? response.id.flatMap { pending.removeValue(forKey: $0) } : nil
        if let prompt = response.confirmation, response.event == "confirmFolder" {
            confirmFolder(prompt)
            return
        }
        guard isReady || fromChat || command != nil else { return }
        defer { refreshStatus() }
        if response.cancelled == true, command != .manageFile { return }

        if command == .allFiles {
            if let folders = response.folders {
                filesWindow?.show(folders, ignored: response.ignoredPaths ?? [], docID: response.docId,
                                  path: response.path, linked: response.hasFileSessions)
                // A picker can register a new file while the catalog is loading.
                if response.docId != filesWindow?.documentID { refreshFiles() }
            }
            else { filesWindow?.showError(response.error ?? "无法读取文件列表，请刷新后重试。") }
            return
        }
        if command == .manageFile {
            guard let id = response.id, let file = fileActions.removeValue(forKey: id) else { return }
            if file.operation == .createDocument, let path = response.path, response.ok != false {
                filesWindow?.openCreated(path, for: file)
            }
            if file.operation.opensFile {
                filesWindow?.openResult(response, for: file)
                return
            }
            if file.operation == .preview {
                filesWindow?.previewResult(response, for: file)
                return
            }
            if file.operation == .sessions || file.operation == .launch {
                if let url = filesWindow?.sessionResult(response, for: file) {
                    currentId = response.currentId ?? currentId
                    recent = response.recent ?? recent
                    drafts = response.drafts ?? drafts
                    fallbackShown = false
                    if !NSWorkspace.shared.open(url) {
                        alert("无法打开 Codex", "请检查 Codex 是否已安装。当前文档仍可在「所有文件」里编辑。")
                    }
                }
                if file.operation == .launch, response.cancelled != true { refreshFiles() }
                return
            }
            if response.ok == false { alert("文件操作未完成", response.error ?? "请刷新后重试。") }
            refreshFiles()
            return
        }
        if command == .resolveMove || command == .resolveRename || command == .resolveTrash {
            refreshFiles()
        }
        if command == .projects {
            if let updated = response.recent { recent = updated }
            // A background refresh can finish after the user changes their selection.
            if response.defaultProject?.id == defaultProject?.id, let updated = response.drafts {
                drafts = updated
                draftsPath = response.draftsPath
                defaultProject = response.defaultProject
            }
            let error = response.ok == false ? response.error ?? "无法读取 Codex 工程。" : nil
            guard projects != response.projects || projectError != error else { return }
            projects = response.projects
            projectError = error
            if trackingProjects { projectRows() }
            return
        }
        if response.ok == false {
            let text = response.error ?? "请稍后重试。"
            if command == .list { warning = text }
            else if command == .setDefaultProject { alert("无法设置默认会话工程", text) }
            else if command == .setDefaultSessionMode { alert("无法设置默认会话模式", text) }
            else if command == .showDrafts { alert("无法打开草稿箱", text) }
            else if command == .resolveMove { alert("无法移动到所选文件夹", text) }
            else if command == .resolveRename { alert("无法重命名任务文件夹", text) }
            else if command == .resolveTrash { alert("移到废纸篓时遇到问题", text) }
            else if command == .browseFolder || command == .resolveFolder { alert("无法打开任务文件夹", text) }
            else { alert("无法打开文档", text) }
            return
        }
        if command == .showDrafts {
            guard let path = response.draftsPath, path.hasPrefix("/"),
                  NSWorkspace.shared.open(URL(fileURLWithPath: path, isDirectory: true)) else {
                alert("无法打开草稿箱", "请检查默认会话工程的目录和访问权限。")
                return
            }
            return
        }
        if isReady || command == .list || command == .setDefaultProject {
            defaultProject = response.defaultProject
        }
        if isReady || command == .list || command == .setDefaultSessionMode {
            defaultSessionMode = response.defaultSessionMode ?? .readonly
        }
        if let updated = response.drafts {
            draftsPath = response.draftsPath
            drafts = updated
        }
        recent = response.recent ?? recent
        currentId = response.currentId ?? currentId
        if isReady {
            ready = true
            refreshFiles()
            request(.projects)
            guard launchAction else { return }
            launchAction = false
            let args = CommandLine.arguments
            if args.contains("--smoke-new") { create() }
            else if let i = args.firstIndex(of: "--smoke-open"), i + 1 < args.count {
                request(.open, path: URL(fileURLWithPath: args[i+1]).path)
            }
        } else if fromChat || command?.opensDocument == true {
            fallbackShown = false
            warning = response.warning
            guard let raw = response.url, let url = URL(string: raw) else {
                alert("无法打开工作台", "请从「最近打开」重新选择文档。")
                return
            }
            if url.scheme == "codex", url.host == "threads" {
                if !NSWorkspace.shared.open(url) { offerBrowser(response.browserUrl) }
            } else { openBrowser(raw) }
        }
    }

    private func alert(_ title: String, _ message: String) {
        let dialog = NSAlert()
        dialog.messageText = title
        dialog.informativeText = message
        dialog.addButton(withTitle: "好")
        NSApp.activate(ignoringOtherApps: true)
        dialog.runModal()
    }

    private func offerBrowser(_ url: String?, message: String? = nil) {
        guard !fallbackShown else { return }
        fallbackShown = true
        guard let url else {
            alert("未能打开 Codex 侧边栏", "请从 Forma 菜单选择「在浏览器中打开」。")
            return
        }
        let dialog = NSAlert()
        dialog.messageText = "未能打开 Codex 侧边栏"
        dialog.informativeText = message ?? "你可以在独立浏览器中继续编辑这篇文档。"
        dialog.addButton(withTitle: "在浏览器中打开")
        dialog.addButton(withTitle: "取消")
        NSApp.activate(ignoringOtherApps: true)
        if dialog.runModal() == .alertFirstButtonReturn { openBrowser(url) }
    }

    private func openBrowser(_ raw: String) {
        // Mark only the external launch, leaving the Codex sidebar URL unchanged.
        let surface = URLQueryItem(name: "surface", value: "browser")
        guard let url = URL(string: raw), url.scheme == "http", url.host == "127.0.0.1",
              url.port != nil, NSWorkspace.shared.open(url.appending(queryItems: [surface])) else {
            alert("未能打开浏览器", "请检查默认浏览器设置，然后重试。")
            return
        }
    }

    @objc private func create() { request(.new) }
    @objc private func createDraft() { request(.newDraft) }

    private func refreshFiles() {
        if let window = filesWindow, window.isVisible { request(.allFiles, docId: window.documentID) }
    }

    @objc private func showFiles() { displayFiles() }

    private func displayFiles(opening path: String? = nil) {
        if let modal = NSApp.modalWindow {
            modal.makeKeyAndOrderFront(nil)
            return
        }
        if filesWindow == nil {
            filesWindow = FilesWindow(refresh: { [weak self] in self?.refreshFiles() },
                                      perform: { [weak self] in self?.request(.manageFile, file: $0) })
        }
        guard let window = filesWindow else { return }
        NSApp.activate(ignoringOtherApps: true)
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        if let problem { window.showError(problem); return }
        if let path { window.openPicked(path) }
        else { refreshFiles() }
    }

    private func confirmTrash(_ prompt: TrashConfirmation) {
        let dialog = NSAlert()
        dialog.alertStyle = .warning
        let name = URL(fileURLWithPath: prompt.path).lastPathComponent
        dialog.messageText = prompt.folder ? "将整个文件夹「\(name)」移到废纸篓？" : "将「\(name)」移到废纸篓？"
        var message = prompt.folder
            ? "里面的所有文档、素材、子文件夹和其他文件都会一起移动。Codex 会话会保留。"
            : "只移动这篇文档，保留共享素材和 Codex 会话。"
        if prompt.pending > 0 {
            message += "\n移除后将无法继续审阅其中的 \(prompt.pending) 条建议。"
        }
        dialog.informativeText = message + "\n\n" + prompt.path
        dialog.addButton(withTitle: "取消").keyEquivalent = "\r"
        dialog.addButton(withTitle: "移到废纸篓").hasDestructiveAction = true
        NSApp.activate(ignoringOtherApps: true)
        let choice: FolderDecision.Choice = dialog.runModal() == .alertSecondButtonReturn ? .trash : .cancel
        request(.resolveTrash, decision: FolderDecision(token: prompt.token, choice: choice))
    }

    private func confirmFolder(_ prompt: FolderConfirmation) {
        let dialog = NSAlert()
        dialog.messageText = "如何打开「\(prompt.to)」？"
        dialog.informativeText = "新建会话会保留当前会话与「\(prompt.from)」的关联。重新绑定会保留对话历史，原文档和素材不移动。\n\n如需切换工程，请在 Codex 中确认。工程切换成功后才会更新关联，下一轮对话时自动核验工作目录。未匹配到工程时不指定工程。"
        dialog.addButton(withTitle: "新建会话并打开")
        dialog.addButton(withTitle: "重新绑定当前会话")
        dialog.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        NSApp.activate(ignoringOtherApps: true)
        let choice: FolderDecision.Choice
        switch dialog.runModal() {
        case .alertFirstButtonReturn: choice = .new
        case .alertSecondButtonReturn: choice = .rebind
        default: choice = .cancel
        }
        request(.resolveFolder, decision: FolderDecision(token: prompt.token, choice: choice))
    }

    private func directoryPicker() -> NSOpenPanel {
        let picker = NSOpenPanel()
        picker.canChooseDirectories = true
        picker.canChooseFiles = false
        picker.allowsMultipleSelection = false
        picker.canCreateDirectories = true
        return picker
    }

    private func chooseMove(_ prompt: MoveConfirmation) {
        guard ready, !pending.values.contains(.resolveMove) else { return }
        let source = URL(fileURLWithPath: prompt.path, isDirectory: prompt.folder)
        let picker = directoryPicker()
        picker.title = prompt.folder ? "移动任务文件夹" : "移动文档"
        let detail = prompt.folder
            ? "整个文件夹及其中的文档和素材将一起移动，保留原有会话关联。"
            : "只移动这篇文档。共享素材留在原处，文中的相对链接可能需要调整。"
        picker.message = "为「\(source.lastPathComponent)」选择目标文件夹。\(detail)\n\(prompt.path)"
        picker.prompt = "移动"
        picker.directoryURL = source.deletingLastPathComponent()
        NSApp.activate(ignoringOtherApps: true)
        guard picker.runModal() == .OK, let folder = picker.url, folder.isFileURL else {
            request(.resolveMove, decision: FolderDecision(token: prompt.token, choice: .cancel))
            return
        }
        request(.resolveMove, path: folder.path, decision: FolderDecision(token: prompt.token, choice: .move))
    }

    private func confirmRename(_ prompt: RenameConfirmation) {
        guard ready, !pending.values.contains(.resolveRename) else { return }
        let dialog = NSAlert()
        let name = URL(fileURLWithPath: prompt.path, isDirectory: true).lastPathComponent
        dialog.messageText = "将任务文件夹「\(name)」重命名为「\(prompt.name)」？"
        dialog.informativeText = "这会更改访达中的文件夹名称，当前会话保持不变。\n\n\(prompt.path)"
        dialog.addButton(withTitle: "取消").keyEquivalent = "\r"
        dialog.addButton(withTitle: "重命名")
        NSApp.activate(ignoringOtherApps: true)
        let choice: FolderDecision.Choice = dialog.runModal() == .alertSecondButtonReturn ? .rename : .cancel
        request(.resolveRename, decision: FolderDecision(token: prompt.token, choice: choice))
    }

    private func chooseFolder(for docId: String, path: String?, message: String?) {
        guard ready, !pending.values.contains(.browseFolder), !pending.values.contains(.resolveFolder) else { return }
        let picker = directoryPicker()
        picker.title = "选择任务文件夹"
        picker.message = message ?? "仅浏览文件夹，不会打开或切换 Codex 会话。"
        picker.prompt = "打开"
        if let path, path.hasPrefix("/") {
            picker.directoryURL = URL(fileURLWithPath: path, isDirectory: true)
        }
        NSApp.activate(ignoringOtherApps: true)
        if picker.runModal() == .OK, let folder = picker.url, folder.isFileURL {
            request(.browseFolder, path: folder.path, docId: docId)
        }
    }

    private func revealMaterials(at path: String?) {
        guard let path, path.hasPrefix("/"), !path.contains("\0"),
              path.hasSuffix("/assets") || path.hasSuffix(".assets"),
              let info = try? URL(fileURLWithPath: path).resourceValues(
                forKeys: [.isDirectoryKey, .isSymbolicLinkKey, .isPackageKey]),
              info.isDirectory == true, info.isSymbolicLink == false, info.isPackage == false,
              NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: path) else {
            alert("无法打开素材文件夹", "请检查文件夹是否存在，以及是否有权限访问。")
            return
        }
    }

    @objc private func openFile() {
        let picker = NSOpenPanel()
        picker.allowsMultipleSelection = false
        picker.allowedContentTypes = ["md", "markdown"].compactMap { UTType(filenameExtension: $0) }
        picker.prompt = "打开"
        picker.title = "打开 Markdown 文档"
        NSApp.activate(ignoringOtherApps: true)
        if picker.runModal() == .OK, let path = picker.url?.path { displayFiles(opening: path) }
    }

    @objc private func reopen(_ sender: NSMenuItem) {
        if let path = sender.representedObject as? String { displayFiles(opening: path) }
    }

    @objc private func browser() { request(.browser, docId: currentId) }

    @objc private func reveal() {
        if let path = current?.path { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
    }

    @objc private func showDrafts() { request(.showDrafts) }

    @objc private func selectProject(_ sender: NSMenuItem) {
        let id = sender.representedObject as? String
        if defaultProject?.id != id { request(.setDefaultProject, projectId: id) }
    }

    @objc private func selectSessionMode(_ sender: NSMenuItem) {
        guard let mode = sender.representedObject as? SessionMode, mode != defaultSessionMode else { return }
        request(.setDefaultSessionMode, mode: mode)
    }

    private func addSessionModeSetting(to menu: NSMenu) {
        let choices = NSMenu(title: "默认会话模式")
        choices.autoenablesItems = false
        for mode in SessionMode.allCases {
            let option = add(choices, mode.title, nil, #selector(selectSessionMode(_:)))
            option.representedObject = mode
            option.state = mode == defaultSessionMode ? .on : .off
            mode.configure(option)
        }
        let row = add(menu, "默认会话模式 · " + defaultSessionMode.title, "bubble.left.and.bubble.right")
        row.toolTip = "仅用于自动新建会话。已有会话保持原权限。"
        row.submenu = choices
        row.isEnabled = true
    }

    @objc private func quit() { NSApp.terminate(nil) }

    @discardableResult
    private func add(_ menu: NSMenu, _ title: String, _ symbol: String? = nil,
                     _ action: Selector? = nil, key: String = "") -> NSMenuItem {
        let row = NSMenuItem(title: title, action: action, keyEquivalent: key)
        row.target = self
        row.isEnabled = action != nil
        if let symbol { row.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) }
        menu.addItem(row)
        return row
    }

    private func documentRows(in menu: NSMenu, documents: [Document]) {
        if documents.isEmpty { add(menu, menu === draftsMenu ? "暂无草稿" : "暂无最近文档") }
        let draftRoot = menu === draftsMenu ? MenuPath.drafts(at: draftsPath).fullName : nil
        for doc in documents.prefix(menu === draftsMenu ? documents.count : 12) {
            let label = doc.folder ?? doc.name
            let shown = label.count > 40 ? String(label.prefix(36)) + "…" : label
            let row = add(menu, shown, doc.folder == nil ? "doc.text" : "folder", #selector(reopen(_:)))
            MenuPath(directory: draftRoot ?? doc.directory, name: label).show(on: row)
            row.representedObject = doc.path
            row.toolTip = doc.folder == nil ? doc.path : (doc.path as NSString).deletingLastPathComponent
            row.state = currentId == doc.id ? .on : .off
        }
    }

    private func projectRows() {
        projectMenu.removeAllItems()
        let select = #selector(selectProject(_:))
        add(projectMenu, "不指定工程", nil, select).state = defaultProject == nil ? .on : .off
        projectMenu.addItem(.separator())
        if let current = defaultProject, projects?.contains(where: { $0.id == current.id }) != true {
            let label = projects == nil ? current.name : current.name + "（不可用）"
            add(projectMenu, label).state = .on
        }
        if let projectError {
            add(projectMenu, "无法读取本机 Codex 工程").toolTip = projectError
        } else if let projects {
            if projects.isEmpty { add(projectMenu, "暂无本机 Codex 工程") }
            let names = Dictionary(grouping: projects, by: \.name)
            for project in projects {
                var title = project.name
                if let sameName = names[title], sameName.count > 1 {
                    if let path = project.path, sameName.filter({ $0.path == path }).count == 1 {
                        title += " · " + (path as NSString).abbreviatingWithTildeInPath
                    } else {
                        title += " · " + project.id.suffix(6)
                    }
                }
                let row = add(projectMenu, title, nil, select)
                row.representedObject = project.id
                row.toolTip = project.path
                row.state = project.id == defaultProject?.id ? .on : .off
            }
        } else {
            add(projectMenu, "正在读取 Codex 工程…")
        }
    }

    func menuWillOpen(_ menu: NSMenu) {
        if menu === projectMenu { trackingProjects = true }
    }

    func menuDidClose(_ menu: NSMenu) {
        if menu === projectMenu { trackingProjects = false }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        if menu === projectMenu {
            projectRows()
            return
        }
        menu.removeAllItems()
        if menu === draftsMenu {
            add(menu, "新建文档", "square.and.pencil", #selector(createDraft)).toolTip = "在草稿箱新建独立任务文件夹和第一篇文档"
            menu.addItem(.separator())
            documentRows(in: menu, documents: drafts)
            menu.addItem(.separator())
            add(menu, "在 Finder 中打开草稿箱", "folder", #selector(showDrafts)).toolTip = draftsPath
            return
        }
        if menu === recentMenu {
            documentRows(in: menu, documents: recent)
            return
        }

        if let problem {
            add(menu, "本地服务不可用", "exclamationmark.circle").toolTip = problem
            add(menu, "重新启动服务", "arrow.clockwise", #selector(start))
        } else if pending.values.contains(.setDefaultProject) {
            add(menu, "正在保存默认会话工程…")
        } else if pending.values.contains(.setDefaultSessionMode) {
            add(menu, "正在保存默认会话模式…")
        } else if !ready || opening {
            add(menu, ready ? "正在打开文档…" : "正在启动本地服务…")
        } else {
            request(.list)
            request(.projects)
            add(menu, "新建文档", "square.and.pencil", #selector(create), key: "n")
            add(menu, "打开文档…", "doc", #selector(openFile), key: "o")
            for (sub, symbol) in [(draftsMenu, "tray"), (recentMenu, "clock")] {
                let row = add(menu, sub.title, symbol)
                row.submenu = sub
                row.isEnabled = true
                if sub === draftsMenu {
                    MenuPath.drafts(at: draftsPath).show(on: row)
                    row.toolTip = draftsPath
                }
            }
            if let doc = current {
                menu.addItem(.separator())
                let name = doc.name.count > 30 ? String(doc.name.prefix(27)) + "…" : doc.name
                add(menu, name).toolTip = doc.path
                add(menu, "在浏览器中打开", "safari", #selector(browser))
                add(menu, "在 Finder 中显示", "folder", #selector(reveal))
            }
            menu.addItem(.separator())
            if #available(macOS 14.0, *) { menu.addItem(.sectionHeader(title: "设置")) }
            else { add(menu, "设置") }
            addSessionModeSetting(to: menu)
            let projectRow = add(menu, projectMenu.title, "folder.badge.gearshape")
            projectRow.submenu = projectMenu
            projectRow.isEnabled = true
            projectRow.toolTip = "切换新草稿的保存目录和默认会话工程。已有文档留在原处。"
            if let warning {
                menu.addItem(.separator())
                add(menu, "协作提示", "info.circle").toolTip = warning
            }
        }
        menu.addItem(.separator())
        add(menu, "退出 " + appName, "power", #selector(quit), key: "q")
    }
}
