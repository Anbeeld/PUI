import AppKit
import WebKit

private struct AppMode: Decodable {
    let mode: String
    let node: String
    let piweb: String
    let url: String
}

private let home = URL(fileURLWithPath: ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory())
private let support = home.appendingPathComponent("Library/Application Support/PUI")
private let endpoint = Bundle.main.object(forInfoDictionaryKey: "PUIURL") as! String
private let origin = URL(string: endpoint)!
private let notifications = DistributedNotificationCenter.default()
private let channel = support.path

@MainActor
private final class Desktop: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow?
    private var view: WKWebView?
    private var checking = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        notifications.addObserver(self, selector: #selector(closeWindow), name: .init("com.pui.close"), object: channel)
        notifications.addObserver(self, selector: #selector(reload), name: .init("com.pui.reload"), object: channel)
        notifications.addObserver(self, selector: #selector(ensureBackend), name: .init("com.pui.focus"), object: channel)
        let menu = NSMenu()
        let app = NSMenu()
        app.addItem(withTitle: "Close PUI", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = app
        let file = NSMenu(title: "File")
        file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = file
        let edit = NSMenu(title: "Edit")
        for (title, action, key) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"),
                                     ("Cut", "cut:", "x"), ("Copy", "copy:", "c"), ("Paste", "paste:", "v"),
                                     ("Select All", "selectAll:", "a")] {
            edit.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
        }
        menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = edit
        NSApp.mainMenu = menu
        ensureBackend()
    }

    @objc private func ensureBackend() {
        guard !checking else { return }
        let backend = Process()
        let output = Pipe()
        backend.standardOutput = output
        do {
            let state = try Data(contentsOf: support.appendingPathComponent("app-mode.json"))
            let mode = try JSONDecoder().decode(AppMode.self, from: state)
            guard mode.mode == "Desktop", mode.url == endpoint, mode.node.hasPrefix("/"), mode.piweb.hasPrefix("/") else {
                return failed("Invalid PUI app configuration.")
            }
            let node = URL(fileURLWithPath: mode.node)
            let bin = URL(fileURLWithPath: mode.piweb).deletingLastPathComponent()
            backend.executableURL = node
            backend.arguments = [home.appendingPathComponent(".pi/agent/extensions/pui-update/updater.js").path, "ensure-mac"]
            var environment = ProcessInfo.processInfo.environment
            environment["PATH"] = [node.deletingLastPathComponent().path, bin.path, environment["PATH"] ?? "/usr/bin:/bin"].joined(separator: ":")
            backend.environment = environment
            backend.terminationHandler = { process in
                let response = output.fileHandleForReading.readDataToEndOfFile()
                let started = String(decoding: response, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == "started"
                DispatchQueue.main.async {
                    self.checking = false
                    if process.terminationStatus == 0 {
                        if self.window == nil {
                            self.showWindow()
                        } else {
                            if started { self.reload() }
                            self.focus()
                        }
                    } else {
                        self.failed("Could not start Pi Web. Run ./doctor.sh to check the installation.")
                    }
                }
            }
            try backend.run()
            checking = true
        } catch {
            failed(error.localizedDescription)
        }
    }

    private func failed(_ reason: String) {
        let alert = NSAlert()
        alert.messageText = "Could not open PUI"
        alert.informativeText = reason
        alert.runModal()
        if window == nil { NSApp.terminate(nil) }
    }

    private func showWindow() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 850),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = "PUI"
        window.center()
        let config = WKWebViewConfiguration()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        window.contentView = view
        self.window = window
        self.view = view
        view.load(URLRequest(url: origin))
        focus()
    }

    private func focus() {
        window?.deminiaturize(nil)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc func closeWindow() { NSApp.terminate(nil) }
    @objc func reload() { view?.reload() }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        ensureBackend()
        return false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func webViewDidClose(_ webView: WKWebView) { closeWindow() }

    private func local(_ url: URL) -> Bool {
        url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        // WebKit applies its user-gesture policy before handing new windows to the UI delegate.
        if action.targetFrame == nil || local(url) { return decisionHandler(.allow) }
        if action.navigationType == .linkActivated && ["http", "https"].contains(url.scheme ?? "") {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        if local(url) {
            webView.load(action.request)
        } else if ["http", "https"].contains(url.scheme ?? "") {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    private func dialog(_ message: String, cancel: Bool = false) -> NSAlert {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        if cancel { alert.addButton(withTitle: "Cancel") }
        return alert
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        dialog(message).runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        completionHandler(dialog(message, cancel: true).runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let alert = dialog(prompt, cancel: true)
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.window.initialFirstResponder = input
        completionHandler(alert.runModal() == .alertFirstButtonReturn ? input.stringValue : nil)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        completionHandler(panel.runModal() == .OK ? panel.urls : nil)
    }
}

private func send(_ action: String) {
    notifications.postNotificationName(.init("com.pui." + action), object: channel, userInfo: nil, deliverImmediately: true)
}

@main
private enum Launcher {
    @MainActor static func main() {
        switch Array(CommandLine.arguments.dropFirst()) {
        case ["--close-window"]:
            let lock = open(support.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
            guard lock >= 0 else { exit(errno == ENOENT ? 0 : 1) }
            let deadline = DispatchTime.now() + .seconds(15)
            // A starting instance may hold the lock before it observes notifications.
            while flock(lock, LOCK_EX | LOCK_NB) != 0 {
                guard errno == EWOULDBLOCK, DispatchTime.now() < deadline else {
                    fputs("Could not confirm PUI window closure.\n", stderr)
                    exit(1)
                }
                send("close")
                usleep(100_000)
            }
            close(lock)
        case ["--reload"]: send("reload")
        case ["--check-runtime"]:
            _ = NSApplication.shared
            let web = WKWebView(frame: .zero, configuration: {
                let config = WKWebViewConfiguration()
                config.websiteDataStore = .nonPersistent()
                return config
            }())
            web.evaluateJavaScript("1 + 1") { value, error in exit(error == nil && value as? Int == 2 ? 0 : 1) }
            withExtendedLifetime(web) { RunLoop.current.run() }
            exit(1)
        case []:
            // Finder coalesces launches. Serialize direct executable launches too.
            let lock = open(support.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
            if lock >= 0 && flock(lock, LOCK_EX | LOCK_NB) != 0 {
                if errno == EWOULDBLOCK { send("focus"); exit(0) }
                exit(1)
            }
            let app = NSApplication.shared
            let desktop = Desktop()
            app.setActivationPolicy(.regular)
            app.delegate = desktop
            app.run()
        default: exit(64)
        }
    }
}
