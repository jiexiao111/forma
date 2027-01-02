import AppKit

struct Document: Decodable {
    let id: String
    let name: String
    let path: String
    let folder: String?
    let directory: String?
}

struct CodexProject: Decodable, Equatable {
    let id, name: String
    let path: String?
}

struct ProjectChoice: Decodable {
    let token, folder: String
    let expiresAt: Double
    let docId: String?
    let projects: [CodexProject]
}

enum SessionMode: String, Codable, CaseIterable {
    case readonly, ordinary

    var title: String { self == .readonly ? "只读" : "沿用 Codex" }

    @MainActor
    func configure(_ item: NSMenuItem) {
        let hint = self == .readonly ? "正文先审阅。建文件夹、保存文本素材无需确认。" : "按 Codex 默认权限运行，可能直接修改文件。"
        item.image = NSImage(systemSymbolName: self == .readonly ? "lock" : "terminal", accessibilityDescription: nil)
        if #available(macOS 14.4, *) { item.subtitle = hint }
        item.toolTip = hint
    }
}

struct FolderConfirmation: Decodable {
    let token, from, to: String
}

struct FolderDecision: Encodable {
    enum Choice: String, Encodable { case new, rebind, cancel, trash, move, rename }
    let token: String
    let choice: Choice
}

struct TrashConfirmation: Decodable {
    let token, path: String
    let folder: Bool
    let pending: Int
}

struct MoveConfirmation: Decodable {
    let token, path: String
    let folder: Bool
}

struct RenameConfirmation: Decodable {
    let token, path, name: String
}

struct FileGroup: Decodable {
    let folderKey: String?
    let path, name: String
    let parent: String?
    let bound, manageable, removable, inProject: Bool
    let documents: [String]
    let directories: [FileGroup]
}

struct IgnoredPath: Decodable {
    let path, name: String?
    let folder: Bool
}

struct FileSession: Decodable {
    let id, title: String
    let kind: String?
    let project: String?
    let archived: Bool?
}

struct FileRequest: Encodable, Equatable {
    enum Operation: String, Encodable {
        case createFolder, createDocument
        case open, openPicked, sessions, preview, launch, rename, move, remove, trash
        case ignore, restore, ignoreGlobal, restoreGlobal

        var opensFile: Bool { self == .open || self == .openPicked }
    }
    let operation: Operation
    let path: String
    let folder: Bool
    let name: String?
    var docId: String?
    var choice: String?
    var hasFileSessions: Bool?
    var previewID: UUID?
}

struct Response: Decodable {
    let event, message, error, warning: String?
    let imageName, fileName: String?
    let fromSidebar: Bool?
    let id: Int?
    let ok: Bool?
    let cancelled: Bool?
    let draftsPath, currentId, docId, path, url, browserUrl: String?
    let drafts, recent: [Document]?
    let folders: [FileGroup]?
    let ignoredPaths: [IgnoredPath]?
    let hasFileSessions: Bool?
    let fileSessions: [FileSession]?
    let fileTarget: FileSession?
    let reviewID, reviewState: String?
    let projects: [CodexProject]?
    let projectChoice: ProjectChoice?
    let defaultProject: CodexProject?
    let defaultSessionMode: SessionMode?
    let confirmation: FolderConfirmation?
    let trash: TrashConfirmation?
    let move: MoveConfirmation?
    let rename: RenameConfirmation?
    let conversation: ConversationMove?
    let sidebar: SidebarCheck?
}

enum Command: String, Encodable {
    case allFiles, manageFile
    case setDefaultSessionMode
    case resolveFolder, resolveTrash, resolveMove, resolveRename
    case new, newDraft, showDrafts, open, browser, list, projects, setDefaultProject, browseFolder, quit

    var opensDocument: Bool { self == .new || self == .newDraft || self == .open || self == .browser }
}

private struct Request: Encodable {
    let id: Int
    let action: Command
    let path, docId, projectId: String?
    let mode: SessionMode?
    let decision: FolderDecision?
    let file: FileRequest?
}

enum ServiceError: String, LocalizedError {
    case missing = "找不到本地服务。请重新构建 Forma。"
    case node = "未找到可用的 Node.js。请安装 Node.js 22 或更高版本，或更新 Codex 桌面应用。"
    case stopped = "本地服务已停止。请重新启动服务，再刷新工作台。"
    case invalid = "本地服务返回了无法读取的内容。请重新构建 Forma。"
    case duplicate = "这个文档库已在另一个 Forma 实例中打开。"
    var errorDescription: String? { rawValue }
}

/// The menu owns its service until shutdown. Use one lock per document library
/// so that two instances cannot save conflicting session indexes.
final class LibraryLock {
    private let descriptor: Int32
    let directory: URL

    init() throws {
        let files = FileManager.default
        #if FORMA_TEST
        guard Bundle.main.bundleIdentifier == "com.github.jiexiao111.forma.test" else { throw ServiceError.invalid }
        // Never trust an inherited home, even for a double-clicked test bundle.
        // Use the same canonical /private/var path as the Node file checks.
        guard let base = realpath(files.temporaryDirectory.path, nil) else { throw ServiceError.invalid }
        defer { free(base) }
        directory = URL(fileURLWithPath: String(cString: base), isDirectory: true)
            .appendingPathComponent("forma-test-" + UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: false,
                                  attributes: [.posixPermissions: 0o700])
        #else
        guard Bundle.main.bundleIdentifier == "com.github.jiexiao111.forma" else { throw ServiceError.invalid }
        let support = try files.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true)
        directory = support.appendingPathComponent("Forma", isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: true,
                                  attributes: [.posixPermissions: 0o700])
        #endif
        let file = directory.appendingPathComponent(".menu.lock")
        let fd = open(file.path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            let code = errno
            close(fd)
            if code == EWOULDBLOCK { throw ServiceError.duplicate }
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
        descriptor = fd
    }

    deinit { close(descriptor) }
}

/// Private control channel. No document paths, launch URLs or credentials are logged.
@MainActor
final class LocalService {
    private let directory: URL
    init(directory: URL) { self.directory = directory }

    var onResponse: ((Response) -> Void)?
    var onStop: ((Error) -> Void)?
    private var child: Process?
    private var input: FileHandle?
    private var serial = 0
    private let sidebarQueue = DispatchQueue(label: "forma.sidebar.check", qos: .userInitiated)

    private static func findNode(in bundled: URL?) -> URL? {
        let standalone = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
        let knownApps = ["/Applications/ChatGPT.app", "/Applications/Codex.app"]
        let appPaths = ([bundled?.path].compactMap { $0 } + knownApps).map { $0 + "/Contents/Resources/node" }
        let path = ProcessInfo.processInfo.environment["PATH"] ?? ""
        let exported = path.split(separator: ":").filter { $0.hasPrefix("/") }.map { String($0) + "/node" }
        var checked = Set<String>()
        for candidate in appPaths + standalone + exported where checked.insert(candidate).inserted {
            guard FileManager.default.isExecutableFile(atPath: candidate) else { continue }
            let node = Process()
            let pipe = Pipe()
            node.executableURL = URL(fileURLWithPath: candidate)
            node.arguments = ["--version"]
            node.standardInput = FileHandle.nullDevice
            node.standardOutput = pipe
            node.standardError = FileHandle.nullDevice
            guard (try? node.run()) != nil else { continue }
            node.waitUntilExit()
            let text = String(decoding: pipe.fileHandleForReading.availableData, as: UTF8.self)
            if node.terminationStatus == 0, text.first == "v",
               let major = Int(text.dropFirst().prefix(while: { $0.isNumber })), major >= 22 {
                return node.executableURL
            }
        }
        return nil
    }

    func start(codexApp: URL?) throws {
        guard child == nil else { return }
        guard let resources = Bundle.main.resourceURL else { throw ServiceError.missing }
        let main = resources.appendingPathComponent("service/main.mjs")
        guard FileManager.default.fileExists(atPath: main.path) else { throw ServiceError.missing }
        guard let node = Self.findNode(in: codexApp) else { throw ServiceError.node }
        let process = Process()
        let stdin = Pipe()
        let stdout = Pipe()
        process.executableURL = node
        process.currentDirectoryURL = resources
        #if FORMA_TEST
        let home = directory.path
        process.environment = ["HOME": home, "FORMA_HOME": home, "CODEX_HOME": home + "/codex", "TMPDIR": home]
        process.arguments = ["--permission", "--allow-fs-read=" + resources.path,
                             "--allow-fs-read=" + home, "--allow-fs-write=" + home, main.path]
        #else
        process.arguments = [main.path]
        #endif
        process.standardInput = stdin
        process.standardOutput = stdout
        #if !FORMA_TEST
        process.standardError = FileHandle.nullDevice
        #endif
        try process.run()
        child = process
        input = stdin.fileHandleForWriting

        // Read complete NDJSON lines off the UI thread, including replies that span reads.
        let stream = stdout.fileHandleForReading
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let decoder = JSONDecoder()
            var buffer = Data()
            while true {
                let chunk = stream.availableData
                if chunk.isEmpty { break }
                buffer.append(chunk)
                while let newline = buffer.firstIndex(of: 10) {
                    let line = buffer[..<newline]
                    buffer.removeSubrange(...newline)
                    if line.isEmpty { continue }
                    let response = try? decoder.decode(Response.self, from: line)
                    // Deliver project results while AppKit is tracking the open menu.
                    RunLoop.main.perform(inModes: [.default, .eventTracking]) { [weak self] in
                        MainActor.assumeIsolated {
                            guard let self, self.child === process else { return }
                            if let response { self.onResponse?(response) }
                            else { self.onStop?(ServiceError.invalid) }
                        }
                    }
                }
            }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.child === process else { return }
                self.child = nil
                self.input = nil
                self.onStop?(ServiceError.stopped)
            }
        }
    }

    @discardableResult
    func send(_ action: Command, path: String? = nil, docId: String? = nil, projectId: String? = nil,
              mode: SessionMode? = nil, decision: FolderDecision? = nil, file: FileRequest? = nil) throws -> Int {
        guard let input, child?.isRunning == true else { throw ServiceError.stopped }
        serial += 1
        let request = Request(id: serial, action: action, path: path, docId: docId, projectId: projectId,
                              mode: mode, decision: decision, file: file)
        var bytes = try JSONEncoder().encode(request)
        bytes.append(10)
        try input.write(contentsOf: bytes)
        return serial
    }

    func codexActivated() {
        guard child?.isRunning == true, let input else { return }
        // A wake-up hint only. Never transmit window, app or session details.
        try? input.write(contentsOf: Data("{\"action\":\"codexActivated\"}\n".utf8))
    }

    func chooseProject(_ prompt: ProjectChoice, pick: () -> String?) {
        guard let process = child, let pipe = input, process.isRunning else { return }
        let projectID = pick() ?? ""
        // Menu tracking runs a nested event loop. Never send its result to a new service.
        guard child === process, input === pipe, process.isRunning else { return }
        do {
            var bytes = try JSONEncoder().encode(["action": "projectResult", "token": prompt.token, "projectId": projectID])
            bytes.append(10)
            try pipe.write(contentsOf: bytes)
        } catch { onStop?(ServiceError.stopped) }
    }

    func checkSidebar(_ check: SidebarCheck) {
        guard let process = child, let pipe = input else { return }
        let started = ProcessInfo.processInfo.systemUptime
        sidebarQueue.async { [weak self] in
            guard process.isRunning else { return }
            let reply = ProcessInfo.processInfo.systemUptime - started < 2
                ? check.check() : (result: "timeout", threadId: "")
            DispatchQueue.main.async { [weak self] in
                guard let self, self.child === process, self.input === pipe else { return }
                do {
                    var bytes = try JSONEncoder().encode(["action":"sidebarResult", "token":check.token,
                        "result":reply.result, "threadId":reply.threadId])
                    bytes.append(10)
                    try pipe.write(contentsOf: bytes)
                } catch { self.onStop?(ServiceError.stopped) }
            }
        }
    }

    func moveConversation(_ move: ConversationMove) {
        guard let process = child, let pipe = input else { return }
        // AX calls can block during menu tracking. Keep AppKit responsive
        // and discard a late reply if the service has restarted.
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = CodexMove.run(move) { process.isRunning }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.child === process, self.input === pipe else { return }
                do {
                    var bytes = try JSONEncoder().encode(["action":"conversationResult",
                        "token":move.token, "result":result.rawValue])
                    bytes.append(10)
                    try pipe.write(contentsOf: bytes)
                } catch { self.onStop?(ServiceError.stopped) }
            }
        }
    }

    func shutdown() {
        stop(waitForExit: true)
        #if FORMA_TEST
        try? FileManager.default.removeItem(at: directory)
        #endif
    }

    func stop(waitForExit: Bool = false) {
        let running = child
        _ = try? send(.quit)
        try? input?.close()
        input = nil
        child = nil
        guard let running, running.isRunning else { return }
        // An AppKit termination request can run inside a main-queue handler.
        // Avoid waiting on callbacks dispatched back onto that same queue.
        let stopped = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            running.waitUntilExit()
            stopped.signal()
        }
        if waitForExit {
            if stopped.wait(timeout: .now() + 2) == .timedOut, running.isRunning {
                running.terminate()
            }
        } else {
            DispatchQueue.global().asyncAfter(deadline: .now() + 2) {
                if running.isRunning { running.terminate() }
            }
        }
    }
}
