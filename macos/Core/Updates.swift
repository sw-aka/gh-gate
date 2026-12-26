import Combine
import Darwin
import Foundation

// Updates: look for a newer release, check that the project signed it, replace the app. Every
// install starts with a click in this app. No gh-gate command or agent request can start one.

/// A release number, MAJOR.MINOR.PATCH. Strict, because it becomes part of a download address.
struct ReleaseVersion: Comparable, CustomStringConvertible {
    let parts: [Int]
    init?(_ text: String) {
        let pieces = text.split(separator: ".", omittingEmptySubsequences: false)
        guard pieces.count == 3, pieces.allSatisfy({ p in (1...6).contains(p.count) && p.utf8.allSatisfy { (48...57).contains($0) } && (p == "0" || p.first != "0") }) else { return nil }
        parts = pieces.map { Int($0)! }
    }
    var description: String { parts.map(String.init).joined(separator: ".") }
    static func < (a: Self, b: Self) -> Bool { a.parts.lexicographicallyPrecedes(b.parts) }
}

/// Where this build gets its updates and whose signature it accepts. Both are set when a release is
/// packaged, so a build you make yourself is never replaced by a release.
struct UpdateSource: Equatable {
    let repository: String
    /// SHA-1 fingerprints of the signing certificates this build trusts.
    let certificates: [String]
    static let identifier = "com.alldeploy.gh-gate-macos"

    init?(repository: String, certificates text: String) {
        guard repository.range(of: "^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9][A-Za-z0-9._-]*$", options: .regularExpression) != nil else { return nil }
        let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty && !$0.hasPrefix("#") }
        guard !lines.isEmpty, lines.allSatisfy({ $0.range(of: "^[0-9A-F]{40}$", options: .regularExpression) != nil }) else { return nil }
        self.repository = repository; certificates = lines
    }

    init?(bundle: Bundle) {
        guard let repository = bundle.object(forInfoDictionaryKey: "GHGateReleaseRepository") as? String,
              let file = bundle.url(forResource: "signing-certificates", withExtension: "sha1"),
              let text = try? String(contentsOf: file, encoding: .utf8) else { return nil }
        self.init(repository: repository, certificates: text)
    }

    var releases: String { "https://github.com/\(repository)/releases" }
    /// Leads to the page of the newest release.
    var latest: URL { URL(string: releases + "/latest")! }
    func page(_ version: ReleaseVersion) -> URL { URL(string: "\(releases)/tag/v\(version)")! }
    func archive(_ version: ReleaseVersion) -> URL { URL(string: "\(releases)/download/v\(version)/gh-gate-\(version).zip")! }
    /// The version in the address `latest` led to, or nil for any other address.
    func version(at page: URL?) -> ReleaseVersion? {
        let prefix = releases + "/tag/v"
        guard let text = page?.absoluteString, text.hasPrefix(prefix) else { return nil }
        return ReleaseVersion(String(text.dropFirst(prefix.count)))
    }
    /// What codesign must find: this app's identifier and one of the trusted certificates.
    var requirement: String {
        "identifier \"\(Self.identifier)\" and (" + certificates.map { "certificate leaf = H\"\($0)\"" }.joined(separator: " or ") + ")"
    }
}

/// One update, from the click to its end. The main thread may cancel it while the installer works on it.
final class UpdateJob {
    enum Step {
        /// Downloading, unpacking and checking. Nothing on this Mac has changed yet.
        case preparing
        /// The service is being stopped or started again.
        case service
        /// The new app takes the place of the old one.
        case replacing
    }
    private let lock = NSLock()
    private var step = Step.preparing, cancelled = false

    func cancel() { lock.lock(); cancelled = true; lock.unlock() }
    /// Goes on with the next step, unless the job was cancelled.
    func begin(_ next: Step) throws {
        lock.lock(); defer { lock.unlock() }
        if cancelled { throw InstallFailure("The update was cancelled.") }
        step = next
    }
    /// The app is complete, old or new. Only its service may still have to start, also after a cancel.
    func settled() { lock.lock(); step = .service; lock.unlock() }

    /// Whether quitting has to wait. The replacement always runs to its end. A service that was stopped comes
    /// back before an ordinary quit; at a logout macOS starts it again with the next login.
    func holdsQuit(loggingOut: Bool) -> Bool {
        lock.lock(); defer { lock.unlock() }
        switch step { case .preparing: return false; case .service: return !loggingOut; case .replacing: return true }
    }
}

/// Unpacks, checks and installs a downloaded release. Call off the main thread: it runs programs.
struct UpdateInstaller {
    var source: UpdateSource
    /// The app that is running, which the update replaces.
    var app: URL
    var installed: ReleaseVersion
    var home = FileManager.default.homeDirectoryForCurrentUser
    var run: (String, [String]) -> CommandResult = runCommand
    var system: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion
    /// Stops the service, and installs and starts it from the new app. Nil when this app does not run it.
    var stopService: (() throws -> Void)?
    var startService: (() throws -> Void)?
    /// Whether an approved change is being carried out now.
    var working: () -> Bool = { false }
    /// Exchanges two folders in one step. 0, or the error number.
    var exchange: (URL, URL) -> Int32 = { renamex_np($0.path, $1.path, UInt32(RENAME_SWAP)) == 0 ? 0 : errno }

    static let noSpace = "There is not enough free space for the update. Free some space and try again."
    private static let stagePrefix = ".gh-gate-update-"

    /// Why this copy cannot replace itself, or nil.
    func placementProblem() -> String? {
        if let problem = BundledService.nameProblem(app) { return problem }
        let folder = app.standardizedFileURL.deletingLastPathComponent().path
        guard folder == "/Applications" || folder == home.appendingPathComponent("Applications").path else {
            return "Move gh-gate to your Applications folder to update it here, or download the new version."
        }
        guard FileManager.default.isWritableFile(atPath: folder) else {
            return "Your account cannot change \(folder). Ask an administrator to install the new version."
        }
        return nil
    }

    /// Checks an unpacked app: signed by the project, the expected version, and able to run here.
    func check(_ candidate: URL, is version: ReleaseVersion) throws {
        let signature = run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=\(source.requirement)", candidate.path])
        guard signature.code == 0 else { throw InstallFailure("The downloaded app is not signed by the gh-gate project as this version knows it. It was not installed. The project may have changed its certificate since. To check, download the new version from github.com/\(source.repository)/releases and follow \u{201C}Verify your download\u{201D} in the README there.") }
        guard let info = NSDictionary(contentsOf: candidate.appendingPathComponent("Contents/Info.plist")),
              let found = (info["CFBundleShortVersionString"] as? String).flatMap(ReleaseVersion.init), found == version else {
            throw InstallFailure("The downloaded app is not version \(version). It was not installed.")
        }
        // The version comes from the signed app, so an older signed release cannot be passed off as new.
        guard found > installed else { throw InstallFailure("Version \(found) is not newer than \(installed). It was not installed.") }
        guard info["GHGateReleaseRepository"] as? String == source.repository else { throw InstallFailure("The downloaded app belongs to another project. It was not installed.") }
        let needed = ((info["LSMinimumSystemVersion"] as? String) ?? "0").split(separator: ".").map { Int($0) ?? 0 } + [0, 0]
        guard (system.majorVersion, system.minorVersion) >= (needed[0], needed[1]) else {
            throw InstallFailure("Version \(found) needs macOS \(needed[0]).\(needed[1]) or later.")
        }
    }

    /// Replaces the app with the release in `archive`. On a failure the old app and service stay.
    func install(_ archive: URL, version: ReleaseVersion, job: UpdateJob = UpdateJob()) throws {
        if let problem = placementProblem() { throw InstallFailure(problem) }
        let files = FileManager.default
        removeLeftovers()
        // Next to the app, so the final step is a rename and never a half-copied app.
        let stage = app.deletingLastPathComponent().appendingPathComponent(Self.stagePrefix + UUID().uuidString)
        do { try files.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]) }
        catch { throw InstallFailure("The update could not be prepared: \(error.localizedDescription)") }
        let fresh = stage.appendingPathComponent("gh-gate.app"), old = Self.previous(stage)
        // The only copy of the app is never deleted.
        defer { if files.fileExists(atPath: app.path) || !files.fileExists(atPath: old.path) { try? files.removeItem(at: stage) } }
        let unpacked = run("/usr/bin/ditto", ["-x", "-k", archive.path, stage.path])
        guard unpacked.code == 0 else {
            throw InstallFailure(unpacked.text.contains(String(cString: strerror(ENOSPC))) ? Self.noSpace : "The downloaded update is damaged. Try again.")
        }
        // codesign follows a link, so a link could show it one app and install another.
        guard Self.isPlainFolder(fresh) else { throw InstallFailure("The downloaded update is not a plain app. It was not installed.") }
        try check(fresh, is: version)
        try Self.save(fresh)
        if working() { throw InstallFailure("gh-gate is carrying out an approved change. Try again when it has finished.") }
        try job.begin(.service)
        do {
            // Inside, because a service that stopped too late must also start again.
            try stopService?()
            try job.begin(.replacing)
            try replace(with: fresh, old: old)
            job.settled()
        } catch {
            job.settled()
            try? startService?()
            if let failure = error as? InstallFailure { throw failure }
            throw InstallFailure("macOS did not let gh-gate replace itself. Download the new version instead. (\(error.localizedDescription))")
        }
        // The app restarts next. If the service did not start, the new version shows that and can start it.
        try? startService?()
    }

    /// Puts `fresh` in the place of the app in one step, so a power cut leaves the old or the new app, never none.
    /// Only a disk that cannot do that gets two renames, with the old app put back if the second one fails.
    func replace(with fresh: URL, old: URL) throws {
        let problem = exchange(fresh, app)
        if problem == 0 { return }
        guard [ENOTSUP, EOPNOTSUPP, EINVAL].contains(problem) else { throw POSIXError(POSIXErrorCode(rawValue: problem) ?? .EIO) }
        let files = FileManager.default
        try files.moveItem(at: app, to: old)
        do { try files.moveItem(at: fresh, to: app) } catch {
            do { try files.moveItem(at: old, to: app) } catch { throw InstallFailure("The update failed and the previous app is now at \(old.path). Move it back to \(app.path).") }
            throw error
        }
    }

    /// Where a replacement in two steps keeps the old app meanwhile.
    private static func previous(_ stage: URL) -> URL { stage.appendingPathComponent("previous.app") }

    /// Removes the folders of earlier updates that were cut off, for example by a logout or a power cut.
    private func removeLeftovers() {
        let files = FileManager.default, folder = app.deletingLastPathComponent()
        // Without the app, such a folder may hold its only copy.
        guard files.fileExists(atPath: app.path) else { return }
        for name in (try? files.contentsOfDirectory(atPath: folder.path)) ?? [] where name.hasPrefix(Self.stagePrefix) && UUID(uuidString: String(name.dropFirst(Self.stagePrefix.count))) != nil {
            try? files.removeItem(at: folder.appendingPathComponent(name))
        }
    }

    /// Writes every file in `folder` to the disk, so a power cut after the replacement finds a complete app.
    static func save(_ folder: URL) throws {
        func save(_ path: String, _ write: (Int32) -> Int32) throws {
            let file = open(path, O_RDONLY | O_NOFOLLOW)
            defer { if file >= 0 { close(file) } }
            guard file < 0 || write(file) != 0 else { return }
            let problem = errno
            throw InstallFailure(problem == ENOSPC || problem == EDQUOT ? noSpace : "The update could not be saved: \(String(cString: strerror(problem)))")
        }
        for case let path as String in FileManager.default.enumerator(atPath: folder.path) ?? .init() { try save(folder.path + "/" + path, fsync) }
        // Once for all of them: also asks the drive to empty its own cache. Some disks cannot, which is no failure.
        try save(folder.path) { fcntl($0, F_FULLFSYNC) == 0 ? 0 : fsync($0) }
    }

    /// Whether `folder` is a real folder, and neither it nor anything in it is a link. Release apps have none.
    static func isPlainFolder(_ folder: URL) -> Bool {
        let files = FileManager.default
        func type(_ path: String) -> FileAttributeType? { (try? files.attributesOfItem(atPath: path))?[.type] as? FileAttributeType }
        guard type(folder.path) == .typeDirectory, let inside = files.enumerator(atPath: folder.path) else { return false }
        for case let path as String in inside where ![.typeDirectory, .typeRegular].contains(type(folder.path + "/" + path)) { return false }
        return true
    }

    /// Whether a request file from the last hour says its approved change is still being made.
    static func isWorking(_ requests: URL, now: Date = Date()) -> Bool {
        struct Row: Decodable { let status: String? }
        let files = (try? FileManager.default.contentsOfDirectory(at: requests, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        return files.contains { file in
            guard file.pathExtension == "json", let changed = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
                  now.timeIntervalSince(changed) < 3600, let data = try? Data(contentsOf: file) else { return false }
            return (try? JSONDecoder().decode(Row.self, from: data))?.status == "approved"
        }
    }
}

enum UpdateState: Equatable {
    case idle, checking, current
    case available(String)
    /// Changes nothing on this Mac yet, and can be cancelled.
    case downloading(String)
    case installing
    /// The new version is in place; only a restart is missing.
    case installed(String)
    case failed(String)
    /// GitHub did not say which version is the newest.
    case checkFailed(String)

    /// One line for the settings page and VoiceOver. `version` is the one that runs now.
    func title(version: String) -> String {
        switch self {
        case .idle: return "gh-gate \(version)"
        case .checking: return "Checking for updates\u{2026}"
        case .current: return "gh-gate is up to date"
        case .available(let v): return "gh-gate \(v) is available"
        case .downloading(let v): return "Downloading gh-gate \(v)\u{2026}"
        case .installing: return "Installing the update\u{2026}"
        case .installed(let v): return "gh-gate \(v) is installed"
        case .failed: return "The update did not finish"
        case .checkFailed: return "Could not check for updates"
        }
    }
}

/// Everything updating reaches outside itself. Tests and demo mode inject fakes.
struct UpdateEnvironment {
    /// Nil for a build without updates.
    var source: UpdateSource?
    var installed: ReleaseVersion?
    /// The address `latest` ends at, or nil when GitHub did not answer.
    var resolve: (URL, @escaping (URL?) -> Void) -> Void
    /// Saves a file and passes on its place, or why there is none. Returns how to stop it.
    var download: (URL, @escaping (Result<URL, InstallFailure>) -> Void) -> () -> Void
    var install: (URL, ReleaseVersion, UpdateJob) throws -> Void
    /// Why this copy of the app cannot replace itself where it is now, or nil. Asked before the download.
    var placementProblem: () -> String? = { nil }
    var defaults: KeyValueStore
    var now: () -> Date
    var schedule: Scheduler = mainScheduler
    var work: (@escaping () -> Void) -> Void
    var main: (@escaping () -> Void) -> Void

    /// Keeps no cookies or cache, and does not name the installed version.
    static func connection() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpAdditionalHeaders = ["User-Agent": "gh-gate"]
        // The longest pause between two pieces of data, and the longest time for the whole download.
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 30 * 60
        return configuration
    }

    /// The page GitHub led to. Without a page it is the address that was asked for, and nil means no answer at all.
    static func answered(_ response: URLResponse?, to asked: URL) -> URL? {
        guard let response = response as? HTTPURLResponse else { return nil }
        return response.statusCode == 200 ? response.url : asked
    }

    /// Why a download gave no file, in words.
    static func downloadProblem(_ error: Error?) -> String {
        let outer = error.map { $0 as NSError }
        let errors = [outer, outer?.userInfo[NSUnderlyingErrorKey] as? NSError].compactMap { $0 }
        func has(_ domain: String, _ codes: [Int]) -> Bool { errors.contains { $0.domain == domain && codes.contains($0.code) } }
        if has(NSPOSIXErrorDomain, [Int(ENOSPC), Int(EDQUOT)]) || has(NSCocoaErrorDomain, [NSFileWriteOutOfSpaceError]) { return UpdateInstaller.noSpace }
        if has(NSURLErrorDomain, [NSURLErrorCannotCreateFile, NSURLErrorCannotWriteToFile]) { return "The download could not be saved. Check that there is enough free space and try again." }
        if has(NSURLErrorDomain, [NSURLErrorTimedOut]) { return "The download took too long. Check your internet connection and try again." }
        return "The update could not be downloaded. Try again later."
    }

    static func live() -> UpdateEnvironment {
        let source = UpdateSource(bundle: .main)
        let installed = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String).flatMap(ReleaseVersion.init)
        let session = URLSession(configuration: connection())
        return UpdateEnvironment(
            source: source, installed: installed,
            resolve: { url, done in
                var request = URLRequest(url: url); request.httpMethod = "HEAD"
                session.dataTask(with: request) { _, response, _ in done(answered(response, to: url)) }.resume()
            },
            download: { url, done in
                let task = session.downloadTask(with: url) { file, response, error in
                    guard let file, (response as? HTTPURLResponse)?.statusCode == 200 else { done(.failure(InstallFailure(downloadProblem(error)))); return }
                    // The session deletes its file when this returns.
                    let kept = FileManager.default.temporaryDirectory.appendingPathComponent("gh-gate-update-\(UUID().uuidString).zip")
                    do { try FileManager.default.moveItem(at: file, to: kept); done(.success(kept)) } catch { done(.failure(InstallFailure(downloadProblem(error)))) }
                }
                task.resume()
                return { task.cancel() }
            },
            install: { archive, version, job in
                guard let source, let installed else { throw InstallFailure("This build does not have updates.") }
                let install = LocalInstall()
                var installer = UpdateInstaller(source: source, app: Bundle.main.bundleURL, installed: installed)
                if install.kind == .bundled {
                    let service = LocalInstaller(install: install)
                    let running = runCommand("/bin/launchctl", ["print", install.target]).code == 0
                    installer.working = service.working
                    installer.stopService = service.stopService
                    // A service the user had switched off stays off.
                    if running { installer.startService = service.startAfterUpdate }
                }
                try installer.install(archive, version: version, job: job)
            },
            placementProblem: {
                guard let source, let installed else { return nil }
                return UpdateInstaller(source: source, app: Bundle.main.bundleURL, installed: installed).placementProblem()
            },
            defaults: UserDefaults.standard, now: Date.init,
            work: { DispatchQueue.global(qos: .userInitiated).async(execute: $0) },
            main: { DispatchQueue.main.async(execute: $0) })
    }
}

/// Looks for updates once a day if the user leaves that on, and installs one only when asked. Main thread only.
final class UpdateModel: ObservableObject {
    @Published private(set) var state: UpdateState = .idle
    /// The new version is in place and the app must restart.
    var onInstalled: (() -> Void)?
    /// The outcome of something the user clicked, in words, for VoiceOver.
    var onOutcome: ((String) -> Void)?
    /// Whether something else changes the installation now, such as an uninstall, or the app is quitting.
    var blocked: () -> Bool = { false }
    @Published var checksDaily: Bool { didSet { env.defaults.set(checksDaily, forKey: Self.dailyKey); if checksDaily { checkIfDue() } } }
    private let env: UpdateEnvironment
    private var checking = false
    /// The update under way, how to stop its download, and who waits for its end.
    private var job: UpdateJob?
    private var stopDownload: (() -> Void)?
    private var ended: (() -> Void)?
    private static let dailyKey = "checkForUpdatesDaily", lastKey = "lastUpdateCheck"

    init(environment: UpdateEnvironment = .live()) {
        env = environment
        checksDaily = environment.defaults.object(forKey: Self.dailyKey) as? Bool ?? true
    }

    /// An update is under way. Setup and an uninstall must wait.
    var isUpdating: Bool { job != nil }

    /// Builds made without a release address have no updates.
    var supported: Bool { env.source != nil && env.installed != nil }
    var available: ReleaseVersion? { if case .available(let v) = state { return ReleaseVersion(v) }; return nil }
    /// The releases page, for installing by hand.
    var downloads: URL { env.source?.latest ?? Project.page }
    var page: URL? { available.flatMap { env.source?.page($0) } }

    func checkIfDue() {
        guard supported, checksDaily else { return }
        // Neither a failure nor an update that waits for its click ends the daily checks.
        switch state { case .idle, .current, .available, .failed, .checkFailed: break; default: return }
        let last = env.defaults.object(forKey: Self.lastKey) as? Double ?? 0
        guard abs(env.now().timeIntervalSince1970 - last) >= 86400 else { return }
        check(quiet: true)
    }

    func check(quiet: Bool = false) {
        guard let source = env.source, let installed = env.installed, !checking, job == nil else { return }
        if case .installed = state { return }
        // An offer stays on the screen during a quiet check, and after one that got no answer.
        let offer = quiet ? available : nil
        checking = true
        if offer == nil { state = .checking }
        env.defaults.set(env.now().timeIntervalSince1970, forKey: Self.lastKey)
        env.resolve(source.latest) { [env] page in
            env.main { [weak self] in
                guard let self else { return }
                self.checking = false
                // The user took the offer meanwhile.
                guard self.state == .checking || self.available != nil else { return }
                if let version = source.version(at: page) {
                    self.state = version > installed ? .available(version.description) : .current
                } else if !quiet {
                    self.state = .checkFailed(page == nil ? "GitHub did not answer. Check your internet connection and try again."
                        : "GitHub answered, but showed no release of gh-gate. There may be none yet, or the project may have moved. Try again later, or look at github.com/\(source.repository)/releases.")
                } else if offer == nil { self.state = .idle }
                if !quiet { self.announce() }
            }
        }
    }

    private func announce() {
        var text = state.title(version: env.installed?.description ?? "")
        switch state { case .failed(let problem), .checkFailed(let problem): text += ". " + problem; default: break }
        onOutcome?(text)
    }

    func install() {
        guard let source = env.source, let version = available, job == nil, !blocked() else { return }
        if let problem = env.placementProblem() { state = .failed(problem); announce(); return }
        let job = UpdateJob()
        self.job = job; state = .downloading(version.description)
        let stop = env.download(source.archive(version)) { [env, weak self] result in
            env.main {
                // Cancelled just before the download was complete.
                guard let self, self.job === job else { if case .success(let file) = result { try? FileManager.default.removeItem(at: file) }; return }
                self.stopDownload = nil
                switch result {
                case .failure(let problem): self.finish(.failed(problem.message))
                case .success(let file):
                    self.state = .installing
                    env.work {
                        var outcome = UpdateState.installed(version.description)
                        do { try env.install(file, version, job) } catch { outcome = .failed(error.localizedDescription) }
                        try? FileManager.default.removeItem(at: file)
                        env.main { self.finish(outcome) }
                    }
                }
            }
        }
        if case .downloading = state, self.job === job { stopDownload = stop }
    }

    private func finish(_ outcome: UpdateState) {
        job = nil; stopDownload = nil
        state = outcome
        announce()
        // An app that is quitting does not open again by itself.
        if let waiting = ended { ended = nil; waiting() } else if case .installed = outcome { onInstalled?() }
    }

    /// Ends a download and offers the update again. An installation that has begun is not stopped by this.
    func cancelDownload() {
        guard case .downloading(let version) = state, let job else { return }
        job.cancel(); self.job = nil
        stopDownload?(); stopDownload = nil
        state = .available(version)
        onOutcome?("The download was cancelled")
    }

    /// The app wants to quit. `done` runs at once without an update or during a download. An installation is
    /// cancelled as long as the app is not being replaced, and then gets a moment to tidy up.
    func stopForQuit(loggingOut: Bool, _ done: @escaping () -> Void) {
        cancelDownload()
        guard let job else { done(); return }
        job.cancel()
        var finished = false
        let finish = { if !finished { finished = true; done() } }
        ended = finish
        func look() {
            guard !finished else { return }
            if job.holdsQuit(loggingOut: loggingOut) { env.schedule(1, DispatchWorkItem(block: look)) } else { finish() }
        }
        env.schedule(3, DispatchWorkItem(block: look))
    }
}
