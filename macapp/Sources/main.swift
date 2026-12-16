// Dahlia Quant — macOS 原生外壳
// 第一阶段：原生窗口 + 自动拉起本地 QuantHub 服务（:3721），界面暂沿用现有看板。
// 第二阶段计划：逐页用 SwiftUI 原生重写（见 macapp/DESIGN.md）。
import AppKit
import WebKit

let kPort = Int(ProcessInfo.processInfo.environment["QUANT_HUB_PORT"] ?? "") ?? 3721
let kBaseURL = URL(string: "http://127.0.0.1:\(kPort)/")!

/// 项目根目录：优先 Info.plist 的 DQProjectPath，其次环境变量 DAHLIA_QUANT_ROOT。
func projectRoot() -> String {
    if let env = ProcessInfo.processInfo.environment["DAHLIA_QUANT_ROOT"], !env.isEmpty { return env }
    return (Bundle.main.object(forInfoDictionaryKey: "DQProjectPath") as? String) ?? FileManager.default.currentDirectoryPath
}

/// GUI 应用拿不到终端 PATH，按常见位置查找 node，最后用登录 shell 兜底。
func findNode() -> String? {
    let candidates = ["/opt/homebrew/opt/node@24/bin/node", "/opt/homebrew/bin/node", "/usr/local/bin/node",
                      "\(NSHomeDirectory())/.volta/bin/node"]
    if let hit = candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) { return hit }
    let p = Process(); let pipe = Pipe()
    p.executableURL = URL(fileURLWithPath: "/bin/zsh"); p.arguments = ["-lc", "command -v node"]
    p.standardOutput = pipe; p.standardError = FileHandle.nullDevice
    try? p.run(); p.waitUntilExit()
    let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return out.isEmpty ? nil : out
}

let logURL: URL = {
    let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs")
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir.appendingPathComponent("DahliaQuant.log")
}()

// MARK: - 本地服务管理

final class ServerController {
    private(set) var process: Process?

    func isAlive(_ done: @escaping (Bool) -> Void) {
        var req = URLRequest(url: kBaseURL.appendingPathComponent("api/quant-hub/schema"))
        req.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            done((resp as? HTTPURLResponse).map { $0.statusCode < 500 } ?? false)
        }.resume()
    }

    func start() throws {
        guard let node = findNode() else {
            throw NSError(domain: "DahliaQuant", code: 1, userInfo: [NSLocalizedDescriptionKey: "没有找到 Node.js（需要 ≥ 22.5）。请先安装：brew install node@24"])
        }
        let root = projectRoot()
        guard FileManager.default.fileExists(atPath: root + "/scripts/sync-quant-hub.mjs") else {
            throw NSError(domain: "DahliaQuant", code: 2, userInfo: [NSLocalizedDescriptionKey: "项目目录不存在或不完整：\(root)"])
        }
        FileManager.default.createFile(atPath: logURL.path, contents: nil)
        let log = try FileHandle(forWritingTo: logURL)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = ["scripts/sync-quant-hub.mjs", "--serve", "--auto-refresh", "15"]
        p.currentDirectoryURL = URL(fileURLWithPath: root)
        var env = ProcessInfo.processInfo.environment
        env["QUANT_HUB_PORT"] = String(kPort)
        env["PATH"] = (node as NSString).deletingLastPathComponent + ":/usr/bin:/bin:" + (env["PATH"] ?? "")
        p.environment = env
        p.standardOutput = log; p.standardError = log
        try p.run()
        process = p
    }

    func stop() {
        guard let p = process, p.isRunning else { return }
        p.terminate()
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { if p.isRunning { kill(p.processIdentifier, SIGKILL) } }
        process = nil
    }
}

// MARK: - 启动等待页（原生绘制）

final class SplashView: NSView {
    let status = NSTextField(labelWithString: "正在启动本地量化服务…")
    let spinner = NSProgressIndicator()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = Theme.bg.cgColor

        let icon = NSImageView(image: NSApp.applicationIconImage ?? NSImage())
        icon.imageScaling = .scaleProportionallyUpOrDown
        let title = NSTextField(labelWithString: "Dahlia Quant")
        title.font = .systemFont(ofSize: 28, weight: .semibold); title.textColor = Theme.text
        status.font = .systemFont(ofSize: 13); status.textColor = Theme.textSec
        spinner.style = .spinning; spinner.controlSize = .small; spinner.startAnimation(nil)

        let row = NSStackView(views: [spinner, status]); row.spacing = 8
        let stack = NSStackView(views: [icon, title, row])
        stack.orientation = .vertical; stack.spacing = 14; stack.alignment = .centerX
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            icon.widthAnchor.constraint(equalToConstant: 128), icon.heightAnchor.constraint(equalToConstant: 128),
            stack.centerXAnchor.constraint(equalTo: centerXAnchor), stack.centerYAnchor.constraint(equalTo: centerYAnchor, constant: -20),
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    func fail(_ msg: String) {
        spinner.stopAnimation(nil); spinner.isHidden = true
        status.stringValue = msg; status.textColor = Theme.loss
    }
}

enum Theme {
    static let bg = NSColor(srgbRed: 0x0B / 255, green: 0x0E / 255, blue: 0x17 / 255, alpha: 1)
    static let text = NSColor(srgbRed: 0xF3 / 255, green: 0xF1 / 255, blue: 0xF5 / 255, alpha: 1)
    static let textSec = NSColor(srgbRed: 0x9A / 255, green: 0x96 / 255, blue: 0xA8 / 255, alpha: 1)
    static let loss = NSColor(srgbRed: 0xFF / 255, green: 0x6B / 255, blue: 0x6B / 255, alpha: 1)
}

// MARK: - 主窗口

final class MainWindowController: NSWindowController, WKNavigationDelegate, WKUIDelegate {
    let webView: WKWebView
    let splash = SplashView(frame: .zero)

    init() {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled") // 右键「检查元素」便于调试
        webView = WKWebView(frame: .zero, configuration: cfg)
        webView.setValue(false, forKey: "drawsBackground")
        webView.allowsBackForwardNavigationGestures = true
        webView.isHidden = true

        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1320, height: 860),
                           styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                           backing: .buffered, defer: false)
        win.title = "Dahlia Quant"
        win.titlebarAppearsTransparent = true
        win.appearance = NSAppearance(named: .darkAqua)
        win.backgroundColor = Theme.bg
        win.minSize = NSSize(width: 900, height: 600)
        win.setFrameAutosaveName("DahliaQuantMain")
        if !win.setFrameUsingName("DahliaQuantMain") { win.center() }
        super.init(window: win)

        let container = NSView()
        for v in [splash, webView] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(v)
            NSLayoutConstraint.activate([
                v.leadingAnchor.constraint(equalTo: container.leadingAnchor), v.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                v.bottomAnchor.constraint(equalTo: container.bottomAnchor),
                // 网页顶部让出 28pt 标题栏（红绿灯区域）
                v.topAnchor.constraint(equalTo: container.topAnchor, constant: v === webView ? 28 : 0),
            ])
        }
        win.contentView = container
        webView.navigationDelegate = self
        webView.uiDelegate = self
    }
    required init?(coder: NSCoder) { fatalError() }

    func load() { webView.load(URLRequest(url: kBaseURL)) }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.isHidden = false; splash.isHidden = true
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { splash.fail("页面加载失败：\(error.localizedDescription)") }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        splash.isHidden = false; webView.isHidden = true; splash.fail("连接本地服务失败，⌘R 重试")
    }

    // 外部链接交给系统浏览器
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = action.request.url, let host = url.host, host != "127.0.0.1", host != "localhost",
           action.navigationType == .linkActivated || action.targetFrame == nil {
            NSWorkspace.shared.open(url); decisionHandler(.cancel); return
        }
        decisionHandler(.allow)
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    // 页面里的 alert / confirm / prompt 转为原生弹窗
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert(); a.messageText = "Dahlia Quant"; a.informativeText = message
        a.beginSheetModal(for: window!) { _ in completionHandler() }
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert(); a.messageText = "Dahlia Quant"; a.informativeText = message
        a.addButton(withTitle: "确定"); a.addButton(withTitle: "取消")
        a.beginSheetModal(for: window!) { completionHandler($0 == .alertFirstButtonReturn) }
    }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = NSAlert(); a.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24)); field.stringValue = defaultText ?? ""
        a.accessoryView = field; a.addButton(withTitle: "确定"); a.addButton(withTitle: "取消")
        a.beginSheetModal(for: window!) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }
}

// MARK: - App

final class AppDelegate: NSObject, NSApplicationDelegate {
    let server = ServerController()
    var main: MainWindowController!

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        main = MainWindowController()
        main.showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
        server.isAlive { alive in
            DispatchQueue.main.async {
                if alive { self.main.load(); return }   // 已有服务在跑（比如终端里 npm start），直接复用
                do { try self.server.start(); self.waitForServer(attempt: 0) }
                catch { self.main.splash.fail(error.localizedDescription) }
            }
        }
    }

    func waitForServer(attempt: Int) {
        if attempt > 120 { main.splash.fail("服务 60 秒内未就绪，日志：~/Library/Logs/DahliaQuant.log"); return }
        if let p = server.process, !p.isRunning { main.splash.fail("服务启动失败，日志：~/Library/Logs/DahliaQuant.log"); return }
        server.isAlive { alive in
            DispatchQueue.main.asyncAfter(deadline: .now() + (alive ? 0 : 0.5)) {
                alive ? self.main.load() : self.waitForServer(attempt: attempt + 1)
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ note: Notification) { server.stop() }

    @objc func reload() { if main.webView.isHidden { main.load() } else { main.webView.reload() } }
    @objc func openLog() { NSWorkspace.shared.open(logURL) }
    @objc func openProject() { NSWorkspace.shared.open(URL(fileURLWithPath: projectRoot())) }
    @objc func openInBrowser() { NSWorkspace.shared.open(kBaseURL) }

    func buildMenu() {
        let bar = NSMenu()
        func item(_ title: String, _ sel: Selector?, _ key: String = "", target: AnyObject? = nil) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: sel, keyEquivalent: key); i.target = target; return i
        }
        let appMenu = NSMenu()
        appMenu.addItem(item("关于 Dahlia Quant", #selector(NSApplication.orderFrontStandardAboutPanel(_:))))
        appMenu.addItem(.separator())
        appMenu.addItem(item("隐藏 Dahlia Quant", #selector(NSApplication.hide(_:)), "h"))
        appMenu.addItem(item("退出 Dahlia Quant", #selector(NSApplication.terminate(_:)), "q"))
        let edit = NSMenu(title: "编辑")
        edit.addItem(item("撤销", Selector(("undo:")), "z"))
        edit.addItem(item("重做", Selector(("redo:")), "Z"))
        edit.addItem(.separator())
        edit.addItem(item("剪切", #selector(NSText.cut(_:)), "x"))
        edit.addItem(item("拷贝", #selector(NSText.copy(_:)), "c"))
        edit.addItem(item("粘贴", #selector(NSText.paste(_:)), "v"))
        edit.addItem(item("全选", #selector(NSText.selectAll(_:)), "a"))
        let view = NSMenu(title: "显示")
        view.addItem(item("刷新", #selector(reload), "r", target: self))
        view.addItem(item("在浏览器中打开", #selector(openInBrowser), "o", target: self))
        view.addItem(.separator())
        view.addItem(item("打开服务日志", #selector(openLog), "l", target: self))
        view.addItem(item("打开项目目录", #selector(openProject), "", target: self))
        let win = NSMenu(title: "窗口")
        win.addItem(item("最小化", #selector(NSWindow.performMiniaturize(_:)), "m"))
        win.addItem(item("关闭", #selector(NSWindow.performClose(_:)), "w"))
        for (title, menu) in [("Dahlia Quant", appMenu), ("编辑", edit), ("显示", view), ("窗口", win)] {
            let top = NSMenuItem(title: title, action: nil, keyEquivalent: ""); top.submenu = menu; bar.addItem(top)
        }
        NSApp.mainMenu = bar
        NSApp.windowsMenu = win
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
// 被 kill / 注销时也走正常退出流程，保证一起关掉自己拉起的 node 服务
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { NSApp.terminate(nil) }
    src.resume(); signalSources.append(src)
}
app.run()
