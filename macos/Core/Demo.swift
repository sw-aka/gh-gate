import Foundation

// Demo mode (`--demo`): fixture devices and requests, kept in memory. It touches no service,
// SSH, CLI, notification API or persistent defaults.

/// A device that shows a fixed status. Enabling and disabling switch between it and off.
final class DemoSession: LocalServiceSession {
    private(set) var status: DeviceStatus
    var onStatus: (() -> Void)?
    var onSnapshot: (([PendingApproval]) -> Void)?
    private let fixture: DeviceStatus
    let installed = true
    let starting = false

    init(fixture: DeviceStatus) {
        self.fixture = fixture
        status = DeviceStatus(phase: .off, message: "Switched off.")
    }

    func start() {
        status = fixture
        if fixture.live { onSnapshot?(fixture.pending) }
        onStatus?()
    }
    func stop() { status = DeviceStatus(phase: .off, message: "Switched off."); onStatus?() }
    func retry() { start() }
    func open(_ id: String?) {}
    func monitor() {
        var s = DeviceStatus(phase: .off, message: "Switched off. The approval service is stopped."); s.serviceRunning = false
        status = s; onStatus?()
    }
    func check() {}
    func disable() { monitor() }
    func stopService(_ done: @escaping (Bool, String) -> Void) { DispatchQueue.main.async { done(true, "") } }
    func whenIdle(_ done: @escaping () -> Void) { done() }
}

enum DemoFixture {
    static func online(_ host: String?, _ pending: [PendingApproval]) -> DeviceStatus {
        var s = DeviceStatus(phase: .online, message: host.map { "Connected to \($0)." } ?? "Approval service is running.", pending: pending, live: true)
        if host == nil { s.serviceRunning = true }
        return s
    }

    static func iso(_ date: Date) -> String {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; return f.string(from: date)
    }

    /// The fixture devices, in display order, with the status each one shows when enabled.
    static func devices(now: Date) -> [(Device, DeviceStatus)] {
        func ago(_ minutes: Double) -> String { iso(now.addingTimeInterval(-minutes * 60)) }
        let air = Device(kind: .local, name: "MacBook Air", symbol: "laptopcomputer", enabled: true, host: "", executable: "", sshConfig: "")
        let studio = Device(kind: .ssh, name: "Mac Studio", symbol: "macstudio", enabled: true, host: "studio")
        let mini = Device(kind: .ssh, name: "Build Mac mini", symbol: "macmini", enabled: true, host: "buildbox")
        let imac = Device(kind: .ssh, name: "Office iMac", symbol: "desktopcomputer", enabled: false, host: "office-imac")
        let airPending = [
            PendingApproval(id: "3f9a1c2b7d40", repo: "acme/storefront", title: "Add Apple Pay to checkout", operation: "Create pull request", createdAt: ago(4)),
            PendingApproval(id: "8b21e6f0c9a3", repo: "acme/storefront", title: "Checkout: support Apple Pay", operation: "Push branch", createdAt: ago(2)),
        ]
        let studioPending = [
            PendingApproval(id: "a07c55e1d2f8", repo: "acme/design-system", title: "Button contrast fails WCAG AA in dark mode", operation: "Create issue", createdAt: ago(40)),
            PendingApproval(id: "5e4d3c2b1a09", repo: "acme/design-system", title: "Tokens v2.4.0", operation: "Create release", createdAt: ago(18)),
            PendingApproval(id: "c1d2e3f4a5b6", repo: "acme/api", title: "Rate limit the public search endpoint", operation: "Merge pull request", createdAt: ago(9)),
        ]
        var miniStatus = DeviceStatus(phase: .reconnecting, message: "Disconnected. Reconnecting in 8 s.")
        miniStatus.error = sshUnreachable("buildbox")
        // For pictures of an ordinary day.
        if CommandLine.arguments.contains("--all-online") { miniStatus = online("buildbox", []) }
        return [
            (air, online(nil, airPending)),
            (studio, online("studio", studioPending)),
            (mini, miniStatus),
            (imac, online("office-imac", [])),
        ]
    }

    /// Most generated requests `--demo-requests` adds, so no device exceeds the bridge's 10,000 rows.
    static let maxExtraRequests = 29970
    /// The enabled fixture devices that receive generated requests, by position.
    static let extraRequestDevices = [0, 1, 2]

    /// The count given with `--demo-requests <count>`, at most `maxExtraRequests`; 0 when absent or invalid.
    static func extraRequests(_ arguments: [String]) -> Int {
        guard let flag = arguments.firstIndex(of: "--demo-requests"), arguments.count > flag + 1,
              let count = Int(arguments[flag + 1]), count > 0 else { return 0 }
        return min(count, maxExtraRequests)
    }

    /// The fixture devices with `extra` generated requests dealt in turn to the local device, Mac Studio
    /// and Build Mac mini (whose rows stay visible but cannot be opened while it reconnects). With
    /// `extra` 0 this is exactly `devices(now:)`.
    static func devices(now: Date, extra: Int) -> [(Device, DeviceStatus)] {
        var fixtures = devices(now: now)
        guard extra > 0 else { return fixtures }
        let repos = ["acme/storefront", "acme/design-system", "acme/api", "acme/infra", "acme/docs"]
        let operations = ["Create pull request", "Push branch", "Create issue", "Merge pull request", "Add comment", "Create release"]
        for i in 0..<extra {
            let target = extraRequestDevices[i % extraRequestDevices.count]
            // Ids start with "d", which no hand-written fixture id does. Ages spread over three days.
            let row = PendingApproval(id: "d" + String(format: "%011x", i), repo: repos[i % repos.count],
                                      title: "Generated request \(i + 1)", operation: operations[i % operations.count],
                                      createdAt: iso(now.addingTimeInterval(-Double(60 + (i * 37) % 4320) * 60)))
            fixtures[target].1.pending.append(row)
        }
        return fixtures
    }

    static func environment(now: Date = Date(), extraRequests: Int = 0) -> AppEnvironment {
        let fixtures = devices(now: now, extra: extraRequests)
        let store = MemoryStore()
        DeviceStore(defaults: store, legacy: nil).save(fixtures.map(\.0))
        store.set(true, forKey: StoreKey.migrated)
        store.set(false, forKey: StoreKey.keepServiceOnQuit)
        let byID = Dictionary(uniqueKeysWithValues: fixtures.map { ($0.0.id, $0.1) })
        let localStatus = fixtures[0].1
        return AppEnvironment(
            defaults: store, legacyDefaults: nil,
            makeLocal: { DemoSession(fixture: localStatus) },
            makeRemote: { device in DemoSession(fixture: byID[device.id] ?? online(device.host, [])) },
            makeLink: { DemoLink(host: $0.host) },
            notifier: SilentNotifier(),
            terminalNotifierInstalled: { true },
            localInstalled: { true },
            computerName: { "MacBook Air" },
            now: Date.init,
            schedule: mainScheduler,
            daemonLog: URL(fileURLWithPath: "/dev/null"))
    }
}

/// A connection test in demo mode: succeeds after a short pause without running ssh.
final class DemoLink: BridgeLink {
    var ready: (() -> Void)?
    var snapshot: (([PendingApproval]) -> Void)?
    var failed: ((String) -> Void)?
    private var job: DispatchWorkItem?
    init(host: String) {}
    func start() {
        let job = DispatchWorkItem { [weak self] in self?.ready?() }; self.job = job
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8, execute: job)
    }
    func stop() { job?.cancel(); job = nil }
    func open(_ id: String?) {}
}

extension AppModel {
    /// Demo mode. `extraRequests` adds generated requests for checks with very many rows.
    static func demo(extraRequests: Int = 0) -> AppModel {
        AppModel(environment: DemoFixture.environment(extraRequests: extraRequests), isDemo: true)
    }
}

/// Demo mode's launch-at-login switch: works, but registers nothing with macOS.
final class DemoLoginItem: LoginItemService {
    private(set) var loginStatus: LoginItemStatus = .notRegistered
    func register() throws { loginStatus = .enabled }
    func unregister() throws { loginStatus = .notRegistered }
}

/// Setup in demo mode: buttons work, but only on values in memory.
enum DemoSetup {
    static func environment(fresh: Bool) -> SetupEnvironment {
        let home = URL(fileURLWithPath: "/Users/alex")
        let app = home.appendingPathComponent("Applications/gh-gate.app")
        final class State { var service = false; var link = CommandLink.missing; var guardrail = Set<String>(); var requirements = Requirements() }
        let state = State()
        state.requirements = Requirements(git: "/usr/bin/git", gh: "/opt/homebrew/bin/gh", account: fresh ? nil : "alex-example")
        if !fresh { state.service = true; state.link = .current; state.guardrail = ["claude"] }
        func json(_ value: Any) -> String { String(decoding: (try? JSONSerialization.data(withJSONObject: value)) ?? Data(), as: UTF8.self) }
        return SetupEnvironment(
            install: {
                var install = LocalInstall(); install.home = home; install.bundled = nil
                install.fixedKind = state.service ? .bundled : InstallKind.none; install.fixedCLI = app.path + "/Contents/Resources/gate/bin/gh-gate"
                return install
            },
            check: { state.requirements }, commandLink: { state.link },
            installService: { state.service = true }, installCommand: { state.link = .current }, uninstall: { state.service = false; state.link = .missing },
            cli: { arguments in
                let agent = arguments.firstIndex(of: "--agent").map { arguments[$0 + 1] } ?? ""
                switch arguments.prefix(2).joined(separator: " ") {
                case "guard status":
                    let agents = [("claude", "Claude Code", ".claude"), ("codex", "Codex", ".codex")].map { id, name, folder -> [String: Any] in
                        ["agent": id, "name": name, "folder": "~/" + folder, "found": true, "state": state.guardrail.contains(id) ? "on" : "off", "notes": []]
                    }
                    return (0, json(["agents": agents]), "")
                case "guard preview":
                    let file = agent == "claude" ? "/Users/alex/.claude/settings.json" : "/Users/alex/.codex/hooks.json"
                    let diff = "    \"model\": \"opus\",\n+   \"hooks\": {\n+     \"PreToolUse\": [\n+       { \"matcher\": \"Bash\", \"hooks\": [ ... gh-gate guard hook \(agent) ... ] }\n+     ]\n+   }"
                    return (0, json(["agent": agent, "digest": "demo", "notes": [], "changes": [["path": file, "kind": "change", "diff": diff]]]), "")
                case "guard install": state.guardrail.insert(agent); return (0, "", "")
                case "guard uninstall": state.guardrail.remove(agent); return (0, "", "")
                default: Thread.sleep(forTimeInterval: 1.5); return (0, "{\"status\":\"done\"}", "")
                }
            },
            makeSignIn: { DemoSignIn { state.requirements.account = "alex-example" } }, signInEnvironment: { [:] },
            shellFindsCommand: { true },
            work: { DispatchQueue.global().async(execute: $0) }, main: { DispatchQueue.main.async(execute: $0) })
    }
}

/// Shows a made-up code and finishes by itself. Starts no program.
final class DemoSignIn: GitHubSignIn {
    private let finish: () -> Void
    init(finish: @escaping () -> Void) { self.finish = finish; super.init() }
    override func start(gh: String, environment: [String: String]) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.onCode?("A1B2-C3D4") }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { self.finish(); self.onEnd?(true, "") }
    }
    override func cancel() { onEnd?(false, "") }
}

extension UpdateEnvironment {
    /// Updates for demo mode: no network and no installation. `--demo-update` offers a newer version.
    static func demo(_ arguments: [String]) -> UpdateEnvironment {
        let source = UpdateSource(repository: Project.repository, certificates: String(repeating: "0", count: 40))!
        let version = ReleaseVersion(arguments.contains("--demo-update") ? "1.1.0" : "0.0.1")!
        return UpdateEnvironment(
            source: source, installed: (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String).flatMap(ReleaseVersion.init),
            resolve: { _, done in done(source.page(version)) },
            download: { _, done in done(.failure(InstallFailure(UpdateEnvironment.downloadProblem(nil)))); return {} }, install: { _, _, _ in },
            defaults: MemoryStore(), now: Date.init, work: { $0() }, main: { job in DispatchQueue.main.async(execute: job) })
    }
}
