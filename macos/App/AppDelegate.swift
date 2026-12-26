import AppKit
import Combine
import SwiftUI

/// Owns the main window, the menu bar item and the app's place in the Dock.
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSPopoverDelegate, NSMenuDelegate, NSMenuItemValidation {
    let model: AppModel
    let startup: StartupSettings
    let setup: SetupModel
    let updates: UpdateModel
    let nav = Navigator()
    private let gate = WindowGate()
    private var window: NSWindow!
    private var item: NSStatusItem!
    private let popover = NSPopover()
    private var quitting = false
    /// Quitting to open the updated app, whose service already runs.
    private var restarting = false
    /// Shown while quitting waits for the service.
    private var quittingWindow: NSWindow?
    private var watchers = Set<AnyCancellable>()
    private var menus: AppMenus!
    private var network: NetworkWatch?

    init(demo: Bool) {
        model = demo ? AppModel.demo(extraRequests: DemoFixture.extraRequests(CommandLine.arguments)) : AppModel.live()
        // Demo mode must not register a real login item.
        startup = demo ? StartupSettings(service: DemoLoginItem()) : StartupSettings()
        setup = SetupModel(environment: demo ? DemoSetup.environment(fresh: CommandLine.arguments.contains("--demo-fresh")) : .live())
        updates = UpdateModel(environment: demo ? .demo(CommandLine.arguments) : .live())
        super.init()
        // Set before launch finishes, so the click that launches the app counts too.
        model.onBannerClick = { [gate] in gate.bannerClicked() }
        gate.show = { [weak self] in self?.show(nil) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        menus = installAppMenus(self)
        buildWindow()
        buildStatusItem()
        model.onChange = { [weak self] in
            guard let self else { return }
            self.refreshStatusItem()
            self.setup.follow(self.model.status(of: self.model.local.id))
        }
        // A banner that cannot open its request now opens the window instead.
        model.onShowWindow = { [weak self] in self?.show(.requests) }
        model.$appearance.receive(on: DispatchQueue.main).sink { [weak self] in self?.apply($0) }.store(in: &watchers)
        model.$showDockIcon.dropFirst().receive(on: DispatchQueue.main).sink { [weak self] _ in self?.applyActivationPolicy() }.store(in: &watchers)
        if !model.isDemo { removeLegacyLaunchFiles() }
        setup.onServiceChanged = { [weak self] installed in
            self?.model.serviceChanged(installed: installed)
            // An app on its way to the Trash must not open at login. A failed uninstall changes nothing.
            if !installed { self?.startup.turnOff() }
        }
        setup.onStart = { [weak self] in self?.model.serviceChanged(installed: true) }
        setup.visible = { [weak self] in self?.window.isVisible == true }
        setup.onOutcome = announce
        updates.onOutcome = announce
        // An update and an uninstall both stop the service and change what is installed: one at a time.
        setup.updating = { [weak self] in self?.updates.isUpdating == true }
        updates.blocked = { [weak self] in self?.setup.busy != nil || self?.quitting == true }
        // Nothing to look at yet: no service here and no other Mac.
        if !model.isDemo && !model.localInstalled && model.devices.count == 1 { nav.selection = .setup }
        model.start()
        if !model.isDemo {
            NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.didWakeNotification)
                .sink { [weak self] _ in self?.model.reconnect() }.store(in: &watchers)
            network = NetworkWatch { [weak self] in self?.model.reconnect() }
        }
        // The end of an update arrives in a block of the main queue, which runs no other block until this one ends.
        // Quitting can wait for such a block, so it starts from the run loop instead.
        updates.onInstalled = { [weak self] in RunLoop.main.perform(inModes: [.common]) { self?.restart() } }
        updates.checkIfDue()
        Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { [weak self] _ in self?.updates.checkIfDue() }.tolerance = 600
        refreshStatusItem()
        // A login launch or a banner click stays in the menu bar; opening the app by hand shows the window.
        // `--show popover` asks for the menu bar item alone.
        let popoverOnly = CommandLine.arguments.contains("--show") && CommandLine.arguments.contains("popover")
        let fromBanner = notification.userInfo?[NSApplication.launchUserNotificationUserInfoKey] != nil
        if startup.shouldShowWindow() && !popoverOnly && !fromBanner { gate.opened() }
        applyLaunchArguments()
    }

    /// `--show requests|setup|settings|add-device|popover|device:<position>` opens that part of the app at
    /// launch, so screenshots and UI checks can be scripted. `--scroll-end` and
    /// `--appearance system|light|dark` are for demo mode only, like `--all-online` (no device has a problem).
    private func applyLaunchArguments() {
        let arguments = CommandLine.arguments
        DemoOptions.scrollToEnd = model.isDemo && arguments.contains("--scroll-end")
        DemoOptions.sandboxed = model.isDemo && arguments.contains("--sandboxed")
        if model.isDemo, let flag = arguments.firstIndex(of: "--appearance"), arguments.count > flag + 1,
           let choice = AppearanceChoice(rawValue: arguments[flag + 1]) { model.appearance = choice }
        guard let flag = arguments.firstIndex(of: "--show"), arguments.count > flag + 1 else { return }
        let what = arguments[flag + 1]
        switch what {
        case "requests": show(.requests)
        case "settings": show(.settings)
        case "setup": show(.setup)
        case "add-device": addDevice()
        // A real click on the menu bar item, through its target and action.
        case "popover": DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self?.item.button?.performClick(nil) }
        default:
            if what.hasPrefix("device:"), let position = Int(what.dropFirst(7)), model.devices.indices.contains(position) {
                show(.device(model.devices[position].id))
            }
        }
    }

    /// Light, dark, or whatever the system uses. Applies to the window, the popover and the menus.
    private func apply(_ appearance: AppearanceChoice) {
        switch appearance {
        case .system: NSApp.appearance = nil
        case .light: NSApp.appearance = NSAppearance(named: .aqua)
        case .dark: NSApp.appearance = NSAppearance(named: .darkAqua)
        }
    }

    // MARK: Window and Dock

    private func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 940, height: 640),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
        window.title = "gh-gate"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.toolbarStyle = .unified
        window.titlebarAppearsTransparent = true
        window.minSize = NSSize(width: 780, height: 500)
        // Translucent window: the desktop shows softly through everything that is not a control.
        window.isOpaque = false
        window.backgroundColor = .clear
        let backdrop = NSVisualEffectView()
        backdrop.material = .underWindowBackground
        backdrop.blendingMode = .behindWindow
        backdrop.state = .active
        let host = NSHostingController(rootView: MainView(model: model, nav: nav, startup: startup, setup: setup, updates: updates))
        host.sceneBridgingOptions = [.toolbars, .title]
        let root = NSViewController()
        root.view = backdrop
        root.addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        backdrop.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: backdrop.leadingAnchor), host.view.trailingAnchor.constraint(equalTo: backdrop.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: backdrop.topAnchor), host.view.bottomAnchor.constraint(equalTo: backdrop.bottomAnchor),
        ])
        window.contentViewController = root
        window.setContentSize(NSSize(width: 940, height: 640))
        window.center()
        // Demo mode keeps nothing in the real preferences.
        if !model.isDemo { window.setFrameAutosaveName("gh-gate-main") }
    }

    /// Dock icon and app menu only while the window is open, as the user chose in Settings.
    private func applyActivationPolicy() {
        let open = window.isVisible || window.isMiniaturized
        let wanted: NSApplication.ActivationPolicy = open && model.showDockIcon ? .regular : .accessory
        guard NSApp.activationPolicy() != wanted else { return }
        NSApp.setActivationPolicy(wanted)
        if wanted == .regular { NSApp.activate(ignoringOtherApps: true) }
    }

    func show(_ selection: SidebarItem?) {
        if let selection { nav.selection = selection }
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        setup.refreshIfDue()
        applyActivationPolicy()
        NSApp.activate(ignoringOtherApps: true)
    }

    func windowWillClose(_ notification: Notification) {
        // The window still counts as visible during this call.
        DispatchQueue.main.async { [weak self] in self?.applyActivationPolicy() }
        WaitClock.shared.show("window", false)
    }

    /// AppKit refuses to quit, also for a logout, while a sheet asks for that. None of these needs to.
    func windowWillBeginSheet(_ notification: Notification) {
        DispatchQueue.main.async { [weak self] in self?.window.sheets.forEach { $0.preventsApplicationTerminationWhenModal = false } }
    }

    // The clock behind the waiting times runs only while someone can see it.
    func windowDidChangeOcclusionState(_ notification: Notification) {
        WaitClock.shared.show("window", window.occlusionState.contains(.visible))
    }
    func popoverWillShow(_ notification: Notification) { WaitClock.shared.show("popover", true) }
    func popoverDidClose(_ notification: Notification) { WaitClock.shared.show("popover", false) }

    @objc func showSettings() { show(.settings) }
    @objc func showRequests() { show(.requests) }
    @objc func showSetup() { show(.setup) }
    @objc func showWindow() { show(nil) }
    @objc func addDevice() { show(nil); nav.addingDevice = true }
    @objc func reviewOldest() { if let item = model.oldestReviewable { model.open(item) } }
    @objc func findRequests() { show(.requests); nav.findRequested = true }

    // MARK: App menus

    /// Cmd-Delete while the keyboard is in a text field edits the text, as in every app.
    private var deletingText: NSTextView? { textToDelete(NSApp.currentEvent, focus: NSApp.keyWindow?.firstResponder) }

    /// The device the window shows, which the Device menu acts on.
    private var selectedDevice: Device? {
        guard case .device(let id) = nav.selection else { return nil }
        return model.devices.first { $0.id == id }
    }

    /// The View menu lists the devices; the Device menu names the device it acts on.
    func menuNeedsUpdate(_ menu: NSMenu) {
        if menu === menus.view {
            while menu.items.count > menus.viewFixedItems { menu.removeItem(at: menus.viewFixedItems) }
            for (position, device) in model.devices.enumerated() {
                // Cmd-3 to Cmd-9 for the first seven devices, after Requests and Settings.
                let key = position < 7 ? String(position + 3) : ""
                let item = menu.addItem(withTitle: device.name, action: #selector(showDevice(_:)), keyEquivalent: key)
                item.target = self; item.tag = position
                item.state = nav.selection == .device(device.id) ? .on : .off
            }
        } else if menu === menus.device {
            let device = selectedDevice
            let name = device.map { " \u{201C}\($0.name)\u{201D}" } ?? ""
            for item in menu.items {
                switch DeviceMenuItem(rawValue: item.tag) {
                case .openInbox: item.title = "Open Inbox of" + (name.isEmpty ? " Device" : name)
                case .toggle: item.title = (device?.enabled == false ? "Switch On" : "Switch Off") + name
                case .retry:
                    let start = device.map { model.status(of: $0.id).phase } == .reconnecting ? "Restart" : "Start"
                    item.title = device?.isLocal == true ? start + " Approval Service" : "Retry Connection" + name
                case .remove: item.title = "Remove" + (name.isEmpty ? " Device" : name) + "\u{2026}"
                default: break
                }
            }
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(resumeNotifications) { return (model.notificationsPausedUntil ?? .distantPast) > Date() }
        if item.action == #selector(reviewOldest) { return model.oldestReviewable != nil }
        guard item.menu === menus.device, let kind = DeviceMenuItem(rawValue: item.tag) else { return true }
        if kind == .remove && deletingText != nil { return true }
        guard let device = selectedDevice else { return false }
        let status = model.status(of: device.id)
        let position = model.devices.firstIndex(of: device) ?? 0
        switch kind {
        case .openInbox: return device.enabled && status.phase == .online
        case .toggle: return true
        case .retry: return device.enabled && !status.busy && (status.phase == .reconnecting || status.phase == .stopped)
        case .moveUp: return !device.isLocal && position > 1
        case .moveDown: return !device.isLocal && position < model.devices.count - 1
        case .remove: return !device.isLocal
        }
    }

    @objc func showDevice(_ sender: NSMenuItem) {
        guard model.devices.indices.contains(sender.tag) else { return }
        show(.device(model.devices[sender.tag].id))
    }
    @objc func openSelectedInbox() { if let d = selectedDevice { model.openInbox(d.id) } }
    @objc func toggleSelectedDevice() { if let d = selectedDevice { model.setEnabled(d.id, !d.enabled) } }
    @objc func retrySelectedDevice() { if let d = selectedDevice { model.retry(d.id) } }
    @objc func moveSelectedDeviceUp() { moveSelected(by: -1) }
    @objc func moveSelectedDeviceDown() { moveSelected(by: 1) }
    @objc func removeSelectedDevice() {
        if let text = deletingText { text.deleteToBeginningOfLine(nil); return }
        if let d = selectedDevice, !d.isLocal { nav.removing = d.id }
    }
    @objc func pauseNotifications(_ sender: NSMenuItem) {
        model.pauseNotifications(for: sender.tag == 24 ? secondsUntilTomorrowMorning() : TimeInterval(sender.tag) * 3600)
    }
    @objc func resumeNotifications() { model.pauseNotifications(for: nil) }

    /// Same as dragging a remote device one place up or down in the sidebar.
    private func moveSelected(by step: Int) {
        guard let d = selectedDevice, !d.isLocal, let index = model.devices.firstIndex(of: d) else { return }
        let remote = index - 1, count = model.devices.count - 1
        guard remote + step >= 0, remote + step < count else { return }
        model.moveRemotes(fromOffsets: IndexSet(integer: remote), toOffset: step < 0 ? remote - 1 : remote + 2)
    }

    /// The user may have changed the notification permission or the service meanwhile.
    func applicationDidBecomeActive(_ notification: Notification) { model.refreshNotificationPermission(); model.checkLocal() }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    /// Also sent for a banner click, which must open only the browser. False: AppKit must not bring
    /// a minimized window back by itself either.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { gate.opened(); return false }

    // MARK: Menu bar item

    private func buildStatusItem() {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = statusIcon(description: "gh-gate")
        item.button?.imagePosition = .imageLeading
        item.button?.target = self
        item.button?.action = #selector(statusItemClicked)
        item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
        let content = PopoverHost(rootView: PopoverView(
            model: model, updates: updates,
            showWindow: { [weak self] in self?.show($0) },
            quit: { NSApp.terminate(nil) },
            dismiss: { [weak self] in self?.popover.performClose(nil) }))
        content.sizingOptions = .preferredContentSize
        content.cancel = { [weak self] in self?.popover.performClose(nil) }
        popover.contentViewController = content
        popover.behavior = .transient
        popover.delegate = self
        popover.animates = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    }

    private func refreshStatusItem() {
        let count = model.pending.count
        item.button?.title = count == 0 ? "" : " \(count)"
        item.button?.setAccessibilityLabel(count > 0 ? "gh-gate, \(count.formatted()) pending approval\(count == 1 ? "" : "s")" : "gh-gate, \(model.watching ? "no pending approvals" : "not connected")")
        NSApp.dockTile.badgeLabel = count == 0 ? nil : "\(count)"
        // Dimmed while nothing is being watched: every device is off or unreachable.
        item.button?.appearsDisabled = !model.watching
    }

    @objc private func statusItemClicked() {
        guard let button = item.button else { return }
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
            let menu = NSMenu()
            for (title, action, key) in [("Open gh-gate", #selector(showWindow), "o"), ("Settings…", #selector(showSettings), ","), ("Quit gh-gate", #selector(quit), "q")] {
                if title.hasPrefix("Quit") { menu.addItem(.separator()) }
                menu.addItem(withTitle: title, action: action, keyEquivalent: key).target = self
            }
            item.menu = menu
            button.performClick(nil)
            item.menu = nil
            return
        }
        togglePopover()
    }

    private func togglePopover() {
        guard let button = item.button else { return }
        if popover.isShown { popover.performClose(nil); return }
        // Reduce Motion can change while the app runs.
        popover.animates = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        // An accessory app must be active for the popover to take keys and to close on an outside click.
        NSApp.activate(ignoringOtherApps: true)
        popover.contentViewController?.view.window?.makeKey()
    }

    // MARK: Quit

    @objc func quit() { NSApp.terminate(nil) }

    /// Quits and opens the app again from the same place, which now holds the new version.
    private func restart() {
        let waiter = Process()
        waiter.executableURL = URL(fileURLWithPath: "/bin/sh")
        // Gives up after a minute, for example when the user cancels quitting. For a moment after the end macOS still
        // takes the app for running, and `open` then starts nothing (error -600): so it waits, looks and tries again.
        waiter.arguments = ["-c", """
            i=0; while /bin/kill -0 "$1" 2>/dev/null; do i=$((i+1)); [ $i -lt 300 ] || exit 1; /bin/sleep 0.2; done
            for i in 1 2 3 4 5; do
              /bin/sleep 1; /usr/bin/open "$2"; /bin/sleep 2
              /usr/bin/pgrep -q -U "$(/usr/bin/id -u)" -f "^$2/Contents/MacOS/" && exit 0
            done
            """,
                            "sh", String(ProcessInfo.processInfo.processIdentifier), Bundle.main.bundlePath]
        guard (try? waiter.run()) != nil else { return }
        restarting = true
        NSApp.terminate(nil)
        // Still here, so quitting was refused. A later quit is an ordinary one.
        restarting = false
    }

    /// Says why the app is still here when the service takes a while to stop.
    private func showQuitting() {
        guard quitting, quittingWindow == nil else { return }
        let window = NSWindow(contentViewController: NSHostingController(rootView: QuittingView()))
        window.styleMask = [.titled]; window.title = "gh-gate"; window.isReleasedWhenClosed = false
        window.level = .floating; window.center(); window.orderFrontRegardless()
        quittingWindow = window
        announce(QuittingView.text)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if quitting { return .terminateLater }
        quitting = true
        var outcome: Bool?
        var deferred = false
        // Read now: only this call belongs to the event that says why the app quits.
        let loggingOut = isLoggingOut(), restarting = self.restarting
        // A download ends here. Only an app that is just being replaced is waited for, and never cancels a logout.
        updates.stopForQuit(loggingOut: loggingOut) { [weak self, model] in
            // A start that is still running is waited for, so it leaves no service that nobody asked to keep.
            model.shutdown(restarting: restarting, loggingOut: loggingOut) { [weak self] ok, message in
                guard let self else { return }
                self.quitting = false; self.restarting = false
                self.quittingWindow?.orderOut(nil); self.quittingWindow = nil
                if !ok {
                    let alert = NSAlert()
                    alert.messageText = "The approval service could not be stopped"
                    alert.informativeText = "gh-gate will stay open. \(message.prefix(1000))"
                    alert.runModal()
                }
                if deferred { NSApp.reply(toApplicationShouldTerminate: ok) } else { outcome = ok }
            }
        }
        if let outcome { return outcome ? .terminateNow : .terminateCancel }
        deferred = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.showQuitting() }
        return .terminateLater
    }
}

/// The popover's content. Escape closes the popover wherever the keyboard focus is.
final class PopoverHost: NSHostingController<PopoverView> {
    var cancel: (() -> Void)?
    override func cancelOperation(_ sender: Any?) { cancel?() }
}
