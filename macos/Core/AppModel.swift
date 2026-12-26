import Foundation
import Combine

/// Everything AppModel reaches outside itself. `live` is the real app; tests and demo mode inject fakes.
struct AppEnvironment {
    var defaults: KeyValueStore
    /// The old Companion app's defaults domain, read once for migration.
    var legacyDefaults: KeyValueStore?
    var makeLocal: () -> LocalServiceSession
    var makeRemote: (Device) -> DeviceSession
    /// A bare SSH bridge for `test(_:done:)`.
    var makeLink: (SSHSettings) -> BridgeLink
    var notifier: Notifier
    var terminalNotifierInstalled: () -> Bool
    /// Whether the reviewed installation exists; decides the local device's first-run state.
    var localInstalled: () -> Bool
    var computerName: () -> String
    var now: () -> Date
    var schedule: Scheduler
    var daemonLog: URL

    static func live() -> AppEnvironment {
        let install = LocalInstall()
        return AppEnvironment(
            defaults: UserDefaults.standard,
            legacyDefaults: UserDefaults(suiteName: StoreKey.legacyDomain),
            makeLocal: { LocalSession(install: install) },
            makeRemote: { SSHSession(settings: SSHSettings(device: $0)) },
            makeLink: { SSHConnection(settings: $0) },
            notifier: SystemNotifier(),
            // The service in this app never posts banners; an installation from source does when it can.
            terminalNotifierInstalled: { install.kind == .source && terminalNotifierIsInstalled() },
            localInstalled: { install.installed },
            computerName: { Host.current().localizedName ?? "This Mac" },
            now: Date.init,
            schedule: mainScheduler,
            daemonLog: install.log)
    }
}

/// The app's state: devices, their sessions, the merged pending list and notifications. Main thread only.
final class AppModel: ObservableObject {
    @Published private(set) var devices: [Device]
    @Published private(set) var status: [UUID: DeviceStatus] = [:]
    @Published private(set) var pending: [PendingItem] = []
    @Published private(set) var notificationsPausedUntil: Date?
    @Published var keepServiceOnQuit: Bool { didSet { env.defaults.set(keepServiceOnQuit, forKey: StoreKey.keepServiceOnQuit); changed() } }
    @Published var showDockIcon: Bool { didSet { env.defaults.set(showDockIcon, forKey: StoreKey.showDockIcon); changed() } }
    @Published var appearance: AppearanceChoice { didSet { env.defaults.set(appearance.rawValue, forKey: StoreKey.appearance); changed() } }
    @Published private(set) var notificationsAllowed: Bool?
    let isDemo: Bool
    /// Called after any change the menu bar item should reflect.
    var onChange: (() -> Void)?
    /// Called for every banner click, as soon as it arrives.
    var onBannerClick: (() -> Void)?
    /// Called when a banner click cannot open anything now (its device was removed, disabled or
    /// re-pointed, or is unreachable): the app should show its window instead.
    var onShowWindow: (() -> Void)?
    /// Sends a device whose retry, asked for by the person, failed with the error it already showed.
    /// `status` then changes nothing a view could announce. Retries on a timer never send.
    let retryFailedAgain = PassthroughSubject<UUID, Never>()

    let env: AppEnvironment
    /// When the app was opened. A request made earlier is one the person may have seen before.
    private let openedAt: Date
    private let store: DeviceStore
    private(set) var localSession: LocalServiceSession
    private(set) var sessions: [UUID: DeviceSession] = [:]
    /// Request ids already announced per device, kept across reconnects of the same connection.
    private var announced: [UUID: (profile: String, ids: Set<String>)] = [:]
    /// Ids of each device's last live snapshot, to withdraw banners of resolved requests.
    private var lastLive: [UUID: Set<String>] = [:]
    /// Each enabled device's rows, oldest first, with the inputs they were built from. A device whose
    /// rows and settings did not change keeps its list, so an update costs what changed.
    private var rowsByDevice: [UUID: DeviceRows] = [:]
    /// Cancel closures of connection tests still running.
    private var tests: [UUID: () -> Void] = [:]
    /// A banner click that arrived before `start()` (the click that launched the app).
    private var earlyClick: [String: String]?
    private var started = false
    private var shuttingDown = false
    private var askedForNotifications = false
    /// Devices whose retry, asked for by the person, still runs.
    private var retrying = Set<UUID>()
    /// Banners made before the person has answered whether this app may post any.
    private var undecidedBanners = [Banner]()
    private var pauseJob: DispatchWorkItem?
    static let announcedCap = 20000

    init(environment: AppEnvironment, isDemo: Bool = false) {
        env = environment; openedAt = environment.now(); self.isDemo = isDemo
        store = DeviceStore(defaults: environment.defaults, legacy: environment.legacyDefaults)
        devices = store.load(localInstalled: environment.localInstalled, computerName: environment.computerName)
        keepServiceOnQuit = store.keepServiceOnQuit()
        showDockIcon = environment.defaults.object(forKey: StoreKey.showDockIcon) as? Bool ?? true
        appearance = (environment.defaults.object(forKey: StoreKey.appearance) as? String).flatMap(AppearanceChoice.init) ?? .system
        if let t = environment.defaults.object(forKey: StoreKey.notificationsPausedUntil) as? Double {
            notificationsPausedUntil = Date(timeIntervalSince1970: t)
        }
        localSession = environment.makeLocal()
        for d in devices { status[d.id] = DeviceStatus(phase: .off, message: d.kind == .local ? "Checking the approval service…" : "Switched off.") }
        env.notifier.onClick = { [weak self] info in self?.onBannerClick?(); self?.handleNotificationClick(info) }
        wire(localSession, devices[0].id)
    }

    static func live() -> AppModel { AppModel(environment: .live()) }

    // MARK: Reading

    var local: Device { devices[0] }
    var localInstalled: Bool { localSession.installed }
    var daemonLogURL: URL { env.daemonLog }
    func status(of id: UUID) -> DeviceStatus { status[id] ?? DeviceStatus() }
    /// One device's rows in list order, without scanning the merged list.
    func pending(for id: UUID) -> [PendingItem] { rowsByDevice[id]?.items ?? [] }
    /// The oldest request that can be opened now, for the menu.
    var oldestReviewable: PendingItem? { pending.first { status(of: $0.device.id).live } }
    /// How many devices have at least one pending row.
    var devicesWithPending: Int { rowsByDevice.values.reduce(0) { $0 + ($1.items.isEmpty ? 0 : 1) } }
    /// The devices that are switched on but cannot show their requests now.
    var troubled: [Device] {
        devices.filter {
            let s = status(of: $0.id)
            // A new attempt after a failure is still trouble, until the device is online.
            return $0.enabled && ([.reconnecting, .stopped, .notInstalled].contains(s.phase) || s.phase == .connecting && !s.error.isEmpty)
        }
    }
    /// At least one device answers. Only then does an empty list mean that nothing is waiting.
    var watching: Bool { devices.contains { status(of: $0.id).phase == .online } }
    private var paused: Bool { (notificationsPausedUntil.map { $0 > env.now() }) ?? false }
    private func device(_ id: UUID) -> Device? { devices.first { $0.id == id } }

    /// Identity of a device's connection; a banner opens only while it still matches.
    func profile(_ d: Device) -> String { d.kind == .local ? "local" : SSHSettings(device: d).profileID }

    // MARK: Devices

    func problem(with draft: Device) -> String? {
        let name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { return "Enter a name for the device." }
        if name.count > 40 { return "Use a name of at most 40 characters." }
        if name.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) { return "Use a name without control characters." }
        if devices.contains(where: { $0.id != draft.id && $0.name.lowercased() == name.lowercased() }) { return "Another device already uses the name \(name)." }
        if !Device.symbols.contains(draft.symbol) { return "Choose one of the offered symbols." }
        guard draft.kind == .ssh else { return nil }
        let settings = SSHSettings(device: draft)
        if let problem = connectionProblem(settings) { return problem }
        if devices.contains(where: { $0.id != draft.id && $0.kind == .ssh && SSHSettings(device: $0) == settings }) {
            return "Another device already connects to \(settings.host) with the same gh-gate and SSH config."
        }
        return nil
    }

    private func connectionProblem(_ settings: SSHSettings) -> String? {
        if (try? settings.validate()) == nil {
            if settings.host.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", options: .regularExpression) == nil {
                return "Use an SSH host alias from your SSH config, such as macbook."
            }
            if !(settings.executable.hasPrefix("/") || settings.executable.hasPrefix("~/")) || settings.executable.utf8.count > 1024
                || settings.executable.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) {
                return "Use an absolute or ~/ path to gh-gate on the other Mac."
            }
            return "Use an absolute path for the SSH config, or leave it empty."
        }
        return nil
    }

    @discardableResult func add(_ draft: Device) -> String? {
        guard draft.kind == .ssh else { return "Only other Macs can be added." }
        var d = draft
        if devices.contains(where: { $0.id == d.id }) { d.id = UUID() }
        d.name = d.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if let problem = problem(with: d) { return problem }
        devices.append(d); save()
        status[d.id] = DeviceStatus(phase: .off, message: "Switched off.")
        if d.enabled && started { connect(d) }
        refreshPending(); changed()
        return nil
    }

    @discardableResult func update(_ device: Device) -> String? {
        guard let index = devices.firstIndex(where: { $0.id == device.id }) else { return "This device no longer exists." }
        let old = devices[index]
        var d = old
        d.name = device.name.trimmingCharacters(in: .whitespacesAndNewlines)
        d.symbol = device.symbol; d.notifications = device.notifications
        if old.kind == .ssh { d.host = device.host; d.executable = device.executable; d.sshConfig = device.sshConfig }
        if let problem = problem(with: d) { return problem }
        guard d != old else { return nil }
        devices[index] = d; save()
        let repointed = old.kind == .ssh && SSHSettings(device: old) != SSHSettings(device: d)
        if repointed && d.enabled && started {
            disconnect(d.id)
            connect(d)
        }
        refreshPending(); changed()
        return nil
    }

    func remove(_ id: UUID) {
        guard let index = devices.firstIndex(where: { $0.id == id }), devices[index].kind == .ssh else { return }
        // By thread, since a device that is switched off has no list of its requests.
        env.notifier.removeOthers(thread: BannerID.thread(id), keep: [])
        disconnect(id)
        devices.remove(at: index); save()
        status[id] = nil; announced[id] = nil; lastLive[id] = nil
        refreshPending(); changed()
    }

    func moveRemotes(fromOffsets: IndexSet, toOffset: Int) {
        var remotes = Array(devices.dropFirst())
        guard fromOffsets.allSatisfy({ $0 < remotes.count }), toOffset >= 0, toOffset <= remotes.count else { return }
        let moving = fromOffsets.map { remotes[$0] }
        let insertAt = toOffset - fromOffsets.filter { $0 < toOffset }.count
        for i in fromOffsets.sorted(by: >) { remotes.remove(at: i) }
        remotes.insert(contentsOf: moving, at: insertAt)
        devices = [devices[0]] + remotes; save()
        refreshPending(); changed()
    }

    func setEnabled(_ id: UUID, _ on: Bool) {
        guard let index = devices.firstIndex(where: { $0.id == id }), devices[index].enabled != on else { return }
        devices[index].enabled = on; save()
        let d = devices[index]
        if d.kind == .local {
            // The only moments the app starts or stops the service on the user's behalf.
            if started { if on { localSession.start() } else { localSession.disable() } }
        } else if started {
            if on { connect(d) } else { disconnect(id); status[id] = DeviceStatus(phase: .off, message: "Switched off.") }
        }
        refreshPending(); changed()
    }

    /// Setup installed or removed the service on this Mac.
    func serviceChanged(installed: Bool) {
        if !installed || !local.enabled { setEnabled(local.id, installed) } else { reattempt(local.id) }
    }

    /// The person asked for a new attempt.
    func retry(_ id: UUID) {
        retrying.insert(id)
        reattempt(id)
        // Nothing was started, for example because the device is off.
        if status(of: id).phase != .connecting { retrying.remove(id) }
    }

    private func reattempt(_ id: UUID) {
        guard let d = device(id), d.enabled, started else { return }
        if d.kind == .local { localSession.retry() } else if let s = sessions[id] { s.retry() } else { connect(d) }
    }

    /// The Mac woke up or its network changed: devices that wait for their next attempt try now.
    func reconnect() {
        guard started, !shuttingDown else { return }
        for d in devices where d.kind == .ssh && d.enabled && status(of: d.id).phase == .reconnecting { reattempt(d.id) }
    }

    /// The app came to the front or the local device's page opened: look whether its service runs.
    func checkLocal() { if started { localSession.check() } }

    func open(_ item: PendingItem) {
        // The row may predate an edit: open only on the same device and connection.
        guard let d = device(item.device.id), d.enabled, profile(d) == profile(item.device), hex(item.request.id, 12) else { return }
        session(for: d)?.open(item.request.id)
    }

    func openInbox(_ id: UUID) {
        guard let d = device(id), d.enabled else { return }
        session(for: d)?.open(nil)
    }

    func test(_ draft: Device, done: @escaping (_ ok: Bool, _ message: String) -> Void) -> () -> Void {
        var finished = false
        func finish(_ ok: Bool, _ message: String) { if !finished { finished = true; done(ok, message) } }
        let settings = SSHSettings(device: draft)
        guard draft.kind == .ssh, (try? settings.validate()) != nil else {
            let message = connectionProblem(settings) ?? "Only other Macs can be tested over SSH."
            DispatchQueue.main.async { finish(false, message) }
            return { finished = true }
        }
        // The closures keep the link alive until it reports or is cancelled, then release it.
        var link: BridgeLink? = env.makeLink(settings)
        let key = UUID()
        let end = { [weak self] in
            link?.stop(); link?.ready = nil; link?.failed = nil; link?.snapshot = nil; link = nil
            self?.tests[key] = nil
        }
        link?.ready = { end(); finish(true, "Connected to \(settings.host) and verified its gh-gate.") }
        link?.failed = { detail in end(); finish(false, detail) }
        link?.snapshot = { _ in }
        // Tracked so quitting mid-test never leaves its ssh processes behind.
        tests[key] = { finished = true; end() }
        link?.start()
        return { finished = true; end() }
    }

    // MARK: Lifecycle

    func start() {
        guard !started else { return }
        started = true
        if local.enabled { localSession.start() } else { localSession.monitor() }
        for d in devices.dropFirst() where d.enabled { connect(d) }
        if let until = notificationsPausedUntil { schedulePauseEnd(until) }
        env.notifier.permission { [weak self] allowed in
            self?.setNotificationsAllowed(allowed)
        }
        refreshPending(); changed()
        if let click = earlyClick { earlyClick = nil; handleNotificationClick(click) }
    }

    /// Stops every session, and the local service unless `keepServiceOnQuit` is set, the local
    /// device is disabled or the service belongs to another copy of the app. On failure nothing is stopped and the app should stay open. A second
    /// call while one is in flight is ignored.
    /// `restarting` leaves the service running: an update has just started it from the new app.
    /// `loggingOut` leaves it to macOS, which ends it with the session, and never waits long:
    /// an app that does not answer in time cancels the logout.
    func shutdown(restarting: Bool = false, loggingOut: Bool = false, _ done: @escaping (_ ok: Bool, _ message: String) -> Void) {
        guard !shuttingDown else { return }
        shuttingDown = true
        var finished = false
        let finish = { [weak self] in
            guard let self = self, !finished else { return }
            finished = true
            self.pauseJob?.cancel()
            for cancel in Array(self.tests.values) { cancel() }
            for (_, s) in self.sessions { s.stop() }
            self.sessions.removeAll()
            self.localSession.stop()
            done(true, "")
        }
        // Nothing to stop here, but a stop the user just asked for (switching the local device off)
        // may still be queued: let it run before the app goes away.
        if loggingOut { env.schedule(3, DispatchWorkItem(block: finish)); localSession.whenIdle(finish); return }
        // A second copy of the app, such as a new download, must not stop the service of the first.
        guard started, local.enabled, localSession.installed, !keepServiceOnQuit, !restarting else { localSession.whenIdle(finish); return }
        localSession.stopService { [weak self] ok, message in
            if ok { finish(); return }
            self?.shuttingDown = false
            done(false, message.isEmpty ? "The approval service could not be stopped." : message)
        }
    }

    // MARK: Notifications

    /// Re-reads what macOS allows: the user can change it in System Settings at any time.
    func refreshNotificationPermission() {
        guard started else { return }
        env.notifier.permission { [weak self] allowed in
            guard let self = self, let allowed = allowed, self.notificationsAllowed != allowed else { return }
            self.setNotificationsAllowed(allowed)
        }
    }

    /// Asks when the first device is connected: by then the user knows what the banners are for.
    private func askForNotificationsOnce() {
        guard !askedForNotifications else { return }
        askedForNotifications = true
        env.notifier.permission { [weak self] allowed in if allowed == nil { self?.requestNotificationPermission() } }
    }

    func requestNotificationPermission() {
        env.notifier.requestPermission { [weak self] granted in self?.setNotificationsAllowed(granted) }
    }

    private func setNotificationsAllowed(_ allowed: Bool?) {
        notificationsAllowed = allowed; changed()
        guard let allowed = allowed else { return }
        let waiting = undecidedBanners; undecidedBanners = []
        guard allowed, !paused else { return }
        for banner in waiting {
            // Only what still waits: the person may have decided some of it meanwhile.
            guard let id = banner.userInfo["device"].flatMap(UUID.init(uuidString:)), let d = device(id), d.enabled, d.notifications, banner.userInfo["profile"] == profile(d),
                  let live = lastLive[id], banner.userInfo["requestId"].map(live.contains) ?? !live.isEmpty else { continue }
            post(banner)
        }
    }

    func pauseNotifications(for interval: TimeInterval?) {
        pauseJob?.cancel(); pauseJob = nil
        if let interval = interval, interval > 0 {
            let until = env.now().addingTimeInterval(interval)
            notificationsPausedUntil = until
            env.defaults.set(until.timeIntervalSince1970, forKey: StoreKey.notificationsPausedUntil)
            schedulePauseEnd(until)
        } else {
            notificationsPausedUntil = nil
            env.defaults.set(nil, forKey: StoreKey.notificationsPausedUntil)
        }
        changed()
    }

    private func schedulePauseEnd(_ until: Date) {
        let remaining = until.timeIntervalSince(env.now())
        guard remaining > 0 else { return }
        let job = DispatchWorkItem { [weak self] in
            guard let self = self, self.notificationsPausedUntil == until else { return }
            self.notificationsPausedUntil = nil
            self.env.defaults.set(nil, forKey: StoreKey.notificationsPausedUntil)
            self.changed()
        }
        pauseJob = job; env.schedule(remaining, job)
    }

    /// A click on one of this app's banners. Opens only on the bound device and connection.
    func handleNotificationClick(_ info: [String: String]) {
        // Sessions exist only after start(); keep the click that launched the app until then.
        guard started else { earlyClick = info; return }
        guard let raw = info["device"], let id = UUID(uuidString: raw), let d = device(id), d.enabled,
              let bound = info["profile"], bound == profile(d) else { onShowWindow?(); return }
        // Read before the open, which starts an attempt at once for a device that waits for its next one.
        let unreachable = troubled.contains { $0.id == id } || ![.online, .connecting].contains(status(of: id).phase)
        if let request = info["requestId"] {
            guard hex(request, 12) else { onShowWindow?(); return }
            session(for: d)?.open(request)
        } else {
            session(for: d)?.open(nil)
        }
        // The browser opens alone. While the device is unreachable nothing opens yet, so show why.
        if unreachable { onShowWindow?() }
    }

    private func snapshot(_ rows: [PendingApproval], from id: UUID) {
        guard let d = device(id), d.enabled else { return }
        let ids = Set(rows.map(\.id))
        if let last = lastLive[id] {
            env.notifier.remove(last.subtracting(ids).map { BannerID.request(id, $0) } + (ids.isEmpty && !last.isEmpty ? [BannerID.inbox(id)] : []))
        } else {
            // Decided while this device was not watched, or before the app was opened.
            env.notifier.removeOthers(thread: BannerID.thread(id), keep: Set(ids.map { BannerID.request(id, $0) } + (ids.isEmpty ? [] : [BannerID.inbox(id)])))
        }
        lastLive[id] = ids
        let profile = self.profile(d)
        var record = announced[id] ?? ("", [])
        // The first list of a device makes no sound for requests older than this start of the app.
        let first = record.profile != profile
        func quiet(_ row: PendingApproval) -> Bool { first && (row.createdDate.map { $0 < openedAt } ?? true) }
        if first { record = (profile, []) }
        let fresh = rows.filter { record.ids.insert($0.id).inserted }
        if record.ids.count > Self.announcedCap { record.ids = ids }
        announced[id] = record
        // Muted and paused banners still count as announced, so unmuting never replays them.
        guard !fresh.isEmpty, d.notifications, !paused else { return }
        if d.kind == .local && env.terminalNotifierInstalled() { return } // The service posts its own.
        let base = ["device": id.uuidString, "profile": profile]
        if fresh.count > 5 {
            post(Banner(id: BannerID.inbox(id), title: "\(d.name): \(fresh.count) approvals need review",
                        body: "Open the approval inbox on \(d.name).", thread: BannerID.thread(id), userInfo: base, quiet: fresh.allSatisfy(quiet)))
        } else {
            for row in fresh {
                post(Banner(id: BannerID.request(id, row.id), title: "\(d.name): approval needed", subtitle: "\(row.operation) in \(row.repo)",
                            body: row.title.isEmpty ? "Open this request to review it." : row.title,
                            thread: BannerID.thread(id), userInfo: base.merging(["requestId": row.id]) { a, _ in a }, quiet: quiet(row)))
            }
        }
    }

    private func post(_ banner: Banner) {
        // macOS refuses a banner until the person has answered its question, so it waits for the answer.
        if notificationsAllowed == nil {
            undecidedBanners.append(banner); if undecidedBanners.count > Self.announcedCap { undecidedBanners.removeFirst() }
            return askForNotificationsOnce()
        }
        env.notifier.post(banner) { [weak self] in
            guard let self = self, self.notificationsAllowed != false else { return }
            self.notificationsAllowed = false; self.changed()
        }
    }

    // MARK: Sessions

    private func session(for d: Device) -> DeviceSession? { d.kind == .local ? localSession : sessions[d.id] }

    private func wire(_ s: DeviceSession, _ id: UUID) {
        s.onSnapshot = { [weak self, weak s] rows in
            guard let self = self, let s = s, self.current(s, id) else { return }
            self.snapshot(rows, from: id)
        }
        s.onStatus = { [weak self, weak s] in
            guard let self = self, let s = s, self.current(s, id) else { return }
            // Sessions report on every poll; publish only real changes so views do not redraw every two seconds.
            guard self.status[id] != s.status else { return }
            let error = self.status(of: id).error
            self.status[id] = s.status
            self.refreshPending(); self.changed()
            if s.status.phase != .connecting, self.retrying.remove(id) != nil,
               [.reconnecting, .stopped].contains(s.status.phase), !error.isEmpty, s.status.error == error { self.retryFailedAgain.send(id) }
            if s.status.phase == .online { self.askForNotificationsOnce() }
        }
    }

    /// Ignore late callbacks from a session that was replaced or stopped.
    private func current(_ s: DeviceSession, _ id: UUID) -> Bool {
        if id == devices.first?.id { return s === localSession }
        return sessions[id] === s
    }

    private func connect(_ d: Device) {
        disconnect(d.id)
        let s = env.makeRemote(d)
        sessions[d.id] = s; wire(s, d.id)
        s.start()
    }

    private func disconnect(_ id: UUID) {
        guard let s = sessions.removeValue(forKey: id) else { return }
        s.onStatus = nil; s.onSnapshot = nil
        s.stop()
        lastLive[id] = nil
    }

    /// Rebuilds the merged list. Devices whose rows and settings are unchanged reuse their sorted
    /// list; the per-device lists are then merged in one pass. Publishes only a real change.
    private func refreshPending() {
        let now = env.now()
        var next = [UUID: DeviceRows]()
        var lists = [[PendingItem]]()
        for d in devices where d.enabled {
            let source = status[d.id]?.pending ?? []
            let cached = rowsByDevice[d.id]
            let rows: DeviceRows
            if let cached = cached, cached.device == d, cached.source == source {
                rows = cached
            } else {
                rows = DeviceRows(device: d, source: source, previous: cached?.firstSeen ?? [:], now: now)
            }
            next[d.id] = rows
            lists.append(rows.items)
        }
        rowsByDevice = next
        let merged = mergePending(lists)
        if merged != pending { pending = merged }
    }

    private func save() { store.save(devices) }
    private func changed() { onChange?() }
}

/// One device's rows in list order and when each started waiting.
private struct DeviceRows {
    let device: Device
    /// The snapshot rows these items were built from.
    let source: [PendingApproval]
    let items: [PendingItem]
    /// When each request started waiting: its creation time, or when this app first saw it.
    let firstSeen: [String: Date]

    init(device: Device, source: [PendingApproval], previous: [String: Date], now: Date) {
        self.device = device; self.source = source
        var seen = [String: Date](minimumCapacity: source.count)
        var items = [PendingItem](); items.reserveCapacity(source.count)
        for r in source {
            // Parsed once per request. A device cannot claim a future time to pin its rows first or last.
            let since = previous[r.id] ?? min(r.createdDate ?? now, now)
            seen[r.id] = since
            items.append(PendingItem(device: device, request: r, since: since))
        }
        items.sort { PendingItem.precedes($0, 0, $1, 0) }
        self.items = items; firstSeen = seen
    }
}

/// Merges per-device lists, each already in list order and given in device order, into one list
/// in list order: oldest first, then device order, then request id.
func mergePending(_ lists: [[PendingItem]]) -> [PendingItem] {
    let lists = lists.filter { !$0.isEmpty }
    if lists.count <= 1 { return lists.first ?? [] }
    var heads = [Int](repeating: 0, count: lists.count)
    var merged = [PendingItem](); merged.reserveCapacity(lists.reduce(0) { $0 + $1.count })
    // A handful of devices: picking the earliest head by a linear scan beats a heap.
    while true {
        var best = -1
        for k in lists.indices where heads[k] < lists[k].count {
            if best < 0 || PendingItem.precedes(lists[k][heads[k]], k, lists[best][heads[best]], best) { best = k }
        }
        if best < 0 { return merged }
        merged.append(lists[best][heads[best]]); heads[best] += 1
    }
}
