import AppKit
import ApplicationServices

/// A passive check of the Codex window. Never brings Codex forward, opens
/// menus, or attempts to select a chat. Only a preapproved ID can be returned.
struct SidebarCheck: Decodable {
    struct Choice: Decodable {
        let id, title: String
        let project: String?
    }
    let token: String
    let url: URL?
    let fileLaunch: Bool?
    let choices: [Choice]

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
            guard url == nil, apps.count == 1, let codex = apps.first else { return ("unavailable", "") }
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
                   _ inspect: (Element,String,String) -> Bool) {
    var queue: [(Element,String)] = [(root,"")]
    var i = 0
    while i < queue.count && i < limit && !done() {
        if let deadline, ProcessInfo.processInfo.systemUptime >= deadline { break }
        let (e, group) = queue[i]
        i += 1
        let role = string(e,"AXRole")
        if ["AXMenuBar","AXTextArea","AXTextField","AXStaticText","AXImage"].contains(role) { continue }
        guard inspect(e,role,group) else { continue }
        let next = role == "AXList" ? label(e) : group
        for child in children(e) { queue.append((child,next)) }
    }
}
