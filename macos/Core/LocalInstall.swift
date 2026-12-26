import Foundation
import Darwin

/// The approval service, CLI and Node.js that ship inside this copy of gh-gate.app.
struct BundledService: Equatable {
    /// The app itself, for example /Applications/gh-gate.app.
    var app: URL
    var node: String { app.appendingPathComponent("Contents/Helpers/node").path }
    var gate: URL { app.appendingPathComponent("Contents/Resources/gate") }
    var daemon: String { gate.appendingPathComponent("src/daemon/main.ts").path }
    var cli: String { gate.appendingPathComponent("bin/gh-gate").path }
    /// The version of the service in the app that is in this place now, read again each time.
    var version: String? { Self.version(in: gate) }
    static func version(in folder: URL) -> String? {
        guard let data = FileManager.default.contents(atPath: folder.appendingPathComponent("package.json").path),
              let version = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["version"] as? String,
              version.range(of: "^[0-9A-Za-z.+-]{1,40}$", options: .regularExpression) != nil else { return nil }
        return version
    }

    /// Nil for an app built without the service (none are published).
    init?(app: URL) {
        self.app = app
        let files = FileManager.default
        guard files.isExecutableFile(atPath: node), files.isExecutableFile(atPath: cli), files.fileExists(atPath: daemon) else { return nil }
    }

    /// Why the service must not be started from this copy, or nil. macOS runs an app opened straight
    /// from Downloads from a temporary read-only copy, and a service must not point there.
    func placementProblem(home: URL) -> String? {
        let path = app.standardizedFileURL.path
        if path.contains("/AppTranslocation/") || path.hasPrefix("/Volumes/") {
            return "gh-gate is running from a temporary place. Quit it, move gh-gate to your Applications folder in Finder, and open it again."
        }
        let folder = app.standardizedFileURL.deletingLastPathComponent().path
        if folder != "/Applications" && folder != home.appendingPathComponent("Applications").path {
            return "Quit gh-gate, move it to your Applications folder in Finder, and open it again. It is now in \(folder)."
        }
        return Self.nameProblem(app)
    }

    /// Finder calls a second copy "gh-gate 2.app". An update cannot replace it under that name, and
    /// renaming it later would leave the service pointing at a place that is gone.
    static func nameProblem(_ app: URL) -> String? {
        let name = app.lastPathComponent
        if name == "gh-gate.app" { return nil }
        return "This copy is called \(name). Quit it, rename it to gh-gate.app in Finder, and open it again. If there already is a gh-gate.app, move the older one to the Trash first."
    }
}

/// How this Mac's approval service is installed, read from its LaunchAgent.
enum InstallKind: Equatable {
    /// No LaunchAgent.
    case none
    /// Runs from this copy of the app.
    case bundled
    /// Installed from source, without the app. The app uses it and never changes it.
    case source
    /// Runs from another place, such as this app's earlier location.
    case elsewhere(String)
}

/// Paths of the gh-gate installation on this Mac, and which one the LaunchAgent runs.
struct LocalInstall {
    static let serviceLabel = "com.alldeploy.gh-gate"
    var home = FileManager.default.homeDirectoryForCurrentUser
    var uid = getuid()
    var bundled = BundledService(app: Bundle.main.bundleURL)
    /// Set only in demo mode, which reads no files.
    var fixedKind: InstallKind?
    var fixedCLI: String?

    var label: String { Self.serviceLabel }
    var target: String { "gui/\(uid)/\(label)" }
    var domain: String { "gui/\(uid)" }
    var plist: String { home.appendingPathComponent("Library/LaunchAgents/\(label).plist").path }
    var sourceApp: URL { home.appendingPathComponent("Library/Application Support/gh-gate-app") }
    var sourceCLI: String { sourceApp.appendingPathComponent("bin/gh-gate").path }
    var state: URL { home.appendingPathComponent("Library/Application Support/gh-gate") }
    var socket: String { state.appendingPathComponent("agent/agent.sock").path }
    var logFolder: URL { home.appendingPathComponent("Library/Logs/gh-gate") }
    var log: URL { logFolder.appendingPathComponent("daemon.log") }
    /// The command agents run. A link to the CLI of whichever installation is in use.
    var commandLink: String { home.appendingPathComponent(".local/bin/gh-gate").path }

    var kind: InstallKind {
        if let fixedKind { return fixedKind }
        guard let data = FileManager.default.contents(atPath: plist) else { return .none }
        guard let job = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              let arguments = job["ProgramArguments"] as? [String], let main = arguments.last else { return .elsewhere(plist) }
        if let bundled = bundled, arguments.first == bundled.node, main == bundled.daemon { return .bundled }
        if main == sourceApp.appendingPathComponent("src/daemon/main.ts").path { return .source }
        return .elsewhere(main)
    }

    /// The trusted CLI of the installation in use.
    var cli: String { fixedCLI ?? (kind == .bundled ? bundled!.cli : sourceCLI) }
    var installed: Bool {
        switch kind {
        case .bundled: return true
        case .source: return FileManager.default.isExecutableFile(atPath: sourceCLI)
        case .none, .elsewhere: return false
        }
    }

    /// Why the installation from source does not go with this app, or nil. An older one lacks commands the app uses.
    /// Only its owner updates or removes it.
    var sourceProblem: String? {
        guard kind == .source, let mine = bundled?.version.flatMap(ReleaseVersion.init) else { return nil }
        let found = BundledService.version(in: sourceApp).flatMap(ReleaseVersion.init)
        if let found, found >= mine { return nil }
        let which = found.map { "version \($0), older than this app (\(mine))." } ?? "but its version cannot be read. This app has version \(mine)."
        return "Installed from source, \(which) Update it from source, or uninstall it to use the one in this app."
    }

    /// Names the version of the app a LaunchAgent was written for. launchd shows the one it has loaded.
    static let versionKey = "GH_GATE_APP_VERSION"
    /// The version the LaunchAgent on the disk names, or nil.
    var agentVersion: String? {
        guard let data = FileManager.default.contents(atPath: plist),
              let job = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return nil }
        return (job["EnvironmentVariables"] as? [String: Any])?[Self.versionKey] as? String
    }

    /// The LaunchAgent for the service inside this app.
    func launchAgent(_ service: BundledService) throws -> Data {
        var environment = [
            // Only folders that need an administrator or Homebrew to change; never ~/.local/bin.
            "PATH": Self.toolPath,
            // This app posts the banners, so the service must not post a second one.
            "GH_GATE_NOTIFIER": "off",
            // Ignore options another program may have set for the whole login session.
            "NODE_OPTIONS": "",
        ]
        environment[Self.versionKey] = service.version
        let job: [String: Any] = [
            "Label": label,
            "ProgramArguments": [service.node, "--disable-warning=ExperimentalWarning", service.daemon],
            "EnvironmentVariables": environment,
            "RunAtLoad": true,
            "KeepAlive": true,
            // A stopping service first finishes an approved change (FINISH_LIMIT_MS in src/daemon/main.ts).
            "ExitTimeOut": 60,
            // People wait for its pages. On a fully busy Mac, macOS gave a service without this no time for over 12 seconds.
            // Not NODE_COMPILE_CACHE: it saves 0.3 seconds, but would run code from a folder that nothing checks.
            "ProcessType": "Interactive",
            "StandardOutPath": log.path,
            "StandardErrorPath": log.path,
            // Shows the service under gh-gate in System Settings > Login Items.
            "AssociatedBundleIdentifiers": ["com.alldeploy.gh-gate-macos"],
        ]
        return try PropertyListSerialization.data(fromPropertyList: job, format: .xml, options: 0)
    }

    /// Where the service looks for gh and git.
    static let toolFolders = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", "/bin"]
    static var toolPath: String { toolFolders.joined(separator: ":") }
}

struct InstallFailure: LocalizedError, Equatable {
    var message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// State of the `~/.local/bin/gh-gate` command.
enum CommandLink: Equatable {
    case missing
    /// Runs the CLI of the installation in use.
    case current
    /// A link to another gh-gate installation, which setup may replace.
    case outdated(String)
    /// Something that is not a gh-gate link. Setup never replaces it.
    case foreign
}

/// Installs and removes the bundled service and command. Call off the main thread: it runs launchctl.
struct LocalInstaller {
    var install: LocalInstall
    var run: (String, [String]) -> CommandResult = runCommand
    /// Waits between checks that launchd has finished stopping the service.
    var pause: () -> Void = { Thread.sleep(forTimeInterval: 0.25) }

    // MARK: Service

    /// Writes the LaunchAgent for this copy of the app and starts it. Refuses to touch an
    /// installation made from source.
    /// `enabling: false` leaves one that was switched off alone.
    func installService(enabling: Bool = true) throws {
        guard let service = install.bundled else { throw InstallFailure("This copy of gh-gate does not contain the approval service. Download gh-gate again.") }
        if let problem = service.placementProblem(home: install.home) { throw InstallFailure(problem) }
        if install.kind == .source {
            throw InstallFailure("The approval service on this Mac was installed from source. Uninstall it first if you want to use the one in this app.")
        }
        if case .elsewhere(let main) = install.kind, !Self.fromApp(main) {
            throw InstallFailure("The approval service on this Mac was set up in another way and runs \(main). Remove \(install.plist) first if you want to use the one in this app.")
        }
        let agent = try install.launchAgent(service)
        try stopService()
        do { try write(agent) } catch { throw InstallFailure("The service could not be set up: \(error.localizedDescription)") }
        // launchd refuses a service that was switched off in this app.
        if enabling { _ = run("/bin/launchctl", ["enable", install.target]) } else if isSwitchedOff() { return }
        let started = run("/bin/launchctl", ["bootstrap", install.domain, install.plist])
        guard started.code == 0 else { throw InstallFailure("macOS did not start the approval service. \(started.text.prefix(500))") }
    }

    private func write(_ agent: Data) throws {
        let files = FileManager.default
        try files.createDirectory(at: install.logFolder, withIntermediateDirectories: true)
        try files.createDirectory(at: URL(fileURLWithPath: install.plist).deletingLastPathComponent(), withIntermediateDirectories: true)
        try agent.write(to: URL(fileURLWithPath: install.plist), options: .atomic)
        try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: install.plist)
    }

    /// Whether an approved change is being carried out now.
    func working() -> Bool { UpdateInstaller.isWorking(install.state.appendingPathComponent("requests")) }

    /// Starts the installed service, whatever state it is in. A service that another version of this app
    /// started is stopped first: once the app is replaced by hand, it would run on until the next login.
    /// `outdated`: that has to wait, because the service is carrying out an approved change.
    /// `restarting` ends a running service first: launchd does nothing when it is asked to start one that runs.
    func startService(restarting: Bool = false) -> (result: CommandResult, outdated: Bool) {
        // Before anything else, so a step that is interrupted never leaves the service switched off.
        _ = run("/bin/launchctl", ["enable", install.target])
        if restarting {
            do { try stopService() } catch { return (CommandResult(code: 1, text: error.localizedDescription), false) }
        }
        // A service that is still stopping, for example because the app was reopened, ends first.
        for _ in 0..<280 {
            guard run("/bin/launchctl", ["print", install.target]).text.contains("state = SIGTERMed") else { break }
            pause()
        }
        let loaded = run("/bin/launchctl", ["print", install.target])
        if loaded.code == 0 {
            guard isOutdated(loaded.text) else { return (run("/bin/launchctl", ["kickstart", install.target]), false) }
            if working() { return (run("/bin/launchctl", ["kickstart", install.target]), true) }
            do { try stopService() } catch { return (CommandResult(code: 1, text: error.localizedDescription), false) }
        }
        // The LaunchAgent names this version from now on. If that fails, the service starts all the same.
        if install.kind == .bundled, let service = install.bundled, let version = service.version, version != install.agentVersion,
           let agent = try? install.launchAgent(service) { try? write(agent) }
        return (run("/bin/launchctl", ["bootstrap", install.domain, install.plist]), false)
    }

    /// Whether launchd says that another version of this app started the service in it.
    private func isOutdated(_ loaded: String) -> Bool {
        guard install.kind == .bundled, let version = install.bundled?.version else { return false }
        return !loaded.split(whereSeparator: \.isNewline).contains { $0.trimmingCharacters(in: .whitespaces) == "\(LocalInstall.versionKey) => \(version)" }
    }

    /// Installs and starts the service from the app that is in place after an update, unless it was
    /// uninstalled meanwhile.
    /// One that was switched off meanwhile stays off.
    func startAfterUpdate() throws { if install.kind == .bundled { try installService(enabling: false) } }

    private func isSwitchedOff() -> Bool {
        let label = "\"\(LocalInstall.serviceLabel)\" =>"
        return run("/bin/launchctl", ["print-disabled", install.domain]).text.split(whereSeparator: \.isNewline)
            .contains { $0.contains(label) && ($0.contains("disabled") || $0.contains("true")) }
    }

    /// Whether a LaunchAgent runs a copy of this app, for example from its earlier place or name.
    private static func fromApp(_ main: String) -> Bool { main.hasSuffix(".app/Contents/Resources/gate/src/daemon/main.ts") }

    /// Unloads the service and waits until launchd has let go of it; a new bootstrap fails before that.
    func stopService() throws {
        guard run("/bin/launchctl", ["print", install.target]).code == 0 else { return }
        let bootout = run("/bin/launchctl", ["bootout", install.target])
        // 36 means "in progress". Waits longer than ExitTimeOut, after which launchd ends the service.
        let refused = ![0, 36].contains(bootout.code)
        for _ in 0..<(refused ? 20 : 280) {
            if run("/bin/launchctl", ["print", install.target]).code != 0 { return }
            pause()
        }
        throw InstallFailure("The approval service did not stop. \(refused ? String(bootout.text.prefix(500)) : "Try again in a moment.")")
    }

    /// Stops the service and removes the LaunchAgent and the command. Keeps requests and settings.
    func uninstall() throws {
        guard install.kind != .source else { throw InstallFailure("This installation was made from source. Use its uninstall.sh.") }
        if case .elsewhere(let main) = install.kind, !Self.fromApp(main) { throw InstallFailure("The approval service was set up in another way. Remove \(install.plist) by hand.") }
        try stopService()
        if FileManager.default.fileExists(atPath: install.plist) {
            do { try FileManager.default.removeItem(atPath: install.plist) } catch { throw InstallFailure("\(install.plist) could not be removed: \(error.localizedDescription)") }
        }
        // No "switched off" mark stays behind for a later installation.
        _ = run("/bin/launchctl", ["enable", install.target])
        try removeCommand()
    }

    // MARK: Command

    func commandLink() -> CommandLink {
        guard let type = try? FileManager.default.attributesOfItem(atPath: install.commandLink)[.type] as? FileAttributeType else { return .missing }
        guard type == .typeSymbolicLink, let destination = try? FileManager.default.destinationOfSymbolicLink(atPath: install.commandLink) else { return .foreign }
        if destination == install.cli { return .current }
        let known = destination.hasSuffix(".app/Contents/Resources/gate/bin/gh-gate") || destination == install.sourceCLI
        return known ? .outdated(destination) : .foreign
    }

    func installCommand() throws {
        guard install.kind == .bundled else { throw InstallFailure("Start the approval service first.") }
        let link = install.commandLink
        switch commandLink() {
        case .current: return
        case .foreign: throw InstallFailure("\(link) already exists and does not belong to gh-gate. Move it away, then try again.")
        case .outdated: do { try FileManager.default.removeItem(atPath: link) } catch { throw InstallFailure("\(link) could not be replaced: \(error.localizedDescription)") }
        case .missing: break
        }
        do {
            try FileManager.default.createDirectory(at: URL(fileURLWithPath: link).deletingLastPathComponent(), withIntermediateDirectories: true)
            try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: install.cli)
        } catch { throw InstallFailure("The command could not be installed: \(error.localizedDescription)") }
    }

    /// Removes the command only when it is a gh-gate link.
    func removeCommand() throws {
        switch commandLink() {
        case .missing, .foreign: return
        case .current, .outdated:
            do { try FileManager.default.removeItem(atPath: install.commandLink) } catch { throw InstallFailure("\(install.commandLink) could not be removed: \(error.localizedDescription)") }
        }
    }
}
