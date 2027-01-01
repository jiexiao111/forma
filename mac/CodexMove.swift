import AppKit
import ApplicationServices

/// Session detection is passive. Only an explicit side-chat request may
/// select a native tab. Both paths accept only service-approved choices.
struct SidebarCheck: Decodable {
    struct Choice: Decodable {
        let id, title: String
        let project: String?
    }
    let token: String
    let url: URL?
    let fileLaunch: Bool?
    let choices: [Choice]
    struct SideChat: Decodable {
        let parent, parentTitle: String
        let create: Bool?
    }
    let sideChat: SideChat?

    func check() -> (result: String, threadId: String) {
        guard let sideChat else { return identify() }
        guard AXIsProcessTrusted() else { return ("permission", "") }
        guard fileLaunch == true, let url, url.scheme == "http", url.host == "127.0.0.1", url.port != nil,
              choices.count == 1, let side = choices.first, !side.title.isEmpty, !sideChat.parentTitle.isEmpty,
              UUID(uuidString: sideChat.parent) != nil, UUID(uuidString: side.id) != nil, (side.id == sideChat.parent) == (sideChat.create == true)
        else { return ("unavailable", "") }
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex")
        guard apps.count == 1, let process = apps.first else { return ("unavailable", "") }
        let app = AXUIElementCreateApplication(process.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.4)
        guard let value = attribute(app,"AXMainWindow"), CFGetTypeID(value) == AXUIElementGetTypeID() else { return ("panel", "") }
        let window = value as! AXUIElement
        let chat = AttachedChat(process: process, app: app, window: window, url: url,
                                parent: sideChat.parentTitle, title: side.title)
        let result = sideChat.create == true ? chat.create() : chat.open()
        return (result, result == "matched" ? side.id : "")
    }

    private func matchesProject(_ group: String, _ choice: Choice) -> Bool {
        // A pinned or unassigned chat may only have an ungrouped row.
        // The service also checks that its title is unique in the account.
        if fileLaunch == true && group.isEmpty { return true }
        guard let project = choice.project, !project.isEmpty else { return false }
        return CodexMove.belongsToProject(group, project)
    }

    func identify() -> (result: String, threadId: String) {
        guard AXIsProcessTrusted() else { return ("permission", "") }
        let files = fileLaunch == true
        let process: NSRunningApplication
        if files {
            let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex")
            guard apps.count == 1, let codex = apps.first else { return ("unavailable", "") }
            process = codex
        } else {
            guard let url, url.scheme == "http", url.host == "127.0.0.1", url.port != nil else {
                return ("unavailable", "")
            }
            guard let front = NSWorkspace.shared.frontmostApplication,
                  front.bundleIdentifier == "com.openai.codex" else { return ("background", "") }
            process = front
        }
        let app = AXUIElementCreateApplication(process.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.4)
        let windowKey = files ? "AXMainWindow" : "AXFocusedWindow"
        guard let value = attribute(app, windowKey), CFGetTypeID(value) == AXUIElementGetTypeID() else {
            return ("window", "")
        }
        let window = value as! AXUIElement
        guard attribute(window,"AXMain") as? Bool == true else { return ("window", "") }
        // A comment already has a binding. Only check whether its private
        // panel is on screen, even when the Files window owns keyboard focus.
        // Empty chats need not have a row in the conversation list yet.
        if files, let url {
            guard choices.count == 1, url.scheme == "http", url.host == "127.0.0.1", url.port != nil,
                  !process.isHidden, attribute(window, "AXMinimized") as? Bool != true else { return ("window", "") }
            var found = false
            let deadline = ProcessInfo.processInfo.systemUptime + 1.5
            visit(window, until: deadline, done: { found }) { element, role, _ in
                guard role == "AXWebArea", let address = attribute(element, "AXURL") as? URL else { return true }
                found = address == url && height(element) > 0
                return address.scheme == "app"
            }
            guard found, attribute(window, "AXMain") as? Bool == true else { return ("panel", "") }
            return ("matched", choices[0].id)
        }
        var host, panel: AXUIElement?
        var rows: [(AXUIElement, String)] = []
        let deadline = ProcessInfo.processInfo.systemUptime + 1.5
        visit(window, until: deadline, done: { host != nil && (files || panel != nil) && !rows.isEmpty }) { element, role, group in
            if role == "AXWebArea" {
                guard let address = attribute(element, "AXURL") as? URL else { return false }
                if address.scheme == "app" {
                    host = element
                    if files {
                        let title = label(element)
                        return choices.contains { $0.title == title }
                    }
                    return true
                }
                // The query distinguishes otherwise identical legacy tabs.
                if address == url { panel = element }
                return false
            }
            if role == "AXButton", string(element, "AXARIACurrent") == "page" {
                let title = label(element)
                if choices.contains(where: { $0.title == title && matchesProject(group, $0) }) {
                    rows.append((element,group))
                }
            }
            return true
        }
        guard files || process.isActive else { return ("background", "") }
        guard ProcessInfo.processInfo.systemUptime < deadline else { return ("timeout", "") }
        guard let host, attribute(window,"AXMain") as? Bool == true,
              let currentWindow = attribute(app, windowKey), CFEqual(window, currentWindow) else {
            return ("window", "")
        }
        if !files {
            guard let panel, attribute(panel,"AXURL") as? URL == url else { return ("panel", "") }
        }
        let title = label(host)
        guard !title.isEmpty else { return ("window", "") }
        let matches = choices.filter { choice in
            guard !choice.title.isEmpty, choice.title == title else { return false }
            return rows.contains { row, group in
                matchesProject(group, choice) &&
                    string(row,"AXARIACurrent") == "page" && label(row) == title
            }
        }
        guard matches.count == 1, let choice = matches.first else { return ("ambiguous", "") }
        return ("matched", choice.id)
    }
}

// Opening codex://threads/<child> would replace the parent conversation.
// Use the parent's existing tabs or its own Side chats summary. Never click
// a transcript link, a search result or a control inside a browser page.
private struct AttachedChat {
    let process: NSRunningApplication
    let app, window: Element
    let url: URL
    let parent, title: String
    private let deadline = ProcessInfo.processInfo.systemUptime + 4.5

    private struct State {
        var parent = false, workbench = false, ready = false, summary = false
        var tabs: [Element] = [], rows: [Element] = []
    }

    private var current: Bool {
        !process.isHidden && attribute(window,"AXMain") as? Bool == true &&
            attribute(window,"AXMinimized") as? Bool != true &&
            attribute(app,"AXMainWindow").map { CFEqual(window, $0) } == true
    }

    // The desktop initially labels the tab “Side chat”, while thread/list
    // reports the inherited parent title until the chat is renamed.
    private let sideNames = ["Side chat", "侧聊", "侧边聊天", "側邊聊天", "侧边对话"]
    private let newNames = ["New tab", "新建标签页", "新标签页", "新增分頁"]

    private func defaultTitle(_ name: String) -> Bool {
        sideNames.contains { base in
            name == base || (name.hasPrefix(base + " ") && Int(name.dropFirst(base.count + 1)) != nil)
        }
    }

    private func matches(_ name: String) -> Bool {
        name == title || (title == parent && sideNames.contains(name))
    }

    private func scan() -> State {
        var state = State()
        visit(window, until: deadline) { element, role, _ in
            if role == "AXWebArea" {
                guard let address = attribute(element,"AXURL") as? URL else { return false }
                if address.scheme == "app" {
                    state.parent = !parent.isEmpty && label(element) == parent
                    return true
                }
                if address == url && height(element) > 0 { state.workbench = true }
                return false
            }
            if role == "AXRadioButton", string(element,"AXSubrole") == "AXTabButton",
               string(element,"AXDOMIdentifier").hasPrefix("app-shell-tab-"), matches(label(element)),
               height(element) > 0 { state.tabs.append(element) }
            if role == "AXButton", height(element) > 0 {
                if summaryItem(element) { state.summary = true }
                if matches(label(element)), let row = attribute(element,"AXParent"),
                   summaryItem(row as! Element) { state.rows.append(element) }
            }
            if role == "AXGroup", string(element,"AXSubrole") == "AXTabPanel" {
                if matches(label(element)), height(element) > 0, hasComposer(element) { state.ready = true }
                // The Forma web area may be a descendant of the selected tab.
                return !matches(label(element))
            }
            return true
        }
        return state
    }

    private func summaryItem(_ e: Element) -> Bool {
        (attribute(e,"AXDOMClassList") as? [String])?.contains("group/summary-panel-item") == true
    }

    private func hasComposer(_ panel: Element) -> Bool {
        var ready = false
        visit(panel, until: deadline, done: { ready }, includeInputs: true) { e, role, _ in
            if role == "AXTextArea", attribute(e,"AXEnabled") as? Bool == true, height(e) > 0,
               (attribute(e,"AXDOMClassList") as? [String])?.contains("ProseMirror") == true { ready = true }
            return role != "AXWebArea" && role != "AXTextArea"
        }
        return ready
    }

    private func toggleSummary() -> Bool {
        guard current, process.isActive, let bar = attribute(app,"AXMenuBar") else { return false }
        let names = ["Toggle Pinned Summary", "切换固定摘要", "切换置顶摘要", "切換釘選摘要"]
        let commands = children(bar as! Element).flatMap(children).flatMap(children).filter {
            names.contains(label($0)) && attribute($0,"AXEnabled") as? Bool == true
        }
        guard commands.count == 1 else { return false }
        return (try? action(commands[0],"AXPress")) != nil
    }

    // A loaded parent already has an active writer. Let that same desktop
    // create its persistent child. A panel miss is safe to retry only before
    // pressing New tab. Never retry a creation after either button is pressed.
    func create() -> String {
        guard current else { return "panel" }
        let initial = scan()
        guard initial.workbench && initial.parent else { return "panel" }
        if !process.isActive { DispatchQueue.main.sync { _ = process.activate(options: []) } }
        enum Step { case newTab, sideChat, composer }
        var step = Step.newTab
        repeat {
            guard current, process.isActive else { return "inactive" }
            var buttons: [Element] = []
            var ready = false, selected = false, sameParent = false
            visit(window, until: deadline) { e,role,_ in
                if role == "AXWebArea" {
                    guard (attribute(e,"AXURL") as? URL)?.scheme == "app" else { return false }
                    sameParent = label(e) == parent
                    return true
                }
                if role == "AXGroup", string(e,"AXSubrole") == "AXTabPanel" {
                    if step == .sideChat && newNames.contains(label(e)) {
                        visit(e, until: deadline) { item,kind,_ in
                            if kind == "AXButton", sideNames.contains(label(item)), height(item) > 0 {
                                buttons.append(item)
                            }
                            return kind != "AXWebArea"
                        }
                    } else if step == .composer && defaultTitle(label(e)) && height(e) > 0 {
                        ready = hasComposer(e)
                    }
                    return false
                }
                if role == "AXRadioButton", string(e,"AXSubrole") == "AXTabButton",
                   attribute(e,"AXSelected") as? Bool == true, defaultTitle(label(e)) {
                    selected = true
                }
                if step == .newTab, role == "AXButton", newNames.contains(label(e)), height(e) > 0 {
                    buttons.append(e)
                }
                return true
            }
            guard sameParent && current && process.isActive else { return "inactive" }
            if ready && selected { return "matched" }
            if buttons.count == 1 {
                guard (try? action(buttons[0],"AXPress")) != nil else { return "unavailable" }
                step = step == .newTab ? .sideChat : .composer
            }
            Thread.sleep(forTimeInterval: 0.15)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return "timeout"
    }

    func open() -> String {
        var openedSummary = false, pressed = false
        repeat {
            guard current else { return pressed || openedSummary ? "inactive" : "panel" }
            let state = scan()
            guard current, ProcessInfo.processInfo.systemUptime < deadline else { return "timeout" }
            let tab = state.tabs.first
            let selected = tab.map { attribute($0,"AXSelected") as? Bool == true } == true
            // Require the private address on the first check, even if a
            // different parent and its selected tab have identical names.
            guard state.parent && (state.workbench || pressed) else {
                return pressed || openedSummary ? "inactive" : "panel"
            }
            guard state.tabs.count <= 1 && state.rows.count <= 1 else { return "ambiguous" }
            if selected && state.ready {
                if openedSummary && state.summary { _ = toggleSummary() }
                return "matched"
            }
            if !pressed && !selected {
                if !process.isActive {
                    DispatchQueue.main.sync { _ = process.activate(options: []) }
                } else if let target = tab ?? state.rows.first {
                    guard matches(label(target)), (try? action(target,"AXPress")) != nil else { return "unavailable" }
                    pressed = true
                } else if !state.summary && !openedSummary {
                    guard toggleSummary() else { return "unavailable" }
                    openedSummary = true
                }
            }
            Thread.sleep(forTimeInterval: 0.12)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return "timeout"
    }
}

struct ConversationMove: Decodable {
    let token, title, project: String
    let url: URL
}

// Never infer the current chat from the launch URL or AXSelected. Both can
// remain unchanged when switching between identically named chats.
struct CodexMove {
    static func belongsToProject(_ group: String, _ name: String) -> Bool {
        ["Chats in \(name)", "\(name) 中的对话", "\(name) 中的会话"].contains(group)
    }
    enum Outcome: String, Error {
        case confirmed, cancelled, permission, inactive, ambiguous, timeout, failed
    }

    static func run(_ request: ConversationMove, alive: @escaping () -> Bool) -> Outcome {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true]
        guard AXIsProcessTrustedWithOptions(options as CFDictionary) else { return .permission }
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex")
        guard apps.count == 1, let process = apps.first, alive() else { return .inactive }
        let app = AXUIElementCreateApplication(process.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 1.5)
        DispatchQueue.main.sync { _ = process.activate(options: []) }
        Thread.sleep(forTimeInterval: 0.2)
        guard let value = attribute(app, "AXMainWindow") else { return .inactive }
        let move = CodexMove(request: request, app: app, window: value as! AXUIElement, alive: alive)
        do { return try move.perform() }
        catch let outcome as Outcome { return outcome }
        catch { return .failed }
    }

    private let request: ConversationMove
    private let app, window: AXUIElement
    private let alive: () -> Bool
    private let deadline = ProcessInfo.processInfo.systemUptime + 120

    private func checkWindow() throws {
        guard alive(), attribute(window, "AXMain") as? Bool == true else { throw Outcome.inactive }
        if ProcessInfo.processInfo.systemUptime > deadline { throw Outcome.timeout }
    }

    private struct Row {
        let element: AXUIElement
        let group: String
    }

    // Only inspect chrome belonging to the front Codex window. Do not walk
    // the editor, transcript text or other embedded browser documents.
    private func activeRow() throws -> Row {
        try checkWindow()
        var rows: [Row] = []
        var workbench = false
        var titleMatches = false
        visit(window) { element, role, group in
            if role == "AXWebArea" {
                guard let url = attribute(element, "AXURL") as? URL else { return false }
                if url.scheme == "app" {
                    titleMatches = titleMatches || label(element) == request.title
                    return true
                }
                if url.scheme == "http", url.host == "127.0.0.1", url.port == request.url.port,
                   url.path == request.url.path { workbench = true }
                return false
            }
            if role == "AXButton", string(element, "AXARIACurrent") == "page",
               label(element) == request.title {
                rows.append(Row(element: element, group: group))
            }
            return true
        }
        guard titleMatches, workbench else { throw Outcome.inactive }
        // Codex can display the same chat in Recents and inside its project.
        let grouped = rows.filter { !$0.group.isEmpty }
        let matches = grouped.isEmpty ? rows : grouped
        guard matches.count == 1, let row = matches.first else { throw Outcome.inactive }
        return row
    }

    private func menus() -> [AXUIElement] {
        var found: [AXUIElement] = []
        visit(app) { element, role, _ in
            if role == "AXMenu" { found.append(element); return false }
            if role == "AXWebArea", let url = attribute(element, "AXURL") as? URL,
               url.scheme != "app" { return false }
            return true
        }
        return found
    }

    private func menu(for row: Row) throws -> (menu: AXUIElement, items: [AXUIElement]) {
        guard menus().isEmpty else { throw Outcome.inactive }
        if height(row.element) < 10 {
            try action(row.element, "AXScrollToVisible")
            Thread.sleep(forTimeInterval: 0.35)
        }
        try checkWindow()
        guard height(row.element) >= 10, string(row.element, "AXARIACurrent") == "page",
              label(row.element) == request.title else { throw Outcome.inactive }
        try action(row.element, "AXShowMenu")
        Thread.sleep(forTimeInterval: 0.3)
        let opened = menus()
        guard opened.count == 1, let menu = opened.first else { throw Outcome.failed }
        let moveLabels = ["Move to project", "移动到工程", "移至工程", "移动到项目", "移至项目"]
        let moves = children(menu).filter { string($0, "AXRole") == "AXMenuItem" && moveLabels.contains(label($0)) }
        guard moves.count == 1, let list = children(moves[0]).first, string(list,"AXRole") == "AXMenu" else {
            dismiss(menu)
            throw Outcome.failed
        }
        return (menu, children(list).filter { string($0,"AXRole") == "AXMenuItem" })
    }

    private func inProject(_ items: [AXUIElement]) -> Bool {
        let name = request.project
        let remove = ["Remove from \(name)", "从\(name)移除", "从 \(name) 移除",
                      "从“\(name)”中移除", "从「\(name)」移除", "从 \(name) 中移除"]
        return items.filter { remove.contains(label($0)) }.count == 1 &&
               !items.contains { label($0) == name }
    }

    private func perform() throws -> Outcome {
        let current = try activeRow()
        let (popup, items) = try menu(for: current)
        var sent = false
        defer { if !sent { dismiss(popup) } }
        if inProject(items) { return .confirmed }
        // Never confuse the command to leave a project with a destination.
        guard !request.project.hasPrefix("Remove from "),
              !(request.project.hasPrefix("从") && request.project.hasSuffix("移除")) else {
            throw Outcome.ambiguous
        }
        let targets = items.filter { label($0) == request.project }
        guard targets.count == 1, let target = targets.first,
              attribute(target, "AXEnabled") as? Bool == true else { throw Outcome.ambiguous }
        try checkWindow()
        guard string(current.element, "AXARIACurrent") == "page",
              label(current.element) == request.title else { throw Outcome.inactive }
        // This is the last action taken to request a move. Only the user
        // may accept the native dialog that grants additional folder access.
        try action(target, "AXPress")
        sent = true
        return try waitForProject()
    }

    private func waitForProject() throws -> Outcome {
        var prompted = false
        var settled = 0
        while true {
            Thread.sleep(forTimeInterval: 0.25)
            try checkWindow()
            if let dialog = confirmation() {
                prompted = true
                while !string(dialog, "AXRole").isEmpty {
                    try checkWindow()
                    Thread.sleep(forTimeInterval: 0.25)
                }
                settled = 0
                continue
            }
            settled += 1
            guard let row = try? activeRow() else {
                if settled > 6 { throw Outcome.inactive }
                continue
            }
            let group = row.group
            let name = request.project
            if Self.belongsToProject(group, name) {
                return .confirmed
            }
            // A collapsed project can leave only a Recents row. Verify
            // membership from its native menu, without selecting an item.
            if settled >= 5 {
                let (popup, items) = try menu(for: row)
                defer { dismiss(popup) }
                if inProject(items) { return .confirmed }
                return prompted && items.contains(where: { label($0) == name }) ? .cancelled : .failed
            }
        }
    }

    private func confirmation() -> AXUIElement? {
        var dialog: AXUIElement?
        visit(window, limit: 250) { e, role, _ in
            if role == "AXGroup" {
                let title = label(e)
                if title.contains(request.project) &&
                    (title.hasPrefix("Add folders to ") || title.contains("添加") ||
                     string(e,"AXSubrole").contains("Dialog")) { dialog = e }
            }
            return dialog == nil
        }
        return dialog
    }
}

private typealias Element = AXUIElement

private func attribute(_ e: Element, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &value) == .success ? value : nil
}
private func string(_ e: Element, _ name: String) -> String { attribute(e, name) as? String ?? "" }
private func children(_ e: Element) -> [Element] { attribute(e, "AXChildren") as? [Element] ?? [] }
private func label(_ e: Element) -> String {
    let title = string(e, "AXTitle")
    return title.isEmpty ? string(e, "AXDescription") : title
}
private func height(_ e: Element) -> CGFloat {
    var size = CGSize.zero
    guard let value = attribute(e, "AXSize"), AXValueGetValue(value as! AXValue, .cgSize, &size) else { return 0 }
    return size.height
}
private func action(_ e: Element, _ name: String) throws {
    guard AXUIElementPerformAction(e, name as CFString) == .success else { throw CodexMove.Outcome.failed }
}
private func dismiss(_ menu: Element) { try? action(menu, "AXCancel") }

private func visit(_ root: Element, limit: Int = 2500, until deadline: TimeInterval? = nil, done: () -> Bool = { false },
                   includeInputs: Bool = false, _ inspect: (Element,String,String) -> Bool) {
    var queue: [(Element,String)] = [(root,"")]
    var i = 0
    while i < queue.count && i < limit && !done() {
        if let deadline, ProcessInfo.processInfo.systemUptime >= deadline { break }
        let (e, group) = queue[i]
        i += 1
        let role = string(e,"AXRole")
        if ["AXMenuBar","AXTextField","AXStaticText","AXImage"].contains(role) || (!includeInputs && role == "AXTextArea") { continue }
        guard inspect(e,role,group) else { continue }
        let next = role == "AXList" ? label(e) : group
        for child in children(e) { queue.append((child,next)) }
    }
}
