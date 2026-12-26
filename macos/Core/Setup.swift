import Foundation
import Combine

/// Where the project lives. Nothing is opened or downloaded from anywhere else.
enum Project {
    static let repository = "sw-aka/gh-gate"
    static let page = URL(string: "https://github.com/\(repository)")!
    static let agentGuide = URL(string: "https://github.com/\(repository)/blob/main/docs/agent-setup.md")!
}

/// One file change of the agent guardrail, from `gh-gate guard preview --json`.
struct GuardChange: Decodable, Equatable, Identifiable {
    var path: String
    var kind: String
    var diff: String
    var id: String { path }
}

/// What turning the guardrail on or off for one agent would change.
struct GuardPreview: Decodable, Equatable {
    var agent: String
    var changes: [GuardChange]
    var notes: [String]
    var digest: String
}

/// The guardrail of one agent, from `gh-gate guard status --json`.
struct GuardAgent: Decodable, Equatable, Identifiable {
    var agent: String
    var name: String
    var folder: String
    var found: Bool
    /// "off", "on", "outdated" or "unreadable".
    var state: String
    var notes: [String]
    var id: String { agent }
    /// The settings folder the way people write it.
    var place: String { (folder as NSString).abbreviatingWithTildeInPath }
}

private struct GuardList: Decodable { var agents: [GuardAgent] }

/// The parts of setup that need work before agents can send requests.
enum SetupStep: Hashable { case git, gh, account, service, command, guardrail(String), test }

enum StepState: Equatable { case checking, needed, done }

/// Where the harmless test request is.
enum TestRequestState: Equatable {
    case idle, waiting
    /// The command stopped waiting before anyone decided. The request itself still waits.
    case undecided
    case approved, rejected
    case failed(String)
}

/// Everything setup reaches outside itself. Tests and demo mode inject fakes.
struct SetupEnvironment {
    var install: () -> LocalInstall
    var check: () -> Requirements
    var commandLink: () -> CommandLink
    var installService: () throws -> Void
    var installCommand: () throws -> Void
    var uninstall: () throws -> Void
    /// Runs the gh-gate command of the installation in use: exit code, output, error output.
    var cli: ([String]) -> (code: Int32, output: String, error: String)
    /// Why the service installed from source does not go with this app, or nil.
    var sourceProblem: () -> String? = { nil }
    var makeSignIn: () -> GitHubSignIn
    var signInEnvironment: () -> [String: String]
    /// Whether the user's shell finds ~/.local/bin.
    var shellFindsCommand: () -> Bool
    /// Whether it is known where the agents keep their settings.
    var foldersCertain: () -> Bool = { true }
    var now: () -> Date = Date.init
    var schedule: Scheduler = mainScheduler
    var work: (@escaping () -> Void) -> Void
    var main: (@escaping () -> Void) -> Void

    static func live() -> SetupEnvironment {
        let install = { LocalInstall() }
        let requirements = RequirementsCheck(), folders = AgentFolders()
        return SetupEnvironment(
            install: install,
            check: requirements.check,
            commandLink: { LocalInstaller(install: install()).commandLink() },
            installService: { try LocalInstaller(install: install()).installService() },
            installCommand: { try LocalInstaller(install: install()).installCommand() },
            uninstall: { try LocalInstaller(install: install()).uninstall() },
            cli: { arguments in
                let moved = arguments.first == "guard" ? folders.read(fresh: arguments.dropFirst().first == "status") : [:]
                return runSplit(install().cli, arguments, environment: requirements.environment.merging(moved) { own, _ in own })
            },
            sourceProblem: { install().sourceProblem },
            makeSignIn: GitHubSignIn.init,
            signInEnvironment: { requirements.environment },
            shellFindsCommand: { shellFinds(install().commandLink) },
            foldersCertain: { folders.certain },
            work: { DispatchQueue.global(qos: .userInitiated).async(execute: $0) },
            main: { DispatchQueue.main.async(execute: $0) })
    }
}

/// Runs a program with exactly this environment and keeps its two outputs apart. Call off the main thread.
func runSplit(_ executable: String, _ arguments: [String], environment: [String: String]) -> (code: Int32, output: String, error: String) {
    let process = Process(); process.executableURL = URL(fileURLWithPath: executable); process.arguments = arguments
    process.environment = environment; process.standardInput = FileHandle.nullDevice
    let out = Pipe(), err = Pipe(); process.standardOutput = out; process.standardError = err
    do { try process.run() } catch { return (-1, "", error.localizedDescription) }
    var errors = Data()
    let group = DispatchGroup()
    DispatchQueue.global().async(group: group) { errors = err.fileHandleForReading.readDataToEndOfFile() }
    let output = out.fileHandleForReading.readDataToEndOfFile()
    group.wait(); process.waitUntilExit()
    return (process.terminationStatus, String(decoding: output, as: UTF8.self), String(decoding: errors, as: UTF8.self))
}

/// Asks the user's login shell where gh-gate is, the way a new terminal window would find it.
func shellFinds(_ command: String) -> Bool {
    let shell = loginShell()
    guard ["zsh", "bash"].contains((shell as NSString).lastPathComponent) else { return true } // Cannot tell, so do not warn.
    guard let found = runShell(shell, "command -v gh-gate; printf '\\ngh-gate:end\\n'", seconds: 8), found.contains("gh-gate:end") else { return true }
    return found.split(separator: "\n").contains { $0.hasSuffix("/gh-gate") }
}

/// The first-run setup: what is there, what is missing, and the actions that add it. Main thread only.
final class SetupModel: ObservableObject {
    /// Nil until the first check has finished.
    @Published private(set) var requirements: Requirements?
    @Published private(set) var kind: InstallKind = .none
    /// Set when the service was installed from source and is older than this app.
    @Published private(set) var sourceProblem: String?
    /// Whether the installed service works now, as this Mac's page sees it. Nil while that is not known.
    @Published private(set) var serviceWorks: Bool?
    @Published private(set) var command: CommandLink = .missing
    /// Whether a new terminal finds the command. Nil when not known.
    @Published private(set) var commandOnPath: Bool?
    @Published private(set) var agents: [GuardAgent] = []
    /// False when the login shell could not say whether the agents' folders were moved.
    @Published private(set) var foldersCertain = true
    /// The step that is working now, if any.
    @Published private(set) var busy: SetupStep?
    @Published private(set) var problems: [SetupStep: String] = [:]
    @Published private(set) var signInCode: String?
    @Published private(set) var signingIn = false
    @Published private(set) var test: TestRequestState = .idle
    /// The change the user is asked to agree to, and whether it turns the guardrail on.
    @Published var preview: (plan: GuardPreview, on: Bool)?

    private let env: SetupEnvironment
    private var signIn: GitHubSignIn?
    private var checking = false
    /// Something changed while a check ran, so its result may be older than the change.
    private var checkAgain = false
    private var lastCheck = Date.distantPast
    private var laterCheck: DispatchWorkItem?
    /// Whether anyone can see the result. The window sets it.
    var visible: () -> Bool = { true }
    /// Whether an update is replacing the app and its service now. The app sets it.
    var updating: () -> Bool = { false }
    /// The outcome of something the user started, in words, for VoiceOver.
    var onOutcome: ((String) -> Void)?
    /// Set after a successful uninstall, until the user has read what is left to do.
    @Published var removed = false
    /// Called after the service was installed or removed, so the device page follows.
    var onServiceChanged: ((_ installed: Bool) -> Void)?
    /// Starts the installed service, like the button on the page of this Mac.
    var onStart: (() -> Void)?

    init(environment: SetupEnvironment = .live()) { env = environment }

    var install: LocalInstall { env.install() }
    /// Files inside the app, or of the installation from source.
    var skill: URL { URL(fileURLWithPath: install.cli).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("skill/gh-gate/SKILL.md") }

    // MARK: Reading

    func state(_ step: SetupStep) -> StepState {
        switch step {
        case .git: return state(requirements.map { $0.git != nil })
        case .gh: return state(requirements.map { $0.gh != nil && !$0.ghOutdated })
        case .account: return state(requirements.map { $0.account != nil })
        case .service:
            guard requirements != nil else { return .checking }
            return installed && sourceProblem == nil ? state(serviceWorks) : .needed
        case .command: return requirements == nil ? .checking : (command == .current ? .done : .needed)
        case .guardrail(let agent): return agents.first { $0.agent == agent }?.state == "on" ? .done : .needed
        case .test: return test == .approved || test == .rejected ? .done : .needed
        }
    }
    private func state(_ met: Bool?) -> StepState { met.map { $0 ? .done : .needed } ?? .checking }

    /// The service is set up, whether or not it runs now.
    var installed: Bool { kind == .bundled || kind == .source }
    /// Everything an agent needs to send a request now.
    var ready: Bool { [.git, .gh, .account, .service, .command].allSatisfy { state($0) == .done } }
    /// Something was never set up. A service that is only stopped shows on the row of this Mac instead.
    var unfinished: Bool { requirements != nil && !(installed && sourceProblem == nil && [.git, .gh, .account, .command].allSatisfy { state($0) == .done }) }

    /// The app passes on each change of this Mac's status.
    func follow(_ status: DeviceStatus) {
        if serviceWorks != status.serviceWorks { serviceWorks = status.serviceWorks }
    }

    static let checkInterval: TimeInterval = 30
    /// The page opened or the app came to the front. The checks start several programs, so they wait
    /// until 30 seconds after the last ones, and run only while the window is open.
    func refreshIfDue() {
        guard visible(), laterCheck == nil else { return }
        let left = Self.checkInterval - env.now().timeIntervalSince(lastCheck)
        guard left > 0, left <= Self.checkInterval else { refresh(); return }
        let job = DispatchWorkItem { [weak self] in self?.laterCheck = nil; self?.refreshIfDue() }
        laterCheck = job; env.schedule(left, job)
    }

    func refresh() {
        guard !checking else { checkAgain = true; return }
        checking = true; lastCheck = env.now()
        env.work { [env] in
            let requirements = env.check(), kind = env.install().kind, command = env.commandLink()
            let installed = kind == .bundled || kind == .source
            let agents = installed ? Self.agents(env.cli) : []
            let certain = env.foldersCertain(), sourceProblem = env.sourceProblem()
            env.main { [weak self] in
                guard let self else { return }
                self.checking = false
                if self.checkAgain { self.checkAgain = false; self.refresh(); return }
                self.requirements = requirements; self.kind = kind; self.sourceProblem = sourceProblem; self.command = command; self.agents = agents
                self.foldersCertain = certain || !installed
                if command == .current { self.checkPath() }
            }
        }
    }

    /// A login shell can be slow to start, so this never holds up the other checks.
    private func checkPath() {
        guard commandOnPath != true else { return }
        env.work { [env] in
            let found = env.shellFindsCommand()
            env.main { [weak self] in self?.commandOnPath = found }
        }
    }

    static func agents(_ cli: ([String]) -> (code: Int32, output: String, error: String)) -> [GuardAgent] {
        let result = cli(["guard", "status", "--json"])
        return result.code == 0 ? (try? JSONDecoder().decode(GuardList.self, from: Data(result.output.utf8)))?.agents ?? [] : []
    }

    // MARK: Service and command

    /// Sets the service up, or starts the one that is set up already.
    func startService() {
        guard busy == nil else { return }
        if installed { problems[.service] = nil; onStart?() } else { installService() }
    }
    func installService() {
        perform(.service, { try $0.installService(); try? $0.installCommand() }) { [weak self] in self?.onServiceChanged?(true) }
    }
    func installCommand() { perform(.command, { try $0.installCommand() }) }
    /// Removes the service and the command, after the guardrails that call it. Keeps requests and settings.
    func uninstall() {
        perform(.service, { env in
            // Every folder gh-gate remembers, not only the ones in use now. A hook left behind would keep blocking.
            let result = env.cli(["guard", "uninstall", "--all"])
            guard result.code == 0 else { throw InstallFailure(Self.message(result.error)) }
            try env.uninstall()
        }) { [weak self] in self?.removed = true; self?.onServiceChanged?(false) }
    }

    private func perform(_ step: SetupStep, _ action: @escaping (SetupEnvironment) throws -> Void, then: (() -> Void)? = nil) {
        guard busy == nil else { return }
        guard !updating() else { problems[step] = "gh-gate is being updated. Try again when that has finished."; return }
        busy = step; problems[step] = nil
        env.work { [env] in
            var problem: String?
            do { try action(env) } catch { problem = error.localizedDescription }
            env.main { [weak self] in
                guard let self else { return }
                self.busy = nil; self.problems[step] = problem
                self.onOutcome?(problem.map { "Problem: \($0)" } ?? "Done")
                if problem == nil { then?() }
                self.refresh()
            }
        }
    }

    // MARK: GitHub sign-in

    func startSignIn() {
        guard !signingIn, state(.gh) == .done, let gh = requirements?.gh else { return }
        signingIn = true; signInCode = nil; problems[.account] = nil
        let session = env.makeSignIn(); signIn = session
        session.onCode = { [weak self] code in
            self?.signInCode = code
            self?.onOutcome?("Your one-time code for GitHub is " + Self.spelled(code))
        }
        session.onEnd = { [weak self] ok, message in
            guard let self else { return }
            self.signingIn = false; self.signInCode = nil; self.signIn = nil
            self.problems[.account] = message.isEmpty ? nil : message
            if ok { self.onOutcome?("Signed in to GitHub") } else if !message.isEmpty { self.onOutcome?("Problem: \(message)") }
            self.refresh()
        }
        session.start(gh: gh, environment: env.signInEnvironment())
    }
    func cancelSignIn() { signIn?.cancel() }
    /// Character by character, so VoiceOver does not read a code as a word.
    static func spelled(_ code: String) -> String { code.map(String.init).joined(separator: " ") }

    /// Puts ~/.local/bin on the path of new terminals. bash reads only the first of its files that exists,
    /// so a new one would switch off the file somebody already has.
    static func pathCommand(shell: String, exists: (String) -> Bool = { FileManager.default.fileExists(atPath: NSHomeDirectory() + "/" + $0) }) -> String {
        let name = (shell as NSString).lastPathComponent
        if name == "fish" { return "fish_add_path ~/.local/bin" }
        let file = name == "bash" ? [".bash_profile", ".bash_login", ".profile"].first(where: exists) ?? ".bash_profile" : ".zprofile"
        return "echo 'export PATH=\"$HOME/.local/bin:$PATH\"' >> ~/\(file)"
    }

    // MARK: Guardrail

    func previewGuardrail(_ agent: String, on: Bool) {
        let step = SetupStep.guardrail(agent)
        guard busy == nil else { return }
        busy = step; problems[step] = nil
        env.work { [env] in
            let result = env.cli(["guard", "preview", "--agent", agent, "--json"] + (on ? [] : ["--uninstall"]))
            let plan = result.code == 0 ? try? JSONDecoder().decode(GuardPreview.self, from: Data(result.output.utf8)) : nil
            env.main { [weak self] in
                guard let self else { return }
                self.busy = nil
                if let plan { self.preview = (plan, on) } else {
                    let problem = Self.message(result.error)
                    self.problems[step] = problem; self.onOutcome?("Problem: \(problem)")
                }
            }
        }
    }

    /// Writes exactly what the preview showed; the command refuses if a file changed since.
    func applyPreview() {
        guard let (plan, on) = preview else { return }
        preview = nil
        perform(.guardrail(plan.agent), { env in
            let result = env.cli(["guard", on ? "install" : "uninstall", "--agent", plan.agent, "--expect", plan.digest])
            guard result.code == 0 else { throw InstallFailure(Self.message(result.error)) }
        })
    }

    // MARK: Test request

    /// Sends the harmless request the way an agent would, and waits for the decision.
    func sendTest() {
        guard test != .waiting else { return }
        test = .waiting
        env.work { [env] in
            let result = env.cli(["test", "--json"])
            let status = (try? JSONSerialization.jsonObject(with: Data(result.output.utf8)) as? [String: Any])?["status"] as? String
            env.main { [weak self] in
                guard let self else { return }
                switch status {
                case "done": self.test = .approved; self.onOutcome?("The test request was approved")
                case "rejected": self.test = .rejected; self.onOutcome?("The test request was rejected")
                case "pending": self.test = .undecided; self.onOutcome?("The test request still waits for your decision")
                default:
                    let problem = Self.message(result.error)
                    self.test = .failed(problem); self.onOutcome?("Problem: \(problem)")
                }
            }
        }
    }

    /// The last line a command printed, without its name in front.
    static func message(_ error: String) -> String {
        var last = error.split(separator: "\n").last.map(String.init) ?? "gh-gate did not answer."
        for name in ["gh-gate guard: ", "gh-gate: "] where last.hasPrefix(name) { last = String(last.dropFirst(name.count)); break }
        if last.hasPrefix("error: ") { last = String(last.dropFirst(7)) }
        return String(last.prefix(600))
    }
}
