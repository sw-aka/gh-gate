import Foundation

// A session watches one device. AppModel owns one per enabled device, made by an injected
// factory, so tests drive it with fakes. Callbacks always arrive on the main queue.
protocol DeviceSession: AnyObject {
    var status: DeviceStatus { get }
    /// Called after `status` changed.
    var onStatus: (() -> Void)? { get set }
    /// Called with every verified, live snapshot, before the matching `onStatus`.
    var onSnapshot: (([PendingApproval]) -> Void)? { get set }
    /// Begin watching (local: also start the approval service).
    func start()
    /// Stop watching. Never changes the local approval service.
    func stop()
    /// Reconnect or restart now, resetting any backoff.
    func retry()
    /// Open one request, or the inbox when `id` is nil, in the browser.
    func open(_ id: String?)
}

/// The local device's session: this Mac's approval service and its pending feed.
protocol LocalServiceSession: DeviceSession {
    /// Whether the approval service is installed on this Mac.
    var installed: Bool { get }
    /// A start of the approval service is in flight.
    var starting: Bool { get }
    /// Report only whether a service process exists, without starting or stopping it.
    func monitor()
    /// Look once whether the service runs. A device that is switched off is only looked at this way.
    func check()
    /// The user switched the local device off: stop the service, also for the next login, then monitor.
    func disable()
    /// Stop the approval service; `done` on main with the outcome.
    func stopService(_ done: @escaping (_ ok: Bool, _ message: String) -> Void)
    /// Call `done` on main once no start or stop is running or queued.
    func whenIdle(_ done: @escaping () -> Void)
}

/// One verified SSH bridge and tunnel (`SSHConnection`), behind a protocol for tests.
protocol BridgeLink: AnyObject {
    var ready: (() -> Void)? { get set }
    var snapshot: (([PendingApproval]) -> Void)? { get set }
    var failed: ((String) -> Void)? { get set }
    func start()
    func stop()
    func open(_ id: String?)
}
extension SSHConnection: BridgeLink {}

/// Runs `job` after `delay` seconds on the main queue. Injected so tests can run retries by hand.
typealias Scheduler = (_ delay: TimeInterval, _ job: DispatchWorkItem) -> Void
let mainScheduler: Scheduler = { delay, job in DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: job) }

/// Retry delay after `attempts` failures: 2, 4, 8, 16, then 30 s. A Mac that cannot be reached is asked
/// ever less often, down to once a minute; waking up, a network change and a click retry at once.
func backoff(_ attempts: Int, offline: Bool = false) -> TimeInterval { min(offline ? 60 : 30, pow(2, Double(min(attempts, 9)))) }

// MARK: - SSH

/// A remote device over SSH. Same behavior as the old Companion app's model, one instance per device.
final class SSHSession: DeviceSession {
    let settings: SSHSettings
    private(set) var status = DeviceStatus(phase: .off, message: "Disconnected.")
    var onStatus: (() -> Void)?
    var onSnapshot: (([PendingApproval]) -> Void)?
    private let makeLink: (SSHSettings) -> BridgeLink
    private let schedule: Scheduler
    private var link: BridgeLink?
    private var wanted = false
    private var connected = false
    private var generation = UUID()
    private var retryJob: DispatchWorkItem?
    private(set) var attempts = 0
    /// When a click asked for an open that waits for the connection. Nil while none waits.
    private var wantsOpen: Date?
    private var requestedOpen: String?
    /// After this long nobody expects a browser window, for example when the Mac comes back the next day.
    static let openAge: TimeInterval = 120
    private let now: () -> Date

    init(settings: SSHSettings, makeLink: @escaping (SSHSettings) -> BridgeLink = { SSHConnection(settings: $0) }, schedule: @escaping Scheduler = mainScheduler,
         now: @escaping () -> Date = Date.init) {
        self.settings = settings; self.makeLink = makeLink; self.schedule = schedule; self.now = now
    }

    func start() {
        do { try settings.validate() } catch {
            stop()
            status.error = "Use an SSH host alias and an absolute or ~/ path to gh-gate."; changed(); return
        }
        teardown(); wanted = true; attempts = 0
        // The error of an earlier attempt stays until the device is online: it is still in trouble.
        connect()
    }

    func retry() { start() }

    func stop() {
        teardown()
        wantsOpen = nil; requestedOpen = nil
        status = DeviceStatus(phase: .off, message: "Disconnected.")
        changed()
    }

    private func teardown() {
        wanted = false; generation = UUID(); retryJob?.cancel(); retryJob = nil
        link?.stop(); link = nil; connected = false
    }

    private func connect() {
        guard wanted else { return }
        status.phase = .connecting; status.message = "Connecting to \(settings.host)…"; status.live = false; status.busy = true; changed()
        let token = UUID(); generation = token
        let c = makeLink(settings); link = c
        c.ready = { [weak self] in
            guard let self = self, self.generation == token else { return }
            self.connected = true; self.attempts = 0
            self.status.phase = .online; self.status.message = "Connected to \(self.settings.host)."; self.status.error = ""
            self.status.live = true; self.status.busy = false; self.changed()
            if let asked = self.wantsOpen {
                if self.now().timeIntervalSince(asked) < Self.openAge { self.link?.open(self.requestedOpen) }
                self.wantsOpen = nil; self.requestedOpen = nil
            }
        }
        c.snapshot = { [weak self] rows in
            guard let self = self, self.generation == token else { return }
            self.status.pending = rows
            if self.connected { self.onSnapshot?(rows) }
            self.changed()
        }
        c.failed = { [weak self] detail in
            guard let self = self, self.generation == token else { return }
            self.generation = UUID(); self.link?.stop(); self.link = nil; self.connected = false
            self.status.live = false; self.status.busy = false; self.status.error = detail
            guard self.wanted else { self.status.phase = .off; self.changed(); return }
            self.attempts += 1
            let delay = backoff(self.attempts, offline: detail == sshUnreachable(self.settings.host))
            self.status.phase = .reconnecting
            self.status.message = "Disconnected. Reconnecting in \(delay < 60 ? "\(Int(delay)) s" : "\(Int(delay / 60)) min")."
            self.changed()
            let job = DispatchWorkItem { [weak self] in self?.connect() }; self.retryJob = job
            self.schedule(delay, job)
        }
        c.start()
    }

    func open(_ id: String?) {
        guard id == nil || hex(id, 12) else { return }
        guard connected else {
            // A click does not wait for the next attempt. One that already runs opens it when it is through.
            if !wanted { start() } else if link == nil { retryJob?.cancel(); retryJob = nil; connect() }
            wantsOpen = now(); requestedOpen = id
            // Only a device that failed before is in trouble. A first attempt that still runs is not, so it gets no error.
            if status.error.isEmpty { status.message = "Connecting to \(settings.host) to open your approval…" }
            else { status.error = "Reconnecting before opening your approval…" }
            changed(); return
        }
        link?.open(id)
    }

    private func changed() { onStatus?() }
}

// MARK: - Local

struct CommandResult {
    var code: Int32
    var text: String
}

/// Runs a program to completion with its output captured. Call off the main thread only.
func runCommand(_ executable: String, _ arguments: [String]) -> CommandResult {
    let process = Process(); process.executableURL = URL(fileURLWithPath: executable); process.arguments = arguments
    let pipe = Pipe(); process.standardOutput = pipe; process.standardError = pipe
    process.standardInput = FileHandle.nullDevice
    do {
        try process.run()
        // Drain output before waitUntilExit, so a full pipe never deadlocks.
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return CommandResult(code: process.terminationStatus, text: String(decoding: data, as: UTF8.self))
    } catch { return CommandResult(code: -1, text: error.localizedDescription) }
}

/// Pending requests of this Mac's service (`PendingFeed`), behind a protocol for tests.
protocol PendingSource: AnyObject {
    var snapshot: (([PendingApproval]) -> Void)? { get set }
    var failed: (() -> Void)? { get set }
    func start()
    func stop()
}
extension PendingFeed: PendingSource {}

/// This Mac's approval service: the behavior of the old gh-gate app's `ServiceModel` and `PendingFeed`.
final class LocalSession: LocalServiceSession {
    static let notInstalledMessage = "The approval service is not set up on this Mac."
    private(set) var status = DeviceStatus(phase: .off, message: "Checking the approval service…")
    var onStatus: (() -> Void)?
    var onSnapshot: (([PendingApproval]) -> Void)?
    let install: LocalInstall
    private let isInstalled: () -> Bool
    private let run: (String, [String]) -> CommandResult
    private let pause: () -> Void
    private let feed: PendingSource
    private let work: DispatchQueue
    /// How often launchd is asked for the service while its feed is down, and while the feed is live.
    private let interval: TimeInterval
    private let liveInterval: TimeInterval
    /// A service that stays down is asked for often only for this long, then every `slowInterval`.
    /// Opening the app looks at once.
    private let quickTime: TimeInterval
    private let slowInterval: TimeInterval
    private var quickUntil: Date?
    private let settle: TimeInterval
    private var enabled = false
    private var stopped = true
    private var running = false
    private var busy = false
    /// Starts queued or running. A start requested during a stop (or another start) is queued, never dropped.
    private var pendingStarts = 0
    var starting: Bool { pendingStarts > 0 }
    private var feedLive = false
    private var feedFailed = false
    private var feedRunning = false
    /// A started service needs a moment to listen, on a busy Mac up to a minute. Until then a feed that fails is
    /// not a problem. One without a process is a problem sooner: it ended.
    private var settleUntil = Date.distantPast
    private var processUntil = Date.distantPast
    private var settling: Bool { let now = Date(); return starting || now < settleUntil && (running || now < processUntil) }
    private let processTime: TimeInterval
    /// An open asked for while the service starts, such as the banner click that launched the app.
    private var waitingOpen: String??
    /// Output of the last failed command, shown as the status error.
    private var commandError = ""
    /// The service of another version of this app still runs, because it was carrying out an approved change.
    private var outdated = false
    private var timer: Timer?

    static let settleTime: TimeInterval = 90

    init(install: LocalInstall = LocalInstall(), isInstalled: (() -> Bool)? = nil,
         run: @escaping (String, [String]) -> CommandResult = runCommand, pause: @escaping () -> Void = { Thread.sleep(forTimeInterval: 0.25) }, feed: PendingSource? = nil,
         work: DispatchQueue = .global(qos: .userInitiated), interval: TimeInterval = 2, liveInterval: TimeInterval = 60, quickTime: TimeInterval = 60, slowInterval: TimeInterval = 30,
         settle: TimeInterval = LocalSession.settleTime, processTime: TimeInterval = 20) {
        self.install = install; self.run = run; self.pause = pause; self.work = work
        self.isInstalled = isInstalled ?? { install.installed }
        self.feed = feed ?? PendingFeed(cli: { install.cli })
        self.interval = interval; self.liveInterval = liveInterval; self.settle = settle; self.processTime = processTime
        self.quickTime = quickTime; self.slowInterval = slowInterval
        self.feed.snapshot = { [weak self] rows in
            guard let self = self, self.enabled, !self.stopped else { return }
            // The service answers again, so an earlier failure is over.
            if !self.feedLive { self.commandError = "" }
            self.feedLive = true; self.feedFailed = false; self.status.pending = rows; self.settleUntil = .distantPast
            self.onSnapshot?(rows); self.publish(); self.openWaiting()
        }
        self.feed.failed = { [weak self] in
            guard let self = self, self.enabled, !self.stopped else { return }
            // Rows stay visible but stale until the feed recovers.
            self.feedLive = false; self.feedFailed = true; self.publish()
            self.refresh()
        }
    }

    var installed: Bool { isInstalled() }

    func start() { start(restarting: false) }

    /// `restarting` ends a running service first: launchd does nothing when it is asked to start one that runs.
    private func start(restarting: Bool) {
        enabled = true; stopped = false; quickUntil = nil
        guard installed else { publish(); return }
        pendingStarts += 1
        let installer = LocalInstaller(install: install, run: run, pause: pause)
        var outdated = false
        perform(force: true, {
            let started = installer.startService(restarting: restarting)
            outdated = started.outdated
            return started.result
        }, done: { [weak self] result in
            guard let self = self else { return }
            self.pendingStarts -= 1; self.outdated = outdated
            guard result.code == 0 else { self.waitingOpen = nil; return }
            guard !self.feedLive else { return }
            self.settleUntil = Date().addingTimeInterval(self.settle); self.processUntil = Date().addingTimeInterval(min(self.settle, self.processTime))
            DispatchQueue.main.asyncAfter(deadline: .now() + self.settle + 0.1) { [weak self] in
                guard let self = self, !self.stopped, !self.settling else { return }
                // The feed never came. An open that still waits now shows its result, or its error.
                self.publish(); self.openWaiting()
            }
        })
        publish()
    }

    func retry() {
        guard enabled, !stopped else { return }
        let unanswered = status.phase == .reconnecting
        stopFeed()
        start(restarting: unanswered)
    }

    func monitor() {
        enabled = false; stopped = false; stopFeed(); status.pending = []; waitingOpen = nil
        timer?.invalidate(); timer = nil; refresh()
    }

    func check() { if !stopped { refresh() } }

    func disable() {
        enabled = false; stopped = false; stopFeed(); status.pending = []; waitingOpen = nil
        timer?.invalidate(); timer = nil
        // Without this, launchd would start the service again at the next login. After an uninstall
        // there is nothing to switch off, and a mark left behind would block a later installation.
        if installed {
            let run = self.run, target = install.target
            perform(force: true, { _ = run("/bin/launchctl", ["disable", target]); return CommandResult(code: 0, text: "") })
        }
        stopService { _, _ in }
    }

    /// Reports success only once the service is gone, which can take a while when it finishes an approved change.
    func stopService(_ done: @escaping (Bool, String) -> Void) {
        let install = self.install, run = self.run, pause = self.pause
        perform(force: true, {
            do { try LocalInstaller(install: install, run: run, pause: pause).stopService() }
            catch { return CommandResult(code: 1, text: error.localizedDescription) }
            return CommandResult(code: 0, text: "")
        }, done: { result in done(result.code == 0, String(result.text.prefix(1000))) })
    }

    func stop() {
        stopped = true; waitingOpen = nil; timer?.invalidate(); timer = nil; stopFeed()
    }

    // The trusted CLI authenticates the daemon before opening its browser URL. Not gated on
    // `busy`, so a click during the periodic status check is never dropped.
    func open(_ id: String?) {
        guard id == nil || hex(id, 12), installed else { return }
        if enabled && settling { waitingOpen = .some(id); return }
        let cli = install.cli, run = self.run
        work.async {
            let result = run(cli, ["open"] + (id.map { [$0] } ?? []))
            DispatchQueue.main.async {
                self.commandError = result.code == 0 ? "" : String(result.text.prefix(2000)); self.publish()
            }
        }
    }

    private func openWaiting() {
        guard let id = waitingOpen else { return }
        waitingOpen = nil; open(id)
    }

    private func refresh() {
        guard outdated, enabled, !stopped else { perform({ CommandResult(code: 0, text: "") }); return }
        // One job with the look, so a stop that is asked for meanwhile comes after it and stays the last word.
        let installer = LocalInstaller(install: install, run: run, pause: pause)
        var left = true
        perform({
            if installer.working() { return CommandResult(code: 0, text: "") }
            let started = installer.startService()
            left = started.outdated
            return started.result
        }, done: { [weak self] _ in self?.outdated = left })
    }

    private var queuedForce: [(() -> Void)] = []
    private var idleWaiters: [() -> Void] = []

    func whenIdle(_ done: @escaping () -> Void) {
        if !busy && queuedForce.isEmpty { done() } else { idleWaiters.append(done) }
    }

    /// Runs `job` off the main thread, then reads whether the service has a live pid.
    /// `force` queues behind a running job instead of being dropped (a stop must never be lost).
    private func perform(force: Bool = false, _ job: @escaping () -> CommandResult, done: ((CommandResult) -> Void)? = nil) {
        guard !busy else {
            if force { queuedForce.append { [weak self] in self?.perform(force: true, job, done: done) } }
            return
        }
        busy = true
        let install = self.install, run = self.run
        work.async {
            let result = job()
            let state = run("/bin/launchctl", ["print", install.target])
            // A registered KeepAlive job may be failing or restarting; report a live pid only.
            let running = state.code == 0 && state.text.range(of: "(?m)^\\s*pid = [0-9]+$", options: .regularExpression) != nil
            DispatchQueue.main.async {
                self.busy = false; self.running = running
                // A poll keeps the last failure visible; any real command replaces it.
                if result.code != 0 { self.commandError = String(result.text.prefix(2000)) }
                else if !result.text.isEmpty || done != nil { self.commandError = "" }
                done?(result)
                self.serviceChanged()
                if !self.queuedForce.isEmpty { self.queuedForce.removeFirst()() }
                else if !self.idleWaiters.isEmpty {
                    let waiting = self.idleWaiters; self.idleWaiters = []
                    for done in waiting { done() }
                }
            }
        }
    }

    private func serviceChanged() {
        if enabled && !stopped && running { startFeed() } else if feedRunning {
            stopFeed(); if enabled { status.pending = [] }
        }
        publish()
        // The start is over, also when the service ended early: an open that still waits shows its result or error now.
        if !settling { openWaiting() }
    }

    private func startFeed() {
        guard !feedRunning else { return }
        feedRunning = true; feedLive = false; feedFailed = false; feed.start()
    }

    private func stopFeed() {
        guard feedRunning else { return }
        feedRunning = false; feedLive = false; feedFailed = false; feed.stop()
    }

    /// The feed says at once when the service ends, so launchd is asked often only while there is no feed.
    private func schedulePolling(installed: Bool) {
        let wanted: TimeInterval?
        if stopped || !enabled { wanted = nil } else if feedLive || !installed { wanted = liveInterval; quickUntil = nil } else {
            let until = quickUntil ?? Date().addingTimeInterval(quickTime)
            quickUntil = until; wanted = Date() < until ? interval : max(interval, slowInterval)
        }
        guard timer?.timeInterval != wanted else { return }
        timer?.invalidate()
        timer = wanted.map { seconds in
            let timer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: true) { [weak self] _ in self?.refresh() }
            timer.tolerance = seconds / 10
            return timer
        }
    }

    private func publish() {
        // Read once: it parses the LaunchAgent.
        let installed = self.installed
        schedulePolling(installed: installed)
        var s = status
        s.serviceRunning = running; s.busy = busy || starting
        s.live = enabled && running && feedLive
        if !installed {
            s.phase = .notInstalled; s.message = Self.notInstalledMessage; s.pending = []; s.live = false
        } else if !enabled {
            s.phase = .off; s.message = running ? "Switched off. The approval service is running." : "Switched off. The approval service is stopped."
            s.pending = []
        } else if settling {
            s.phase = .connecting; s.message = "Starting approval service…"
        } else if !running {
            s.phase = .stopped; s.message = "Approval service is stopped. If it does not keep running after a start, its log says why."; s.pending = []
        } else if feedLive {
            s.phase = .online; s.message = "Approval service is running."
        } else if feedFailed {
            s.phase = .reconnecting; s.message = "Approval service is running. Reconnecting to its pending requests…"
        } else {
            s.phase = .connecting; s.message = "Approval service is running. Checking pending approvals…"
        }
        s.error = commandError
        status = s
        onStatus?()
    }
}
