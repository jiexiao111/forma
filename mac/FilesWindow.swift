import AppKit

// Keep the original path as the row identity, even if two tasks share a name.
private final class FileRow: NSObject {
    let group: FileGroup
    let name, path: String
    let folder: Bool
    let children: [FileRow]
    var visible: [FileRow]
    let totalCount: Int
    private(set) var documentCount = 0

    init(_ group: FileGroup, document: String? = nil) {
        self.group = group
        folder = document == nil
        name = document ?? group.name
        path = document.map { (group.path as NSString).appendingPathComponent($0) } ?? group.path
        children = document == nil
            ? group.directories.map { FileRow($0) } + group.documents.map { FileRow(group, document: $0) }
            : []
        totalCount = document == nil ? children.reduce(0) { $0 + $1.totalCount } : 1
        visible = children
    }

    // A directory match includes its subtree. A file match keeps every
    // ancestor, with counts based only on the documents still visible.
    func filter(_ query: String) -> Bool {
        let matches = query.isEmpty || name.localizedStandardContains(query)
        if !folder { documentCount = 1; return matches }
        visible = children.filter { $0.filter(matches ? "" : query) }
        documentCount = visible.reduce(0) { $0 + $1.documentCount }
        return matches || !visible.isEmpty
    }

    func collectFolders(into rows: inout [FileRow]) {
        guard folder, !visible.isEmpty else { return }
        rows.append(self)
        for child in visible where child.folder { child.collectFolders(into: &rows) }
    }

    func document(at target: String) -> FileRow? {
        if !folder { return path == target ? self : nil }
        return children.lazy.compactMap { $0.document(at: target) }.first
    }
}

private final class FileOutline: NSOutlineView {
    var menuForRow: ((Int) -> NSMenu?)?
    var activate: (() -> Void)?

    override func menu(for event: NSEvent) -> NSMenu? {
        let index = row(at: convert(event.locationInWindow, from: nil))
        guard index >= 0 else { return nil }
        return menuForRow?(index)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 36 || event.keyCode == 76 { activate?(); return }
        super.keyDown(with: event)
    }
}

private final class FileCell: NSTableCellView {
    private static let folderColor = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            ? NSColor(srgbRed: 133/255, green: 219/255, blue: 185/255, alpha: 1)
            : NSColor(srgbRed: 17/255, green: 99/255, blue: 78/255, alpha: 1)
    }
    private let symbol = NSImageView()
    private let title = HoverName()
    private let detail = HoverName()
    private lazy var detailMinimum = detail.widthAnchor.constraint(greaterThanOrEqualToConstant: 0)
    private let amount = NSTextField(labelWithString: "")
    let more = NSButton()

    override init(frame: NSRect) {
        super.init(frame: frame)
        textField = title
        imageView = symbol
        // Leave a hover target for the parent path even beside a long folder name.
        detailMinimum.priority = .defaultLow + 2
        detailMinimum.isActive = true
        detail.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        title.setContentCompressionResistancePriority(.defaultLow + 1, for: .horizontal)
        amount.setContentCompressionResistancePriority(.required, for: .horizontal)
        amount.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        detail.font = .systemFont(ofSize: 12)
        detail.textColor = .secondaryLabelColor
        amount.textColor = .secondaryLabelColor
        more.isBordered = false
        more.title = ""
        more.image = NSImage(systemSymbolName: "ellipsis", accessibilityDescription: nil)
        more.bezelStyle = .inline
        more.imagePosition = .imageOnly
        more.contentTintColor = .secondaryLabelColor
        for view in [symbol, title, detail, amount, more] as [NSView] {
            addSubview(view)
            view.translatesAutoresizingMaskIntoConstraints = false
            view.centerYAnchor.constraint(equalTo: centerYAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            symbol.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 3),
            symbol.widthAnchor.constraint(equalToConstant: 19),
            title.leadingAnchor.constraint(equalTo: symbol.trailingAnchor, constant: 7),
            detail.leadingAnchor.constraint(equalTo: title.trailingAnchor, constant: 10),
            detail.trailingAnchor.constraint(lessThanOrEqualTo: amount.leadingAnchor, constant: -8),
            amount.trailingAnchor.constraint(equalTo: more.leadingAnchor, constant: -6),
            more.widthAnchor.constraint(equalToConstant: 30),
            more.heightAnchor.constraint(equalToConstant: 26),
            more.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -3)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func display(_ row: FileRow, filtered: Bool = true) {
        title.stringValue = row.name
        title.font = .systemFont(ofSize: 13, weight: row.folder ? .medium : .regular)
        detail.stringValue = row.folder ? row.group.parent ?? "" : ""
        detailMinimum.constant = min(42, detail.intrinsicContentSize.width)
        amount.stringValue = row.folder ? "\(filtered ? row.documentCount : row.totalCount) 篇" : ""
        symbol.image = NSImage(systemSymbolName: row.folder ? "folder.fill" : "doc.text", accessibilityDescription: nil)
        symbol.contentTintColor = row.folder ? Self.folderColor : .secondaryLabelColor
        toolTip = row.path
        more.toolTip = "更多操作 · " + row.name
        more.setAccessibilityLabel("更多操作，" + row.name)
    }
}

@MainActor
private final class DirectoryPane: NSView, NSOutlineViewDataSource, NSOutlineViewDelegate {
    private let path = NSPathControl()
    private var crumbs = [FileRow]()
    private let list = FileOutline()
    private let empty = NSTextField(labelWithString: "此目录暂无文档或文件夹")
    private let document = NSButton(title: "新建文档", target: nil, action: nil)
    private let folder = NSButton(title: "新建文件夹", target: nil, action: nil)
    private(set) var current: FileRow?
    var navigate: ((String) -> Void)?
    var create: ((Bool) -> Void)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        isHidden = true
        autoresizingMask = [.width, .height]
        path.isEditable = false
        path.target = self
        path.action = #selector(goUp)
        path.setAccessibilityLabel("当前目录路径")
        for button in [document, folder] {
            button.target = self
            button.action = #selector(addItem(_:))
            button.image = NSImage(systemSymbolName: button === document ? "doc.badge.plus" : "folder.badge.plus", accessibilityDescription: nil)
            button.imagePosition = .imageLeading
            button.bezelStyle = .rounded
        }
        let actions = NSStackView(views: [document, folder])
        let column = NSTableColumn(identifier: .init("Contents"))
        list.addTableColumn(column)
        list.outlineTableColumn = column
        list.headerView = nil
        list.style = .inset
        list.rowHeight = 36
        list.dataSource = self
        list.delegate = self
        list.target = self
        list.action = #selector(openRow)
        list.activate = { [weak self] in self?.openRow() }
        list.setAccessibilityLabel("目录内容")
        let scroll = NSScrollView()
        scroll.documentView = list
        scroll.hasVerticalScroller = true
        empty.textColor = .secondaryLabelColor
        for view in [path, actions, scroll, empty] as [NSView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        NSLayoutConstraint.activate([
            path.topAnchor.constraint(equalTo: topAnchor, constant: 18),
            path.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 18),
            path.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -18),
            actions.leadingAnchor.constraint(equalTo: path.leadingAnchor),
            actions.topAnchor.constraint(equalTo: path.bottomAnchor, constant: 12),
            scroll.topAnchor.constraint(equalTo: actions.bottomAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            scroll.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
            scroll.bottomAnchor.constraint(equalTo: bottomAnchor),
            empty.centerXAnchor.constraint(equalTo: scroll.centerXAnchor),
            empty.centerYAnchor.constraint(equalTo: scroll.centerYAnchor)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func display(_ row: FileRow?, ancestors: [FileRow] = []) {
        let changed = current?.path != row?.path
        current = row
        isHidden = row == nil
        guard let row else { crumbs = []; list.reloadData(); return }
        crumbs = ancestors + [row]
        path.pathItems = crumbs.map { item in
            let crumb = NSPathControlItem()
            crumb.title = item.name
            return crumb
        }
        path.toolTip = row.path
        empty.isHidden = !row.children.isEmpty
        for button in [document, folder] {
            button.isEnabled = row.group.folderKey != nil
            button.toolTip = button.isEnabled ? nil : "请先授权访问此文件夹"
        }
        list.reloadData()
        if changed {
            list.deselectAll(nil)
            if !row.children.isEmpty { list.scrollRowToVisible(0) }
        }
    }

    @objc private func goUp() {
        if let item = path.clickedPathItem, let index = path.pathItems.firstIndex(of: item) { navigate?(crumbs[index].path) }
    }
    @objc private func addItem(_ sender: NSButton) { create?(sender === folder) }
    @objc private func openRow() {
        guard list.selectedRow >= 0, let row = list.item(atRow: list.selectedRow) as? FileRow else { return }
        navigate?(row.path)
    }
    func outlineView(_ view: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        item == nil ? current?.children.count ?? 0 : 0
    }
    func outlineView(_ view: NSOutlineView, child index: Int, ofItem item: Any?) -> Any { current!.children[index] }
    func outlineView(_ view: NSOutlineView, isItemExpandable item: Any) -> Bool { false }
    func outlineView(_ view: NSOutlineView, viewFor column: NSTableColumn?, item: Any) -> NSView? {
        let id = NSUserInterfaceItemIdentifier("DirectoryCell")
        let cell = view.makeView(withIdentifier: id, owner: self) as? FileCell ?? FileCell(frame: .zero)
        cell.identifier = id
        cell.display(item as! FileRow, filtered: false)
        cell.more.isHidden = true
        return cell
    }
}

@MainActor
final class FilesWindow: NSWindow, NSWindowDelegate, NSSplitViewDelegate, NSOutlineViewDataSource, NSOutlineViewDelegate, NSSearchFieldDelegate {
    private let editor = FileEditor(frame: .zero)
    private let directory = DirectoryPane(frame: .zero)
    private var sessionID: String? { directory.current?.group.folderKey ?? documentID }
    private var createdPath: String?
    private let split = NSSplitView()
    private let sidebar = NSView()
    private let sidebarButton = NSButton()
    private var pendingOpen: Task<Void, Never>?
    private var requestedPath: String? {
        didSet {
            if requestedPath == nil { pendingReview = nil }
            updateCodex()
        }
    }
    private var pendingReview: (id: String, state: String)?
    private var activePath: String?
    private var closing = false
    private let codex = NSButton()
    private let history = NSButton()
    private let sessionTitle = HoverName()
    private let sessionBar = NSStackView()
    private var previewRequest: FileRequest?
    private var linked = false
    private var needsSessionChoice = false
    private var sessionRequest: FileRequest? { didSet { updateCodex() } }
    var documentID: String? { editor.documentID }
    private let search = NSSearchField()
    private let outline = FileOutline()
    private let status = HoverName()
    private let placeholder = NSTextField(wrappingLabelWithString: "正在读取文件…")
    private let expand = NSButton()
    private let restore = NSButton()
    private var ignoredPaths: [IgnoredPath] = []
    private let reloadFiles: () -> Void
    private let send: (FileRequest) -> Void
    private var all: [FileRow] = []
    private var shown: [FileRow] = []
    private var expandable: [FileRow] = []
    private var expanded = Set<String>()
    private var query = ""
    private var loaded = false
    private var filtering = false

    init(refresh: @escaping () -> Void, perform: @escaping (FileRequest) -> Void) {
        reloadFiles = refresh
        send = perform
        super.init(contentRect: NSRect(x: 0, y: 0, width: 1080, height: 700),
                   styleMask: [.titled,.closable,.miniaturizable,.resizable], backing: .buffered, defer: false)
        #if FORMA_TEST
        title = "Forma Test · 退出后清空"
        #else
        title = "所有文件"
        titleVisibility = .hidden
        #endif
        delegate = self
        isReleasedWhenClosed = false
        contentMinSize = NSSize(width: 710, height: 390)
        collectionBehavior = [.moveToActiveSpace,.fullScreenPrimary]
        installSidebarButton()
        installCodexButtons()
        center()
        split.frame = contentView!.bounds
        split.isVertical = true
        split.dividerStyle = .thin
        split.delegate = self
        split.autoresizingMask = [.width, .height]
        contentView = split
        sidebar.frame = NSRect(x: 0, y: 0, width: 330, height: split.bounds.height)
        editor.frame = NSRect(x: 331, y: 0, width: split.bounds.width-331, height: split.bounds.height)
        sidebar.translatesAutoresizingMaskIntoConstraints = false
        editor.translatesAutoresizingMaskIntoConstraints = false
        split.addArrangedSubview(sidebar)
        split.addArrangedSubview(editor)
        split.setHoldingPriority(.defaultLow + 1, forSubviewAt: 0)
        split.setHoldingPriority(.defaultLow, forSubviewAt: 1)
        sidebar.widthAnchor.constraint(greaterThanOrEqualToConstant: 260).isActive = true
        sidebar.widthAnchor.constraint(lessThanOrEqualToConstant: 540).isActive = true
        editor.widthAnchor.constraint(greaterThanOrEqualToConstant: 390).isActive = true
        split.setPosition(330, ofDividerAt: 0)
        directory.frame = editor.bounds
        editor.addSubview(directory)
        directory.navigate = { [weak self] path in self?.navigate(to: path) }
        directory.create = { [weak self] folder in self?.createItem(folder) }
        installFileList(in: sidebar)
        initialFirstResponder = search
    }

    private func installFileList(in root: NSView) {
        search.placeholderString = "搜索文件夹或文档…"
        search.setAccessibilityLabel("搜索文件夹或文档")
        search.delegate = self
        search.sendsSearchStringImmediately = true
        search.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let reload = NSButton(image: NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: "刷新")!,
                              target: self, action: #selector(FilesWindow.refresh))
        reload.toolTip = "刷新 (⌘R)"
        expand.target = self
        expand.action = #selector(toggleAll)
        expand.title = ""
        expand.imagePosition = .imageOnly
        restore.target = self
        restore.action = #selector(showIgnored)
        restore.image = NSImage(systemSymbolName: "eye.slash", accessibilityDescription: nil)
        restore.imagePosition = .imageOnly
        restore.setAccessibilityLabel("已忽略的项目")
        restore.toolTip = "已忽略的项目，点选规则取消忽略"
        restore.isHidden = true
        for button in [expand,restore,reload] {
            button.bezelStyle = .texturedRounded
            button.widthAnchor.constraint(equalToConstant: 28).isActive = true
        }
        updateExpand()
        let bar = NSStackView(views: [search,expand,restore,reload])
        bar.spacing = 5
        search.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let column = NSTableColumn(identifier: .init("file"))
        column.resizingMask = .autoresizingMask
        outline.addTableColumn(column)
        outline.outlineTableColumn = column
        outline.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        outline.autoresizesOutlineColumn = false
        outline.headerView = nil
        outline.rowHeight = 31
        outline.indentationPerLevel = 14
        outline.style = .inset
        outline.dataSource = self
        outline.delegate = self
        outline.target = self
        outline.doubleAction = #selector(openSelection)
        outline.activate = { [weak self] in self?.openSelection() }
        outline.menuForRow = { [weak self] in self?.actions(at: $0) }
        outline.setAccessibilityLabel("项目文件夹和文档")
        let scroll = NSScrollView()
        scroll.documentView = outline
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        let top = NSBox(), bottom = NSBox()
        for rule in [top, bottom] {
            rule.boxType = .separator
            rule.heightAnchor.constraint(equalToConstant: 1).isActive = true
        }
        placeholder.alignment = .center
        placeholder.textColor = .secondaryLabelColor
        status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        status.textColor = .secondaryLabelColor
        status.font = .systemFont(ofSize: 12)
        for view in [bar,top,scroll,placeholder,bottom,status] as [NSView] {
            root.addSubview(view)
            view.translatesAutoresizingMaskIntoConstraints = false
        }
        for view in [top,scroll,bottom] as [NSView] {
            view.leadingAnchor.constraint(equalTo: root.leadingAnchor).isActive = true
            view.trailingAnchor.constraint(equalTo: root.trailingAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            bar.centerYAnchor.constraint(equalTo: root.topAnchor, constant: 21),
            bar.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 10),
            bar.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -10),
            top.topAnchor.constraint(equalTo: root.topAnchor, constant: 42),
            scroll.topAnchor.constraint(equalTo: top.bottomAnchor),
            scroll.bottomAnchor.constraint(equalTo: bottom.topAnchor),
            placeholder.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
            placeholder.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 24),
            placeholder.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -24),
            bottom.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -40),
            status.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
            status.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
            status.centerYAnchor.constraint(equalTo: root.bottomAnchor, constant: -20)
        ])
    }

    private func installSidebarButton() {
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .left
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 44, height: 28))
        sidebarButton.frame = NSRect(x: 8, y: 2, width: 30, height: 24)
        sidebarButton.autoresizingMask = [.minYMargin, .maxYMargin]
        sidebarButton.bezelStyle = .texturedRounded
        sidebarButton.showsBorderOnlyWhileMouseInside = true
        sidebarButton.imagePosition = .imageOnly
        sidebarButton.image = NSImage(systemSymbolName: "sidebar.left", accessibilityDescription: nil)
        sidebarButton.contentTintColor = .secondaryLabelColor
        sidebarButton.target = self
        sidebarButton.action = #selector(toggleFileSidebar)
        updateSidebarButton()
        container.addSubview(sidebarButton)
        accessory.view = container
        addTitlebarAccessoryViewController(accessory)
    }

    private func updateSidebarButton() {
        let action = sidebar.isHidden ? "展开侧边栏" : "收起侧边栏"
        sidebarButton.setAccessibilityLabel(action)
        sidebarButton.toolTip = action + " (⌃⌘S)"
    }

    @objc private func toggleFileSidebar() {
        if let responder = firstResponder as? NSView,
           responder.isDescendant(of: sidebar) || responder === search.currentEditor() {
            makeFirstResponder(nil)
        }
        // Let NSSplitView retain the tree, its scroll position and the last divider width.
        sidebar.isHidden.toggle()
        split.adjustSubviews()
        updateSidebarButton()
    }

    func splitView(_ splitView: NSSplitView, shouldHideDividerAt dividerIndex: Int) -> Bool {
        sidebar.isHidden
    }

    private func installCodexButtons() {
        for button in [codex,history] {
            button.target = self
            button.bezelStyle = .texturedRounded
            button.controlSize = .small
            button.font = .systemFont(ofSize: 12, weight: .medium)
        }
        codex.action = #selector(openCodex)
        codex.imagePosition = .imageTrailing
        history.action = #selector(showSessions)
        history.imagePosition = .imageOnly
        history.toolTip = "新建会话或选择历史会话"
        history.setAccessibilityLabel("选择会话")
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .right
        sessionTitle.font = .systemFont(ofSize: 12, weight: .medium)
        sessionTitle.alignment = .right
        sessionTitle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        sessionTitle.setAccessibilityLabel("将打开的 Codex 会话")
        sessionBar.spacing = 3
        sessionBar.edgeInsets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 10)
        sessionBar.distribution = .gravityAreas
        sessionBar.setViews([sessionTitle,codex,history], in: .trailing)
        sessionBar.setCustomSpacing(10, after: sessionTitle)
        for button in [codex,history] {
            button.setContentCompressionResistancePriority(.required, for: .horizontal)
            sessionBar.setVisibilityPriority(.mustHold, for: button)
        }
        sessionBar.frame = NSRect(x: 0, y: 0, width: sessionBarWidth, height: 28)
        accessory.view = sessionBar
        addTitlebarAccessoryViewController(accessory)
        updateCodex()
    }

    // Leave room for both titlebar accessories at minimum width.
    private var sessionBarWidth: CGFloat { min(440, floor(frame.width / 2) - 48) }

    func windowDidResize(_ notification: Notification) {
        sessionBar.setFrameSize(NSSize(width: sessionBarWidth, height: 28))
    }

    private func displayTarget(_ target: FileSession?, fallback: String = "") {
        needsSessionChoice = false
        sessionTitle.stringValue = target?.title ?? fallback
        sessionTitle.textColor = target == nil ? .secondaryLabelColor : .labelColor
        sessionTitle.toolTip = target.map {
            [$0.title, $0.project, String($0.id.suffix(4))].compactMap { $0 }.joined(separator: " · ")
        }
    }

    private func refreshTarget(clear: Bool = false) {
        if clear || !linked || sessionID == nil {
            previewRequest = nil
            displayTarget(nil)
        }
        guard linked || directory.current != nil, !closing, requestedPath == nil, sessionRequest == nil,
              let id = sessionID, let path = activePath else { return }
        let request = FileRequest(operation: .preview, path: path, folder: directory.current != nil, name: nil,
                                  docId: id, previewID: UUID())
        previewRequest = request
        if sessionTitle.stringValue.isEmpty { displayTarget(nil, fallback: "正在确认会话…") }
        send(request)
    }

    func previewResult(_ response: Response, for request: FileRequest) {
        guard previewRequest == request else { return }
        previewRequest = nil
        guard !closing, requestedPath == nil, request.docId == sessionID, request.path == activePath else { return }
        if response.docId == sessionID, let bound = response.hasFileSessions {
            linked = bound
            displayTarget(response.fileTarget, fallback: bound ? "会话已归档" : "")
            needsSessionChoice = bound && response.fileTarget == nil
        } else {
            displayTarget(nil, fallback: "暂时无法确认会话")
        }
        updateCodex()
    }

    private func updateCodex() {
        let available = sessionID != nil && activePath != nil && requestedPath == nil && !closing
        let launching = sessionRequest?.operation == .launch
        let creating = sessionID != nil && !linked
        codex.title = launching ? "正在打开…" : needsSessionChoice ? "选择会话" : creating ? "新建 Codex 会话" : "在 Codex 中打开"
        codex.image = NSImage(systemSymbolName: creating ? "plus" : "arrow.up.right", accessibilityDescription: nil)
        codex.toolTip = creating ? "新建会话，选择只读或沿用 Codex" : needsSessionChoice ? history.toolTip : "优先沿用 Codex 当前会话，未关联此任务时打开最近使用的未归档会话"
        if directory.current != nil && linked && !needsSessionChoice { codex.toolTip = "打开此目录最近使用的未归档会话" }
        codex.isEnabled = available && sessionRequest == nil && !(directory.current != nil && previewRequest != nil)
        sessionTitle.isHidden = !linked || !available
        history.isHidden = !linked || sessionID == nil
        history.isEnabled = codex.isEnabled
        history.image = NSImage(systemSymbolName: sessionRequest?.operation == .sessions ? "ellipsis" : "chevron.down",
                                accessibilityDescription: nil)
    }

    @objc private func openCodex() {
        if linked && needsSessionChoice { showSessions(); return }
        if linked { launch("recent"); return }
        guard let id = sessionID, let path = activePath else { return }
        let menu = newSessionMenu(id: id, path: path, linked: false)
        menu.popUp(positioning: nil, at: NSPoint(x: codex.bounds.maxX - menu.size.width, y: codex.bounds.maxY + 4), in: codex)
    }

    private func newSessionMenu(id: String, path: String, linked: Bool) -> NSMenu {
        let menu = NSMenu(title: "新建会话")
        for mode in SessionMode.allCases {
            let entry = menu.addItem(withTitle: mode.title, action: #selector(runItem(_:)), keyEquivalent: "")
            entry.target = self
            mode.configure(entry)
            entry.representedObject = { [weak self] in
                guard let self, self.linked == linked, self.sessionID == id, self.activePath == path else { return }
                self.launch(mode == .readonly ? "new" : "new-ordinary")
            } as () -> Void
        }
        return menu
    }

    @objc private func showSessions() {
        guard history.isEnabled, let path = activePath, let id = sessionID else { return }
        let request = FileRequest(operation: .sessions, path: path, folder: directory.current != nil, name: nil, docId: id)
        sessionRequest = request
        send(request)
    }

    private func launch(_ choice: String) {
        guard codex.isEnabled, let path = activePath, let id = sessionID else { return }
        previewRequest = nil
        let request = FileRequest(operation: .launch, path: path, folder: directory.current != nil, name: nil,
                                  docId: id, choice: choice, hasFileSessions: linked)
        sessionRequest = request
        Task {
            let saved = await editor.save()
            guard sessionRequest == request else { return }
            guard saved, !closing, requestedPath == nil, id == sessionID, path == activePath else {
                sessionRequest = nil
                return
            }
            send(request)
        }
    }

    func chooseProject(_ picker: ProjectPicker, for id: String) -> String? {
        guard let request = sessionRequest, request.operation == .launch, request.docId == id else { return nil }
        func current() -> Bool {
            sessionRequest == request && sessionID == id && activePath == request.path &&
                requestedPath == nil && !closing && isKeyWindow
        }
        guard current() else { return nil }
        let selected = picker.choose(at: codex)
        return current() ? selected : nil
    }

    func sessionMenu(_ items: [FileSession], for request: FileRequest) -> NSMenu {
        let menu = NSMenu(title: "选择会话")
        if let id = request.docId {
            let create = menu.addItem(withTitle: "新建会话", action: nil, keyEquivalent: "")
            create.image = NSImage(systemSymbolName: "plus", accessibilityDescription: nil)
            create.submenu = newSessionMenu(id: id, path: request.path, linked: true)
            menu.addItem(.separator())
        }
        menu.addItem(withTitle: "历史会话", action: nil, keyEquivalent: "")
        for session in items {
            let title = session.title.count > 40 ? String(session.title.prefix(39)) + "…" : session.title
            let mode = session.kind == "ordinary" ? " · 沿用 Codex" : " · 只读"
            let label = title + mode + (session.archived == true ? " · 已归档" : "")
            let entry = menu.addItem(withTitle: label, action: #selector(runItem(_:)), keyEquivalent: "")
            entry.toolTip = session.title + " · " + String(session.id.suffix(4))
            entry.target = self
            if let project = session.project {
                if #available(macOS 14.4, *) { entry.subtitle = project }
                else { entry.title += " · " + project }
            }
            entry.image = NSImage(systemSymbolName: session.archived == true ? "archivebox" : "bubble.left",
                                  accessibilityDescription: nil)
            entry.representedObject = { [weak self] in
                guard let self, self.sessionID == request.docId, self.activePath == request.path else { return }
                self.launch(session.id)
            } as () -> Void
        }
        return menu
    }

    // A slow history lookup must never attach its menu to a different file.
    func sessionResult(_ response: Response, for request: FileRequest) -> URL? {
        guard sessionRequest == request else { return nil }
        sessionRequest = nil
        if response.cancelled == true { return nil }
        guard !closing, requestedPath == nil, request.docId == sessionID, request.path == activePath else { return nil }
        if response.docId == sessionID, let items = response.fileSessions, request.operation == .sessions {
            linked = !items.isEmpty
            updateCodex()
            guard linked, isKeyWindow else { return nil }
            let menu = sessionMenu(items, for: request)
            menu.popUp(positioning: nil, at: NSPoint(x: history.bounds.maxX - menu.size.width, y: history.bounds.maxY + 4), in: history)
        } else if request.operation == .launch, response.docId == sessionID, let raw = response.url,
                  let url = URL(string: raw), url.scheme == "codex", url.host == "threads",
                  UUID(uuidString: url.lastPathComponent) != nil {
            linked = true
            displayTarget(response.fileTarget, fallback: "正在确认会话…")
            updateCodex()
            return url
        } else {
            let alert = NSAlert()
            alert.messageText = request.operation == .launch ? "无法打开 Codex 会话" : "无法读取历史会话"
            alert.informativeText = response.error ?? "请刷新文件列表后重试。"
            alert.beginSheetModal(for: self)
        }
        return nil
    }

    override func becomeKey() {
        super.becomeKey()
        reloadFiles()
    }

    func showError(_ message: String) {
        previewRequest = nil
        displayTarget(nil)
        sessionRequest = nil
        show([])
        codex.isEnabled = false
        history.isEnabled = false
        placeholder.stringValue = message
    }

    func show(_ groups: [FileGroup], ignored: [IgnoredPath] = [], docID: String? = nil,
              path: String? = nil, linked: Bool? = nil) {
        ignoredPaths = ignored
        restore.isHidden = ignored.isEmpty
        // A second loose document can introduce new parents above the visible selection.
        if let activePath, selection?.path == activePath, query.isEmpty { revealParents(of: activePath) }
        if let docID, docID == documentID, activePath != path {
            activePath = path
            if let path { revealParents(of: path) }
            else { editor.reset() }
        }
        if let docID, docID == documentID, let linked {
            self.linked = linked
            refreshTarget()
        }
        updateCodex()
        if !loaded, let first = groups.first(where: { !$0.documents.isEmpty || !$0.directories.isEmpty }) {
            expanded.insert(first.path)
            loaded = true
        }
        all = groups.map { FileRow($0) }
        filter()
        if let row = directory.current {
            displayDirectory(row.path)
        }
    }

    private var selection: FileRow? {
        outline.selectedRow < 0 ? nil : outline.item(atRow: outline.selectedRow) as? FileRow
    }

    private func revealParents(of path: String) {
        var parent = (path as NSString).deletingLastPathComponent
        while parent != "/" && !parent.isEmpty {
            expanded.insert(parent)
            parent = (parent as NSString).deletingLastPathComponent
        }
    }

    private func filter() {
        let previous = selection?.path
        filtering = true
        let wasSearching = !query.isEmpty
        query = search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if wasSearching && query.isEmpty, let path = requestedPath ?? activePath {
            revealParents(of: path)
        }
        shown = all.filter { $0.filter(query) }
        expandable.removeAll(keepingCapacity: true)
        for row in shown { row.collectFolders(into: &expandable) }
        outline.reloadData()
        if !query.isEmpty {
            outline.expandItem(nil, expandChildren: true)
        } else {
            for row in expandable where outline.row(forItem: row) >= 0 {
                if expanded.contains(row.path) { outline.expandItem(row) }
                else if outline.isItemExpanded(row) { outline.collapseItem(row, collapseChildren: true) }
            }
        }
        let index = (requestedPath ?? activePath ?? previous).flatMap { path in
            (0..<outline.numberOfRows).first { (outline.item(atRow: $0) as? FileRow)?.path == path }
        }
        if let index { outline.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false) }
        else { outline.deselectAll(nil) }
        filtering = false
        placeholder.isHidden = !shown.isEmpty
        if all.isEmpty && !ignoredPaths.isEmpty {
            placeholder.stringValue = "暂无可显示的文件。点击搜索框旁的「已忽略的项目」可恢复显示。"
        } else {
            placeholder.stringValue = all.isEmpty ? "还没有文件。在 Forma 菜单中打开或新建文档。" : "没有匹配的文件夹或文档，试试其他关键词。"
        }
        updateSelection()
        updateExpand()
    }

    func controlTextDidChange(_ obj: Notification) { filter() }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        guard commandSelector == #selector(NSResponder.moveDown(_:)) || commandSelector == #selector(NSResponder.insertNewline(_:)),
              !textView.hasMarkedText(), outline.numberOfRows > 0 else { return false }
        let first = commandSelector == #selector(NSResponder.moveDown(_:)) ? 0 :
            (0..<outline.numberOfRows).first { (outline.item(atRow: $0) as? FileRow)?.folder == false } ?? 0
        makeFirstResponder(outline)
        outline.selectRowIndexes(IndexSet(integer: first), byExtendingSelection: false)
        outline.scrollRowToVisible(first)
        if commandSelector == #selector(NSResponder.insertNewline(_:)) { openSelection() }
        return true
    }

    private func updateSelection() {
        if let row = selection {
            status.stringValue = (row.path as NSString).abbreviatingWithTildeInPath
        } else {
            status.stringValue = "\(shown.count) 个顶级目录，\(shown.reduce(0) { $0 + $1.documentCount }) 篇文档"
        }
        status.toolTip = status.stringValue
    }

    private func updateExpand() {
        let collapse = expandable.allSatisfy { outline.isItemExpanded($0) }
        let label = collapse ? "全部收起" : "全部展开"
        expand.image = NSImage(systemSymbolName: collapse ? "chevron.up.chevron.down" : "chevron.down.2", accessibilityDescription: label)
        expand.setAccessibilityLabel(label)
        expand.toolTip = label
        expand.isEnabled = !expandable.isEmpty
    }

    @objc private func toggleAll() {
        let collapse = expandable.allSatisfy { outline.isItemExpanded($0) }
        filtering = true
        if collapse { outline.collapseItem(nil, collapseChildren: true) }
        else { outline.expandItem(nil, expandChildren: true) }
        filtering = false
        if query.isEmpty { expanded = collapse ? [] : Set(expandable.map(\.path)) }
        updateExpand()
        updateSelection()
    }

    @objc private func refresh() { reloadFiles() }

    private func lineage(_ path: String) -> [FileRow] {
        var rows = all.sorted { $0.path.count > $1.path.count }, result = [FileRow]()
        while let row = rows.first(where: { $0.path == path || ($0.folder && path.hasPrefix($0.path + "/")) }) {
            result.append(row)
            if row.path == path { return result }
            rows = row.children
        }
        return []
    }

    private func navigate(to path: String) {
        guard let row = lineage(path).last else { return }
        search.stringValue = ""
        revealParents(of: path)
        if row.folder { browse(row) } else { submit(.open, row) }
        filter()
        if outline.selectedRow >= 0 { outline.scrollRowToVisible(outline.selectedRow) }
    }

    private func displayDirectory(_ path: String) {
        let chain = lineage(path)
        let row = chain.last.flatMap { $0.folder ? $0 : nil }
        let changed = directory.current?.group.folderKey != row?.group.folderKey
        activePath = row?.path
        editor.reset(row == nil ? "目录已变化，请重新选择。" : "")
        directory.display(row, ancestors: Array(chain.dropLast()))
        if changed { linked = false }
        refreshTarget(clear: changed)
        updateCodex()
    }

    private func browse(_ row: FileRow) {
        pendingOpen?.cancel()
        requestedPath = row.path
        pendingOpen = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 70_000_000)
            guard !Task.isCancelled, let self, !self.closing else { return }
            let saved = await self.editor.save()
            guard !Task.isCancelled, self.requestedPath == row.path else { return }
            self.requestedPath = nil
            guard saved else { self.filter(); return }
            self.sessionRequest = nil
            self.displayDirectory(row.path)
        }
    }

    private func createItem(_ folder: Bool) {
        guard let row = directory.current, let key = row.group.folderKey, requestedPath == nil else { return }
        let panel = NSAlert()
        panel.messageText = folder ? "新建文件夹" : "新建文档"
        panel.informativeText = row.path
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        input.placeholderString = folder ? "文件夹名称" : "文档名称，默认添加 .md"
        input.setAccessibilityLabel(folder ? "文件夹名称" : "文档名称")
        panel.accessoryView = input
        panel.window.initialFirstResponder = input
        panel.addButton(withTitle: "新建")
        panel.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        guard panel.runModal() == .alertFirstButtonReturn, sessionID == key else { return }
        var name = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if !folder && !name.isEmpty && !["md","markdown"].contains((name as NSString).pathExtension.lowercased()) {
            name += ".md"
        }
        send(FileRequest(operation: folder ? .createFolder : .createDocument, path: row.path,
                         folder: true, name: name, docId: key))
    }

    func openCreated(_ path: String, for request: FileRequest) {
        guard sessionID == request.docId, requestedPath == nil, isVisible else { return }
        createdPath = path
        openPicked(path)
    }

    @objc private func openSelection() {
        guard let row = selection else { return }
        if row.folder { browse(row) } else { submit(.open, row) }
    }

    func openReview(_ event: Response) {
        guard !closing, requestedPath == nil, sessionRequest == nil,
              let source = event.docId, source == documentID, let target = event.reviewID, source != target,
              let state = event.reviewState, let path = event.path, path != activePath else { return }
        // A search may hide the target. Ignored files, however, are absent from the catalog itself.
        guard let row = all.lazy.compactMap({ $0.document(at: path) }).first else {
            let alert = NSAlert()
            alert.messageText = "文件列表中找不到这篇文档"
            alert.informativeText = "请刷新文件列表，或在「已忽略的项目」中取消忽略后再试。"
            alert.beginSheetModal(for: self)
            return
        }
        submit(.open, row, review: (target, state))
    }

    // Native picker and recent items can name a file outside the current tree.
    func openPicked(_ path: String) {
        submit(FileRequest(operation: .openPicked, path: path, folder: false, name: nil))
    }

    private func submit(_ operation: FileRequest.Operation, _ row: FileRow, name: String? = nil,
                        review: (id: String, state: String)? = nil) {
        submit(FileRequest(operation: operation, path: row.path, folder: row.folder, name: name,
                           docId: review?.id), review: review)
    }

    private func submit(_ request: FileRequest, review: (id: String, state: String)? = nil) {
        if request.operation.opensFile {
            pendingOpen?.cancel()
            pendingReview = review
            requestedPath = request.path
            pendingOpen = Task { [weak self] in
                // Arrow-key navigation should load only the final selection.
                try? await Task.sleep(nanoseconds: 70_000_000)
                guard !Task.isCancelled, let self, !self.closing else { return }
                // Keep the current editor in place if its changes cannot be saved.
                if self.activePath != request.path, !(await self.editor.save()) {
                    guard !Task.isCancelled else { return }
                    self.requestedPath = nil
                    self.filter()
                    return
                }
                guard !Task.isCancelled, self.requestedPath == request.path, !self.closing else { return }
                self.send(request)
            }
        } else {
            Task { if await editor.save() { send(request) } }
        }
    }

    func openResult(_ response: Response, for request: FileRequest) {
        let path = request.path, review = pendingReview
        guard requestedPath == path, request.docId == review?.id, !closing else { return }
        pendingOpen?.cancel()
        pendingOpen = Task {
            guard !Task.isCancelled else { return }
            defer { if request.operation == .openPicked && !Task.isCancelled { reloadFiles() } }
            guard let address = response.url, let id = response.docId, review == nil || review?.id == id else {
                requestedPath = nil
                filter()
                let alert = NSAlert()
                alert.messageText = "无法打开文档"
                alert.informativeText = response.error ?? "请刷新文件列表后重试。"
                await alert.beginSheetModal(for: self)
                return
            }
            let saved = id == documentID ? true : await editor.save()
            guard !Task.isCancelled, requestedPath == path, !closing else { return }
            requestedPath = nil
            guard saved else { filter(); return }
            activePath = path
            directory.display(nil)
            sessionRequest = nil
            editor.display(address: address, id: id, reviewState: review?.state, editing: path == createdPath)
            createdPath = nil
            if review != nil || request.operation == .openPicked {
                revealParents(of: path)
                filter()
                if !query.isEmpty, selection?.path != path {
                    search.stringValue = ""
                    filter()
                }
                if outline.selectedRow >= 0 { outline.scrollRowToVisible(outline.selectedRow) }
            }
            linked = response.hasFileSessions == true
            refreshTarget(clear: true)
            updateCodex()
        }
    }

    func prepareToClose(_ done: @escaping (Bool) -> Void) {
        guard !closing else { done(false); return }
        pendingOpen?.cancel()
        requestedPath = nil
        closing = true
        Task {
            let saved = await editor.save()
            closing = false
            updateCodex()
            done(saved)
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard editor.hasEditor else { return true }
        prepareToClose { [weak self] saved in if saved { self?.close() } }
        return false
    }

    override func close() {
        // The Dock reopens this same window. Keep the saved editor and tree
        // in place without issuing another file-open or changing the task.
        pendingOpen?.cancel()
        requestedPath = nil
        previewRequest = nil
        displayTarget(nil)
        sessionRequest = nil
        super.close()
    }

    private func rename(_ row: FileRow) {
        let panel = NSAlert()
        panel.messageText = row.folder ? "重命名文件夹" : "重命名文档"
        panel.informativeText = row.path
        let input = NSTextField(string: row.folder ? row.name : (row.name as NSString).deletingPathExtension)
        input.frame = NSRect(x: 0, y: 0, width: 320, height: 24)
        input.setAccessibilityLabel("新名称")
        panel.accessoryView = input
        panel.window.initialFirstResponder = input
        panel.addButton(withTitle: "重命名")
        panel.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        if panel.runModal() == .alertFirstButtonReturn { submit(.rename, row, name: input.stringValue) }
    }

    private func remove(_ row: FileRow) {
        let panel = NSAlert()
        panel.messageText = "从列表移除「\(row.name)」？"
        panel.informativeText = !row.group.inProject
            ? "任务记录将从「所有文件」「全部任务」和「最近打开」中隐藏。子目录中已打开的文档仍可能显示。文件夹和 Codex 会话都会保留。"
            : "任务将从「全部任务」和「最近打开」中隐藏。项目中的文档仍可在「所有文件」中找到，Codex 会话会保留。"
        panel.addButton(withTitle: "取消")
        panel.addButton(withTitle: "从列表移除")
        if panel.runModal() == .alertSecondButtonReturn { submit(.remove, row) }
    }

    @objc private func showIgnored() {
        let menu = NSMenu()
        menu.autoenablesItems = false
        for global in [true, false] {
            let entries = ignoredPaths.filter { ($0.name != nil) == global }
            guard !entries.isEmpty else { continue }
            if menu.numberOfItems > 0 { menu.addItem(.separator()) }
            let heading = global ? "全局忽略 · 点选名称取消" : "单独忽略 · 点选路径取消"
            menu.addItem(withTitle: heading, action: nil, keyEquivalent: "").isEnabled = false
            for entry in entries {
                guard let key = entry.name ?? entry.path else { continue }
                let title = global ? key : (key as NSString).abbreviatingWithTildeInPath
                let item = menu.addItem(withTitle: title, action: #selector(restorePath(_:)), keyEquivalent: "")
                item.target = self
                item.image = NSImage(systemSymbolName: entry.folder ? "folder" : "doc.text", accessibilityDescription: nil)
                let type = entry.folder ? "文件夹" : "文件"
                let hint = global ? "取消全局忽略\(type)「\(key)」" : "取消忽略\(type) \(key)"
                item.toolTip = hint
                item.setAccessibilityLabel(hint)
                item.representedObject = entry
            }
        }
        menu.popUp(positioning: nil, at: .zero, in: restore)
    }

    @objc private func restorePath(_ sender: NSMenuItem) {
        guard let entry = sender.representedObject as? IgnoredPath, let key = entry.name ?? entry.path else { return }
        send(FileRequest(operation: entry.name == nil ? .restore : .restoreGlobal, path: key, folder: entry.folder, name: nil))
    }

    private func actions(at index: Int) -> NSMenu? {
        guard let row = outline.item(atRow: index) as? FileRow else { return nil }
        let menu = NSMenu()
        func add(_ title: String, _ icon: String, _ run: @escaping () -> Void) {
            let item = NSMenuItem(title: title, action: #selector(runItem(_:)), keyEquivalent: "")
            item.target = self
            item.image = NSImage(systemSymbolName: icon, accessibilityDescription: nil)
            item.representedObject = run
            menu.addItem(item)
        }
        if !row.folder {
            add("打开", "doc.text") {
                let index = self.outline.row(forItem: row)
                guard index >= 0 else { return }
                if index == self.outline.selectedRow { self.submit(.open, row) }
                else { self.outline.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false) }
            }
        }
        add("在 Finder 中显示", "folder") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: row.path)]) }
        add(row.folder ? "拷贝文件夹路径" : "拷贝文件路径", "doc.on.doc") {
            let board = NSPasteboard.general
            board.clearContents()
            if !board.setString(row.path, forType: .string) { NSSound.beep() }
        }
        menu.addItem(.separator())
        add(row.folder ? "忽略此文件夹" : "忽略此文件", "eye.slash") {
            // Changing visibility must not save, close or switch the current editor.
            self.send(FileRequest(operation: .ignore, path: row.path, folder: row.folder, name: nil))
        }
        add("全局忽略「\(row.name)」", "globe") {
            self.send(FileRequest(operation: .ignoreGlobal, path: row.path, folder: row.folder, name: nil))
        }
        if !row.folder || row.group.manageable {
            menu.addItem(.separator())
            add("重命名…", "pencil") { self.rename(row) }
            add("移动到…", "folder.badge.gearshape") { self.submit(.move,row) }
        }
        if row.folder && row.group.removable {
            add("从列表移除…", "minus.circle") { self.remove(row) }
        }
        if !row.folder || row.group.manageable {
            menu.addItem(.separator())
            add("移到废纸篓…", "trash") { self.submit(.trash,row) }
        }
        return menu
    }

    @objc private func runItem(_ sender: NSMenuItem) { (sender.representedObject as? () -> Void)?() }

    @objc private func showOptions(_ sender: NSButton) {
        let row = outline.row(for: sender)
        guard row >= 0 else { return }
        actions(at: row)?.popUp(positioning: nil, at: NSPoint(x: 0,y: sender.bounds.minY), in: sender)
    }

    func outlineView(_ view: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        (item as? FileRow)?.visible.count ?? shown.count
    }

    func outlineView(_ view: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
        ((item as? FileRow)?.visible ?? shown)[index]
    }

    func outlineView(_ view: NSOutlineView, isItemExpandable item: Any) -> Bool {
        !(item as! FileRow).visible.isEmpty
    }

    func outlineView(_ view: NSOutlineView, viewFor column: NSTableColumn?, item: Any) -> NSView? {
        let id = NSUserInterfaceItemIdentifier("FileCell")
        let cell = view.makeView(withIdentifier: id, owner: self) as? FileCell ?? FileCell(frame: .zero)
        cell.identifier = id
        cell.display(item as! FileRow)
        cell.more.target = self
        cell.more.action = #selector(showOptions(_:))
        return cell
    }

    func outlineViewSelectionDidChange(_ notification: Notification) {
        updateSelection()
        guard !filtering, !closing, let row = selection else { return }
        if row.folder {
            browse(row)
        } else { submit(.open,row) }
    }
    func outlineViewItemDidExpand(_ notification: Notification) {
        guard !filtering else { return }
        if query.isEmpty, let row = notification.userInfo?["NSObject"] as? FileRow { expanded.insert(row.path) }
        updateExpand()
        updateSelection()
    }
    func outlineViewItemDidCollapse(_ notification: Notification) {
        guard !filtering else { return }
        if query.isEmpty, let row = notification.userInfo?["NSObject"] as? FileRow { expanded.remove(row.path) }
        updateExpand()
        updateSelection()
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if modifiers == [.control, .command], event.charactersIgnoringModifiers == "s" {
            toggleFileSidebar()
            return true
        }
        if modifiers == .command {
            switch event.charactersIgnoringModifiers {
            case "w": performClose(nil)
            case "r": refresh()
            case "f":
                if sidebar.isHidden { toggleFileSidebar() }
                makeFirstResponder(search)
                search.selectText(nil)
            case "s": Task { _ = await editor.save() }
            case "o": openSelection()
            case "a", "x", "c", "v":
                guard let editor = search.currentEditor() else { return super.performKeyEquivalent(with: event) }
                switch event.charactersIgnoringModifiers {
                case "a": editor.selectAll(nil)
                case "x": editor.cut(nil)
                case "c": editor.copy(nil)
                default: editor.paste(nil)
                }
            default: return super.performKeyEquivalent(with: event)
            }
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}
