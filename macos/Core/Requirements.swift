import Foundation

/// Runs a program with exactly this environment. Call off the main thread only.
func runClean(_ executable: String, _ arguments: [String], environment: [String: String]) -> CommandResult {
    let process = Process(); process.executableURL = URL(fileURLWithPath: executable); process.arguments = arguments
    process.environment = environment
    let pipe = Pipe(); process.standardOutput = pipe; process.standardError = pipe
    process.standardInput = FileHandle.nullDevice
    do {
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return CommandResult(code: process.terminationStatus, text: String(decoding: data, as: UTF8.self))
    } catch { return CommandResult(code: -1, text: error.localizedDescription) }
}

/// Where agents keep their settings, when the user moved those folders. The guardrail must change (and
/// show) the settings the agent really reads. An app opened from the Finder does not get the variables
/// a user sets for new terminals, so ask the login shell.
final class AgentFolders {
    static let names = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]
    private let own: [String: String]
    private let ask: () -> String?
    private let lock = NSLock()
    private var known: [String: String]?
    private var answered = false

    /// Whether the shell has said where the folders are. Without that, a moved folder can go unnoticed.
    var certain: Bool { lock.lock(); defer { lock.unlock() }; return answered || own.count == Self.names.count }

    init(own: [String: String] = ProcessInfo.processInfo.environment, ask: @escaping () -> String? = AgentFolders.askShell) {
        self.own = own.filter { Self.names.contains($0.key) && !$0.value.isEmpty }; self.ask = ask
    }

    /// Runs the user's shell when `fresh`, or the first time. Call off the main thread only.
    func read(fresh: Bool) -> [String: String] {
        lock.lock(); defer { lock.unlock() }
        if !fresh, let known { return known }
        // A shell that does not get to the end of the answer changes nothing about what was known.
        guard let text = ask(), text.contains("gh-gate:end") else { let folders = known ?? own; known = folders; return folders }
        answered = true
        var folders = own
        for line in text.split(whereSeparator: \.isNewline) {
            for name in Self.names where own[name] == nil && line.hasPrefix("gh-gate:\(name)=") {
                let value = String(line.dropFirst("gh-gate:\(name)=".count))
                if !value.isEmpty { folders[name] = value }
            }
        }
        known = folders
        return folders
    }

    static func askShell() -> String? {
        let shell = loginShell()
        guard ["zsh", "bash", "fish"].contains((shell as NSString).lastPathComponent) else { return nil }
        // printenv sees what the agent would: exported variables only.
        let print = names.map { "printf '\\ngh-gate:\($0)='; /usr/bin/printenv \($0) || true; " }.joined() + "printf '\\ngh-gate:end\\n'"
        return runShell(shell, print, seconds: 8)
    }
}

func loginShell() -> String { getpwuid(getuid()).flatMap { String(validatingCString: $0.pointee.pw_shell) } ?? "/bin/zsh" }

/// Runs one command in a login shell the way a new terminal window would. Nil when it takes too long.
func runShell(_ shell: String, _ command: String, seconds: Double) -> String? {
    let process = Process(); process.executableURL = URL(fileURLWithPath: shell); process.arguments = ["-lic", command]
    process.environment = ["HOME": NSHomeDirectory(), "USER": NSUserName(), "LOGNAME": NSUserName(), "SHELL": shell, "TERM": "dumb", "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
    let pipe = Pipe(); process.standardOutput = pipe; process.standardError = FileHandle.nullDevice; process.standardInput = FileHandle.nullDevice
    let ended = DispatchSemaphore(value: 0), closed = DispatchSemaphore(value: 0), box = NSLock()
    var text = Data()
    process.terminationHandler = { _ in ended.signal() }
    pipe.fileHandleForReading.readabilityHandler = { handle in 
        let data = handle.availableData
        if data.isEmpty { handle.readabilityHandler = nil; closed.signal(); return }
        box.lock(); text.append(data); box.unlock()
    }
    do { try process.run() } catch { pipe.fileHandleForReading.readabilityHandler = nil; return nil }
    let inTime = ended.wait(timeout: .now() + seconds) == .success
    if !inTime { kill(process.processIdentifier, SIGKILL) }
    // Something the shell left running may keep the output open, so do not wait long for its end.
    _ = closed.wait(timeout: .now() + 0.5); pipe.fileHandleForReading.readabilityHandler = nil
    box.lock(); defer { box.unlock() }
    return inTime ? String(decoding: text, as: UTF8.self) : nil
}

/// What the approval service needs from this Mac besides the app.
struct Requirements: Equatable {
    /// Path of a working git, or nil.
    var git: String?
    /// Path of the GitHub CLI, or nil.
    var gh: String?
    /// The GitHub account gh is signed in to, or nil.
    var account: String?
    /// gh is there but cannot answer which account is signed in: that came with version 2.57.0.
    var ghOutdated = false
    /// The account gh has a login for but could not confirm, for example while offline.
    var unconfirmedAccount: String?
    var ready: Bool { git != nil && gh != nil && !ghOutdated && account != nil }
}

/// Finds git, gh and the GitHub login the way the approval service will see them: same folders,
/// and none of the tokens that may be set in the shell that opened this app.
struct RequirementsCheck {
    var home = FileManager.default.homeDirectoryForCurrentUser.path
    var user = NSUserName()
    var folders = LocalInstall.toolFolders
    var isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
    var run: (String, [String], [String: String]) -> CommandResult = { runClean($0, $1, environment: $2) }

    var environment: [String: String] {
        ["HOME": home, "USER": user, "LOGNAME": user, "PATH": folders.joined(separator: ":"), "NO_COLOR": "1", "GH_PROMPT_DISABLED": "1", "GH_NO_UPDATE_NOTIFIER": "1"]
    }

    private func find(_ tool: String) -> String? { folders.map { $0 + "/" + tool }.first(where: isExecutable) }

    func gh() -> String? { find("gh") }

    /// /usr/bin/git exists on every Mac but opens an install dialog until the Command Line Tools
    /// are there, so ask xcode-select instead of running it.
    func git() -> String? {
        guard let path = find("git") else { return nil }
        if path != "/usr/bin/git" { return path }
        return run("/usr/bin/xcode-select", ["-p"], environment).code == 0 ? path : nil
    }

    func account(_ gh: String) -> (name: String?, confirmed: Bool, outdated: Bool) {
        let status = run(gh, ["auth", "status", "--hostname", "github.com", "--active"], environment)
        return (Self.account(in: status.text), status.code == 0, status.code != 0 && status.text.contains("unknown flag: --active"))
    }

    /// The account in `gh auth status` output: "Logged in to github.com account NAME (keyring)".
    static func account(in text: String) -> String? {
        guard let match = text.range(of: "account [A-Za-z0-9](?:[A-Za-z0-9_-]{0,99})", options: .regularExpression) else { return nil }
        return String(text[match].dropFirst("account ".count))
    }

    func check() -> Requirements {
        let gh = self.gh()
        let login = gh.map(account)
        return Requirements(git: git(), gh: gh, account: login?.confirmed == true ? login?.name : nil, ghOutdated: login?.outdated == true,
                            unconfirmedAccount: login?.confirmed == false ? login?.name : nil)
    }
}

/// Signs gh in to GitHub in the browser: gh prints a one-time code, the user enters it on github.com.
/// The app never sees a password or token; gh stores the login itself.
class GitHubSignIn {
    /// Always this address. Nothing gh prints is opened as a link.
    static let page = URL(string: "https://github.com/login/device")!
    /// The one-time code to enter on GitHub. Main queue.
    var onCode: ((String) -> Void)?
    /// Main queue. The message is empty after a success.
    var onEnd: ((_ ok: Bool, _ message: String) -> Void)?
    private var process: Process?
    private var output = ""
    private var code: String?
    private var cancelled = false

    /// Without a terminal gh asks for no access to workflow files, although a push that changes one needs it.
    /// In a terminal it asks for it by itself when it sets up Git over HTTPS, as here.
    static let arguments = ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--skip-ssh-key", "--scopes", "workflow", "--web"]

    static func code(in text: String) -> String? {
        text.range(of: "\\b[A-Z0-9]{4}-[A-Z0-9]{4}\\b", options: .regularExpression).map { String(text[$0]) }
    }

    func start(gh: String, environment: [String: String]) {
        let p = Process(); p.executableURL = URL(fileURLWithPath: gh); p.arguments = Self.arguments
        p.environment = environment
        p.standardInput = FileHandle.nullDevice
        let pipe = Pipe(); p.standardOutput = pipe; p.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            DispatchQueue.main.async { self?.receive(String(decoding: data, as: UTF8.self)) }
        }
        p.terminationHandler = { [weak self] p in DispatchQueue.main.async { self?.ended(p.terminationStatus) } }
        process = p
        do { try p.run() } catch { process = nil; onEnd?(false, error.localizedDescription) }
    }

    func cancel() { cancelled = true; process?.terminate() }

    private func receive(_ text: String) {
        output = String((output + text).suffix(8000))
        if code == nil, let found = Self.code(in: output) { code = found; onCode?(found) }
    }

    private func ended(_ status: Int32) {
        guard process != nil else { return }
        process = nil
        if cancelled { onEnd?(false, ""); return }
        let last = output.split(separator: "\n").last.map(String.init) ?? ""
        onEnd?(status == 0, status == 0 ? "" : "GitHub sign-in did not finish. \(last.prefix(300))")
    }
}
